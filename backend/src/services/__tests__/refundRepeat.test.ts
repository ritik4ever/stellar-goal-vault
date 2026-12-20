/**
 * Repeated refunds for a failed campaign (#1463, #1465).
 *
 * A contributor with several pledges is refunded once, in full. A repeat
 * request, such as one made after a lost response, is refused without moving
 * the campaign total again, and other contributors are unaffected.
 */

import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join('/tmp', `stellar-goal-vault-refund-repeat-${process.pid}-${Date.now()}.db`);

process.env.DB_PATH = TEST_DB_PATH;
process.env.CONTRACT_ID = '';

type CampaignStoreModule = typeof import('../campaignStore');
type DbModule = typeof import('../db');

let createCampaign: CampaignStoreModule['createCampaign'];
let initCampaignStore: CampaignStoreModule['initCampaignStore'];
let getCampaign: CampaignStoreModule['getCampaign'];
let getPledges: CampaignStoreModule['getPledges'];
let refundContributor: CampaignStoreModule['refundContributor'];
let getDb: DbModule['getDb'];

const CREATOR = `G${'A'.repeat(55)}`;
const CONTRIBUTOR_A = `G${'B'.repeat(55)}`;
const CONTRIBUTOR_B = `G${'C'.repeat(55)}`;
const past = (offset = 100) => Math.floor(Date.now() / 1000) - offset;

beforeAll(async () => {
  fs.rmSync(TEST_DB_PATH, { force: true });
  ({ createCampaign, initCampaignStore, getCampaign, getPledges, refundContributor } = await import('../campaignStore'));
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

/** A campaign past its deadline and short of its target, with three pledges from two addresses. */
function failedCampaign() {
  const campaign = createCampaign({
    creator: CREATOR,
    title: 'Repeated refund fixture',
    description: 'Failed campaign used to test repeated refund requests.',
    assetCode: 'USDC',
    targetAmount: 1000,
    deadline: past(),
  });
  const db = getDb();
  const insert = db.prepare(
    `INSERT INTO pledges (campaign_id, contributor, amount, asset_code, created_at) VALUES (?, ?, ?, ?, ?)`,
  );
  insert.run(campaign.id, CONTRIBUTOR_A, 30, 'USDC', past(300));
  insert.run(campaign.id, CONTRIBUTOR_A, 20, 'USDC', past(250));
  insert.run(campaign.id, CONTRIBUTOR_B, 40, 'USDC', past(200));
  db.prepare(`UPDATE campaigns SET pledged_amount = 90 WHERE id = ?`).run(campaign.id);
  return campaign;
}

describe('refundContributor — repeated requests', () => {
  it('refunds every pledge from one address in a single call', () => {
    const campaign = failedCampaign();

    const result = refundContributor(campaign.id, CONTRIBUTOR_A);

    expect(result.refundedAmount).toBe(50);
    expect(result.campaign.pledgedAmount).toBe(40);
    const refunded = getPledges(campaign.id).filter((p) => p.contributor === CONTRIBUTOR_A);
    expect(refunded).toHaveLength(2);
    expect(refunded.every((p) => p.refundedAt !== undefined)).toBe(true);
  });

  it('refuses a repeat request and leaves the totals alone', () => {
    const campaign = failedCampaign();
    refundContributor(campaign.id, CONTRIBUTOR_A);

    expect(() => refundContributor(campaign.id, CONTRIBUTOR_A)).toThrow(/No refundable pledges/);

    expect(getCampaign(campaign.id)?.pledgedAmount).toBe(40);
  });

  it("does not touch another contributor's pledges", () => {
    const campaign = failedCampaign();
    refundContributor(campaign.id, CONTRIBUTOR_A);

    const other = getPledges(campaign.id).find((p) => p.contributor === CONTRIBUTOR_B);
    expect(other?.refundedAt).toBeUndefined();
    expect(refundContributor(campaign.id, CONTRIBUTOR_B).refundedAmount).toBe(40);
    expect(getCampaign(campaign.id)?.pledgedAmount).toBe(0);
  });
});
