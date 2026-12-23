import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDb, initDb, resetDbForTests } from '../db';
import {
  withBoundedRetry,
  isTransientSqliteError,
} from '../boundedRetry';
import {
  addPledge,
  createCampaign,
  getCampaignWithProgress,
  initCampaignStore,
  reconcileCampaignPledgeTotals,
} from '../campaignStore';

process.env.DB_PATH = ':memory:';

const CREATOR = `G${'A'.repeat(55)}`;
const CONTRIBUTOR = `G${'B'.repeat(55)}`;

function busyError(): Error & { code: string } {
  return Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
}

describe('withBoundedRetry', () => {
  it('retries a transient SQLITE_BUSY error and then succeeds', () => {
    let calls = 0;
    const result = withBoundedRetry(
      () => {
        calls += 1;
        if (calls < 3) throw busyError();
        return 'ok';
      },
      { baseDelayMs: 0 },
    );

    expect(result).toBe('ok');
    expect(calls).toBe(3);
  });

  it('stops immediately on a non-transient error', () => {
    let calls = 0;
    expect(() =>
      withBoundedRetry(
        () => {
          calls += 1;
          throw Object.assign(new Error('no such table: pledges'), { code: 'SQLITE_ERROR' });
        },
        { baseDelayMs: 0 },
      ),
    ).toThrow('no such table: pledges');
    expect(calls).toBe(1);
  });

  it('gives up after the bounded number of attempts', () => {
    let calls = 0;
    expect(() =>
      withBoundedRetry(
        () => {
          calls += 1;
          throw busyError();
        },
        { maxAttempts: 3, baseDelayMs: 0 },
      ),
    ).toThrow('database is locked');
    expect(calls).toBe(3);
  });

  it('classifies only lock/busy sqlite errors as transient', () => {
    expect(isTransientSqliteError(busyError())).toBe(true);
    expect(isTransientSqliteError(Object.assign(new Error('x'), { code: 'SQLITE_LOCKED' }))).toBe(
      true,
    );
    expect(isTransientSqliteError(Object.assign(new Error('x'), { code: 'SQLITE_ERROR' }))).toBe(
      false,
    );
    expect(isTransientSqliteError(new Error('plain'))).toBe(false);
    expect(isTransientSqliteError(null)).toBe(false);
  });
});

describe('campaign detail consistency and recovery', () => {
  beforeEach(() => {
    resetDbForTests();
    initDb();
    initCampaignStore();
  });

  afterEach(() => {
    resetDbForTests();
  });

  function seed() {
    const campaign = createCampaign({
      creator: CREATOR,
      title: 'Detail consistency campaign',
      description: 'Campaign used to verify detail read consistency.',
      assetCode: 'USDC',
      targetAmount: 1_000,
      deadline: Math.floor(Date.now() / 1000) + 86_400,
    });
    addPledge(campaign.id, { contributor: CONTRIBUTOR, amount: 100 });
    return campaign;
  }

  it('reports no drift when the stored total matches the pledges table', () => {
    const campaign = seed();

    const result = reconcileCampaignPledgeTotals(campaign.id);

    expect(result).toEqual({
      campaignId: campaign.id,
      storedPledgedAmount: 100,
      recomputedPledgedAmount: 100,
      driftCorrected: false,
    });
    expect(reconcileCampaignPledgeTotals('999999')).toBeUndefined();
  });

  it('repairs a drifted pledged total so detail status and totals agree', () => {
    const campaign = seed();
    const db = getDb();

    // Simulate drift left behind by a partial failure: the stored total claims
    // the campaign is fully funded while the pledges table says otherwise.
    db.prepare(`UPDATE campaigns SET pledged_amount = ? WHERE id = ?`).run(
      campaign.targetAmount,
      campaign.id,
    );

    const detail = getCampaignWithProgress(campaign.id);

    expect(detail).toBeDefined();
    expect(detail!.pledgedAmount).toBe(100);
    expect(detail!.progress.status).toBe('open');
    expect(detail!.progress.pledgeCount).toBe(1);

    const stored = db
      .prepare(`SELECT pledged_amount FROM campaigns WHERE id = ?`)
      .get(campaign.id) as { pledged_amount: number };
    expect(stored.pledged_amount).toBe(100);
  });

  it('keeps contributor-facing totals consistent with the repaired campaign total', () => {
    const campaign = seed();
    const db = getDb();

    db.prepare(`UPDATE campaigns SET pledged_amount = 0 WHERE id = ?`).run(campaign.id);

    const detail = getCampaignWithProgress(campaign.id);

    // pledgedAmount now reflects the pledge rows again, so progress and the
    // contributor summary (derived from the same pledges table) agree.
    expect(detail!.pledgedAmount).toBe(100);
    expect(detail!.progress.percentFunded).toBe(10);
  });

  it('reconciles the stored total and remaining allowance during pledge creation', () => {
    const campaign = seed();
    const db = getDb();

    // Inject drift left by an earlier partial failure: the stored total
    // claims 500 while the pledges table only sums to 100.
    db.prepare(`UPDATE campaigns SET pledged_amount = ? WHERE id = ?`).run(
      500,
      campaign.id,
    );

    const updated = addPledge(campaign.id, {
      contributor: `G${'C'.repeat(55)}`,
      amount: 50,
    });

    // The pledge commits atomically (500 + 50 inside the transaction), then
    // the post-commit reconciliation repairs the total to the pledges-table
    // sum (100 + 50), so the response, stored state, and remaining
    // allowance all agree.
    expect(updated.pledgedAmount).toBe(150);
    const stored = db
      .prepare(`SELECT pledged_amount FROM campaigns WHERE id = ?`)
      .get(campaign.id) as { pledged_amount: number };
    expect(stored.pledged_amount).toBe(150);
  });
});
