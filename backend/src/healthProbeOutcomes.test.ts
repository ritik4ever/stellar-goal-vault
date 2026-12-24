/**
 * Deterministic route-level tests for the deep health probe (SGV-2026-100).
 *
 * Covers:
 *  - degraded status and HTTP 503 when the SQLite database is unreachable
 *  - a Soroban probe that times out is bounded by SOROBAN_HEALTH_TIMEOUT_MS
 *    and reported as a down component, not a hung request
 *  - DB state is read after the probe, so the response reflects one moment
 *  - two concurrent deep requests each get a complete, consistent response
 */

import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_DB_PATH = path.join('/tmp', `health-probe-test-${process.pid}.db`);
process.env.DB_PATH = TEST_DB_PATH;
process.env.CONTRACT_ID = 'CDLZFC3SYJYDZT7K3SSTH3YCUY6AFMCO3Y6S3G7FEYZNVNREK7Y6CYN5';

type IndexModule = typeof import('./index');
type ConfigModule = typeof import('./config');
type DbModule = typeof import('./services/db');
type IndexerModule = typeof import('./services/eventIndexer');

let app: IndexModule['app'];
let config: ConfigModule['config'];
let dbModule: DbModule;
let indexerModule: IndexerModule;

const healthyIndexer = {
  lastSuccessfulPollTime: Date.now(),
  lastKnownLedger: 1,
  isHealthy: true,
  consecutiveFailures: 0,
  lagMs: 5000,
  freshness: 'fresh',
  staleLagMs: 300000,
  freshLagMs: 30000,
} as ReturnType<IndexerModule['getIndexerStatus']>;

beforeAll(async () => {
  fs.rmSync(TEST_DB_PATH, { force: true });
  ({ app } = await import('./index'));
  ({ config } = await import('./config'));
  dbModule = await import('./services/db');
  indexerModule = await import('./services/eventIndexer');
  const { initCampaignStore } = await import('./services/campaignStore');
  initCampaignStore();
}, 20_000);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function withRpc(url: string, timeoutMs: number, run: () => Promise<void>) {
  return async () => {
    const prevUrl = config.sorobanRpcUrl;
    const prevTimeout = config.sorobanHealthTimeoutMs;
    config.sorobanRpcUrl = url;
    config.sorobanHealthTimeoutMs = timeoutMs;
    try {
      await run();
    } finally {
      config.sorobanRpcUrl = prevUrl;
      config.sorobanHealthTimeoutMs = prevTimeout;
    }
  };
}

/** A fetch that never answers on its own; it only rejects when the caller's signal aborts. */
function hangingFetch() {
  return (_url: string, init: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });
}

describe('deep health: unreachable database', () => {
  it('returns 503, overall "down", and db component down', async () => {
    vi.spyOn(dbModule, 'checkDbHealth').mockReturnValue({
      status: 'down',
      reachable: false,
      error: 'SQLITE_CANTOPEN',
    });
    vi.spyOn(indexerModule, 'getIndexerStatus').mockReturnValue(healthyIndexer);

    const res = await request(app).get('/api/health/deep');

    expect(res.status).toBe(503);
    expect(res.body.overall).toBe('down');
    expect(res.body.components.db.status).toBe('down');
  });
});

describe('deep health: probe timeout', () => {
  it(
    'reports soroban down and returns within the configured bound',
    withRpc('http://rpc.test.invalid', 50, async () => {
      vi.stubGlobal('fetch', hangingFetch());
      vi.spyOn(indexerModule, 'getIndexerStatus').mockReturnValue(healthyIndexer);

      const started = Date.now();
      const res = await request(app).get('/api/health/deep');
      const elapsed = Date.now() - started;

      expect(res.status).toBe(503);
      expect(res.body.overall).toBe('down');
      expect(res.body.components.soroban.status).toBe('down');
      expect(res.body.components.soroban.details).toBe('Soroban RPC reachable');
      expect(elapsed).toBeLessThan(2_000);
    }),
  );

  it(
    'a 5xx from the RPC is down without timing out',
    withRpc('http://rpc.test.invalid', 5_000, async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('nope', { status: 503 })),
      );
      vi.spyOn(indexerModule, 'getIndexerStatus').mockReturnValue(healthyIndexer);

      const res = await request(app).get('/api/health/deep');

      expect(res.status).toBe(503);
      expect(res.body.components.soroban.status).toBe('down');
    }),
  );
});

describe('deep health: consistency under concurrency and mid-probe change (SGV-2026-098)', () => {
  it(
    'reads DB state after the probe, so a DB failure during the probe is reflected',
    withRpc('http://rpc.test.invalid', 5_000, async () => {
      // Simulated DB state: up at request start, down by the time the probe returns.
      let dbUp = true;
      let probeEntered!: () => void;
      const entered = new Promise<void>((resolve) => (probeEntered = resolve));
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          probeEntered();
          await new Promise((resolve) => setTimeout(resolve, 30));
          dbUp = false;
          return new Response('{}', { status: 200 });
        }),
      );
      vi.spyOn(indexerModule, 'getIndexerStatus').mockReturnValue(healthyIndexer);
      vi.spyOn(dbModule, 'checkDbHealth').mockImplementation(() =>
        dbUp
          ? { status: 'up', reachable: true }
          : { status: 'down', reachable: false, error: 'gone' },
      );

      // supertest only sends once .then() is called, so start it explicitly.
      const pending = request(app)
        .get('/api/health/deep')
        .then((r) => r);
      await entered;
      const res = await pending;

      expect(res.body.components.db.status).toBe('down');
      expect(res.body.overall).toBe('down');
      expect(res.status).toBe(503);
    }),
  );

  it(
    'two concurrent deep requests each return a complete, self-consistent body',
    withRpc('http://rpc.test.invalid', 5_000, async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('{}', { status: 200 })),
      );
      vi.spyOn(indexerModule, 'getIndexerStatus').mockReturnValue(healthyIndexer);
      vi.spyOn(dbModule, 'checkDbHealth').mockReturnValue({ status: 'up', reachable: true });

      const [a, b] = await Promise.all([
        request(app).get('/api/health/deep'),
        request(app).get('/api/health/deep'),
      ]);

      for (const res of [a, b]) {
        expect(res.status).toBe(200);
        expect(res.body.overall).toBe('up');
        expect(Object.keys(res.body.components)).toEqual(['db', 'soroban', 'contract', 'indexer']);
        expect(res.body.components.soroban.status).toBe('up');
      }
    }),
  );
});
