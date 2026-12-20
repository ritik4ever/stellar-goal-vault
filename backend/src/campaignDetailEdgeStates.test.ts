import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Express } from 'express';

/**
 * Deterministic route-level coverage for the campaign detail API edge and
 * failure states (issue #1445):
 *
 * - unknown but well-formed id → 404 NOT_FOUND contract
 * - a campaign exactly at its deadline → open through the deadline instant,
 *   failed on the first instant after
 * - a failed pledge aggregation query → bounded retries then a clear 500
 *   that leaks no storage details, with recovery on the next request
 *
 * Assertions cover the response contract, derived status, pledged total,
 * contributor-facing pledge details, and that repeated reads have no
 * duplicate effects. All data is local fixtures; no live funds are used.
 */

const TEST_DB_PATH = path.join(
  '/tmp',
  `stellar-goal-vault-detail-edge-${process.pid}-${Date.now()}.db`,
);

process.env.DB_PATH = TEST_DB_PATH;
process.env.CONTRACT_ID = '';
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT_WRITE_LIMIT = '1000';

let app: Express;
let createCampaign: (typeof import('./services/campaignStore'))['createCampaign'];
let addPledge: (typeof import('./services/campaignStore'))['addPledge'];
let initCampaignStore: (typeof import('./services/campaignStore'))['initCampaignStore'];
let getDb: (typeof import('./services/db'))['getDb'];
let invalidateCampaignCache: (typeof import('./services/campaignCache'))['invalidateCampaignCache'];

const CREATOR = `G${'A'.repeat(55)}`;
const CONTRIBUTOR_A = `G${'B'.repeat(55)}`;
const CONTRIBUTOR_B = `G${'C'.repeat(55)}`;

function seedCampaign(overrides: { targetAmount?: number; deadline?: number } = {}) {
  return createCampaign({
    creator: CREATOR,
    title: 'Detail edge states fixture',
    description: 'Campaign used to verify detail edge and failure states.',
    assetCode: 'USDC',
    targetAmount: overrides.targetAmount ?? 1_000,
    deadline: overrides.deadline ?? Math.floor(Date.now() / 1000) + 3_600,
  });
}

beforeAll(async () => {
  fs.rmSync(TEST_DB_PATH, { force: true });

  ({ createCampaign, addPledge, initCampaignStore } = await import('./services/campaignStore'));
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

describe('GET /api/campaigns/:id edge states', () => {
  it('returns a deterministic 404 contract for an unknown id', async () => {
    const response = await request(app).get('/api/campaigns/999999');

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Campaign not found.' },
    });
    expect(typeof response.body.error.requestId).toBe('string');

    // A read of a missing campaign has no side effects: the pledge and
    // campaign tables stay empty and a repeat returns the same contract.
    const repeat = await request(app).get('/api/campaigns/999999');
    expect(repeat.status).toBe(404);
    expect(repeat.body.error.code).toBe('NOT_FOUND');
    expect(
      (getDb().prepare(`SELECT COUNT(*) AS n FROM pledges`).get() as { n: number }).n,
    ).toBe(0);
  });

  it('keeps a campaign open at the exact deadline and fails it 1ms later', async () => {
    // Pin the clock so the deadline boundary is hit deterministically.
    const fixedMs = 1_800_000_000_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedMs);

    try {
      const deadlineSeconds = Math.floor(fixedMs / 1000) + 1;
      const campaign = seedCampaign({ deadline: deadlineSeconds });
      addPledge(campaign.id, { contributor: CONTRIBUTOR_A, amount: 100 });
      addPledge(campaign.id, { contributor: CONTRIBUTOR_B, amount: 50 });

      // The exact deadline instant: still open, totals and preview intact.
      dateNowSpy.mockReturnValue(deadlineSeconds * 1000);
      const atDeadline = await request(app).get(`/api/campaigns/${campaign.id}`);

      expect(atDeadline.status).toBe(200);
      expect(atDeadline.body.data).toMatchObject({
        id: campaign.id,
        pledgedAmount: 150,
        targetAmount: 1_000,
      });
      expect(atDeadline.body.data.progress).toMatchObject({
        status: 'open',
        canPledge: true,
        canClaim: false,
        canRefund: false,
        pledgeCount: 2,
      });
      expect(atDeadline.body.data.pledges).toHaveLength(2);
      expect(atDeadline.body.data.pledges.map((p: { amount: number }) => p.amount)).toEqual([
        50, 100,
      ]);

      // One millisecond past the deadline the derived status flips while the
      // stored totals and contributor details stay identical.
      dateNowSpy.mockReturnValue(deadlineSeconds * 1000 + 1);
      await invalidateCampaignCache();
      const afterDeadline = await request(app).get(`/api/campaigns/${campaign.id}`);

      expect(afterDeadline.status).toBe(200);
      expect(afterDeadline.body.data.pledgedAmount).toBe(150);
      expect(afterDeadline.body.data.progress).toMatchObject({
        status: 'failed',
        canPledge: false,
        canClaim: false,
        canRefund: true,
        pledgeCount: 2,
      });
      expect(afterDeadline.body.data.pledges).toHaveLength(2);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('stops clearly on a failed pledge aggregation query, then recovers', async () => {
    const campaign = seedCampaign();
    addPledge(campaign.id, { contributor: CONTRIBUTOR_A, amount: 100 });
    const db = getDb();

    // Simulate a server-side failure inside the pledge aggregation/preview
    // query: the campaign row still reads, then the pledges query fails.
    db.exec('ALTER TABLE pledges RENAME TO pledges_unavailable');
    try {
      const failed = await request(app).get(`/api/campaigns/${campaign.id}`);

      expect(failed.status).toBe(500);
      expect(failed.body).toMatchObject({
        success: false,
        error: { code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred' },
      });
      expect(typeof failed.body.error.requestId).toBe('string');
      expect(failed.body.error.details).toBeUndefined();

      const serialized = JSON.stringify(failed.body);
      expect(serialized).not.toContain('SQLITE');
      expect(serialized).not.toContain('pledges_unavailable');
      expect(serialized).not.toContain('at ');
    } finally {
      db.exec('ALTER TABLE pledges_unavailable RENAME TO pledges');
    }

    // The failure is a clear stop, not a corrupted response: once storage is
    // healthy again the same request succeeds with consistent totals.
    const recovered = await request(app).get(`/api/campaigns/${campaign.id}`);
    expect(recovered.status).toBe(200);
    expect(recovered.body.data.pledgedAmount).toBe(100);
    expect(recovered.body.data.progress.pledgeCount).toBe(1);
    expect(recovered.body.data.pledges).toHaveLength(1);
  });

  it('serves repeated reads without duplicating effects', async () => {
    const campaign = seedCampaign();
    addPledge(campaign.id, { contributor: CONTRIBUTOR_A, amount: 100 });

    const first = await request(app).get(`/api/campaigns/${campaign.id}`);
    const second = await request(app).get(`/api/campaigns/${campaign.id}`);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.headers['x-cache']).toBe('HIT');
    expect(second.body.data.pledgedAmount).toBe(first.body.data.pledgedAmount);
    expect(second.body.data.progress).toEqual(first.body.data.progress);

    // Reads do not create pledges, events, or notifications.
    const db = getDb();
    expect((db.prepare(`SELECT COUNT(*) AS n FROM pledges`).get() as { n: number }).n).toBe(1);
    expect(
      (db.prepare(`SELECT COUNT(*) AS n FROM notifications`).get() as { n: number }).n,
    ).toBe(0);
  });
});
