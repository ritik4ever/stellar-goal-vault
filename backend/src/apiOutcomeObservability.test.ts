import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Express } from 'express';

/**
 * Route-level coverage for actionable API outcome records (issues #1444 and
 * #1449):
 *
 * - `GET /api/campaigns/:id` emits `api_outcome` for success (cache miss/hit),
 *   rejection (404/400), and a failed pledge aggregation query — with the
 *   request ID and redacted context, and a `failureKind` that tells a
 *   transient timeout apart from a rejection.
 * - `POST /api/campaigns/:id/pledges` emits `api_outcome` for success and
 *   rejection, and `idempotency_key_reused` when a repeated Idempotency-Key
 *   arrives with a changed amount.
 */

const logInfoMock = vi.fn();
const logErrorMock = vi.fn();
const logLineMock = vi.fn();

vi.mock('./logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./logger')>();

  return {
    ...actual,
    logInfo: logInfoMock,
    logError: logErrorMock,
    logLine: logLineMock,
  };
});

const TEST_DB_PATH = path.join(
  '/tmp',
  `stellar-goal-vault-api-outcomes-${process.pid}-${Date.now()}.db`,
);

process.env.DB_PATH = TEST_DB_PATH;
process.env.CONTRACT_ID = '';
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT_WRITE_LIMIT = '1000';

let app: Express;
let createCampaign: (typeof import('./services/campaignStore'))['createCampaign'];
let initCampaignStore: (typeof import('./services/campaignStore'))['initCampaignStore'];
let getDb: (typeof import('./services/db'))['getDb'];
let invalidateCampaignCache: (typeof import('./services/campaignCache'))['invalidateCampaignCache'];

const CREATOR = `G${'A'.repeat(55)}`;
const CONTRIBUTOR = `G${'B'.repeat(55)}`;

function seedCampaign(overrides: { targetAmount?: number } = {}) {
  return createCampaign({
    creator: CREATOR,
    title: 'API outcome observability fixture',
    description: 'Campaign used to verify api_outcome logging.',
    assetCode: 'USDC',
    targetAmount: overrides.targetAmount ?? 1_000,
    deadline: Math.floor(Date.now() / 1000) + 3_600,
  });
}

function outcomeCalls(api: string) {
  return logInfoMock.mock.calls.filter(
    ([event, fields]) => event === 'api_outcome' && (fields as { api?: string }).api === api,
  );
}

beforeAll(async () => {
  fs.rmSync(TEST_DB_PATH, { force: true });

  ({ createCampaign, initCampaignStore } = await import('./services/campaignStore'));
  ({ getDb } = await import('./services/db'));
  ({ invalidateCampaignCache } = await import('./services/campaignCache'));
  ({ app } = await import('./index'));

  initCampaignStore();
});

afterAll(() => {
  fs.rmSync(TEST_DB_PATH, { force: true });
});

beforeEach(async () => {
  const db = getDb();
  db.prepare(`DELETE FROM campaign_events`).run();
  db.prepare(`DELETE FROM notifications`).run();
  db.prepare(`DELETE FROM pledges`).run();
  db.prepare(`DELETE FROM campaigns`).run();
  await invalidateCampaignCache();
  vi.clearAllMocks();
});

describe('campaign detail api_outcome records', () => {
  it('records success on cache miss and hit with the request ID', async () => {
    const campaign = seedCampaign();

    const miss = await request(app).get(`/api/campaigns/${campaign.id}`);
    expect(miss.status).toBe(200);

    const hit = await request(app).get(`/api/campaigns/${campaign.id}`);
    expect(hit.status).toBe(200);
    expect(hit.headers['x-cache']).toBe('HIT');

    const calls = outcomeCalls('campaign_detail');
    expect(calls).toHaveLength(2);
    expect(calls[0][1]).toMatchObject({
      outcome: 'success',
      api: 'campaign_detail',
      cache: 'miss',
      campaignRef: '***',
    });
    expect(calls[1][1]).toMatchObject({ outcome: 'success', cache: 'hit' });
    expect((calls[0][1] as Record<string, unknown>).requestId).toBe(
      miss.headers['x-request-id'],
    );
    expect((calls[1][1] as Record<string, unknown>).requestId).toBe(
      hit.headers['x-request-id'],
    );
  });

  it('records a rejection for an unknown campaign id', async () => {
    const response = await request(app).get('/api/campaigns/999999');
    expect(response.status).toBe(404);

    const calls = outcomeCalls('campaign_detail');
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({
      outcome: 'rejected',
      api: 'campaign_detail',
      errorCode: 'NOT_FOUND',
    });
    expect(typeof (calls[0][1] as Record<string, unknown>).requestId).toBe('string');
  });

  it('records a failed aggregation query distinctly from a rejection', async () => {
    const campaign = seedCampaign();
    const db = getDb();
    db.exec('ALTER TABLE pledges RENAME TO pledges_unavailable');
    try {
      const response = await request(app).get(`/api/campaigns/${campaign.id}`);
      expect(response.status).toBe(500);
    } finally {
      db.exec('ALTER TABLE pledges_unavailable RENAME TO pledges');
    }

    const calls = outcomeCalls('campaign_detail');
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({
      outcome: 'failed',
      api: 'campaign_detail',
      failureKind: 'permanent',
    });
    // The failure is distinguishable from a rejection: no 4xx outcome is
    // recorded for this request.
    expect(calls[0][1]).not.toMatchObject({ outcome: 'rejected' });
  });
});

describe('pledge create api_outcome records', () => {
  it('records success and rejection with redacted contributor context', async () => {
    const campaign = seedCampaign({ targetAmount: 100 });

    const ok = await request(app).post(`/api/campaigns/${campaign.id}/pledges`).send({
      contributor: CONTRIBUTOR,
      amount: 50,
      assetCode: 'USDC',
    });
    expect(ok.status).toBe(201);

    const rejected = await request(app).post(`/api/campaigns/${campaign.id}/pledges`).send({
      contributor: CONTRIBUTOR,
      amount: 75,
      assetCode: 'USDC',
    });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.code).toBe('CAMPAIGN_FUNDING_CAP_EXCEEDED');

    const calls = outcomeCalls('pledge_create');
    expect(calls).toHaveLength(2);
    expect(calls[0][1]).toMatchObject({
      outcome: 'success',
      api: 'pledge_create',
      contributorRef: 'GBBB...BBBB',
      amount: 50,
      assetCode: 'USDC',
    });
    expect(calls[1][1]).toMatchObject({
      outcome: 'rejected',
      api: 'pledge_create',
      errorCode: 'CAMPAIGN_FUNDING_CAP_EXCEEDED',
      amount: 75,
    });

    const serialized = JSON.stringify(calls.map(([, fields]) => fields));
    expect(serialized).not.toContain(CONTRIBUTOR);
    expect(typeof (calls[0][1] as Record<string, unknown>).requestId).toBe('string');
  });

  it('records a repeated Idempotency-Key with a changed amount as key_reused', async () => {
    const campaign = seedCampaign();
    const key = 'idem-key-observability-001';

    const first = await request(app)
      .post(`/api/campaigns/${campaign.id}/pledges`)
      .set('Idempotency-Key', key)
      .send({ contributor: CONTRIBUTOR, amount: 100, assetCode: 'USDC' });
    expect(first.status).toBe(201);

    const reused = await request(app)
      .post(`/api/campaigns/${campaign.id}/pledges`)
      .set('Idempotency-Key', key)
      .send({ contributor: CONTRIBUTOR, amount: 250, assetCode: 'USDC' });
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    const calls = outcomeCalls('pledge_create');
    // One success from the route, one key_reused from the middleware; the
    // reused request never reaches the pledge handler.
    expect(calls).toHaveLength(2);
    expect(calls[1][1]).toMatchObject({
      outcome: 'idempotency_key_reused',
      api: 'pledge_create',
      errorCode: 'IDEMPOTENCY_KEY_REUSED',
      idempotencyKeyRef: 'idem...0001',
    });

    const serialized = JSON.stringify(calls.map(([, fields]) => fields));
    expect(serialized).not.toContain(key);
    expect(serialized).not.toContain(CONTRIBUTOR);
  });
});
