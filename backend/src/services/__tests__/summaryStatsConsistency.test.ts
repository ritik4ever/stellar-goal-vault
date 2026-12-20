/**
 * Contributor summary and platform stats agree with the committed pledges
 * (#1468, #1473). Both are derived from the same rows, so after pledges and a
 * refund the per-contributor totals and the global totals must add up.
 */

import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join('/tmp', `stellar-goal-vault-summary-stats-${process.pid}-${Date.now()}.db`);

process.env.DB_PATH = TEST_DB_PATH;
process.env.CONTRACT_ID = '';

type CampaignStoreModule = typeof import('../campaignStore');
type DbModule = typeof import('../db');

let createCampaign: CampaignStoreModule['createCampaign'];
let initCampaignStore: CampaignStoreModule['initCampaignStore'];
let addPledge: CampaignStoreModule['addPledge'];
let getCampaign: CampaignStoreModule['getCampaign'];
let getContributorSummary: CampaignStoreModule['getContributorSummary'];
let getGlobalStats: CampaignStoreModule['getGlobalStats'];
let getDb: DbModule['getDb'];

const CREATOR = `G${'A'.repeat(55)}`;
const ALICE = `G${'B'.repeat(55)}`;
const BOB = `G${'C'.repeat(55)}`;
const future = () => Math.floor(Date.now() / 1000) + 86_400;

beforeAll(async () => {
  fs.rmSync(TEST_DB_PATH, { force: true });
  ({ createCampaign, initCampaignStore, addPledge, getCampaign, getContributorSummary, getGlobalStats } =
    await import('../campaignStore'));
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

function openCampaign(title: string) {
  return createCampaign({
    creator: CREATOR,
    title,
    description: 'Fixture campaign for summary and stats consistency.',
    assetCode: 'USDC',
    targetAmount: 1000,
    deadline: future(),
  });
}

describe('contributor summary and platform stats', () => {
  it('agree with the stored pledges, including after a refund', () => {
    const campaign = openCampaign('Consistency fixture');
    addPledge(campaign.id, { contributor: ALICE, amount: 30, assetCode: 'USDC' });
    addPledge(campaign.id, { contributor: ALICE, amount: 20, assetCode: 'USDC' });
    addPledge(campaign.id, { contributor: BOB, amount: 10, assetCode: 'USDC' });

    // Refund one of Bob's pledges directly, as the refund flow records it.
    getDb().prepare(`UPDATE pledges SET refunded_at = ? WHERE contributor = ?`).run(1000, BOB);

    const summary = getContributorSummary(campaign.id);
    const alice = summary.find((s) => s.contributor === ALICE)!;
    const bob = summary.find((s) => s.contributor === BOB)!;

    expect(alice).toMatchObject({ totalPledged: 50, refundedAmount: 0, isFullyRefunded: false });
    expect(bob).toMatchObject({ totalPledged: 0, refundedAmount: 10, isFullyRefunded: true });

    const stats = getGlobalStats();
    const activeTotal = summary.reduce((sum, s) => sum + s.totalPledged, 0);
    expect(stats.totalPledgedUsdc).toBe(activeTotal);
    // Bob is fully refunded, so only Alice still counts as a contributor.
    expect(stats.totalContributors).toBe(1);
  });

  it('sorts contributors by pledged amount, then by address', () => {
    const campaign = openCampaign('Ordering fixture');
    addPledge(campaign.id, { contributor: BOB, amount: 10, assetCode: 'USDC' });
    addPledge(campaign.id, { contributor: ALICE, amount: 10, assetCode: 'USDC' });

    expect(getContributorSummary(campaign.id).map((s) => s.contributor)).toEqual([ALICE, BOB]);
  });

  it('returns an empty summary for an unknown campaign and zeroed stats with no campaigns', () => {
    expect(getContributorSummary('does-not-exist')).toEqual([]);

    const stats = getGlobalStats();
    expect(stats.totalCampaigns).toBe(0);
    expect(stats.totalPledgedUsdc).toBe(0);
    expect(stats.totalContributors).toBe(0);
  });

  it('repeated reads return the same totals', () => {
    const campaign = openCampaign('Repeat read fixture');
    addPledge(campaign.id, { contributor: ALICE, amount: 25, assetCode: 'USDC' });

    expect(getGlobalStats()).toEqual(getGlobalStats());
    expect(getContributorSummary(campaign.id)).toEqual(getContributorSummary(campaign.id));
    expect(getCampaign(campaign.id)?.pledgedAmount).toBe(25);
  });
});
