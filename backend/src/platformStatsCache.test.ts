/**
 * Deterministic route-level tests for GET /api/stats (SGV-2026-095).
 *
 * Covers:
 *  - a 60-second cache TTL boundary (HIT just before, MISS at the boundary)
 *  - totals in the response come from the committed-record stats
 *  - a database query failing during cache refresh returns the standard
 *    error envelope, is never cached, and recovers on the next request
 *  - a cache HIT does not recompute the stats (no duplicate effects)
 *
 * Redis is not available in tests, so the cache service is replaced with an
 * in-memory store whose expiry follows Date.now(), which the test controls.
 */

import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join('/tmp', `stats-cache-test-${process.pid}.db`);
process.env.DB_PATH = TEST_DB_PATH;
process.env.CONTRACT_ID = '';

vi.mock('./services/cache', () => {
  const store = new Map<string, { value: string; expiresAt: number }>();
  return {
    initRedisCache: async () => {},
    isCacheAvailable: () => true,
    getCacheValue: async (key: string) => {
      const entry = store.get(key);
      if (!entry) return null;
      if (Date.now() >= entry.expiresAt) {
        store.delete(key);
        return null;
      }
      return entry.value;
    },
    setCacheValue: async (key: string, value: string, ttlSeconds?: number) => {
      store.set(key, { value, expiresAt: Date.now() + (ttlSeconds ?? 0) * 1000 });
      return true;
    },
    clearCachePattern: async () => {},
    __clearStore: () => store.clear(),
  };
});

type IndexModule = typeof import('./index');
type StoreModule = typeof import('./services/campaignStore');

let app: IndexModule['app'];
let store: StoreModule;
let cacheModule: typeof import('./services/cache') & { __clearStore: () => void };

const FIXED_STATS = {
  totalCampaigns: 3,
  campaignCountByStatus: { open: 1, funded: 1, failed: 0, claimed: 1 },
  totalPledgedUsdc: 1200,
  totalPledgedXlm: 300,
  totalContributors: 7,
  avgFundingRatePct: 62.5,
  totalPledgedAmount: 1500,
} as unknown as ReturnType<StoreModule['getGlobalStats']>;

beforeAll(async () => {
  fs.rmSync(TEST_DB_PATH, { force: true });
  ({ app } = await import('./index'));
  store = await import('./services/campaignStore');
  cacheModule = (await import('./services/cache')) as typeof cacheModule;
  store.initCampaignStore();
}, 20_000);

beforeEach(() => {
  cacheModule.__clearStore();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('GET /api/stats: 60-second cache TTL boundary', () => {
  it('is a HIT at 59.999s and a MISS at exactly 60s', async () => {
    const spy = vi.spyOn(store, 'getGlobalStats').mockReturnValue(FIXED_STATS);

    const first = await request(app).get('/api/stats');
    expect(first.status).toBe(200);
    expect(first.headers['x-cache']).toBe('MISS');

    vi.setSystemTime(Date.parse('2026-12-18T12:00:59.999Z'));
    const hit = await request(app).get('/api/stats');
    expect(hit.headers['x-cache']).toBe('HIT');

    vi.setSystemTime(Date.parse('2026-12-18T12:01:00.000Z'));
    const expired = await request(app).get('/api/stats');
    expect(expired.headers['x-cache']).toBe('MISS');

    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('GET /api/stats: response contract and totals', () => {
  it('derives snake_case and camelCase totals from the committed-record stats', async () => {
    vi.spyOn(store, 'getGlobalStats').mockReturnValue(FIXED_STATS);

    const res = await request(app).get('/api/stats');

    expect(res.body.data).toMatchObject({
      total_campaigns: 3,
      open_campaigns: 1,
      funded_campaigns: 1,
      failed_campaigns: 0,
      total_pledged_usdc: 1200,
      total_pledged_xlm: 300,
      total_contributors: 7,
      avg_funding_rate_pct: 62.5,
      totalCampaigns: 3,
      openCampaigns: 1,
      fundedCampaigns: 1,
      claimedCampaigns: 1,
      failedCampaigns: 0,
      totalPledgeVolume: 1500,
      uniqueContributors: 7,
    });
  });
});

describe('GET /api/stats: database failure during cache refresh', () => {
  it('returns the standard error envelope, does not cache the failure, and recovers', async () => {
    const spy = vi
      .spyOn(store, 'getGlobalStats')
      .mockImplementationOnce(() => {
        throw new Error('SQLITE_BUSY: /var/lib/secret/campaigns.db locked');
      })
      .mockReturnValue(FIXED_STATS);

    const failed = await request(app).get('/api/stats');
    expect(failed.status).toBe(500);
    expect(failed.body.error).toBeDefined();
    // Internal details (including the DB path) must not leak to the client.
    expect(JSON.stringify(failed.body)).not.toContain('campaigns.db');
    expect(failed.headers['x-cache']).toBeUndefined();

    // The failure was not cached, so the next request recomputes and succeeds.
    const recovered = await request(app).get('/api/stats');
    expect(recovered.status).toBe(200);
    expect(recovered.headers['x-cache']).toBe('MISS');
    expect(recovered.body.data.total_campaigns).toBe(3);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('GET /api/stats: duplicate effects', () => {
  it('a cache HIT does not recompute the stats', async () => {
    const spy = vi.spyOn(store, 'getGlobalStats').mockReturnValue(FIXED_STATS);

    await request(app).get('/api/stats');
    await request(app).get('/api/stats');
    const third = await request(app).get('/api/stats');

    expect(third.headers['x-cache']).toBe('HIT');
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('GET /api/health: healthy server with unreachable database (SGV-2026-096)', () => {
  it('returns a documented degraded shape within a bounded time', async () => {
    vi.useRealTimers();
    const dbModule = await import('./services/db');
    vi.spyOn(dbModule, 'checkDbHealth').mockReturnValue({
      status: 'down',
      reachable: false,
      error: 'SQLITE_CANTOPEN',
    });

    const started = Date.now();
    const res = await request(app).get('/api/health');
    const elapsed = Date.now() - started;

    expect(res.status).toBe(503);
    expect(res.body.status).toBe('degraded');
    expect(res.body.database).toMatchObject({ status: 'down', reachable: false });
    expect(elapsed).toBeLessThan(2_000);
  });
});
