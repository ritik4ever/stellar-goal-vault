import fs from 'fs';
import path from 'path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const TEST_DB_PATH = path.join('/tmp', `stellar-goal-vault-seed-regression-${process.pid}.db`);
process.env.DB_PATH = TEST_DB_PATH;

type DbModule = typeof import('./db');
type SeedModule = typeof import('./seedDeterministic');

let getDb: DbModule['getDb'];
let resetDbForTests: DbModule['resetDbForTests'];
let initDb: DbModule['initDb'];
let seedDeterministicState: SeedModule['seedDeterministicState'];
let parseCountArg: SeedModule['parseCountArg'];
let validateSeedConfig: SeedModule['validateSeedConfig'];
let SeedConfigError: SeedModule['SeedConfigError'];
let MAX_SEED_COUNT: SeedModule['MAX_SEED_COUNT'];

beforeAll(async () => {
  ({ getDb, resetDbForTests, initDb } = await import('./db'));
  ({ seedDeterministicState, parseCountArg, validateSeedConfig, SeedConfigError, MAX_SEED_COUNT } =
    await import('./seedDeterministic'));
  resetDbForTests();
  fs.rmSync(TEST_DB_PATH, { force: true });
  fs.rmSync(`${TEST_DB_PATH}-wal`, { force: true });
  fs.rmSync(`${TEST_DB_PATH}-shm`, { force: true });
});

beforeEach(() => {
  seedDeterministicState();
});

afterEach(() => {
  // Keep the module singleton pointed at the same isolated file between cases.
});

type CampaignStatusRow = {
  id: string;
  target_amount: number;
  pledged_amount: number;
  claimed_at: number | null;
};

function deriveScenario(row: CampaignStatusRow): 'open' | 'funded' | 'claimed' {
  if (row.claimed_at != null) {
    return 'claimed';
  }
  if (row.pledged_amount >= row.target_amount) {
    return 'funded';
  }
  return 'open';
}

function readCampaignScenarios(): Array<
  CampaignStatusRow & { scenario: ReturnType<typeof deriveScenario> }
> {
  const rows = getDb()
    .prepare(
      `SELECT id, target_amount, pledged_amount, claimed_at
       FROM campaigns ORDER BY CAST(id AS INTEGER) ASC`,
    )
    .all() as CampaignStatusRow[];
  return rows.map((row) => ({ ...row, scenario: deriveScenario(row) }));
}

describe('deterministic seed state', () => {
  it('produces stable campaign and pledge rows across repeated runs', () => {
    const db = getDb();
    const firstCampaigns = db
      .prepare(
        `SELECT id, creator, target_amount, pledged_amount, deadline, created_at, claimed_at
         FROM campaigns ORDER BY id ASC`,
      )
      .all();
    const firstPledges = db
      .prepare(`SELECT campaign_id, contributor, amount, created_at FROM pledges ORDER BY id ASC`)
      .all();

    seedDeterministicState();
    const secondCampaigns = db
      .prepare(
        `SELECT id, creator, target_amount, pledged_amount, deadline, created_at, claimed_at
         FROM campaigns ORDER BY id ASC`,
      )
      .all();
    const secondPledges = db
      .prepare(`SELECT campaign_id, contributor, amount, created_at FROM pledges ORDER BY id ASC`)
      .all();

    expect(secondCampaigns).toEqual(firstCampaigns);
    expect(secondPledges).toEqual(firstPledges);
  });

  it('seeds deterministic open, funded, and claimed scenarios from a clean environment', () => {
    resetDbForTests();
    fs.rmSync(TEST_DB_PATH, { force: true });
    fs.rmSync(`${TEST_DB_PATH}-wal`, { force: true });
    fs.rmSync(`${TEST_DB_PATH}-shm`, { force: true });

    const ids = seedDeterministicState(3);
    expect(ids).toEqual(['1', '2', '3']);

    const scenarios = readCampaignScenarios();
    expect(scenarios.map((row) => row.scenario)).toEqual(['open', 'funded', 'claimed']);
    expect(scenarios[0]).toMatchObject({
      id: '1',
      target_amount: 500,
      pledged_amount: 100,
      claimed_at: null,
    });
    expect(scenarios[1]).toMatchObject({
      id: '2',
      target_amount: 250,
      pledged_amount: 250,
      claimed_at: null,
    });
    expect(scenarios[2].id).toBe('3');
    expect(scenarios[2].claimed_at).toBeTypeOf('number');
  });

  it('keeps open/funded/claimed cycling when count exceeds the three fixed fixtures', () => {
    const ids = seedDeterministicState(9);
    expect(ids).toHaveLength(9);

    const scenarios = readCampaignScenarios().map((row) => row.scenario);
    expect(scenarios.slice(0, 3)).toEqual(['open', 'funded', 'claimed']);
    // Extras continue the same cycle: open, funded, claimed, …
    expect(scenarios.slice(3)).toEqual(['open', 'funded', 'claimed', 'open', 'funded', 'claimed']);
  });

  it('leaves identical open/funded/claimed rows after seeding the same database twice', () => {
    seedDeterministicState(6);
    const first = readCampaignScenarios();

    seedDeterministicState(6);
    const second = readCampaignScenarios();

    expect(second).toEqual(first);
    expect(first.map((row) => row.scenario)).toEqual([
      'open',
      'funded',
      'claimed',
      'open',
      'funded',
      'claimed',
    ]);
  });
});

describe('seed rerun safety', () => {
  it('returns the same ids and rows on a repeated run with the same count without throwing', () => {
    const firstIds = seedDeterministicState(6);
    const firstRows = readCampaignScenarios();

    let secondIds: string[] = [];
    expect(() => {
      secondIds = seedDeterministicState(6);
    }).not.toThrow();
    const secondRows = readCampaignScenarios();

    expect(secondIds).toEqual(firstIds);
    expect(secondRows).toEqual(firstRows);
    expect(secondRows.map((row) => row.scenario)).toEqual([
      'open',
      'funded',
      'claimed',
      'open',
      'funded',
      'claimed',
    ]);
  });

  it('reports already-seeded on the second run instead of re-wiping', () => {
    const first = seedDeterministicState(3);
    expect(first).toEqual(['1', '2', '3']);

    const db = getDb();
    // A row that a re-wipe would delete; it must survive the guarded rerun.
    db.prepare(
      `INSERT INTO notifications (campaign_id, type, title, body, target_wallet, actor_wallet, is_read, created_at)
       VALUES (?, 'new_pledge', 't', 'b', ?, NULL, 0, ?)`,
    ).run('1', `G${'S'.repeat(55)}`, 1_750_000_000);

    const second = seedDeterministicState(3);
    expect(second).toEqual(first);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM notifications`).get() as { n: number }).n).toBe(
      1,
    );
  });

  it('performs a clean deterministic reset when the count changes', () => {
    seedDeterministicState(3);
    const db = getDb();
    db.prepare(
      `INSERT INTO notifications (campaign_id, type, title, body, target_wallet, actor_wallet, is_read, created_at)
       VALUES (?, 'new_pledge', 't', 'b', ?, NULL, 0, ?)`,
    ).run('1', `G${'T'.repeat(55)}`, 1_750_000_000);

    const ids = seedDeterministicState(6);
    expect(ids).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(readCampaignScenarios().map((row) => row.scenario)).toEqual([
      'open',
      'funded',
      'claimed',
      'open',
      'funded',
      'claimed',
    ]);
    // The reset wiped dependent rows rather than leaving stale data behind.
    expect((db.prepare(`SELECT COUNT(*) AS n FROM notifications`).get() as { n: number }).n).toBe(
      0,
    );
  });

  it('bypasses the guard and re-seeds when force is set', () => {
    seedDeterministicState(3);
    const db = getDb();
    db.prepare(
      `INSERT INTO notifications (campaign_id, type, title, body, target_wallet, actor_wallet, is_read, created_at)
       VALUES (?, 'new_pledge', 't', 'b', ?, NULL, 0, ?)`,
    ).run('1', `G${'F'.repeat(55)}`, 1_750_000_000);

    const ids = seedDeterministicState(3, { force: true });
    expect(ids).toEqual(['1', '2', '3']);
    expect(readCampaignScenarios().map((row) => row.scenario)).toEqual([
      'open',
      'funded',
      'claimed',
    ]);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM notifications`).get() as { n: number }).n).toBe(
      0,
    );
  });

  it('records a seed marker after seeding and leaves none on a fresh database', () => {
    resetDbForTests();
    fs.rmSync(TEST_DB_PATH, { force: true });
    fs.rmSync(`${TEST_DB_PATH}-wal`, { force: true });
    fs.rmSync(`${TEST_DB_PATH}-shm`, { force: true });

    initDb();
    const db = getDb();
    expect(db.prepare(`SELECT COUNT(*) AS n FROM seed_markers`).get() as { n: number }).toEqual({
      n: 0,
    });

    seedDeterministicState(3);
    const marker = db.prepare(`SELECT count FROM seed_markers LIMIT 1`).get() as
      { count: number } | undefined;
    expect(marker).toBeDefined();
    expect(marker?.count).toBe(3);
  });
});

describe('seed workflow database regression', () => {
  it('returns campaign ids in insertion order', () => {
    const ids = seedDeterministicState(5);
    expect(ids).toEqual(['1', '2', '3', '4', '5']);

    const db = getDb();
    const rows = db
      .prepare(`SELECT id FROM campaigns ORDER BY CAST(id AS INTEGER) ASC`)
      .all() as Array<{
      id: string;
    }>;
    expect(rows.map((r) => r.id)).toEqual(ids);
  });

  it('enforces pledge foreign-key constraint (failure mode missed by happy-path API tests)', () => {
    const db = getDb();
    expect(() =>
      db
        .prepare(
          `INSERT INTO pledges (campaign_id, contributor, amount, asset_code, created_at, refunded_at, transaction_hash)
           VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
        )
        .run('missing-campaign', `G${'Z'.repeat(55)}`, 10, 'USDC', 1_750_000_000),
    ).toThrow(/FOREIGN KEY/i);
  });

  it('rejects duplicate campaign primary keys after seed', () => {
    const db = getDb();
    expect(() =>
      db
        .prepare(
          `INSERT INTO campaigns (
            id, creator, title, description, accepted_tokens_json, target_amount, pledged_amount, deadline, created_at, claimed_at, metadata_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          '1',
          `G${'A'.repeat(55)}`,
          'dup',
          'dup',
          '["USDC"]',
          1,
          0,
          1_750_000_000,
          1_750_000_000,
          null,
        ),
    ).toThrow(/UNIQUE|constraint/i);
  });

  it('rolls back partial seed writes when the transaction body throws', () => {
    const db = getDb();
    const beforeCampaigns = (
      db.prepare(`SELECT COUNT(*) AS n FROM campaigns`).get() as { n: number }
    ).n;
    const beforePledges = (db.prepare(`SELECT COUNT(*) AS n FROM pledges`).get() as { n: number })
      .n;

    expect(() =>
      db.transaction(() => {
        db.prepare(`DELETE FROM campaign_events`).run();
        db.prepare(`DELETE FROM pledges`).run();
        db.prepare(`DELETE FROM campaigns`).run();
        db.prepare(
          `INSERT INTO campaigns (
            id, creator, title, description, accepted_tokens_json, target_amount, pledged_amount, deadline, created_at, claimed_at, metadata_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        ).run(
          'rollback-temp',
          `G${'R'.repeat(55)}`,
          'temp',
          'temp',
          '["USDC"]',
          10,
          0,
          1_750_000_000,
          1_750_000_000,
          null,
        );
        throw new Error('forced seed abort');
      })(),
    ).toThrow(/forced seed abort/);

    const afterCampaigns = (
      db.prepare(`SELECT COUNT(*) AS n FROM campaigns`).get() as { n: number }
    ).n;
    const afterPledges = (db.prepare(`SELECT COUNT(*) AS n FROM pledges`).get() as { n: number }).n;
    expect(afterCampaigns).toBe(beforeCampaigns);
    expect(afterPledges).toBe(beforePledges);
    expect(
      db.prepare(`SELECT id FROM campaigns WHERE id = ?`).get('rollback-temp'),
    ).toBeUndefined();
  });

  it('clears dependent rows and FTS so reseed is not blocked by FK children', () => {
    const db = getDb();
    db.prepare(
      `INSERT INTO notifications (campaign_id, type, title, body, target_wallet, actor_wallet, is_read, created_at)
       VALUES (?, 'new_pledge', 't', 'b', ?, NULL, 0, ?)`,
    ).run('1', `G${'N'.repeat(55)}`, 1_750_000_000);
    db.prepare(
      `INSERT INTO campaign_comments (campaign_id, author, content, created_at, deleted_at)
       VALUES (?, ?, ?, ?, NULL)`,
    ).run('1', `G${'M'.repeat(55)}`, 'stale comment', 1_750_000_000);
    db.prepare(
      `INSERT INTO campaign_events (campaign_id, event_type, timestamp, actor, amount, metadata, blockchain_metadata)
       VALUES (?, 'pledge', ?, NULL, 1, NULL, NULL)`,
    ).run('1', 1_750_000_000);

    // Without child cleanup this reseed would fail under foreign_keys=ON.
    const ids = seedDeterministicState(3, { force: true });
    expect(ids).toEqual(['1', '2', '3']);

    expect((db.prepare(`SELECT COUNT(*) AS n FROM notifications`).get() as { n: number }).n).toBe(
      0,
    );
    expect(
      (db.prepare(`SELECT COUNT(*) AS n FROM campaign_comments`).get() as { n: number }).n,
    ).toBe(0);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM campaign_events`).get() as { n: number }).n).toBe(
      0,
    );
    expect((db.prepare(`SELECT COUNT(*) AS n FROM campaigns_fts`).get() as { n: number }).n).toBe(
      3,
    );

    const fts = db.prepare(`SELECT id, title FROM campaigns_fts WHERE id = '1'`).get() as {
      id: string;
      title: string;
    };
    expect(fts.title).toBe('Open deterministic campaign');
  });

  it('keeps pledged_amount accounting aligned with non-refunded pledges after seed', () => {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT c.id, c.pledged_amount AS pledged,
                COALESCE((SELECT SUM(p.amount) FROM pledges p
                          WHERE p.campaign_id = c.id AND p.refunded_at IS NULL), 0) AS sum_pledges
         FROM campaigns c
         ORDER BY CAST(c.id AS INTEGER) ASC`,
      )
      .all() as Array<{ id: string; pledged: number; sum_pledges: number }>;

    for (const row of rows) {
      expect(row.pledged).toBe(row.sum_pledges);
    }
  });

  it('handles edge-case counts and parseCountArg validation', () => {
    expect(seedDeterministicState(1)).toEqual(['1']);
    expect((getDb().prepare(`SELECT COUNT(*) AS n FROM campaigns`).get() as { n: number }).n).toBe(
      1,
    );
    expect((getDb().prepare(`SELECT COUNT(*) AS n FROM pledges`).get() as { n: number }).n).toBe(1);

    expect(seedDeterministicState(7)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
    expect(() => seedDeterministicState(0)).toThrow(/positive integer/i);

    expect(parseCountArg([])).toBe(3);
    expect(parseCountArg(['--count', '4'])).toBe(4);
    expect(parseCountArg(['--count=12'])).toBe(12);
    expect(() => parseCountArg(['--count', '0'])).toThrow(/Invalid --count/);
    expect(() => parseCountArg(['--count', 'nope'])).toThrow(/Invalid --count/);
  });

  it('leaves no orphan pledges after seeding extras', () => {
    seedDeterministicState(9);
    const orphans = getDb()
      .prepare(
        `SELECT p.campaign_id FROM pledges p
         LEFT JOIN campaigns c ON c.id = p.campaign_id
         WHERE c.id IS NULL`,
      )
      .all();
    expect(orphans).toEqual([]);
  });
});

describe('seed workflow query indexes', () => {
  it('installs indexes used by wipe FK checks and accounting queries', () => {
    const db = getDb();
    const names = (
      db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'index'
             AND name IN (
               'idx_notifications_campaign_id',
               'idx_pledges_campaign_refunded',
               'idx_pledges_campaign_created_id',
               'idx_campaigns_created_at'
             )
           ORDER BY name`,
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);

    expect(names).toEqual([
      'idx_campaigns_created_at',
      'idx_notifications_campaign_id',
      'idx_pledges_campaign_created_id',
      'idx_pledges_campaign_refunded',
    ]);
  });

  it('uses idx_pledges_campaign_refunded for active pledge accounting plans', () => {
    const db = getDb();
    const plan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT COALESCE(SUM(amount), 0) AS total
           FROM pledges
           WHERE campaign_id = ? AND refunded_at IS NULL`,
        )
        .all('1') as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join(' | ');

    expect(plan).toMatch(/idx_pledges_campaign_refunded|idx_pledges_campaign_id/i);
  });

  it('uses idx_notifications_campaign_id for campaign-scoped notification lookups', () => {
    const db = getDb();
    const plan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id FROM notifications WHERE campaign_id = ?`,
        )
        .all('1') as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join(' | ');

    expect(plan).toMatch(/idx_notifications_campaign_id/i);
  });

  it('keeps write behavior correct after indexed reseed', () => {
    const ids = seedDeterministicState(4);
    expect(ids).toEqual(['1', '2', '3', '4']);

    const db = getDb();
    const accounting = db
      .prepare(
        `SELECT c.id,
                c.pledged_amount AS pledged,
                COALESCE((
                  SELECT SUM(p.amount) FROM pledges p
                  WHERE p.campaign_id = c.id AND p.refunded_at IS NULL
                ), 0) AS sum_pledges
         FROM campaigns c
         ORDER BY CAST(c.id AS INTEGER) ASC`,
      )
      .all() as Array<{ id: string; pledged: number; sum_pledges: number }>;

    for (const row of accounting) {
      expect(row.pledged).toBe(row.sum_pledges);
    }
  });
});

describe('seed configuration validation', () => {
  it('blocks development seed in production environment before modifying database', () => {
    expect(() =>
      validateSeedConfig({
        count: 3,
        env: { NODE_ENV: 'production' },
      }),
    ).toThrow(SeedConfigError);
    expect(() =>
      validateSeedConfig({
        count: 3,
        env: { NODE_ENV: 'production' },
      }),
    ).toThrow(/blocked in production/i);
  });

  it('blocks development seed on mainnet network or with mainnet passphrase/RPC', () => {
    expect(() =>
      validateSeedConfig({
        count: 3,
        env: { NETWORK: 'mainnet' },
      }),
    ).toThrow(/blocked on mainnet/i);

    expect(() =>
      validateSeedConfig({
        count: 3,
        env: { NETWORK: 'public' },
      }),
    ).toThrow(/blocked on mainnet/i);

    expect(() =>
      validateSeedConfig({
        count: 3,
        env: { SOROBAN_NETWORK_PASSPHRASE: 'Public Global Stellar Network ; September 2015' },
      }),
    ).toThrow(/blocked when mainnet network passphrase is configured/i);

    expect(() =>
      validateSeedConfig({
        count: 3,
        env: { SOROBAN_RPC_URL: 'https://soroban-rpc.mainnet.stellar.org:443' },
      }),
    ).toThrow(/blocked when mainnet RPC endpoint is configured/i);
  });

  it('rejects invalid seed counts (<= 0, non-integer, NaN, or exceeding MAX_SEED_COUNT)', () => {
    expect(() => validateSeedConfig({ count: 0 })).toThrow(/Must be a positive integer/);
    expect(() => validateSeedConfig({ count: -1 })).toThrow(/Must be a positive integer/);
    expect(() => validateSeedConfig({ count: 2.5 })).toThrow(/Must be a positive integer/);
    expect(() => validateSeedConfig({ count: MAX_SEED_COUNT + 1 })).toThrow(
      /exceeds maximum allowed limit/,
    );
  });

  it('rejects database paths that point to an existing directory', () => {
    expect(() =>
      validateSeedConfig({
        count: 3,
        dbPath: __dirname,
      }),
    ).toThrow(/is a directory/i);
  });

  it('parses count from CLI arguments or environment variable SEED_COUNT', () => {
    expect(parseCountArg([], {})).toBe(3);
    expect(parseCountArg([], { SEED_COUNT: '5' })).toBe(5);
    expect(parseCountArg([], { CAMPAIGN_SEED_COUNT: '8' })).toBe(8);
    // CLI arg takes precedence over environment variable
    expect(parseCountArg(['--count', '12'], { SEED_COUNT: '5' })).toBe(12);
    expect(parseCountArg(['--count=25'], { SEED_COUNT: '5' })).toBe(25);
  });

  it('rejects invalid count in environment variable SEED_COUNT', () => {
    expect(() => parseCountArg([], { SEED_COUNT: 'invalid' })).toThrow(/Invalid --count value/);
    expect(() => parseCountArg([], { SEED_COUNT: '0' })).toThrow(/Invalid --count value/);
    expect(() => parseCountArg([], { SEED_COUNT: '-5' })).toThrow(/Invalid --count value/);
  });

  it('correctly creates extra fixtures above the 3 fixed base campaigns with valid fields', () => {
    const result = seedDeterministicState(7);
    expect(result.length).toBe(7);
    expect(result.campaignIds).toEqual(['1', '2', '3', '4', '5', '6', '7']);
    expect(result.status).toBe('seeded');

    const db = getDb();
    const campaigns = db
      .prepare(
        'SELECT id, creator, target_amount, pledged_amount, deadline FROM campaigns ORDER BY CAST(id AS INTEGER) ASC',
      )
      .all() as Array<{
      id: string;
      creator: string;
      target_amount: number;
      pledged_amount: number;
      deadline: number;
    }>;

    expect(campaigns.length).toBe(7);
    for (const c of campaigns) {
      expect(c.creator).toMatch(/^G[A-Z2-7]{55}$/);
      expect(c.target_amount).toBeGreaterThan(0);
      expect(c.pledged_amount).toBeGreaterThanOrEqual(0);
      expect(c.deadline).toBeGreaterThan(0);
    }
  });

  it('pins exact numeric field values for extra campaigns 4–6 (the first full extra cycle)', () => {
    // FIXED_NOW = 1_750_000_000 (defined in seedDeterministic.ts)
    // Extra campaigns start at index i=0 (id=4).
    // Status cycle: open (i=0), funded (i=1), claimed (i=2).
    // Asset cycle:  USDC (i=0), XLM (i=1), USDC (i=2).
    // targetAmount  = 200 + i * 50
    // open:   pledgedAmount = floor(targetAmount * 0.4), deadline = FIXED_NOW + 86_400 + i*1_000
    // funded: pledgedAmount = targetAmount,              deadline = FIXED_NOW + 43_200 + i*1_000
    // claimed:pledgedAmount = targetAmount,              deadline = FIXED_NOW - 600    - i*1_000,
    //                                                    claimedAt = FIXED_NOW - 100   - i*1_000
    const FIXED_NOW = 1_750_000_000;
    const result = seedDeterministicState(6);
    expect(result.campaignIds).toEqual(['1', '2', '3', '4', '5', '6']);

    type ExtraRow = {
      id: string;
      asset_code_json: string;
      target_amount: number;
      pledged_amount: number;
      deadline: number;
      claimed_at: number | null;
    };

    const extras = getDb()
      .prepare(
        `SELECT id, accepted_tokens_json AS asset_code_json,
                target_amount, pledged_amount, deadline, claimed_at
         FROM campaigns WHERE CAST(id AS INTEGER) >= 4
         ORDER BY CAST(id AS INTEGER) ASC`,
      )
      .all() as ExtraRow[];

    expect(extras).toHaveLength(3);

    // id=4: open, USDC, i=0
    expect(extras[0]).toMatchObject({
      id: '4',
      target_amount: 200,
      pledged_amount: 80,         // floor(200 * 0.4)
      deadline: FIXED_NOW + 86_400, // + 0*1_000
      claimed_at: null,
    });
    expect(JSON.parse(extras[0].asset_code_json)).toEqual(['USDC']);

    // id=5: funded, XLM, i=1
    expect(extras[1]).toMatchObject({
      id: '5',
      target_amount: 250,
      pledged_amount: 250,          // fully funded
      deadline: FIXED_NOW + 43_200 + 1_000,
      claimed_at: null,
    });
    expect(JSON.parse(extras[1].asset_code_json)).toEqual(['XLM']);

    // id=6: claimed, USDC, i=2
    expect(extras[2]).toMatchObject({
      id: '6',
      target_amount: 300,
      pledged_amount: 300,          // fully funded before claim
      deadline: FIXED_NOW - 600 - 2_000,
      claimed_at: FIXED_NOW - 100 - 2_000,
    });
    expect(JSON.parse(extras[2].asset_code_json)).toEqual(['USDC']);
  });

  it('pins exact pledge amounts for the first extra cycle (ids 4–6)', () => {
    seedDeterministicState(6);
    const db = getDb();

    type PledgeRow = { campaign_id: string; amount: number; asset_code: string };
    const pledges = db
      .prepare(
        `SELECT campaign_id, amount, asset_code
         FROM pledges WHERE CAST(campaign_id AS INTEGER) >= 4
         ORDER BY CAST(campaign_id AS INTEGER) ASC`,
      )
      .all() as PledgeRow[];

    expect(pledges).toHaveLength(3);
    // Each extra campaign has exactly one pledge whose amount equals the
    // campaign's pledged_amount (and asset_code matches accepted_tokens_json).
    expect(pledges[0]).toMatchObject({ campaign_id: '4', amount: 80,  asset_code: 'USDC' });
    expect(pledges[1]).toMatchObject({ campaign_id: '5', amount: 250, asset_code: 'XLM'  });
    expect(pledges[2]).toMatchObject({ campaign_id: '6', amount: 300, asset_code: 'USDC' });
  });
});
