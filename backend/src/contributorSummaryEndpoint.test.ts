import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Express } from 'express';

/**
 * Edge and failure states of `GET /api/campaigns/:id/contributors`.
 * Runs against an isolated SQLite file; every test seeds its own campaign.
 */

const TEST_DB_PATH = path.join('/tmp', `stellar-goal-vault-contributors-${process.pid}-${Date.now()}.db`);

process.env.DB_PATH = TEST_DB_PATH;
process.env.CONTRACT_ID = '';
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT_WRITE_LIMIT = '1000';

let app: Express;
let createCampaign: (typeof import('./services/campaignStore'))['createCampaign'];
let addPledge: (typeof import('./services/campaignStore'))['addPledge'];
let initCampaignStore: (typeof import('./services/campaignStore'))['initCampaignStore'];
let getDb: (typeof import('./services/db'))['getDb'];

const CREATOR = `G${'A'.repeat(55)}`;
const CONTRIBUTOR_A = `G${'B'.repeat(55)}`;
const CONTRIBUTOR_B = `G${'C'.repeat(55)}`;

function seedCampaign() {
  return createCampaign({
    creator: CREATOR,
    title: 'Contributor summary fixture',
    description: 'Campaign used to verify the contributor summary endpoint.',
    assetCode: 'USDC',
    targetAmount: 1_000,
    deadline: Math.floor(Date.now() / 1000) + 3_600,
  });
}

beforeAll(async () => {
  fs.rmSync(TEST_DB_PATH, { force: true });
  ({ createCampaign, addPledge, initCampaignStore } = await import('./services/campaignStore'));
  ({ getDb } = await import('./services/db'));
  ({ app } = await import('./index'));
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

describe('GET /api/campaigns/:id/contributors', () => {
  it('returns an empty list for a campaign with no pledges', async () => {
    const campaign = seedCampaign();
    const response = await request(app).get(`/api/campaigns/${campaign.id}/contributors`);

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual([]);
  });

  it('adds up pledges per contributor, largest first', async () => {
    const campaign = seedCampaign();
    addPledge(campaign.id, { contributor: CONTRIBUTOR_A, amount: 10 });
    addPledge(campaign.id, { contributor: CONTRIBUTOR_B, amount: 50 });
    addPledge(campaign.id, { contributor: CONTRIBUTOR_A, amount: 15 });

    const response = await request(app).get(`/api/campaigns/${campaign.id}/contributors`);

    expect(response.status).toBe(200);
    expect(response.body.data.map((row: { contributor: string }) => row.contributor)).toEqual([
      CONTRIBUTOR_B,
      CONTRIBUTOR_A,
    ]);
  });

  it('answers an unknown campaign with 404', async () => {
    const response = await request(app).get('/api/campaigns/does-not-exist/contributors');

    expect(response.status).toBe(404);
  });

  it('rejects a malformed campaign id without a 500', async () => {
    const response = await request(app).get('/api/campaigns/%20/contributors');

    expect(response.status).toBeLessThan(500);
    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});
