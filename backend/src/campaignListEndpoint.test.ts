import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Express } from 'express';

/**
 * Deterministic route-level integration tests for `GET /api/campaigns` (#1440).
 *
 * Exercises the full HTTP middleware chain against an isolated SQLite DB with
 * no live Stellar funds:
 * - Last partial page under combined `asset` and `status` filters
 * - Campaigns transitioning state between consecutive page requests (pledge ->
 *   funded, deadline expiry -> failed, claim -> claimed) with cache invalidation
 * - Query validation failure states (400) and empty-result pagination edges
 */

const TEST_DB_PATH = path.join(
  '/tmp',
  `stellar-goal-vault-campaign-list-${process.pid}-${Date.now()}.db`,
);

process.env.DB_PATH = TEST_DB_PATH;
process.env.CONTRACT_ID = '';
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT_WRITE_LIMIT = '1000';

let app: Express;
let createCampaign: (typeof import('./services/campaignStore'))['createCampaign'];
let addPledge: (typeof import('./services/campaignStore'))['addPledge'];
let softDeleteCampaign: (typeof import('./services/campaignStore'))['softDeleteCampaign'];
let initCampaignStore: (typeof import('./services/campaignStore'))['initCampaignStore'];
let getDb: (typeof import('./services/db'))['getDb'];
let invalidateCampaignCache: (typeof import('./services/campaignCache'))['invalidateCampaignCache'];

const CREATOR = `G${'A'.repeat(55)}`;
const CONTRIBUTOR = `G${'B'.repeat(55)}`;

function nowInSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function seedCampaignWithCreatedAt(
  createdAtMs: number,
  overrides: {
    title?: string;
    assetCode?: string;
    targetAmount?: number;
    deadline?: number;
  } = {},
) {
  const campaign = createCampaign({
    creator: CREATOR,
    title: overrides.title ?? `Campaign ${createdAtMs}`,
    description: 'Deterministic fixture for campaign listing endpoint tests.',
    assetCode: overrides.assetCode ?? 'USDC',
    targetAmount: overrides.targetAmount ?? 1_000,
    deadline: overrides.deadline ?? nowInSeconds() + 3_600,
  });

  // Pin deterministic `created_at` so page ordering never depends on sub-ms clock ties.
  getDb()
    .prepare(`UPDATE campaigns SET created_at = ? WHERE id = ?`)
    .run(createdAtMs, campaign.id);

  return campaign;
}

beforeAll(async () => {
  fs.rmSync(TEST_DB_PATH, { force: true });

  ({ createCampaign, addPledge, softDeleteCampaign, initCampaignStore } =
    await import('./services/campaignStore'));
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
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /api/campaigns edge and failure states (#1440)', () => {
  describe('last partial page with combined asset and status filters', () => {
    it('returns exact partial final page and pagination metadata when combining asset and status', async () => {
      const baseTs = 1_700_000_000_000;

      // 5 matching open USDC campaigns
      const matching = [
        seedCampaignWithCreatedAt(baseTs + 100, { title: 'Open USDC 1', assetCode: 'USDC' }),
        seedCampaignWithCreatedAt(baseTs + 200, { title: 'Open USDC 2', assetCode: 'USDC' }),
        seedCampaignWithCreatedAt(baseTs + 300, { title: 'Open USDC 3', assetCode: 'USDC' }),
        seedCampaignWithCreatedAt(baseTs + 400, { title: 'Open USDC 4', assetCode: 'USDC' }),
        seedCampaignWithCreatedAt(baseTs + 500, { title: 'Open USDC 5', assetCode: 'USDC' }),
      ];

      // Distractors that must be excluded by combined asset + status filters
      seedCampaignWithCreatedAt(baseTs + 150, { title: 'Open XLM 1', assetCode: 'XLM' });
      seedCampaignWithCreatedAt(baseTs + 160, { title: 'Open XLM 2', assetCode: 'XLM' });

      const fundedUsdc = seedCampaignWithCreatedAt(baseTs + 250, {
        title: 'Funded USDC',
        assetCode: 'USDC',
        targetAmount: 500,
      });
      addPledge(fundedUsdc.id, { contributor: CONTRIBUTOR, amount: 500 });

      const claimedUsdc = seedCampaignWithCreatedAt(baseTs + 350, {
        title: 'Claimed USDC',
        assetCode: 'USDC',
        targetAmount: 500,
      });
      addPledge(claimedUsdc.id, { contributor: CONTRIBUTOR, amount: 500 });
      getDb()
        .prepare(`UPDATE campaigns SET claimed_at = ? WHERE id = ?`)
        .run(nowInSeconds(), claimedUsdc.id);

      seedCampaignWithCreatedAt(baseTs + 450, {
        title: 'Failed USDC',
        assetCode: 'USDC',
        deadline: nowInSeconds() - 120,
      });

      const deletedUsdc = seedCampaignWithCreatedAt(baseTs + 460, {
        title: 'Deleted Open USDC',
        assetCode: 'USDC',
      });
      softDeleteCampaign(deletedUsdc.id);

      const page1 = await request(app).get(
        '/api/campaigns?asset=USDC&status=open&page=1&limit=2&sort=createdAt&order=asc',
      );
      expect(page1.status).toBe(200);
      expect(page1.headers['x-cache']).toBe('MISS');
      expect(page1.headers['x-total-count']).toBe('5');
      expect(page1.body.data.map((c: { id: string }) => c.id)).toEqual([
        matching[0].id,
        matching[1].id,
      ]);
      expect(page1.body.pagination).toEqual({
        total: 5,
        page: 1,
        limit: 2,
        totalPages: 3,
        hasPreviousPage: false,
        hasNextPage: true,
      });

      const page2 = await request(app).get(
        '/api/campaigns?asset=USDC&status=open&page=2&limit=2&sort=createdAt&order=asc',
      );
      expect(page2.status).toBe(200);
      expect(page2.body.data.map((c: { id: string }) => c.id)).toEqual([
        matching[2].id,
        matching[3].id,
      ]);
      expect(page2.body.pagination).toEqual({
        total: 5,
        page: 2,
        limit: 2,
        totalPages: 3,
        hasPreviousPage: true,
        hasNextPage: true,
      });

      // Last partial page (1 item out of limit 2)
      const page3 = await request(app).get(
        '/api/campaigns?asset=USDC&status=open&page=3&limit=2&sort=createdAt&order=asc',
      );
      expect(page3.status).toBe(200);
      expect(page3.headers['x-total-count']).toBe('5');
      expect(page3.body.data).toHaveLength(1);
      expect(page3.body.data[0].id).toBe(matching[4].id);
      expect(page3.body.pagination).toEqual({
        total: 5,
        page: 3,
        limit: 2,
        totalPages: 3,
        hasPreviousPage: true,
        hasNextPage: false,
      });

      // Past-end page remains empty without error
      const page4 = await request(app).get(
        '/api/campaigns?asset=USDC&status=open&page=4&limit=2&sort=createdAt&order=asc',
      );
      expect(page4.status).toBe(200);
      expect(page4.body.data).toEqual([]);
      expect(page4.body.pagination).toEqual({
        total: 5,
        page: 4,
        limit: 2,
        totalPages: 3,
        hasPreviousPage: true,
        hasNextPage: false,
      });

      // Multi-asset + status combined partial last page (5 USDC + 2 XLM = 7 -> page 4 has 1)
      const multiAssetLastPage = await request(app).get(
        '/api/campaigns?asset=USDC,XLM&status=open&page=4&limit=2&sort=createdAt&order=asc',
      );
      expect(multiAssetLastPage.status).toBe(200);
      expect(multiAssetLastPage.body.data).toHaveLength(1);
      expect(multiAssetLastPage.body.data[0].id).toBe(matching[4].id);
      expect(multiAssetLastPage.body.pagination).toEqual({
        total: 7,
        page: 4,
        limit: 2,
        totalPages: 4,
        hasPreviousPage: true,
        hasNextPage: false,
      });
    });

    it('returns empty list with valid pagination bounds when combined filters match zero rows', async () => {
      seedCampaignWithCreatedAt(1_700_000_000_100, { assetCode: 'USDC' });

      const res = await request(app).get('/api/campaigns?asset=XLM&status=claimed&page=1&limit=2');
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
      expect(res.body.pagination).toEqual({
        total: 0,
        page: 1,
        limit: 2,
        totalPages: 1,
        hasPreviousPage: false,
        hasNextPage: false,
      });
    });
  });

  describe('campaign changing state between page requests', () => {
    it('reflects open -> funded transition via pledge route and invalidates cached pages', async () => {
      const baseTs = 1_700_000_100_000;
      const campaigns = [
        seedCampaignWithCreatedAt(baseTs + 100, { title: 'C1', targetAmount: 500 }),
        seedCampaignWithCreatedAt(baseTs + 200, { title: 'C2', targetAmount: 500 }),
        seedCampaignWithCreatedAt(baseTs + 300, { title: 'C3', targetAmount: 500 }),
        seedCampaignWithCreatedAt(baseTs + 400, { title: 'C4', targetAmount: 500 }),
        seedCampaignWithCreatedAt(baseTs + 500, { title: 'C5', targetAmount: 500 }),
      ];

      // Fetch page 1 twice to populate and verify cache hit
      const page1Initial = await request(app).get(
        '/api/campaigns?asset=USDC&status=open&page=1&limit=2&sort=createdAt&order=asc',
      );
      expect(page1Initial.status).toBe(200);
      expect(page1Initial.headers['x-cache']).toBe('MISS');
      expect(page1Initial.body.data.map((c: { id: string }) => c.id)).toEqual([
        campaigns[0].id,
        campaigns[1].id,
      ]);
      expect(page1Initial.body.pagination.total).toBe(5);

      const page1Cached = await request(app).get(
        '/api/campaigns?asset=USDC&status=open&page=1&limit=2&sort=createdAt&order=asc',
      );
      expect(page1Cached.headers['x-cache']).toBe('HIT');

      // Pledge full target amount to C2 (local SQLite only, no live funds) -> transitions open -> funded
      const pledgeRes = await request(app)
        .post(`/api/campaigns/${campaigns[1].id}/pledges`)
        .send({ contributor: CONTRIBUTOR, amount: 500, assetCode: 'USDC' });
      expect(pledgeRes.status).toBe(201);

      // Page 2 under status=open now reflects the shrunk dataset (total: 4, page 2 is final [C4, C5])
      const page2AfterPledge = await request(app).get(
        '/api/campaigns?asset=USDC&status=open&page=2&limit=2&sort=createdAt&order=asc',
      );
      expect(page2AfterPledge.status).toBe(200);
      expect(page2AfterPledge.headers['x-cache']).toBe('MISS');
      expect(page2AfterPledge.body.data.map((c: { id: string }) => c.id)).toEqual([
        campaigns[3].id,
        campaigns[4].id,
      ]);
      expect(page2AfterPledge.body.pagination).toEqual({
        total: 4,
        page: 2,
        limit: 2,
        totalPages: 2,
        hasPreviousPage: true,
        hasNextPage: false,
      });

      // Previously cached page 1 was invalidated and now skips C2
      const page1AfterPledge = await request(app).get(
        '/api/campaigns?asset=USDC&status=open&page=1&limit=2&sort=createdAt&order=asc',
      );
      expect(page1AfterPledge.headers['x-cache']).toBe('MISS');
      expect(page1AfterPledge.body.data.map((c: { id: string }) => c.id)).toEqual([
        campaigns[0].id,
        campaigns[2].id,
      ]);

      // C2 now appears under status=funded
      const fundedList = await request(app).get(
        '/api/campaigns?asset=USDC&status=funded&page=1&limit=2',
      );
      expect(fundedList.status).toBe(200);
      expect(fundedList.body.data.map((c: { id: string }) => c.id)).toEqual([campaigns[1].id]);
    });

    it('reflects funded -> claimed transition between page requests via claim route', async () => {
      vi.useFakeTimers();
      const startMs = 1_700_000_200_000;
      vi.setSystemTime(startMs);
      const startSec = Math.floor(startMs / 1000);

      const c1 = seedCampaignWithCreatedAt(startMs + 100, {
        title: 'Funded 1',
        targetAmount: 200,
        deadline: startSec + 10,
      });
      const c2 = seedCampaignWithCreatedAt(startMs + 200, {
        title: 'Funded 2',
        targetAmount: 200,
        deadline: startSec + 3_600,
      });
      const c3 = seedCampaignWithCreatedAt(startMs + 300, {
        title: 'Funded 3',
        targetAmount: 200,
        deadline: startSec + 3_600,
      });

      for (const c of [c1, c2, c3]) {
        addPledge(c.id, { contributor: CONTRIBUTOR, amount: 200 });
      }

      const page1 = await request(app).get(
        '/api/campaigns?asset=USDC&status=funded&page=1&limit=2&sort=createdAt&order=asc',
      );
      expect(page1.status).toBe(200);
      expect(page1.body.pagination).toMatchObject({ total: 3, totalPages: 2, hasNextPage: true });

      // Advance past c1's deadline so the funded campaign becomes claimable
      vi.setSystemTime(startMs + 15_000);

      const claimRes = await request(app)
        .post(`/api/campaigns/${c1.id}/claim`)
        .send({ creator: CREATOR, transactionHash: 'a'.repeat(64) });
      expect(claimRes.status).toBe(200);

      // Funded shrunk from 3 to 2 so page 2 is now empty while claimed gains c1
      const page2AfterClaim = await request(app).get(
        '/api/campaigns?asset=USDC&status=funded&page=2&limit=2&sort=createdAt&order=asc',
      );
      expect(page2AfterClaim.status).toBe(200);
      expect(page2AfterClaim.body.data).toEqual([]);
      expect(page2AfterClaim.body.pagination).toEqual({
        total: 2,
        page: 2,
        limit: 2,
        totalPages: 1,
        hasPreviousPage: true,
        hasNextPage: false,
      });

      const claimedList = await request(app).get(
        '/api/campaigns?asset=USDC&status=claimed&page=1&limit=2',
      );
      expect(claimedList.status).toBe(200);
      expect(claimedList.body.data.map((c: { id: string }) => c.id)).toEqual([c1.id]);
    });

    it('reflects open -> failed transition when campaign deadline passes between page requests', async () => {
      vi.useFakeTimers();
      const startMs = 1_700_000_300_000;
      vi.setSystemTime(startMs);
      const startSec = Math.floor(startMs / 1000);

      const expiring = seedCampaignWithCreatedAt(startMs + 100, {
        title: 'Expiring soon',
        deadline: startSec + 10,
      });
      const active1 = seedCampaignWithCreatedAt(startMs + 200, {
        title: 'Active 1',
        deadline: startSec + 3_600,
      });
      const active2 = seedCampaignWithCreatedAt(startMs + 300, {
        title: 'Active 2',
        deadline: startSec + 3_600,
      });

      const page1 = await request(app).get(
        '/api/campaigns?asset=USDC&status=open&page=1&limit=2&sort=createdAt&order=asc',
      );
      expect(page1.status).toBe(200);
      expect(page1.body.data.map((c: { id: string }) => c.id)).toEqual([expiring.id, active1.id]);
      expect(page1.body.pagination.total).toBe(3);

      // Advance time past `expiring` deadline before requesting page 2
      vi.setSystemTime(startMs + 15_000);

      const page2 = await request(app).get(
        '/api/campaigns?asset=USDC&status=open&page=2&limit=2&sort=createdAt&order=asc',
      );
      expect(page2.status).toBe(200);
      expect(page2.body.data).toEqual([]);
      expect(page2.body.pagination).toEqual({
        total: 2,
        page: 2,
        limit: 2,
        totalPages: 1,
        hasPreviousPage: true,
        hasNextPage: false,
      });

      const failedPage = await request(app).get(
        '/api/campaigns?asset=USDC&status=failed&page=1&limit=2',
      );
      expect(failedPage.status).toBe(200);
      expect(failedPage.body.data.map((c: { id: string }) => c.id)).toEqual([expiring.id]);
      expect(failedPage.body.data[0].failedAt).toBe(expiring.deadline);
      expect(active2.id).toBeTruthy();
    });
  });

  describe('query validation and failure states', () => {
    it.each([
      { label: 'page without limit', query: 'page=1' },
      { label: 'limit without page', query: 'limit=10' },
      { label: 'non-positive page', query: 'page=0&limit=10' },
      { label: 'fractional page', query: 'page=1.5&limit=10' },
      { label: 'limit above max 100', query: 'page=1&limit=101' },
      { label: 'unsupported asset', query: 'asset=DOGE&status=open&page=1&limit=2' },
      { label: 'unsupported status', query: 'asset=USDC&status=paused&page=1&limit=2' },
      { label: 'unsupported sortBy', query: 'sortBy=unknownField&page=1&limit=2' },
    ])('rejects $label with 400 VALIDATION_ERROR', async ({ query }) => {
      const res = await request(app).get(`/api/campaigns?${query}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });
  });
});

/**
 * Strict request validation at the API boundary (issue #843).
 *
 * `GET /api/campaigns` accepts a fixed set of query parameters and no request
 * body. Anything malformed, out of range, unknown or repeated is rejected with
 * a deterministic 400 rather than being silently dropped, while valid requests
 * keep their existing 200 behaviour.
 */
describe('GET /api/campaigns strict request validation (#843)', () => {
  it('rejects unknown query parameters with a deterministic 400', async () => {
    const first = await request(app).get('/api/campaigns?pageSize=10');
    const second = await request(app).get('/api/campaigns?pageSize=10');

    expect(first.status).toBe(400);
    expect(first.body.error.code).toBe('VALIDATION_ERROR');
    expect(first.body.error.message).toContain('Unsupported query parameter: pageSize');
    expect(first.body.error.details).toEqual([expect.objectContaining({ field: 'query' })]);
    expect(typeof first.body.error.requestId).toBe('string');

    expect({ ...second.body.error, requestId: undefined }).toEqual({
      ...first.body.error,
      requestId: undefined,
    });
    expect(first.headers['x-cache']).toBeUndefined();
  });

  it('reports every unknown query parameter in sorted order', async () => {
    const res = await request(app).get('/api/campaigns?zeta=1&alpha=2');

    expect(res.status).toBe(400);
    expect(res.body.error.details).toHaveLength(2);
    expect(res.body.error.details[0].message).toContain('Unsupported query parameter: alpha');
    expect(res.body.error.details[1].message).toContain('Unsupported query parameter: zeta');
  });

  it('rejects repeated query parameters instead of silently using the first value', async () => {
    const res = await request(app).get('/api/campaigns?status=open&status=failed');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'status' })]),
    );
  });

  it('rejects a non-empty request body on this read-only endpoint', async () => {
    const res = await request(app).get('/api/campaigns').send({ page: 1, limit: 10 });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toContain('does not accept a request body');
    expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'body' })]);
  });

  it('rejects search and q longer than 200 characters and accepts the exact limit', async () => {
    const long = 'a'.repeat(201);
    const exact = 'b'.repeat(200);

    for (const field of ['search', 'q']) {
      const tooLong = await request(app).get(`/api/campaigns?${field}=${long}`);
      expect(tooLong.status).toBe(400);
      expect(tooLong.body.error.code).toBe('VALIDATION_ERROR');
      expect(tooLong.body.error.details).toEqual(
        expect.arrayContaining([expect.objectContaining({ field })]),
      );

      const atLimit = await request(app).get(`/api/campaigns?${field}=${exact}`);
      expect(atLimit.status).toBe(200);
    }
  });

  it('rejects createdAfter later than createdBefore and accepts equal instants', async () => {
    const reversed = await request(app).get(
      '/api/campaigns?createdAfter=2025-06-01T00:00:00Z&createdBefore=2025-01-01T00:00:00Z',
    );
    expect(reversed.status).toBe(400);
    expect(reversed.body.error.code).toBe('VALIDATION_ERROR');
    expect(reversed.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'createdAfter' })]),
    );

    const ts = '2025-03-15T12:00:00Z';
    const sameInstant = await request(app).get(
      `/api/campaigns?createdAfter=${encodeURIComponent(ts)}&createdBefore=${encodeURIComponent(ts)}`,
    );
    expect(sameInstant.status).toBe(200);
  });

  it('reports every invalid field in a single response', async () => {
    const res = await request(app).get(
      '/api/campaigns?status=garbage&sort=badfield&order=sideways',
    );

    expect(res.status).toBe(400);
    const fields = res.body.error.details.map((detail: { field: string }) => detail.field);
    expect(fields).toEqual(expect.arrayContaining(['status', 'sort', 'order']));
  });

  it('keeps current behaviour for valid requests', async () => {
    seedCampaignWithCreatedAt(1_700_000_400_100, { title: 'Valid list request' });

    const plain = await request(app).get('/api/campaigns');
    const trailingQuestionMark = await request(app).get('/api/campaigns?');
    const emptyBody = await request(app).get('/api/campaigns').send({});
    const filtered = await request(app).get(
      '/api/campaigns?asset=USDC&status=open&page=1&limit=10&sort=createdAt&order=asc',
    );

    expect(plain.status).toBe(200);
    expect(trailingQuestionMark.status).toBe(200);
    expect(emptyBody.status).toBe(200);
    expect(Array.isArray(plain.body.data)).toBe(true);
    expect(filtered.status).toBe(200);
    expect(filtered.body.pagination).toMatchObject({
      total: 1,
      page: 1,
      limit: 10,
      totalPages: 1,
      hasPreviousPage: false,
      hasNextPage: false,
    });
  });
});
