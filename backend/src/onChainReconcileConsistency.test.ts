import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Express } from 'express';

/**
 * Consistency coverage for `POST /api/campaigns/:id/pledges/reconcile`
 * (issue #1453): one local pledge linked to a verified chain transaction is
 * recorded exactly once — after a failed attempt, a repeated submission, or
 * concurrent requests — and the campaign's pledged total always equals the
 * sum of its pledge rows.
 *
 * All data is local fixtures; no live funds or RPC calls are used.
 */

const TEST_DB_PATH = path.join(
  '/tmp',
  `stellar-goal-vault-onchain-reconcile-${process.pid}-${Date.now()}.db`,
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

function txHash(seed: string): string {
  return seed.repeat(64).slice(0, 64);
}

function seedCampaign(targetAmount = 1_000) {
  return createCampaign({
    creator: CREATOR,
    title: 'On-chain reconcile consistency fixture',
    description: 'Campaign used to verify pledge reconciliation consistency.',
    assetCode: 'USDC',
    targetAmount,
    deadline: Math.floor(Date.now() / 1000) + 3_600,
  });
}

function reconcile(campaignId: string, hash: string, amount = 100) {
  return request(app)
    .post(`/api/campaigns/${campaignId}/pledges/reconcile`)
    .send({
      contributor: CONTRIBUTOR,
      amount,
      assetCode: 'USDC',
      transactionHash: hash,
    });
}

function pledgeRows(campaignId: string) {
  return getDb()
    .prepare(`SELECT * FROM pledges WHERE campaign_id = ?`)
    .all(campaignId) as Array<{ amount: number; transaction_hash: string | null }>;
}

function pledgedEvents(campaignId: string) {
  return getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM campaign_events
       WHERE campaign_id = ? AND event_type = 'pledged'`,
    )
    .get(campaignId) as { n: number };
}

function storedTotal(campaignId: string) {
  return (
    getDb()
      .prepare(`SELECT pledged_amount FROM campaigns WHERE id = ?`)
      .get(campaignId) as { pledged_amount: number }
  ).pledged_amount;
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
});

describe('POST /api/campaigns/:id/pledges/reconcile consistency', () => {
  it('records one pledge for a repeated verified transaction hash', async () => {
    const campaign = seedCampaign();
    const hash = txHash('1');

    const first = await reconcile(campaign.id, hash, 100);
    expect(first.status).toBe(201);
    expect(first.body.data.campaign.pledgedAmount).toBe(100);

    const second = await reconcile(campaign.id, hash, 100);
    expect(second.status).toBe(200);
    expect(second.body.data.campaign.pledgedAmount).toBe(100);

    expect(pledgeRows(campaign.id)).toHaveLength(1);
    expect(pledgeRows(campaign.id)[0].transaction_hash).toBe(hash);
    expect(pledgedEvents(campaign.id).n).toBe(1);
    expect(storedTotal(campaign.id)).toBe(100);
  });

  it('keeps one pledge when the same reconciliation arrives concurrently', async () => {
    const campaign = seedCampaign();
    const hash = txHash('2');

    const [a, b] = await Promise.all([
      reconcile(campaign.id, hash, 100),
      reconcile(campaign.id, hash, 100),
    ]);

    // Both requests succeed; exactly one performs the write (201) and the
    // other replays the already-reconciled result (200).
    expect([a.status, b.status].sort()).toEqual([200, 201]);

    expect(pledgeRows(campaign.id)).toHaveLength(1);
    expect(pledgedEvents(campaign.id).n).toBe(1);
    expect(storedTotal(campaign.id)).toBe(100);
  });

  it('leaves totals consistent after a rejected attempt is retried', async () => {
    const campaign = seedCampaign({ targetAmount: 150 });
    const hash = txHash('3');

    // First attempt exceeds the funding cap and writes nothing.
    const rejected = await reconcile(campaign.id, hash, 200);
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.code).toBe('CAMPAIGN_FUNDING_CAP_EXCEEDED');
    expect(pledgeRows(campaign.id)).toHaveLength(0);
    expect(storedTotal(campaign.id)).toBe(0);

    // A corrected retry for the same transaction commits exactly once, and a
    // further repeat is a no-op.
    const retried = await reconcile(campaign.id, hash, 100);
    expect(retried.status).toBe(201);
    expect(retried.body.data.campaign.pledgedAmount).toBe(100);

    const repeated = await reconcile(campaign.id, hash, 100);
    expect(repeated.status).toBe(200);

    expect(pledgeRows(campaign.id)).toHaveLength(1);
    expect(pledgeRows(campaign.id)[0].amount).toBe(100);
    expect(pledgedEvents(campaign.id).n).toBe(1);
    expect(storedTotal(campaign.id)).toBe(100);
  });
});
