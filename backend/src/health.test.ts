/**
 * Focused tests for the health check endpoints.
 *
 * Coverage:
 *  - GET /api/health — shallow check (DB + indexer + memory)
 *  - GET /api/health/deep — deep check (DB + Soroban RPC + CONTRACT_ID + indexer + memory)
 *
 * Each test group exercises a specific documented signal so that regressions
 * in observability are caught before they reach production.
 */

import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { REQUEST_ID_HEADER } from './middleware/requestId';

const TEST_DB_PATH = path.join('/tmp', `health-test-${process.pid}.db`);
process.env.DB_PATH = TEST_DB_PATH;
process.env.CONTRACT_ID = '';

// Import order matters: app must be imported after env vars are set.
type IndexModule = typeof import('./index');
type EventIndexerModule = typeof import('./services/eventIndexer');
type DbModule = typeof import('./services/db');

let app: IndexModule['app'];
let getIndexerStatus: EventIndexerModule['getIndexerStatus'];
let checkDbHealth: DbModule['checkDbHealth'];

beforeAll(async () => {
  fs.rmSync(TEST_DB_PATH, { force: true });
  ({ app } = await import('./index'));
  ({ getIndexerStatus } = await import('./services/eventIndexer'));
  ({ checkDbHealth } = await import('./services/db'));

  // Initialise the store so that checkDbHealth() can find an open connection
  const { initCampaignStore } = await import('./services/campaignStore');
  initCampaignStore();
}, 20_000);

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// GET /api/health — shallow health
// ---------------------------------------------------------------------------

describe('GET /api/health', () => {
  describe('response shape', () => {
    it('returns all documented top-level keys', async () => {
      const res = await request(app).get('/api/health');

      expect([200, 503]).toContain(res.status);
      expect(res.body).toMatchObject({
        service: 'stellar-goal-vault-backend',
        status: expect.stringMatching(/^(ok|degraded)$/),
        timestamp: expect.any(String),
        uptimeSeconds: expect.any(Number),
      });
      expect(res.body).toHaveProperty('database');
      expect(res.body).toHaveProperty('indexer');
      expect(res.body).toHaveProperty('memory');
    });

    it('timestamp is a valid ISO 8601 string', async () => {
      const res = await request(app).get('/api/health');
      const ts = res.body.timestamp as string;
      expect(new Date(ts).toISOString()).toBe(ts);
    });

    it('uptimeSeconds is a non-negative number', async () => {
      const res = await request(app).get('/api/health');
      expect(res.body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    });
  });

  describe('request tracing', () => {
    it('echoes the incoming request ID in the header and response body', async () => {
      const res = await request(app).get('/api/health').set(REQUEST_ID_HEADER, 'health-trace-123');

      expect(res.headers[REQUEST_ID_HEADER.toLowerCase()]).toBe('health-trace-123');
      expect(res.body.requestId).toBe('health-trace-123');
    });

    it('generates a matching request ID when the header is missing', async () => {
      const res = await request(app).get('/api/health');
      const generatedId = res.headers[REQUEST_ID_HEADER.toLowerCase()];

      expect(generatedId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(res.body.requestId).toBe(generatedId);
    });

    it('includes the request ID in shallow health structured logs', async () => {
      vi.spyOn(await import('./services/eventIndexer'), 'getIndexerStatus').mockReturnValue({
        lastSuccessfulPollTime: Date.now(),
        lastKnownLedger: 42,
        isHealthy: true,
        consecutiveFailures: 0,
        lagMs: 1000,
        freshness: 'fresh',
        staleLagMs: 300000,
        freshLagMs: 30000,
      });
      const { logger } = await import('./logger');
      const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => undefined);

      const res = await request(app).get('/api/health').set(REQUEST_ID_HEADER, 'health-log-trace');

      expect(res.status).toBe(200);
      const payload = infoSpy.mock.calls
        .map(([entry]) => entry as Record<string, unknown>)
        .find((entry) => entry?.event === 'health_check');
      expect(payload).toMatchObject({
        event: 'health_check',
        operation: 'health_check_shallow',
        requestId: 'health-log-trace',
      });
      expect(JSON.stringify(payload)).not.toContain('authorization');
    });
  });

  describe('database signal', () => {
    it('includes database.status and database.reachable', async () => {
      const res = await request(app).get('/api/health');
      expect(res.body.database).toMatchObject({
        status: expect.stringMatching(/^(up|down)$/),
        reachable: expect.any(Boolean),
      });
    });

    it('returns HTTP 503 and status "degraded" when database is unreachable', async () => {
      vi.spyOn(await import('./services/db'), 'checkDbHealth').mockReturnValue({
        status: 'down',
        reachable: false,
        error: 'Connection failed',
      });

      // Also stub indexer as healthy so we isolate the DB failure
      vi.spyOn(await import('./services/eventIndexer'), 'getIndexerStatus').mockReturnValue({
        lastSuccessfulPollTime: Date.now(),
        lastKnownLedger: 1,
        isHealthy: true,
        consecutiveFailures: 0,
        lagMs: 5000,
        freshness: 'fresh',
        staleLagMs: 300000,
        freshLagMs: 30000,
      });

      const res = await request(app).get('/api/health');
      expect(res.status).toBe(503);
      expect(res.body.status).toBe('degraded');
      expect(res.body.database.reachable).toBe(false);
    });

    it('includes database.error string when database is down', async () => {
      vi.spyOn(await import('./services/db'), 'checkDbHealth').mockReturnValue({
        status: 'down',
        reachable: false,
        error: 'SQLITE_CANTOPEN',
      });

      vi.spyOn(await import('./services/eventIndexer'), 'getIndexerStatus').mockReturnValue({
        lastSuccessfulPollTime: Date.now(),
        lastKnownLedger: 1,
        isHealthy: true,
        consecutiveFailures: 0,
        lagMs: 0,
        freshness: 'fresh',
        staleLagMs: 300000,
        freshLagMs: 30000,
      });

      const res = await request(app).get('/api/health');
      expect(res.body.database.error).toBe('SQLITE_CANTOPEN');
    });
  });

  describe('indexer signal', () => {
    it('includes all documented indexer fields', async () => {
      const res = await request(app).get('/api/health');
      expect(res.body.indexer).toMatchObject({
        isHealthy: expect.any(Boolean),
        consecutiveFailures: expect.any(Number),
        freshness: expect.stringMatching(/^(fresh|idle|stale|failing|never)$/),
      });
      // lagMs may be null when no poll has succeeded yet
      expect(res.body.indexer).toHaveProperty('lastSuccessfulPollTime');
      expect(res.body.indexer).toHaveProperty('lastKnownLedger');
      expect(res.body.indexer).toHaveProperty('lagMs');
      expect(res.body.indexer).toHaveProperty('staleLagMs');
      expect(res.body.indexer).toHaveProperty('freshLagMs');
    });

    it('returns HTTP 503 when indexer is unhealthy', async () => {
      vi.spyOn(await import('./services/db'), 'checkDbHealth').mockReturnValue({
        status: 'up',
        reachable: true,
      });

      vi.spyOn(await import('./services/eventIndexer'), 'getIndexerStatus').mockReturnValue({
        lastSuccessfulPollTime: null,
        lastKnownLedger: 0,
        isHealthy: false,
        consecutiveFailures: 5,
        lagMs: null,
        freshness: 'failing',
        staleLagMs: 300000,
        freshLagMs: 30000,
      });

      const res = await request(app).get('/api/health');
      expect(res.status).toBe(503);
      expect(res.body.status).toBe('degraded');
      expect(res.body.indexer.isHealthy).toBe(false);
      expect(res.body.indexer.consecutiveFailures).toBe(5);
    });

    it('returns HTTP 200 when both DB and indexer are healthy', async () => {
      vi.spyOn(await import('./services/db'), 'checkDbHealth').mockReturnValue({
        status: 'up',
        reachable: true,
      });

      vi.spyOn(await import('./services/eventIndexer'), 'getIndexerStatus').mockReturnValue({
        lastSuccessfulPollTime: Date.now(),
        lastKnownLedger: 42,
        isHealthy: true,
        consecutiveFailures: 0,
        lagMs: 8000,
        freshness: 'fresh',
        staleLagMs: 300000,
        freshLagMs: 30000,
      });

      const res = await request(app).get('/api/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
    });

    it('returns HTTP 200 for healthy-but-idle freshness (not stale)', async () => {
      vi.spyOn(await import('./services/db'), 'checkDbHealth').mockReturnValue({
        status: 'up',
        reachable: true,
      });

      vi.spyOn(await import('./services/eventIndexer'), 'getIndexerStatus').mockReturnValue({
        lastSuccessfulPollTime: Date.now() - 60_000,
        lastKnownLedger: 42,
        isHealthy: true,
        consecutiveFailures: 0,
        lagMs: 60_000,
        freshness: 'idle',
        staleLagMs: 300000,
        freshLagMs: 30000,
      });

      const res = await request(app).get('/api/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.indexer.freshness).toBe('idle');
      expect(res.body.indexer.lagMs).toBe(60_000);
    });

    it('returns HTTP 503 when indexer freshness is stale', async () => {
      vi.spyOn(await import('./services/db'), 'checkDbHealth').mockReturnValue({
        status: 'up',
        reachable: true,
      });

      vi.spyOn(await import('./services/eventIndexer'), 'getIndexerStatus').mockReturnValue({
        lastSuccessfulPollTime: Date.now() - 600_000,
        lastKnownLedger: 42,
        isHealthy: false,
        consecutiveFailures: 0,
        lagMs: 600_000,
        freshness: 'stale',
        staleLagMs: 300000,
        freshLagMs: 30000,
      });

      const res = await request(app).get('/api/health');
      expect(res.status).toBe(503);
      expect(res.body.status).toBe('degraded');
      expect(res.body.indexer.freshness).toBe('stale');
      expect(res.body.indexer.isHealthy).toBe(false);
    });
  });

  describe('memory signal', () => {
    it('includes all four memory fields', async () => {
      const res = await request(app).get('/api/health');
      expect(res.body.memory).toMatchObject({
        rss: expect.any(Number),
        heapUsed: expect.any(Number),
        heapTotal: expect.any(Number),
        external: expect.any(Number),
      });
    });

    it('heapUsed is positive and does not exceed heapTotal', async () => {
      const res = await request(app).get('/api/health');
      const { heapUsed, heapTotal } = res.body.memory as { heapUsed: number; heapTotal: number };
      expect(heapUsed).toBeGreaterThan(0);
      // heapUsed can briefly exceed heapTotal during GC; allow a 10 % margin
      expect(heapUsed).toBeLessThanOrEqual(heapTotal * 1.1);
    });

    it('rss is greater than heapUsed (process memory includes more than just heap)', async () => {
      const res = await request(app).get('/api/health');
      const { rss, heapUsed } = res.body.memory as { rss: number; heapUsed: number };
      expect(rss).toBeGreaterThan(heapUsed);
    });

    it('memory values are reported in bytes (positive integers)', async () => {
      const res = await request(app).get('/api/health');
      const memory = res.body.memory as Record<string, number>;
      for (const [key, value] of Object.entries(memory)) {
        expect(value, `memory.${key} should be a positive integer`).toBeGreaterThan(0);
        expect(Number.isInteger(value), `memory.${key} should be an integer`).toBe(true);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// GET /api/health/deep — deep health
// ---------------------------------------------------------------------------

describe('GET /api/health/deep', () => {
  describe('response shape', () => {
    it('returns all documented top-level keys', async () => {
      const res = await request(app).get('/api/health/deep');

      expect([200, 503]).toContain(res.status);
      expect(res.body).toMatchObject({
        overall: expect.stringMatching(/^(up|down)$/),
        timestamp: expect.any(String),
        uptimeSeconds: expect.any(Number),
      });
      expect(res.body).toHaveProperty('memory');
      expect(res.body).toHaveProperty('components');
    });

    it('components contains db, soroban, contract, and indexer', async () => {
      const res = await request(app).get('/api/health/deep');
      const { components } = res.body as { components: Record<string, { status: string }> };
      expect(components).toHaveProperty('db');
      expect(components).toHaveProperty('soroban');
      expect(components).toHaveProperty('contract');
      expect(components).toHaveProperty('indexer');
    });

    it('each component has a status field of "up" or "down"', async () => {
      const res = await request(app).get('/api/health/deep');
      const { components } = res.body as { components: Record<string, { status: string }> };
      for (const [name, component] of Object.entries(components)) {
        expect(component.status, `components.${name}.status should be "up" or "down"`).toMatch(
          /^(up|down)$/,
        );
      }
    });

    it('includes the request ID in the header, body and structured log', async () => {
      const { logger } = await import('./logger');
      const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => undefined);

      const res = await request(app)
        .get('/api/health/deep')
        .set(REQUEST_ID_HEADER, 'deep-health-trace');

      expect(res.headers[REQUEST_ID_HEADER.toLowerCase()]).toBe('deep-health-trace');
      expect(res.body.requestId).toBe('deep-health-trace');

      const payload = infoSpy.mock.calls
        .map(([entry]) => entry as Record<string, unknown>)
        .find((entry) => entry?.event === 'health_check');
      expect(payload).toMatchObject({
        event: 'health_check',
        operation: 'health_check_deep',
        requestId: 'deep-health-trace',
      });
    });
  });

  describe('pagination', () => {
    it('returns navigation metadata and preserves the unpaginated default', async () => {
      const res = await request(app).get('/api/health/deep');

      expect([200, 503]).toContain(res.status);
      // The default limit (20) exceeds the component count, so every component
      // is returned exactly as it was before pagination was introduced.
      expect(Object.keys(res.body.components).sort()).toEqual([
        'contract',
        'db',
        'indexer',
        'soroban',
      ]);
      expect(res.body.pagination).toMatchObject({
        total: 4,
        page: 1,
        limit: 20,
        totalPages: 1,
        hasPreviousPage: false,
        hasNextPage: false,
      });
    });

    it('paginates components deterministically across pages with no overlap', async () => {
      const firstPage = await request(app).get('/api/health/deep?page=1&limit=2');
      expect([200, 503]).toContain(firstPage.status);
      expect(Object.keys(firstPage.body.components)).toEqual(['db', 'soroban']);
      expect(firstPage.body.pagination).toMatchObject({
        total: 4,
        page: 1,
        limit: 2,
        totalPages: 2,
        hasPreviousPage: false,
        hasNextPage: true,
      });

      const lastPage = await request(app).get('/api/health/deep?page=2&limit=2');
      expect([200, 503]).toContain(lastPage.status);
      expect(Object.keys(lastPage.body.components)).toEqual(['contract', 'indexer']);
      expect(lastPage.body.pagination).toMatchObject({
        total: 4,
        page: 2,
        limit: 2,
        totalPages: 2,
        hasPreviousPage: true,
        hasNextPage: false,
      });

      // The two pages together cover the collection exactly once.
      const combined = [
        ...Object.keys(firstPage.body.components),
        ...Object.keys(lastPage.body.components),
      ];
      expect(new Set(combined).size).toBe(4);
    });

    it('returns an empty component page with valid metadata past the last page', async () => {
      const res = await request(app).get('/api/health/deep?page=5&limit=2');
      expect([200, 503]).toContain(res.status);
      expect(res.body.components).toEqual({});
      expect(res.body.pagination).toMatchObject({
        total: 4,
        page: 5,
        limit: 2,
        totalPages: 2,
        hasPreviousPage: true,
        hasNextPage: false,
      });
    });

    it.each(['page=0', 'page=-1', 'page=abc', 'limit=0', 'limit=101', 'limit=abc'])(
      'rejects invalid pagination parameter %s with a 400 validation error',
      async (query) => {
        const res = await request(app).get(`/api/health/deep?${query}`);
        expect(res.status).toBe(400);
        expect(res.body.success).toBe(false);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      },
    );
  });

  describe('contract component', () => {
    it('reports contract status "down" when CONTRACT_ID is not set', async () => {
      const savedContractId = process.env.CONTRACT_ID;
      process.env.CONTRACT_ID = '';

      const res = await request(app).get('/api/health/deep');
      // Regardless of Soroban reachability, contract is "down"
      expect(res.body.components.contract.status).toBe('down');
      expect(res.body.components.contract.details).toMatch(/CONTRACT_ID not set/i);

      process.env.CONTRACT_ID = savedContractId;
    });
  });

  describe('overall flag', () => {
    it('returns overall "down" when db is unreachable', async () => {
      vi.spyOn(await import('./services/db'), 'checkDbHealth').mockReturnValue({
        status: 'down',
        reachable: false,
        error: 'disk I/O error',
      });

      vi.spyOn(await import('./services/eventIndexer'), 'getIndexerStatus').mockReturnValue({
        lastSuccessfulPollTime: Date.now(),
        lastKnownLedger: 10,
        isHealthy: true,
        consecutiveFailures: 0,
        lagMs: 1000,
        freshness: 'fresh',
        staleLagMs: 300000,
        freshLagMs: 30000,
      });

      const res = await request(app).get('/api/health/deep');
      expect(res.status).toBe(503);
      expect(res.body.overall).toBe('down');
      expect(res.body.components.db.status).toBe('down');
    });

    it('returns overall "down" when indexer has consecutive failures', async () => {
      vi.spyOn(await import('./services/db'), 'checkDbHealth').mockReturnValue({
        status: 'up',
        reachable: true,
      });

      vi.spyOn(await import('./services/eventIndexer'), 'getIndexerStatus').mockReturnValue({
        lastSuccessfulPollTime: null,
        lastKnownLedger: 0,
        isHealthy: false,
        consecutiveFailures: 3,
        lagMs: null,
        freshness: 'failing',
        staleLagMs: 300000,
        freshLagMs: 30000,
      });

      const res = await request(app).get('/api/health/deep');
      expect(res.status).toBe(503);
      expect(res.body.overall).toBe('down');
      expect(res.body.components.indexer.status).toBe('down');
    });
  });

  describe('memory signal', () => {
    it('includes memory in deep response', async () => {
      const res = await request(app).get('/api/health/deep');
      expect(res.body.memory).toMatchObject({
        rss: expect.any(Number),
        heapUsed: expect.any(Number),
        heapTotal: expect.any(Number),
        external: expect.any(Number),
      });
    });
  });

  describe('error handling', () => {
    it('returns standard 500 error envelope and does not leak internal details when deep health check throws', async () => {
      // Force the db check to throw rather than return a struct
      vi.spyOn(await import('./services/db'), 'checkDbHealth').mockImplementation(() => {
        throw new Error('unexpected internal failure with secret SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
      });

      const res = await request(app).get('/api/health/deep');
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toBeDefined();
      expect(res.body.error.code).toBe('INTERNAL_SERVER_ERROR');
      expect(res.body.error.message).toBe('An unexpected error occurred');
      expect(res.body.error.requestId).toBeDefined();

      const raw = JSON.stringify(res.body);
      expect(raw).not.toContain('unexpected internal failure');
      expect(raw).not.toContain('SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
      expect(raw).not.toContain('stack');
    });

    it('returns standard 500 error envelope and does not leak internal details when shallow health check throws', async () => {
      // Force the db check to throw rather than return a struct
      vi.spyOn(await import('./services/db'), 'checkDbHealth').mockImplementation(() => {
        throw new Error('database connection pool crashed at /var/lib/sqlite/db');
      });

      const res = await request(app).get('/api/health');
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toBeDefined();
      expect(res.body.error.code).toBe('INTERNAL_SERVER_ERROR');
      expect(res.body.error.message).toBe('An unexpected error occurred');
      expect(res.body.error.requestId).toBeDefined();

      const raw = JSON.stringify(res.body);
      expect(raw).not.toContain('database connection pool crashed');
      expect(raw).not.toContain('/var/lib/sqlite/db');
      expect(raw).not.toContain('stack');
    });
  });
});
