import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Express } from 'express';

/**
 * Route-level coverage for `POST /api/campaigns/:id/claim` (issues #1456 and
 * #1457):
 *
 * - A campaign funded exactly at its deadline is not yet claimable at the
 *   exact deadline instant; it becomes claimable one millisecond later.
 * - Two concurrent creator claim requests produce exactly one claim: the
 *   loser stops clearly with 409 CAMPAIGN_ALREADY_CLAIMED and no second
 *   `claimed` event or side effect is recorded.
 *
 * All data is local fixtures; no live funds are used.
 */

const TEST_DB_PATH = path.join(
  '/tmp',
  `stellar-goal-vault-claim-edge-${process.pid}-${Date.now()}.db`,
);

process.env.DB_PATH = TEST_DB_PATH;
process.env.CONTRACT_ID = '';
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT_WRITE_LIMIT = '1000';

let app: Express;
let createCampaign: (typeof import('./services/campaignStore'))['createCampaign'];
let initCampaignStore: (typeof import('./services/campaignStore'))['initCampaignStore'];
let getCampaign: (typeof import('./services/campaignStore'))['getCampaign'];
let setGlobalTime: (typeof import('./services/campaignStore'))['setGlobalTime'];
let resetGlobalTime: (typeof import('./services/campaignStore'))['resetGlobalTime'];
let getDb: (typeof import('./services/db'))['getDb'];
let invalidateCampaignCache: (typeof import('./services/campaignCache'))['invalidateCampaignCache'];

const CREATOR = `G${'A'.repeat(55)}`;

function txHash(seed: string): string {
  return seed.repeat(64).slice(0, 64);
}

/** A campaign past its deadline that reached its target. */
function fundedPastDeadlineCampaign() {
  const campaign = createCampaign({
    creator: CREATOR,
    title: 'Claim edge fixture',
    description: 'Funded campaign used to verify claim boundary behaviour.',
    assetCode: 'USDC',
    targetAmount: 100,
    deadline: Math.floor(Date.now() / 1000) + 3_600,
  });
  // Creation requires a future deadline, so move the stored deadline into the
  // past and fund the campaign directly — the same state a real campaign
  // reaches after its deadline passes fully pledged.
  getDb()
    .prepare(`UPDATE campaigns SET pledged_amount = 100, deadline = ? WHERE id = ?`)
    .run(Math.floor(Date.now() / 1000) - 100, campaign.id);
  return campaign;
}

function claim(campaignId: string, hash: string, confirmedAt?: number) {
  return request(app)
    .post(`/api/campaigns/${campaignId}/claim`)
    .send({ creator: CREATOR, transactionHash: hash, confirmedAt });
}

const claimedEvents = (campaignId: string) =>
  getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM campaign_events WHERE campaign_id = ? AND event_type = 'claimed'`,
    )
    .get(campaignId) as { n: number };

beforeAll(async () => {
  fs.rmSync(TEST_DB_PATH, { force: true });

  ({
    createCampaign,
    initCampaignStore,
    getCampaign,
    setGlobalTime,
    resetGlobalTime,
  } = await import('./services/campaignStore'));
  ({ getDb } = await import('./services/db'));
  ({ invalidateCampaignCache } = await import('./services/campaignCache'));
  ({ app } = await import('./index'));

  initCampaignStore();
});

afterAll(() => {
  fs.rmSync(TEST_DB_PATH, { force: true });
});

beforeEach(async () => {
  resetGlobalTime();
  const db = getDb();
  db.prepare(`DELETE FROM campaign_events`).run();
  db.prepare(`DELETE FROM notifications`).run();
  db.prepare(`DELETE FROM pledges`).run();
  db.prepare(`DELETE FROM campaigns`).run();
  await invalidateCampaignCache();
});

describe('POST /api/campaigns/:id/claim boundary', () => {
  it('rejects a claim at the exact deadline instant and accepts it 1ms later', async () => {
    // Funded campaign whose deadline is still in the future at creation time.
    const deadlineSeconds = Math.floor(Date.now() / 1000) + 120;
    const campaign = createCampaign({
      creator: CREATOR,
      title: 'Claim deadline boundary fixture',
      description: 'Funded campaign used to pin the claim deadline boundary.',
      assetCode: 'USDC',
      targetAmount: 100,
      deadline: deadlineSeconds,
    });
    getDb().prepare(`UPDATE campaigns SET pledged_amount = 100 WHERE id = ?`).run(campaign.id);

    try {
      // Funded exactly at its deadline: the deadline has not been passed yet,
      // so the claim is refused with the deterministic INVALID_CAMPAIGN_STATE.
      setGlobalTime(deadlineSeconds * 1000);
      const atDeadline = await claim(campaign.id, txHash('a'));

      expect(atDeadline.status).toBe(400);
      expect(atDeadline.body.error.code).toBe('INVALID_CAMPAIGN_STATE');
      expect(getCampaign(campaign.id)?.claimedAt).toBeUndefined();
      expect(claimedEvents(campaign.id).n).toBe(0);

      // One millisecond past the deadline the same request succeeds once.
      setGlobalTime(deadlineSeconds * 1000 + 1);
      const afterDeadline = await claim(campaign.id, txHash('b'));

      expect(afterDeadline.status).toBe(200);
      expect(afterDeadline.body.data.progress.status).toBe('claimed');
      expect(afterDeadline.body.data.progress.canClaim).toBe(false);
      expect(getCampaign(campaign.id)?.claimedAt).toBeDefined();
      expect(claimedEvents(campaign.id).n).toBe(1);
    } finally {
      resetGlobalTime();
    }
  });

  it('lets exactly one of two concurrent creator claims succeed', async () => {
    const campaign = fundedPastDeadlineCampaign();
    const confirmedAt = Math.floor(Date.now() / 1000);

    const [first, second] = await Promise.all([
      claim(campaign.id, txHash('c'), confirmedAt),
      claim(campaign.id, txHash('d'), confirmedAt),
    ]);

    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([200, 409]);

    const loser = first.status === 409 ? first : second;
    expect(loser.body.error.code).toBe('CAMPAIGN_ALREADY_CLAIMED');

    // Exactly one claim was recorded: one claimed_at write, one claimed
    // event, and the stored pledged total untouched by the losing request.
    const stored = getCampaign(campaign.id)!;
    expect(stored.claimedAt).toBe(confirmedAt);
    expect(stored.pledgedAmount).toBe(100);
    expect(claimedEvents(campaign.id).n).toBe(1);

    // A sequential retry of the losing request is also a clear stop.
    const retry = await claim(campaign.id, txHash('e'), confirmedAt);
    expect(retry.status).toBe(409);
    expect(retry.body.error.code).toBe('CAMPAIGN_ALREADY_CLAIMED');
    expect(claimedEvents(campaign.id).n).toBe(1);
  });
});
