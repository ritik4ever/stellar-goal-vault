/**
 * Claim boundary and repeated-claim behaviour (#1458, #1460).
 *
 * A campaign can be claimed only after its deadline, by its creator, and only
 * once. A second claim, such as a retry after a lost response, is refused and
 * leaves the stored claim untouched.
 */

import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join('/tmp', `stellar-goal-vault-claim-boundary-${process.pid}-${Date.now()}.db`);

process.env.DB_PATH = TEST_DB_PATH;
process.env.CONTRACT_ID = '';

type CampaignStoreModule = typeof import('../campaignStore');
type DbModule = typeof import('../db');

let createCampaign: CampaignStoreModule['createCampaign'];
let initCampaignStore: CampaignStoreModule['initCampaignStore'];
let getCampaign: CampaignStoreModule['getCampaign'];
let calculateProgress: CampaignStoreModule['calculateProgress'];
let claimCampaign: CampaignStoreModule['claimCampaign'];
let getDb: DbModule['getDb'];

const CREATOR = `G${'A'.repeat(55)}`;
const OTHER = `G${'B'.repeat(55)}`;
const past = (offset = 100) => Math.floor(Date.now() / 1000) - offset;

beforeAll(async () => {
  fs.rmSync(TEST_DB_PATH, { force: true });
  ({ createCampaign, initCampaignStore, getCampaign, calculateProgress, claimCampaign } = await import(
    '../campaignStore'
  ));
  ({ getDb } = await import('../db'));
  initCampaignStore();
});

afterAll(() => {
  fs.rmSync(TEST_DB_PATH, { force: true });
});

beforeEach(() => {
  const db = getDb();
  db.prepare(`DELETE FROM campaign_events`).run();
  db.prepare(`DELETE FROM notifications`).run();
  db.prepare(`DELETE FROM pledges`).run();
  db.prepare(`DELETE FROM campaigns`).run();
});

/** A campaign past its deadline that reached its target. */
function fundedCampaign() {
  const campaign = createCampaign({
    creator: CREATOR,
    title: 'Claim boundary fixture',
    description: 'Funded campaign used to test claim behaviour.',
    assetCode: 'USDC',
    targetAmount: 100,
    deadline: past(),
  });
  getDb().prepare(`UPDATE campaigns SET pledged_amount = 100 WHERE id = ?`).run(campaign.id);
  return getCampaign(campaign.id)!;
}

const claimedEvents = (id: string) =>
  getDb().prepare(`SELECT COUNT(*) AS n FROM campaign_events WHERE campaign_id = ? AND event_type = 'claimed'`).get(id) as {
    n: number;
  };

describe('claim timing', () => {
  it('is not claimable at the exact deadline, and is one moment later', () => {
    const campaign = fundedCampaign();
    const deadlineMs = campaign.deadline * 1000;

    expect(calculateProgress(campaign, deadlineMs).canClaim).toBe(false);
    expect(calculateProgress(campaign, deadlineMs + 1).canClaim).toBe(true);
  });
});

describe('claimCampaign — repeated and unauthorised claims', () => {
  it('records one claim and refuses a repeat without changing it', () => {
    const campaign = fundedCampaign();
    const first = claimCampaign(campaign.id, { creator: CREATOR, transactionHash: 'tx-1', confirmedAt: 1000 });

    expect(first.claimedAt).toBe(1000);
    expect(() => claimCampaign(campaign.id, { creator: CREATOR, transactionHash: 'tx-2', confirmedAt: 2000 })).toThrow(
      /already claimed/i,
    );

    expect(getCampaign(campaign.id)?.claimedAt).toBe(1000);
    expect(claimedEvents(campaign.id).n).toBe(1);
  });

  it('refuses anyone but the creator and leaves the campaign unclaimed', () => {
    const campaign = fundedCampaign();

    expect(() => claimCampaign(campaign.id, { creator: OTHER, transactionHash: 'tx-1' })).toThrow(/creator/i);

    expect(getCampaign(campaign.id)?.claimedAt).toBeUndefined();
    expect(claimedEvents(campaign.id).n).toBe(0);
  });
});
