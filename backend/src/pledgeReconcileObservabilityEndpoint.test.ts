import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Express } from 'express';

/**
 * Route-level coverage for pledge reconciliation observability (issue #1454):
 * `POST /api/campaigns/:id/pledges/reconcile` must emit a structured
 * `pledge_reconcile_outcome` record for success and rejection, carrying the
 * request ID and redacted references — never raw hashes or addresses.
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
  `stellar-goal-vault-pledge-reconcile-obs-${process.pid}-${Date.now()}.db`,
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
const TX_HASH = 'f'.repeat(64);
const TX_HASH_2 = '0'.repeat(63) + '1';

function seedCampaign(overrides: { targetAmount?: number } = {}) {
  return createCampaign({
    creator: CREATOR,
    title: 'Pledge reconcile observability campaign',
    description: 'Campaign used to verify reconciliation outcome logging.',
    assetCode: 'USDC',
    targetAmount: overrides.targetAmount ?? 1_000,
    deadline: Math.floor(Date.now() / 1000) + 86_400,
  });
}

function reconcilePayload(overrides: Record<string, unknown> = {}) {
  return {
    contributor: CONTRIBUTOR,
    amount: 100,
    assetCode: 'USDC',
    transactionHash: TX_HASH,
    ...overrides,
  };
}

function outcomeCalls() {
  return logInfoMock.mock.calls.filter(([event]) => event === 'pledge_reconcile_outcome');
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

describe('POST /api/campaigns/:id/pledges/reconcile observability', () => {
  it('records a success outcome with request ID and redacted context', async () => {
    const campaign = seedCampaign();

    const response = await request(app)
      .post(`/api/campaigns/${campaign.id}/pledges/reconcile`)
      .send(reconcilePayload());

    expect(response.status).toBe(201);

    const calls = outcomeCalls();
    expect(calls).toHaveLength(1);
    const fields = calls[0][1] as Record<string, unknown>;
    expect(fields).toMatchObject({
      outcome: 'success',
      source: 'route',
      existing: false,
      amount: 100,
      assetCode: 'USDC',
      txRef: 'ffff...ffff',
      contributorRef: 'GBBB...BBBB',
    });
    expect(typeof fields.requestId).toBe('string');
    expect(fields.requestId).toBe(response.headers['x-request-id']);

    const serialized = JSON.stringify(fields);
    expect(serialized).not.toContain(TX_HASH);
    expect(serialized).not.toContain(CONTRIBUTOR);
  });

  it('records a duplicate resubmission as success with existing=true', async () => {
    const campaign = seedCampaign();

    await request(app)
      .post(`/api/campaigns/${campaign.id}/pledges/reconcile`)
      .send(reconcilePayload());
    vi.clearAllMocks();

    const second = await request(app)
      .post(`/api/campaigns/${campaign.id}/pledges/reconcile`)
      .send(reconcilePayload());

    expect(second.status).toBe(200);
    const calls = outcomeCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({
      outcome: 'success',
      source: 'route',
      existing: true,
    });
  });

  it('records a rejection outcome with the error code, distinct from timeouts', async () => {
    const campaign = seedCampaign({ targetAmount: 100 });

    const response = await request(app)
      .post(`/api/campaigns/${campaign.id}/pledges/reconcile`)
      .send(reconcilePayload({ amount: 150, transactionHash: TX_HASH_2 }));

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('CAMPAIGN_FUNDING_CAP_EXCEEDED');

    const calls = outcomeCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({
      outcome: 'rejected',
      source: 'route',
      errorCode: 'CAMPAIGN_FUNDING_CAP_EXCEEDED',
      txRef: '0000...0001',
    });
    expect(typeof (calls[0][1] as Record<string, unknown>).requestId).toBe('string');

    // A rejection must never be reported as an RPC timeout.
    expect(logLineMock).not.toHaveBeenCalledWith(
      'warn',
      'pledge_reconcile_outcome',
      expect.anything(),
      expect.anything(),
    );
  });
});
