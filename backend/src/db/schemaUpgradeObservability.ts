/**
 * Operator observability for database schema upgrades (SGV-2026-179).
 *
 * A schema upgrade is part of the campaign, pledge, and settlement flow: the
 * migration runner rewrites cached campaign accounting (`pledged_amount`),
 * deduplicates pledge transaction hashes, and recreates the indexer cursor
 * store. Operators therefore need the same three-outcome contract the campaign
 * store exposes (SGV-2026-169), plus a redacted data reference that never leaks
 * a raw campaign id or cursor payload:
 *
 *   schema_upgrade_pending     outcome: pending   — upgrade transaction starting
 *   schema_upgrade_committed   outcome: committed — schema version advanced
 *   schema_upgrade_rejected    outcome: rejected  — upgrade rolled back, version unchanged
 *   schema_upgrade_interrupted (warn)             — schema objects exist whose
 *                                                    migration version was never
 *                                                    recorded, i.e. a previous
 *                                                    upgrade was interrupted
 *                                                    before the version advanced
 *
 * Per-migration `schema_migration_*` events carry the same outcomes so a
 * rejected upgrade names the failing migration.
 *
 * This module deliberately keeps its own copy of reference redaction (mirroring
 * `services/indexerBackfill.ts` and `services/indexerReorgHandler.ts`) instead
 * of importing those services: they depend on the db singleton, which depends
 * on the migrator, which depends on this module.
 */

import { logError, logInfo, logLine } from '../logger';
import { config } from '../config';
import type { SQLiteDatabase } from '../services/db';

export type SchemaUpgradeOutcome = 'pending' | 'rejected' | 'committed';

export interface IndexerCursorSnapshot {
  ledger: number;
  eventIndex: number;
}

/** Redacted data reference attached to every schema-upgrade log line. */
export interface SchemaUpgradeReference {
  /** Redacted campaign id, when the upgrade rewrites campaign-owned data. */
  campaignRef?: string;
  /** Redacted indexer cursor token, when the upgrade touches the cursor store. */
  cursorRef?: string;
  /** Plain cursor position; ledger/event indexes are not secrets. */
  cursorLedger?: number;
  cursorEventIndex?: number;
}

const CURSOR_KEY = 'soroban_indexer_cursor';
const LEGACY_CURSOR_KEY = 'soroban_indexer_last_ledger';

/** Same truncating redaction as the indexer services: never log raw ids. */
export function redactReference(ref: string): string {
  if (!ref) return 'unknown';
  if (ref.length <= 8) return '***';
  return `${ref.slice(0, 4)}...${ref.slice(-4)}`;
}

/** Redacts a cursor position into a stable, non-reversible token. */
export function redactCursorReference(cursor: IndexerCursorSnapshot): string {
  return redactReference(`cursor:${cursor.ledger}:${cursor.eventIndex}`);
}

function tableExists(database: SQLiteDatabase, table: string): boolean {
  const row = database
    .prepare(`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
  return row !== undefined;
}

/**
 * Reads the persisted indexer cursor without going through the cursor service
 * (which depends on the db singleton). Returns undefined when the cursor store
 * does not exist yet, i.e. before migration 006 or a runtime-created table.
 */
export function readIndexerCursorSnapshot(
  database: SQLiteDatabase,
): IndexerCursorSnapshot | undefined {
  if (!tableExists(database, 'kv_store')) {
    return undefined;
  }

  try {
    const compound = database
      .prepare(`SELECT value FROM kv_store WHERE key = ?`)
      .get(CURSOR_KEY) as { value: string } | undefined;
    if (compound?.value) {
      const parsed = JSON.parse(compound.value) as { ledger?: unknown; eventIndex?: unknown };
      return {
        ledger: Number(parsed.ledger ?? 0),
        eventIndex: Number(parsed.eventIndex ?? 0),
      };
    }

    const legacy = database
      .prepare(`SELECT value FROM kv_store WHERE key = ?`)
      .get(LEGACY_CURSOR_KEY) as { value: string } | undefined;
    if (legacy?.value) {
      return { ledger: Number(legacy.value), eventIndex: 0 };
    }
  } catch {
    return undefined;
  }

  return undefined;
}

function readCampaignReference(database: SQLiteDatabase): string | undefined {
  if (!tableExists(database, 'campaigns')) {
    return undefined;
  }

  const row = database.prepare(`SELECT id FROM campaigns ORDER BY id LIMIT 1`).get() as
    | { id: string }
    | undefined;
  return row?.id != null ? redactReference(row.id) : undefined;
}

/**
 * Picks the redacted reference logged with every schema-upgrade outcome. The
 * indexer cursor wins when its store exists, because the schema upgrade is the
 * component that creates and repairs that store; otherwise the upgrade reports
 * the redacted campaign whose cached accounting it may rewrite.
 */
export function resolveSchemaUpgradeReference(
  database: SQLiteDatabase,
): SchemaUpgradeReference {
  const cursor = readIndexerCursorSnapshot(database);
  if (cursor) {
    return {
      cursorRef: redactCursorReference(cursor),
      cursorLedger: cursor.ledger,
      cursorEventIndex: cursor.eventIndex,
    };
  }

  const campaignRef = readCampaignReference(database);
  return campaignRef ? { campaignRef } : {};
}

function withReference(
  reference: SchemaUpgradeReference,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  return { ...reference, ...fields };
}

export function logSchemaUpgradePending(report: {
  schemaVersionBefore: number;
  pendingVersions: number[];
  unrecordedVersions: number[];
  legacyAdoption: boolean;
} & SchemaUpgradeReference): void {
  logInfo(
    'schema_upgrade_pending',
    withReference(report, {
      outcome: 'pending' as SchemaUpgradeOutcome,
      schemaVersionBefore: report.schemaVersionBefore,
      pendingVersions: report.pendingVersions,
      unrecordedVersions: report.unrecordedVersions,
      legacyAdoption: report.legacyAdoption,
      message: `Starting schema upgrade from schema version ${report.schemaVersionBefore}`,
    }),
    config.logLevel,
  );
}

export function logSchemaUpgradeInterrupted(report: {
  schemaVersionBefore: number;
  unrecordedVersions: number[];
} & SchemaUpgradeReference): void {
  logLine(
    'warn',
    'schema_upgrade_interrupted',
    withReference(report, {
      schemaVersionBefore: report.schemaVersionBefore,
      unrecordedVersions: report.unrecordedVersions,
      interruptedBeforeVersionAdvanced: true,
      message:
        'Schema objects exist whose migration versions are unrecorded; a previous upgrade ' +
        'was interrupted before the schema version advanced. The rerun adopts them without ' +
        're-executing their DDL.',
    }),
    config.logLevel,
  );
}

export function logSchemaUpgradeCommitted(report: {
  schemaVersionBefore: number;
  schemaVersionAfter: number;
  appliedVersions: number[];
  recoveredFromInterruption: boolean;
  legacyAdoption: boolean;
} & SchemaUpgradeReference): void {
  logInfo(
    'schema_upgrade_committed',
    withReference(report, {
      outcome: 'committed' as SchemaUpgradeOutcome,
      schemaVersionBefore: report.schemaVersionBefore,
      schemaVersionAfter: report.schemaVersionAfter,
      appliedVersions: report.appliedVersions,
      recoveredFromInterruption: report.recoveredFromInterruption,
      legacyAdoption: report.legacyAdoption,
      message: `Schema upgrade committed at schema version ${report.schemaVersionAfter}`,
    }),
    config.logLevel,
  );
}

export function logSchemaUpgradeRejected(
  error: unknown,
  report: {
    schemaVersionBefore: number;
    pendingVersions: number[];
    legacyAdoption: boolean;
  } & SchemaUpgradeReference,
): void {
  logError(
    error instanceof Error ? error : new Error(String(error)),
    withReference(report, {
      event: 'schema_upgrade_rejected',
      outcome: 'rejected' as SchemaUpgradeOutcome,
      schemaVersionBefore: report.schemaVersionBefore,
      schemaVersionAfter: report.schemaVersionBefore,
      pendingVersions: report.pendingVersions,
      legacyAdoption: report.legacyAdoption,
      rolledBack: true,
    }) as Parameters<typeof logError>[1],
    config.logLevel,
  );
}

interface MigrationIdentity {
  version: number;
  name: string;
}

function migrationRef(migration: MigrationIdentity): string {
  return `${migration.version}_${migration.name}`;
}

export function logSchemaMigrationPending(
  migration: MigrationIdentity,
  recovery: boolean,
  reference: SchemaUpgradeReference,
): void {
  logInfo(
    'schema_migration_pending',
    withReference(reference, {
      outcome: 'pending' as SchemaUpgradeOutcome,
      migrationRef: migrationRef(migration),
      version: migration.version,
      recovery,
    }),
    config.logLevel,
  );
}

export function logSchemaMigrationCommitted(
  migration: MigrationIdentity,
  recovery: boolean,
  reference: SchemaUpgradeReference,
): void {
  logInfo(
    'schema_migration_committed',
    withReference(reference, {
      outcome: 'committed' as SchemaUpgradeOutcome,
      migrationRef: migrationRef(migration),
      version: migration.version,
      recovery,
      skippedExecution: recovery,
    }),
    config.logLevel,
  );
}

export function logSchemaMigrationRejected(
  error: unknown,
  migration: MigrationIdentity,
  reference: SchemaUpgradeReference,
): void {
  logError(
    error instanceof Error ? error : new Error(String(error)),
    withReference(reference, {
      event: 'schema_migration_rejected',
      outcome: 'rejected' as SchemaUpgradeOutcome,
      migrationRef: migrationRef(migration),
      version: migration.version,
      rolledBack: true,
    }) as Parameters<typeof logError>[1],
    config.logLevel,
  );
}
