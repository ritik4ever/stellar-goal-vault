/**
 * Schema upgrade observability tests (SGV-2026-179, project area indexer-db).
 *
 * A schema upgrade is part of the campaign, pledge, and settlement flow, so it
 * must emit the same operator contract as campaign writes (SGV-2026-169):
 * distinguishable pending / committed / rejected outcomes, a redacted campaign
 * or cursor reference instead of raw ids, and an explicit log for an upgrade
 * interrupted before the schema version advanced. All databases are in-memory;
 * no live funds or network are involved.
 */

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger')>();
  return {
    ...actual,
    logInfo: mocks.info,
    logError: mocks.error,
    logLine: mocks.warn,
  };
});

import { getSchemaVersion, migrate, type SQLiteDatabase } from './index';

function openDb(): SQLiteDatabase {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  return db;
}

function infoEvents(event: string): Array<Record<string, unknown>> {
  return mocks.info.mock.calls
    .filter(([name]) => name === event)
    .map(([, meta]) => meta as Record<string, unknown>);
}

function errorEvents(): Array<Record<string, unknown>> {
  return mocks.error.mock.calls.map(([, meta]) => meta as Record<string, unknown>);
}

function warnEvents(event: string): Array<Record<string, unknown>> {
  return mocks.warn.mock.calls
    .filter(([, eventName]) => eventName === event)
    .map(([, , meta]) => meta as Record<string, unknown>);
}

const LEGACY_CAMPAIGNS = `
  CREATE TABLE campaigns (
    id TEXT PRIMARY KEY,
    creator TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    target_amount REAL NOT NULL,
    pledged_amount REAL NOT NULL DEFAULT 0,
    deadline INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    claimed_at INTEGER,
    deleted_at INTEGER
  );
`;

describe('schema upgrade observability (SGV-2026-179)', () => {
  let db: SQLiteDatabase;

  beforeEach(() => {
    db = openDb();
    mocks.info.mockClear();
    mocks.error.mockClear();
    mocks.warn.mockClear();
  });

  afterEach(() => {
    db.close();
  });

  it('emits pending then committed outcomes for a fresh schema upgrade, with no raw reference', () => {
    migrate(db);

    const pending = infoEvents('schema_upgrade_pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      outcome: 'pending',
      schemaVersionBefore: 0,
      pendingVersions: [1, 2, 3, 4, 5, 6],
      unrecordedVersions: [],
      legacyAdoption: false,
    });

    const migrationPending = infoEvents('schema_migration_pending');
    expect(migrationPending).toHaveLength(6);
    for (const meta of migrationPending) {
      expect(meta.outcome).toBe('pending');
      expect(String(meta.migrationRef)).toMatch(/^\d_[a-z0-9_]+$/);
      expect(meta.recovery).toBe(false);
    }

    const migrationCommitted = infoEvents('schema_migration_committed');
    expect(migrationCommitted.map((meta) => meta.version)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const meta of migrationCommitted) {
      expect(meta.outcome).toBe('committed');
      expect(meta.skippedExecution).toBe(false);
    }

    const committed = infoEvents('schema_upgrade_committed');
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      outcome: 'committed',
      schemaVersionBefore: 0,
      schemaVersionAfter: 6,
      appliedVersions: [1, 2, 3, 4, 5, 6],
      recoveredFromInterruption: false,
      legacyAdoption: false,
    });

    // A fresh database carries no campaign or cursor data, so no reference is logged.
    expect(committed[0].campaignRef).toBeUndefined();
    expect(committed[0].cursorRef).toBeUndefined();

    expect(errorEvents().filter((meta) => String(meta.event).startsWith('schema_'))).toEqual([]);
    expect(warnEvents('schema_upgrade_interrupted')).toEqual([]);
  });

  it('emits a rejected outcome with a redacted campaign reference and leaves the version unchanged', () => {
    db.exec(LEGACY_CAMPAIGNS);
    db.prepare(
      `INSERT INTO campaigns (
        id, creator, title, description, target_amount, pledged_amount, deadline, created_at
      ) VALUES ('c-obs-rejected-4321', 'GCREATOR', 'Rejected', 'Desc', 100, 7, 2000, 1000)`,
    ).run();
    db.exec(`
      CREATE TRIGGER abort_observed_upgrade
      BEFORE UPDATE OF pledged_amount ON campaigns
      BEGIN SELECT RAISE(ABORT, 'simulated interruption before schema version advances'); END;
    `);

    expect(() => migrate(db)).toThrow('simulated interruption before schema version advances');

    expect(infoEvents('schema_upgrade_pending')).toHaveLength(1);
    expect(infoEvents('schema_upgrade_committed')).toEqual([]);

    const pendingMeta = infoEvents('schema_upgrade_pending')[0];
    expect(pendingMeta).toMatchObject({
      outcome: 'pending',
      schemaVersionBefore: 0,
      pendingVersions: [1, 2, 3, 4, 5, 6],
      unrecordedVersions: [],
      legacyAdoption: true,
    });
    expect(String(pendingMeta.campaignRef)).toMatch(/^.{4}\.\.\..{4}$/);

    const rejected = errorEvents().filter(
      (meta) => meta.event === 'schema_upgrade_rejected',
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({
      outcome: 'rejected',
      schemaVersionBefore: 0,
      pendingVersions: [1, 2, 3, 4, 5, 6],
      rolledBack: true,
    });
    expect(String(rejected[0].campaignRef)).not.toBe('c-obs-rejected-4321');
    expect(String(rejected[0].campaignRef)).toMatch(/^.{4}\.\.\..{4}$/);
    expect(String(rejected[0].cursorRef)).toBe('undefined');

    // The failed upgrade committed nothing: version and cached accounting are untouched.
    expect(getSchemaVersion(db)).toBe(0);
    const campaign = db
      .prepare(`SELECT pledged_amount FROM campaigns WHERE id = 'c-obs-rejected-4321'`)
      .get() as { pledged_amount: number };
    expect(campaign.pledged_amount).toBe(7);

    // A clean rerun commits and advances the schema version.
    db.exec('DROP TRIGGER abort_observed_upgrade;');
    mocks.info.mockClear();
    mocks.error.mockClear();

    expect(() => migrate(db)).not.toThrow();

    const committed = infoEvents('schema_upgrade_committed');
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      outcome: 'committed',
      schemaVersionBefore: 0,
      schemaVersionAfter: 6,
      appliedVersions: [1, 2, 3, 4, 5, 6],
    });
    expect(getSchemaVersion(db)).toBe(6);
    expect(
      errorEvents().filter((meta) => String(meta.event).startsWith('schema_')),
    ).toEqual([]);
  });

  it('logs and recovers a campaign migration interrupted before the schema version advanced', () => {
    migrate(db);
    db.prepare(
      `INSERT INTO campaigns (
        id, creator, title, description, accepted_tokens_json,
        target_amount, pledged_amount, deadline, created_at
      ) VALUES (
        'c-obs-interrupted-9090', 'GCREATOR', 'Interrupted', 'Desc', '["XLM"]', 100, 0, 2000, 1000
      )`,
    ).run();

    // Simulate the interruption: migration 001's objects persisted, its row did not.
    db.prepare(`DELETE FROM schema_migrations WHERE version = 1`).run();
    expect(getSchemaVersion(db)).toBe(6);

    mocks.info.mockClear();
    mocks.warn.mockClear();
    migrate(db);

    const interrupted = warnEvents('schema_upgrade_interrupted');
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0]).toMatchObject({
      schemaVersionBefore: 6,
      unrecordedVersions: [1],
      interruptedBeforeVersionAdvanced: true,
    });
    expect(String(interrupted[0].campaignRef)).not.toBe('c-obs-interrupted-9090');
    expect(String(interrupted[0].campaignRef)).toMatch(/^.{4}\.\.\..{4}$/);

    const committed = infoEvents('schema_upgrade_committed');
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      outcome: 'committed',
      schemaVersionBefore: 6,
      schemaVersionAfter: 6,
      appliedVersions: [1],
      recoveredFromInterruption: true,
    });
    expect(String(committed[0].campaignRef)).not.toBe('c-obs-interrupted-9090');
    expect(committed[0].cursorRef).toBeUndefined();

    const migrationCommitted = infoEvents('schema_migration_committed');
    expect(migrationCommitted).toHaveLength(1);
    expect(migrationCommitted[0]).toMatchObject({
      outcome: 'committed',
      migrationRef: '1_initial',
      version: 1,
      recovery: true,
      skippedExecution: true,
    });

    // Recovery adopts the persisted schema without dropping or duplicating data.
    expect(getSchemaVersion(db)).toBe(6);
    const rows = db
      .prepare(`SELECT id FROM campaigns WHERE id = 'c-obs-interrupted-9090'`)
      .all() as Array<{ id: string }>;
    expect(rows).toHaveLength(1);
  });

  it('logs a redacted indexer cursor reference when the cursor store outlives its migration record', () => {
    migrate(db);
    db.prepare(
      `INSERT INTO kv_store (key, value) VALUES
        ('soroban_indexer_cursor', '{"ledger":42,"eventIndex":7}'),
        ('soroban_indexer_last_ledger', '41')`,
    ).run();

    // Simulate interrupted migrations 005 and 006: their objects exist, rows do not.
    db.prepare(`DELETE FROM schema_migrations WHERE version IN (5, 6)`).run();

    mocks.info.mockClear();
    mocks.warn.mockClear();
    migrate(db);

    const pending = infoEvents('schema_upgrade_pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      outcome: 'pending',
      schemaVersionBefore: 4,
      pendingVersions: [5, 6],
      unrecordedVersions: [5, 6],
    });
    expect(pending[0].campaignRef).toBeUndefined();
    expect(String(pending[0].cursorRef)).toMatch(/^.{4}\.\.\..{4}$/);
    expect(String(pending[0].cursorRef)).not.toContain('{"ledger"');
    expect(pending[0]).toMatchObject({ cursorLedger: 42, cursorEventIndex: 7 });

    const interrupted = warnEvents('schema_upgrade_interrupted');
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0]).toMatchObject({
      schemaVersionBefore: 4,
      unrecordedVersions: [5, 6],
      interruptedBeforeVersionAdvanced: true,
      cursorLedger: 42,
    });

    const committed = infoEvents('schema_upgrade_committed');
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      outcome: 'committed',
      schemaVersionBefore: 4,
      schemaVersionAfter: 6,
      appliedVersions: [5, 6],
      recoveredFromInterruption: true,
      cursorLedger: 42,
      cursorEventIndex: 7,
    });

    const migrationCommitted = infoEvents('schema_migration_committed');
    expect(migrationCommitted.map((meta) => meta.version)).toEqual([5, 6]);
    for (const meta of migrationCommitted) {
      expect(meta.skippedExecution).toBe(true);
      expect(meta.recovery).toBe(true);
    }

    // The persisted cursor survives the recovery unchanged.
    const cursor = db
      .prepare(`SELECT value FROM kv_store WHERE key = 'soroban_indexer_cursor'`)
      .get() as { value: string };
    expect(JSON.parse(cursor.value)).toEqual({ ledger: 42, eventIndex: 7 });
    expect(getSchemaVersion(db)).toBe(6);
  });
});
