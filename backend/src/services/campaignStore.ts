import { getDb, initDb } from './db';
import { getCampaignHistory, recordEvent, BlockchainMetadata } from './eventHistory';
import { createNotification } from './notificationService';
import { dispatchWebhook } from './webhookService';
import { redactReference } from './indexerBackfill';
import { withBoundedRetry } from './boundedRetry';
import { logInfo, logError } from '../logger';
import { config } from '../config';

export type CampaignTransactionOutcome = 'pending' | 'committed' | 'rejected';

interface CampaignTransactionTracker {
  recordWrite: (step: string) => void;
}

function runCampaignTransaction<T>(
  operation: string,
  campaignId: string,
  fn: (tx: CampaignTransactionTracker) => T,
  options?: { immediate?: boolean },
): T {
  const db = getDb();
  const campaignRef = redactReference(campaignId);
  let completedWrites = 0;
  let lastCompletedWrite: string | undefined;

  logInfo(
    'campaign_transaction_pending',
    {
      outcome: 'pending' as CampaignTransactionOutcome,
      operation,
      campaignRef,
    },
    config.logLevel,
  );

  try {
    const txFn = db.transaction(() =>
      fn({
        recordWrite(step: string) {
          completedWrites += 1;
          lastCompletedWrite = step;
        },
      }),
    );
    const result = options?.immediate ? txFn.immediate() : txFn();

    logInfo(
      'campaign_transaction_committed',
      {
        outcome: 'committed' as CampaignTransactionOutcome,
        operation,
        campaignRef,
        completedWrites,
      },
      config.logLevel,
    );

    return result;
  } catch (error) {
    const failedAfterFirstWrite = completedWrites >= 1;
    logError(
      error instanceof Error ? error : new Error(String(error)),
      {
        event: 'campaign_transaction_rejected',
        outcome: 'rejected' as CampaignTransactionOutcome,
        operation,
        campaignRef,
        completedWrites,
        lastCompletedWrite,
        failedAfterFirstWrite,
        rolledBack: true,
      },
      config.logLevel,
    );
    throw error;
  }
}

interface Statement {
  get(...params: any[]): any;
  run(...params: any[]): { changes: number };
}

let getCampaignPledgedAmountStmt: Statement | undefined;
let addPledgeInsertStmt: Statement | undefined;
let updateCampaignPledgedAmountStmt: Statement | undefined;
let reconcileOnChainPledgeInsertStmt: Statement | undefined;
let getContributorPledgedTotalStmt: Statement | undefined;
let preparedStatementsDb: ReturnType<typeof getDb> | undefined;

function ensurePreparedStatementsForCurrentDb(db: ReturnType<typeof getDb>): void {
  if (preparedStatementsDb === db) return;

  getCampaignPledgedAmountStmt = undefined;
  addPledgeInsertStmt = undefined;
  updateCampaignPledgedAmountStmt = undefined;
  reconcileOnChainPledgeInsertStmt = undefined;
  getContributorPledgedTotalStmt = undefined;
  preparedStatementsDb = db;
}

export type CampaignStatus = 'open' | 'funded' | 'claimed' | 'failed';

export interface CampaignInput {
  creator: string;
  title: string;
  description: string;
  acceptedTokens?: string[];
  assetCode?: string; // Backward compatibility
  targetAmount: number;
  deadline: number;
  metadata?: {
    imageUrl?: string;
    externalLink?: string;
  };
  maxPerContributor?: number;
}

export interface PledgeInput {
  contributor: string;
  amount: number;
  assetCode?: string; // Optional for backward compatibility if only one token
  tokenId?: string; // Canonical token identifier; falls back to assetCode when omitted.
}

export interface ReconciledPledgeInput extends PledgeInput {
  transactionHash: string;
  confirmedAt?: number;
}

export interface CampaignRecord {
  id: string;
  creator: string;
  title: string;
  description: string;
  acceptedTokens: string[];
  assetCode: string; // Backward compatibility (first token)
  targetAmount: number;
  pledgedAmount: number;
  deadline: number;
  createdAt: number;
  claimedAt?: number;
  failedAt?: number;
  deletedAt?: number;
  metadata?: {
    imageUrl?: string;
    externalLink?: string;
  };
  maxPerContributor?: number;
  tokenBalances?: Record<string, number>;
}

export interface CampaignProgress {
  status: CampaignStatus;
  percentFunded: number;
  remainingAmount: number;
  pledgeCount: number;
  hoursLeft: number;
  canPledge: boolean;
  canClaim: boolean;
  canRefund: boolean;
}

export interface PledgeRecord {
  id: number;
  campaignId: string;
  contributor: string;
  amount: number;
  assetCode: string;
  tokenId?: string; // Canonical token identifier
  createdAt: number;
  refundedAt?: number;
  transactionHash?: string;
}

export interface RefundReconciliationInput {
  txHash: string;
  contractId?: string;
  networkPassphrase?: string;
  rpcUrl?: string;
  walletAddress?: string;
  ledger?: number;
  createdAt?: number;
  latestLedger?: number;
  source?: 'local' | 'soroban-contract';
}

interface CampaignRow {
  id: string;
  creator: string;
  title: string;
  description: string;
  accepted_tokens_json: string; // JSON array of strings
  target_amount: number;
  pledged_amount: number;
  deadline: number;
  created_at: number;
  claimed_at: number | null;
  failed_at: number | null;
  deleted_at: number | null;
  metadata_json: string | null;
  max_per_contributor: number | null;
}

interface PledgeRow {
  id: number;
  campaign_id: string;
  contributor: string;
  amount: number;
  asset_code: string;
  token_id: string | null;
  created_at: number;
  refunded_at: number | null;
  transaction_hash: string | null;
}

type ServiceError = Error & {
  statusCode?: number;
  code?: string;
};

function toServiceError(message: string, statusCode: number, code = 'BAD_REQUEST'): ServiceError {
  const error = new Error(message) as ServiceError;
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

let _currentTime: number | null = null;

export function setCurrentTime(time: number): void {
  _currentTime = time;
}

export function resetTime(): void {
  _currentTime = null;
}

export function getCurrentTimeState(): number | null {
  return _currentTime;
}

function nowInSeconds(): number {
  return Math.floor(getCurrentTime() / 1000);
}

function nowInMilliseconds(): number {
  return getCurrentTime();
}

function getCurrentTime(): number {
  if (_currentTime !== null) {
    return _currentTime;
  }
  return Date.now();
}

export function setGlobalTime(time: number): void {
  _currentTime = time;
}

export function resetGlobalTime(): void {
  _currentTime = null;
}

function round(value: number): number {
  return Number(value.toFixed(2));
}

function rowToCampaign(row: CampaignRow): CampaignRecord {
  const acceptedTokens = JSON.parse(row.accepted_tokens_json);
  return {
    id: row.id,
    creator: row.creator,
    title: row.title,
    description: row.description,
    acceptedTokens: acceptedTokens,
    assetCode: acceptedTokens[0] || '',
    targetAmount: row.target_amount,
    pledgedAmount: row.pledged_amount,
    deadline: row.deadline,
    createdAt: row.created_at,
    claimedAt: row.claimed_at ?? undefined,
    failedAt: row.failed_at ?? undefined,
    deletedAt: row.deleted_at ?? undefined,
    metadata: row.metadata_json ? JSON.parse(row.metadata_json) : undefined,
    maxPerContributor: row.max_per_contributor ?? undefined,
  };
}

function rowToPledge(row: PledgeRow): PledgeRecord {
  return {
    id: row.id,
    campaignId: row.campaign_id,
    contributor: row.contributor,
    amount: row.amount,
    assetCode: row.asset_code,
    tokenId: row.token_id ?? row.asset_code,
    createdAt: row.created_at,
    refundedAt: row.refunded_at ?? undefined,
    transactionHash: row.transaction_hash ?? undefined,
  };
}

function nextCampaignId(): string {
  const db = getDb();
  const row = db
    .prepare(`SELECT COALESCE(MAX(CAST(id AS INTEGER)), 0) AS latest FROM campaigns`)
    .get() as { latest: number };

  return String(row.latest + 1);
}

function getActivePledgeCount(campaignId: string): number {
  const db = getDb();
  const row = db
    .prepare(`SELECT COUNT(*) AS count FROM pledges WHERE campaign_id = ? AND refunded_at IS NULL`)
    .get(campaignId) as { count: number };

  return row.count;
}

export function getPledgeByTransactionHash(transactionHash: string): PledgeRecord | undefined {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM pledges WHERE transaction_hash = ?`)
    .get(transactionHash) as PledgeRow | undefined;

  return row ? rowToPledge(row) : undefined;
}

export function getContributorPledgedTotal(campaignId: string, contributor: string): number {
  const db = getDb();
  ensurePreparedStatementsForCurrentDb(db);
  if (!getContributorPledgedTotalStmt) {
    getContributorPledgedTotalStmt = db.prepare(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM pledges
       WHERE campaign_id = ? AND contributor = ? AND refunded_at IS NULL`,
    );
  }
  const row = getContributorPledgedTotalStmt!.get(campaignId, contributor) as { total: number };

  return row.total;
}

export interface ListContributorPledgesOptions {
  page: number;
  limit: number;
}

export interface ContributorPledge {
  id: number;
  campaignId: string;
  campaignName: string;
  campaignStatus: CampaignStatus;
  amount: number;
  assetCode: string;
  tokenId?: string;
  createdAt: number;
  refundedAt?: number;
  transactionHash?: string;
}

export interface ListContributorPledgesResult {
  pledges: ContributorPledge[];
  totalCount: number;
  page: number;
  limit: number;
}

export function listContributorPledges(
  contributor: string,
  options: ListContributorPledgesOptions,
): ListContributorPledgesResult {
  const db = getDb();
  const page = options.page > 0 ? options.page : 1;
  const limit = options.limit > 0 ? options.limit : 10;
  const offset = (page - 1) * limit;

  const countRow = db
    .prepare(`SELECT COUNT(*) AS count FROM pledges WHERE contributor = ?`)
    .get(contributor) as { count: number };
  const totalCount = countRow.count;

  if (totalCount === 0) {
    return { pledges: [], totalCount: 0, page, limit };
  }

  const pledgeRows = db
    .prepare(
      `SELECT
         p.id,
         p.campaign_id,
         c.title AS campaign_name,
         c.claimed_at,
         c.pledged_amount,
         c.target_amount,
         c.deadline,
         p.amount,
         p.asset_code,
         p.token_id,
         p.created_at,
         p.refunded_at,
         p.transaction_hash
       FROM pledges p
       INNER JOIN campaigns c ON c.id = p.campaign_id
       WHERE p.contributor = ?
       ORDER BY p.created_at DESC
       LIMIT ? OFFSET ?`,
    )
    .all(contributor, limit, offset) as Array<{
    id: number;
    campaign_id: string;
    campaign_name: string;
    claimed_at: number | null;
    pledged_amount: number;
    target_amount: number;
    deadline: number;
    amount: number;
    asset_code: string;
    token_id: string | null;
    created_at: number;
    refunded_at: number | null;
    transaction_hash: string | null;
  }>;

  const now = nowInMilliseconds();
  const pledges: ContributorPledge[] = pledgeRows.map((row) => {
    const campaign: CampaignRecord = {
      id: row.campaign_id,
      creator: '',
      title: row.campaign_name,
      description: '',
      acceptedTokens: [],
      assetCode: row.asset_code,
      targetAmount: row.target_amount,
      pledgedAmount: row.pledged_amount,
      deadline: row.deadline,
      createdAt: 0,
      claimedAt: row.claimed_at ?? undefined,
      failedAt: undefined,
      deletedAt: undefined,
    };
    const progress = calculateProgress(campaign, now, 0);
    return {
      id: row.id,
      campaignId: row.campaign_id,
      campaignName: row.campaign_name,
      campaignStatus: progress.status,
      amount: row.amount,
      assetCode: row.asset_code,
      tokenId: row.token_id ?? row.asset_code,
      createdAt: row.created_at,
      refundedAt: row.refunded_at ?? undefined,
      transactionHash: row.transaction_hash ?? undefined,
    };
  });

  return { pledges, totalCount, page, limit };
}

/**
 * Initializes the campaign store by setting up the underlying SQLite database.
 * Must be called once at application startup before any store functions are used.
 */
export function initCampaignStore(): void {
  initDb();
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS campaigns (
    id TEXT PRIMARY KEY,
    creator TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    accepted_tokens_json TEXT NOT NULL,
    target_amount REAL NOT NULL,
    pledged_amount REAL NOT NULL DEFAULT 0,
    deadline INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    claimed_at INTEGER,
    failed_at INTEGER,
    deleted_at INTEGER,
    metadata_json TEXT,
    max_per_contributor REAL
  );`);
  db.exec(`CREATE TABLE IF NOT EXISTS pledges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id TEXT NOT NULL,
    contributor TEXT NOT NULL,
    amount REAL NOT NULL,
    asset_code TEXT NOT NULL,
    token_id TEXT,
    created_at INTEGER NOT NULL,
    refunded_at INTEGER,
    transaction_hash TEXT,
    FOREIGN KEY (campaign_id) REFERENCES campaigns(id)
  );`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_pledges_campaign_id ON pledges(campaign_id);');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_pledges_contributor_created_at ON pledges(contributor, created_at);',
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_pledges_transaction_hash ON pledges(transaction_hash);');
}

function checkContributorLimit(
  campaign: CampaignRecord,
  contributor: string,
  amount: number,
): void {
  if (campaign.maxPerContributor !== undefined && campaign.maxPerContributor > 0) {
    const existingPledged = getContributorPledgedTotal(campaign.id, contributor);
    if (existingPledged + amount > campaign.maxPerContributor) {
      throw toServiceError(
        'Pledge exceeds maximum allowed per contributor.',
        400,
        'MAX_PER_CONTRIBUTOR_EXCEEDED',
      );
    }
  }
}

function normalizePledgeAmount(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw toServiceError('Pledge amount must be a finite positive number.', 400, 'INVALID_AMOUNT');
  }

  const roundedAmount = round(amount);
  if (roundedAmount <= 0) {
    throw toServiceError('Pledge amount must be at least 0.01.', 400, 'INVALID_AMOUNT');
  }
  return roundedAmount;
}

/**
 * Derives the current progress and lifecycle state of a campaign.
 *
 * @param campaign - The campaign record to evaluate.
 * @param at - Unix timestamp (seconds) to evaluate state against; defaults to now.
 * @param pledgeCountOverride - Optional pledge count to use instead of querying database.
 * @returns A {@link CampaignProgress} object with status, funding percentages, and action flags.
 */
export function calculateProgress(
  campaign: CampaignRecord,
  at = nowInMilliseconds(),
  pledgeCount?: number,
): CampaignProgress {
  const deadlineAt = campaign.deadline * 1000;
  const deadlineReached = at > deadlineAt;
  const canClaim =
    campaign.claimedAt === undefined &&
    deadlineReached &&
    campaign.pledgedAmount >= campaign.targetAmount;
  const canRefund =
    campaign.claimedAt === undefined &&
    deadlineReached &&
    campaign.pledgedAmount < campaign.targetAmount;
  const canPledge = campaign.claimedAt === undefined && !deadlineReached;

  let status: CampaignStatus = 'open';
  if (campaign.claimedAt !== undefined) {
    status = 'claimed';
  } else if (campaign.pledgedAmount >= campaign.targetAmount) {
    status = 'funded';
  } else if (deadlineReached) {
    status = 'failed';
  }

  return {
    status,
    percentFunded: round((campaign.pledgedAmount / campaign.targetAmount) * 100),
    remainingAmount: round(Math.max(0, campaign.targetAmount - campaign.pledgedAmount)),
    pledgeCount: pledgeCount ?? getActivePledgeCount(campaign.id),
    hoursLeft: round(Math.max(0, deadlineAt - at) / 3600000),
    canPledge,
    canClaim,
    canRefund,
  };
}

export type CampaignSortField =
  | 'createdAt'
  | 'deadline'
  | 'pledgedAmount'
  | 'targetAmount'
  | 'percentFunded';
export type SortOrder = 'asc' | 'desc';

export interface ListCampaignsOptions {
  searchQuery?: string;
  assetCode?: string;
  assetCodes?: string[];
  status?: CampaignStatus;
  includeDeleted?: boolean;
  page?: number;
  limit?: number;
  sort?: CampaignSortField;
  sortOrder?: SortOrder;
  createdAfter?: number;
  createdBefore?: number;
}

export interface CampaignDetailOptions {
  includePledges?: boolean;
  includeHistory?: boolean;
}

export interface CampaignDetailResult {
  campaign: CampaignRecord;
  progress: CampaignProgress;
  pledges?: PledgeRecord[];
  history?: BlockchainMetadata[];
}

export interface ListCampaignsResult {
  campaigns: CampaignRecord[];
  totalCount: number;
  pledgeCounts: Record<string, number>;
}

export interface ListCampaignPledgesOptions {
  page: number;
  limit: number;
}

export interface ListCampaignPledgesResult {
  pledges: PledgeRecord[];
  totalCount: number;
}

export interface ContributorSummary {
  contributor: string;
  totalPledged: number;
  refundedAmount: number;
  isFullyRefunded: boolean;
}

export interface GlobalStats {
  totalCampaigns: number;
  campaignCountByStatus: Record<CampaignStatus, number>;
  totalPledgedAmount: number;
  totalPledgedUsdc: number;
  totalPledgedXlm: number;
  totalContributors: number;
  avgFundingRatePct: number;
  onChainCampaignCount?: number; // Total campaigns from contract
}

export interface LeaderboardEntry {
  rank: number;
  contributor: string;
  totalPledged: number;
  campaignCount: number;
  averagePledgeAmount: number;
}

const MAX_CAMPAIGN_DURATION_SECONDS = 60 * 60 * 24 * 180;

/**
 * Validates the scalar boundaries for campaign creation before any database
 * work begins. Keeping this at the service boundary gives API callers a
 * stable, non-mutating failure for malformed values (including NaN/Infinity).
 */
export function validateCampaignCreationBoundary(
  input: Pick<CampaignInput, 'targetAmount' | 'deadline'>,
  now = nowInSeconds(),
): void {
  if (!Number.isFinite(input.targetAmount) || input.targetAmount <= 0) {
    throw toServiceError('Target amount must be a finite positive number.', 400, 'INVALID_INPUT');
  }

  if (!Number.isFinite(input.deadline) || input.deadline <= now) {
    throw toServiceError('Campaign deadline must be in the future.', 400, 'INVALID_INPUT');
  }

  if (input.deadline - now > MAX_CAMPAIGN_DURATION_SECONDS) {
    throw toServiceError(
      `Campaign duration exceeds maximum of ${MAX_CAMPAIGN_DURATION_SECONDS} seconds.`,
      400,
      'MAX_CAMPAIGN_DURATION_EXCEEDED',
    );
  }
}

/**
 * Retrieves a paginated, filtered list of campaigns from the database.
 *
 * Results are always ordered by the requested sort field plus a deterministic
 * `id` tie-breaker, so consecutive `page`/`limit` requests form stable,
 * non-overlapping chunks even when many campaigns share the same sort value.
 *
 * @param options - Optional filters: `searchQuery`, `assetCode`, `status`, `includeDeleted`, `page`, `limit`, `sort`, `sortOrder`.
 * @returns A {@link ListCampaignsResult} with the matching campaign records, per-campaign active pledge counts, and the total count.
 */
export function listCampaigns(options?: ListCampaignsOptions): ListCampaignsResult {
  const db = getDb();
  const paginate = options?.page !== undefined && options?.limit !== undefined;
  const page = options?.page ?? 1;
  const limit = options?.limit ?? 10;
  const offset = paginate ? (page - 1) * limit : 0;

  const whereClauses: string[] = [];
  const params: (string | number)[] = [];

  if (options?.searchQuery && options.searchQuery.trim()) {
    const rawQuery = options.searchQuery.trim();

    // Fixes CodeRabbit: Sanitize/escape special characters so FTS5 MATCH doesn't syntax crash
    const cleanQuery = rawQuery.replace(/[^a-zA-Z0-9\s]/g, ' ').trim();
    const ftsMatchTerm = cleanQuery ? `${cleanQuery}*` : '';

    // Fixes CodeRabbit: Use exact matching for creator public key instead of a slow LIKE scan
    const creatorExactTerm = rawQuery;
    const exactTerm = rawQuery;

    if (ftsMatchTerm) {
      whereClauses.push(`(
      campaigns.id IN (SELECT id FROM campaigns_fts WHERE campaigns_fts MATCH ?)
      OR LOWER(campaigns.creator) = LOWER(?)
      OR campaigns.id = ?
    )`);
      params.push(ftsMatchTerm, creatorExactTerm, exactTerm);
    } else {
      // Fallback if cleaning the query stripped all characters
      whereClauses.push(`(LOWER(campaigns.creator) = LOWER(?) OR campaigns.id = ?)`);
      params.push(creatorExactTerm, exactTerm);
    }
  }
  if (options?.assetCode) {
    whereClauses.push(`campaigns.accepted_tokens_json LIKE ?`);
    params.push(`%${options.assetCode.toUpperCase()}%`);
  }

  if (options?.assetCodes && options.assetCodes.length > 0) {
    const conditions = options.assetCodes
      .map(() => `campaigns.accepted_tokens_json LIKE ?`)
      .join(' OR ');
    whereClauses.push(`(${conditions})`);
    options.assetCodes.forEach((code) => {
      params.push(`%${code.toUpperCase()}%`);
    });
  }

  if (options?.status) {
    const now = nowInMilliseconds();
    switch (options.status) {
      case 'claimed':
        whereClauses.push(`claimed_at IS NOT NULL`);
        break;
      case 'funded':
        whereClauses.push(`claimed_at IS NULL AND pledged_amount >= target_amount`);
        break;
      case 'failed':
        whereClauses.push(
          `campaigns.claimed_at IS NULL AND campaigns.pledged_amount < campaigns.target_amount AND campaigns.deadline * 1000 < ?`,
        );
        params.push(now);
        break;
      case 'open':
        whereClauses.push(
          `claimed_at IS NULL AND pledged_amount < target_amount AND deadline * 1000 >= ?`,
        );
        params.push(now);
        break;
    }
  }

  if (options?.createdAfter !== undefined) {
    whereClauses.push(`campaigns.created_at >= ?`);
    params.push(options.createdAfter);
  }

  if (options?.createdBefore !== undefined) {
    whereClauses.push(`campaigns.created_at <= ?`);
    params.push(options.createdBefore);
  }

  if (!options?.includeDeleted) {
    whereClauses.push(`campaigns.deleted_at IS NULL`);
  }

  let whereClause = '';
  if (whereClauses.length > 0) {
    whereClause = ` WHERE ${whereClauses.join(' AND ')}`;
  }

  const countQuery = `SELECT COUNT(DISTINCT campaigns.id) as total FROM campaigns LEFT JOIN pledges ON campaigns.id = pledges.campaign_id AND pledges.refunded_at IS NULL${whereClause}`;
  const totalCount = (db.prepare(countQuery).get(...params) as { total: number }).total;

  // Build ORDER BY clause from sort options
  const sortField = options?.sort ?? 'createdAt';
  const sortOrder = options?.sortOrder ?? 'desc';
  const orderDir = sortOrder === 'asc' ? 'ASC' : 'DESC';
  let primaryOrder: string;
  switch (sortField) {
    case 'deadline':
      primaryOrder = `campaigns.deadline ${orderDir}`;
      break;
    case 'pledgedAmount':
      primaryOrder = `campaigns.pledged_amount ${orderDir}`;
      break;
    case 'targetAmount':
      primaryOrder = `campaigns.target_amount ${orderDir}`;
      break;
    case 'percentFunded':
      primaryOrder = `CASE WHEN campaigns.target_amount > 0 THEN (CAST(campaigns.pledged_amount AS REAL) / campaigns.target_amount) ELSE 0 END ${orderDir}`;
      break;
    case 'createdAt':
    default:
      primaryOrder = `campaigns.created_at ${orderDir}`;
      break;
  }

  // Append a deterministic tie-breaker so OFFSET/LIMIT pagination is stable:
  // rows sharing the same sort key always resolve to the same relative order
  // across requests. Without it, SQLite is free to return tied rows in a
  // different order per query, which makes later chunks duplicate or skip
  // campaigns as the list grows.
  const orderByClause = `${primaryOrder}, CAST(campaigns.id AS INTEGER) ${orderDir}`;

  const dataQuery = paginate
    ? `SELECT campaigns.*, COUNT(pledges.id) as pledge_count FROM campaigns LEFT JOIN pledges ON campaigns.id = pledges.campaign_id AND pledges.refunded_at IS NULL${whereClause} GROUP BY campaigns.id ORDER BY ${orderByClause} LIMIT ? OFFSET ?`
    : `SELECT campaigns.*, COUNT(pledges.id) as pledge_count FROM campaigns LEFT JOIN pledges ON campaigns.id = pledges.campaign_id AND pledges.refunded_at IS NULL${whereClause} GROUP BY campaigns.id ORDER BY ${orderByClause}`;

  const rows = (
    paginate
      ? db.prepare(dataQuery).all(...params, limit, offset)
      : db.prepare(dataQuery).all(...params)
  ) as Array<CampaignRow & { pledge_count: number }>;

  const pledgeCounts: Record<string, number> = {};
  const campaigns = rows.map((row) => {
    pledgeCounts[row.id] = row.pledge_count;
    const { pledge_count: _pledgeCount, ...campaignRow } = row;
    void _pledgeCount;

    const now = nowInMilliseconds();
    const failResult = db
      .prepare(
        `UPDATE campaigns SET failed_at = ? WHERE id = ? AND failed_at IS NULL AND claimed_at IS NULL AND pledged_amount < target_amount AND deadline * 1000 < ?`,
      )
      .run(campaignRow.deadline, campaignRow.id, now);
    if (failResult.changes === 1) {
      campaignRow.failed_at = campaignRow.deadline;
      void dispatchWebhook('campaign_failed', campaignRow.id, {
        pledgedAmount: campaignRow.pledged_amount,
        targetAmount: campaignRow.target_amount,
        deadline: campaignRow.deadline,
      });
    }

    return rowToCampaign(campaignRow as CampaignRow);
  });

  return {
    campaigns,
    totalCount,
    pledgeCounts,
  };
}

/**
 * Fetches a single campaign by its ID.
 *
 * @param campaignId - The unique campaign identifier.
 * @returns The {@link CampaignRecord} if found, or `undefined` if it does not exist.
 */
export interface GetCampaignOptions {
  skipBalances?: boolean;
}

/**
 * Fetches a single campaign by its ID.
 *
 * @param campaignId - The unique campaign identifier.
 * @param options - Optional flags to skip loading expensive related data.
 * @returns The {@link CampaignRecord} if found, or `undefined` if it does not exist.
 */
export function getCampaign(
  campaignId: string,
  options: GetCampaignOptions = {},
): CampaignRecord | undefined {
  const db = getDb();
  const row = db.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(campaignId) as
    | CampaignRow
    | undefined;

  if (row) {
    const now = nowInMilliseconds();
    const failResult = db
      .prepare(
        `UPDATE campaigns SET failed_at = ? WHERE id = ? AND failed_at IS NULL AND claimed_at IS NULL AND pledged_amount < target_amount AND deadline * 1000 < ?`,
      )
      .run(row.deadline, row.id, now);
    if (failResult.changes === 1) {
      row.failed_at = row.deadline;
      void dispatchWebhook('campaign_failed', row.id, {
        pledgedAmount: row.pledged_amount,
        targetAmount: row.target_amount,
        deadline: row.deadline,
      });
    }
    const campaign = rowToCampaign(row);
    if (!options.skipBalances) {
      campaign.tokenBalances = getCampaignTokenBalances(campaignId);
    }
    return campaign;
  }
  return undefined;
}

/**
 * Returns all pledges for a campaign, ordered by most recent first.
 *
 * @param campaignId - The unique campaign identifier.
 * @returns An array of {@link PledgeRecord} objects (may be empty).
 */
export function getPledges(campaignId: string): PledgeRecord[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM pledges WHERE campaign_id = ? ORDER BY created_at DESC, id DESC`)
    .all(campaignId) as PledgeRow[];

  return rows.map(rowToPledge);
}

/**
 * Returns a paginated list of pledges for a specific campaign.
 *
 * @param campaignId - The unique campaign identifier.
 * @param options - Pagination options: `page` (1-based) and `limit` (records per page).
 * @returns A {@link ListCampaignPledgesResult} with pledge records and the total count.
 */
export function listCampaignPledges(
  campaignId: string,
  options: ListCampaignPledgesOptions,
): ListCampaignPledgesResult {
  const db = getDb();
  const offset = (options.page - 1) * options.limit;

  const totalCount = (
    db.prepare(`SELECT COUNT(*) AS total FROM pledges WHERE campaign_id = ?`).get(campaignId) as {
      total: number;
    }
  ).total;

  const rows = db
    .prepare(
      `SELECT *
       FROM pledges
       WHERE campaign_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(campaignId, options.limit, offset) as PledgeRow[];

  return {
    pledges: rows.map(rowToPledge),
    totalCount,
  };
}

/**
 * Aggregates pledge totals per contributor for a campaign, including refunded amounts.
 *
 * @param campaignId - The unique campaign identifier.
 * @returns An array of {@link ContributorSummary} objects sorted by total pledged (descending),
 *          or an empty array if the campaign does not exist.
 */
export function getContributorSummary(campaignId: string): ContributorSummary[] {
  const db = getDb();
  const rows = db
    .prepare(
      `
    SELECT 
      contributor,
      COALESCE(SUM(CASE WHEN refunded_at IS NULL THEN amount ELSE 0 END), 0) as totalPledged,
      COALESCE(SUM(CASE WHEN refunded_at IS NOT NULL THEN amount ELSE 0 END), 0) as refundedAmount
    FROM pledges 
    WHERE campaign_id = ?
    GROUP BY contributor 
    ORDER BY totalPledged DESC, contributor COLLATE BINARY ASC
  `,
    )
    .all(campaignId) as Array<{
    contributor: string;
    totalPledged: number;
    refundedAmount: number;
  }>;

  const campaign = getCampaign(campaignId);
  if (!campaign) {
    return [];
  }

  return rows.map((row) => ({
    contributor: row.contributor,
    totalPledged: Number(row.totalPledged),
    refundedAmount: Number(row.refundedAmount),
    isFullyRefunded: row.refundedAmount > 0 && row.totalPledged === 0,
  }));
}

/**
 * Result of checking the denormalized `campaigns.pledged_amount` total
 * against the sum of non-refunded pledge rows (issue #1443).
 */
export interface PledgeTotalsReconciliation {
  campaignId: string;
  storedPledgedAmount: number;
  recomputedPledgedAmount: number;
  driftCorrected: boolean;
}

/**
 * Reconciles the denormalized `campaigns.pledged_amount` total with the
 * pledges table, which is the source of truth.
 *
 * Pledge, refund, and on-chain reconciliation writes keep the two in step
 * transactionally, but a mid-operation failure or a concurrent write can
 * leave them disagreeing. This check runs inside a single transaction so the
 * read-and-repair is atomic; when they agree it performs no write. Derived
 * state (progress status, pledged total, contributor summaries) is computed
 * from these values, so repairing the stored total keeps the campaign detail
 * response consistent with stored state.
 *
 * @param campaignId - The campaign to verify.
 * @returns The reconciliation outcome, or `undefined` when the campaign does
 *          not exist.
 */
export function reconcileCampaignPledgeTotals(
  campaignId: string,
): PledgeTotalsReconciliation | undefined {
  const db = getDb();
  return db.transaction(() => {
    const campaignRow = db
      .prepare(`SELECT pledged_amount FROM campaigns WHERE id = ?`)
      .get(campaignId) as { pledged_amount: number } | undefined;
    if (!campaignRow) {
      return undefined;
    }

    const pledgeRow = db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM pledges
         WHERE campaign_id = ? AND refunded_at IS NULL`,
      )
      .get(campaignId) as { total: number };

    const storedPledgedAmount = round(campaignRow.pledged_amount);
    const recomputedPledgedAmount = round(pledgeRow.total);
    if (recomputedPledgedAmount === storedPledgedAmount) {
      return {
        campaignId,
        storedPledgedAmount,
        recomputedPledgedAmount,
        driftCorrected: false,
      };
    }

    db.prepare(`UPDATE campaigns SET pledged_amount = ? WHERE id = ?`).run(
      recomputedPledgedAmount,
      campaignId,
    );

    logInfo(
      'campaign_pledge_totals_reconciled',
      {
        campaignRef: redactReference(campaignId),
        storedPledgedAmount,
        recomputedPledgedAmount,
      },
      config.logLevel,
    );

    return {
      campaignId,
      storedPledgedAmount,
      recomputedPledgedAmount,
      driftCorrected: true,
    };
  })();
}

/**
 * Fetches a campaign enriched with its calculated progress, recent pledges, and event history.
 *
 * Before reading, the denormalized pledged total is reconciled against the
 * pledges table so derived status and totals reflect stored state even after
 * a partial failure or concurrent write (issue #1443). The whole read is
 * wrapped in a bounded retry: transient `SQLITE_BUSY`/`SQLITE_LOCKED` errors
 * are retried a few times, and any other failure stops immediately and
 * propagates (issue #1442).
 *
 * @param campaignId - The unique campaign identifier.
 * @param pledgePreviewLimit - Maximum number of recent pledges to include (default: 5).
 * @returns The enriched campaign object, or `undefined` if the campaign does not exist.
 */
export function getCampaignWithProgress(campaignId: string, pledgePreviewLimit = 5) {
  return withBoundedRetry(() => {
    reconcileCampaignPledgeTotals(campaignId);

    const campaign = getCampaign(campaignId);
    if (!campaign) {
      return undefined;
    }

    // Incremental/bounded detail: fetch only preview pledges via LIMIT in SQL, not full scan+slice.
    // History is loaded incrementally via GET /api/campaigns/:id/history, so omit it here.
    const db = getDb();
    const previewRows = db
      .prepare(
        `SELECT * FROM pledges WHERE campaign_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(campaignId, pledgePreviewLimit) as PledgeRow[];
    const previewPledges = previewRows.map(rowToPledge);

    return {
      ...campaign,
      progress: calculateProgress(campaign),
      pledges: previewPledges,
      history: [],
    };
  });
}

/**
 * Creates a new campaign and records a "created" lifecycle event.
 *
 * @param input - The campaign creation payload (see {@link CampaignInput}).
 * @returns The newly created {@link CampaignRecord}.
 * @throws {ServiceError} 400 `MAX_CAMPAIGN_DURATION_EXCEEDED` if the deadline is too far in the future.
 * @throws {ServiceError} 400 `INVALID_INPUT` if no accepted tokens are provided.
 */
export function createCampaign(input: CampaignInput): CampaignRecord {
  const db = getDb();
  const now = nowInSeconds();
  validateCampaignCreationBoundary(input, now);

  const acceptedTokens = input.acceptedTokens
    ? input.acceptedTokens.map((code) => code.trim().toUpperCase())
    : input.assetCode
      ? [input.assetCode.trim().toUpperCase()]
      : [];

  if (acceptedTokens.length === 0) {
    throw toServiceError('At least one accepted token is required.', 400, 'INVALID_INPUT');
  }

  const campaign: CampaignRecord = {
    id: nextCampaignId(),
    creator: input.creator,
    title: input.title.trim(),
    description: input.description.trim(),
    acceptedTokens,
    assetCode: acceptedTokens[0] || '',
    targetAmount: round(input.targetAmount),
    pledgedAmount: 0,
    deadline: input.deadline,
    createdAt: now,
    metadata: input.metadata,
    maxPerContributor: input.maxPerContributor,
  };

  // Explicit transaction: campaign INSERT + initial "created" event commit
  // together so a mid-operation failure leaves no orphaned campaign row and
  // retries remain safe (campaigns persistence / #870).
  runCampaignTransaction('createCampaign', campaign.id, (tx) => {
    db.prepare(
      `INSERT INTO campaigns (
        id, creator, title, description, accepted_tokens_json, target_amount, pledged_amount, deadline, created_at, claimed_at, failed_at, metadata_json, max_per_contributor
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )`,
    ).run(
      campaign.id,
      campaign.creator,
      campaign.title,
      campaign.description,
      JSON.stringify(campaign.acceptedTokens),
      campaign.targetAmount,
      campaign.pledgedAmount,
      campaign.deadline,
      campaign.createdAt,
      null,
      null,
      campaign.metadata ? JSON.stringify(campaign.metadata) : null,
      campaign.maxPerContributor ?? null,
    );
    tx.recordWrite('campaigns_insert');

    recordEvent(
      campaign.id,
      'created',
      campaign.createdAt,
      campaign.creator,
      undefined,
      {
        title: campaign.title,
        acceptedTokens: campaign.acceptedTokens,
        targetAmount: campaign.targetAmount,
        deadline: campaign.deadline,
      },
      { source: 'local' } as BlockchainMetadata,
    );
    tx.recordWrite('campaign_events_insert');
  });

  return campaign;
}

/**
 * Records an off-chain pledge for a campaign and updates the pledged total.
 *
 * @param campaignId - The ID of the campaign to pledge to.
 * @param input - The pledge payload (contributor address, amount, optional asset code).
 * @returns The updated {@link CampaignRecord} after the pledge is applied.
 * @throws {ServiceError} 404 `NOT_FOUND` if the campaign does not exist.
 * @throws {ServiceError} 400 `INVALID_ASSET` if the token is not accepted by the campaign.
 * @throws {ServiceError} 400 `INVALID_CAMPAIGN_STATE` if the campaign is no longer accepting pledges.
 * @throws {ServiceError} 400 `MAX_PER_CONTRIBUTOR_EXCEEDED` if the contributor limit is breached.
 * @throws {ServiceError} 400 `CAMPAIGN_FUNDING_CAP_EXCEEDED` if the pledge would exceed the target amount.
 */
export function addPledge(campaignId: string, input: PledgeInput): CampaignRecord {
  const db = getDb();
  ensurePreparedStatementsForCurrentDb(db);
  const campaign = getCampaign(campaignId, { skipBalances: true });
  if (!campaign) {
    throw toServiceError('Campaign not found.', 404, 'NOT_FOUND');
  }

  const assetCode = (input.assetCode || campaign.assetCode).toUpperCase();
  const tokenId = input.tokenId || assetCode;

  const isTokenAccepted = campaign.acceptedTokens.some((accepted) => {
    // Direct canonical token ID match (CODE:ISSUER or contract address)
    if (accepted === tokenId) return true;
    // If accepted entry has no issuer component (legacy asset-code-only), fall back to assetCode
    if (!accepted.includes(':')) {
      return accepted === assetCode;
    }
    // Match by asset code portion of canonical ID for backward compatibility
    return accepted.split(':')[0] === assetCode;
  });
  if (!isTokenAccepted) {
    throw toServiceError(
      `Token ${tokenId} is not accepted by this campaign.`,
      400,
      'INVALID_ASSET',
    );
  }

  const progress = calculateProgress(campaign, undefined, 0); // avoid DB count query since we only need canPledge
  if (!progress.canPledge) {
    throw toServiceError('Campaign is no longer accepting pledges.', 400, 'INVALID_CAMPAIGN_STATE');
  }

  const createdAt = nowInSeconds();
  const roundedAmount = normalizePledgeAmount(input.amount);

  runCampaignTransaction(
    'addPledge',
    campaignId,
    (tx) => {
      const currentCampaign = getCampaign(campaignId, { skipBalances: true });
      if (!currentCampaign || !calculateProgress(currentCampaign, undefined, 0).canPledge) {
        throw toServiceError(
          'Campaign is no longer accepting pledges.',
          400,
          'INVALID_CAMPAIGN_STATE',
        );
      }
      const currentTokenAccepted = currentCampaign.acceptedTokens.some((accepted) => {
        if (accepted === tokenId) return true;
        if (!accepted.includes(':')) return accepted === assetCode;
        return accepted.split(':')[0] === assetCode;
      });
      if (!currentTokenAccepted) {
        throw toServiceError(
          `Token ${tokenId} is not accepted by this campaign.`,
          400,
          'INVALID_ASSET',
        );
      }

      // Re-check contributor limit within transaction to prevent race conditions
      const existingPledged = getContributorPledgedTotal(campaignId, input.contributor);
      if (
        currentCampaign.maxPerContributor !== undefined &&
        currentCampaign.maxPerContributor > 0
      ) {
        if (existingPledged + roundedAmount > currentCampaign.maxPerContributor) {
          throw toServiceError(
            'Pledge exceeds maximum allowed per contributor.',
            400,
            'MAX_PER_CONTRIBUTOR_EXCEEDED',
          );
        }
      }

      // Re-check campaign funding cap within transaction
      if (!getCampaignPledgedAmountStmt) {
        getCampaignPledgedAmountStmt = db.prepare(
          `SELECT pledged_amount FROM campaigns WHERE id = ?`,
        );
      }
      const currentPledgedAmount = getCampaignPledgedAmountStmt!.get(campaignId) as {
        pledged_amount: number;
      };
      const nextPledgedAmount = round(currentPledgedAmount.pledged_amount + roundedAmount);
      if (nextPledgedAmount > currentCampaign.targetAmount) {
        throw toServiceError(
          'Pledge exceeds campaign funding cap.',
          400,
          'CAMPAIGN_FUNDING_CAP_EXCEEDED',
        );
      }

      if (!addPledgeInsertStmt) {
        addPledgeInsertStmt = db.prepare(
          `INSERT INTO pledges (campaign_id, contributor, amount, asset_code, created_at, refunded_at, transaction_hash)
           VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
        );
      }
      addPledgeInsertStmt!.run(campaignId, input.contributor, roundedAmount, assetCode, createdAt);
      tx.recordWrite('pledges_insert');

      if (!updateCampaignPledgedAmountStmt) {
        updateCampaignPledgedAmountStmt = db.prepare(
          `UPDATE campaigns SET pledged_amount = pledged_amount + ? WHERE id = ?`,
        );
      }
      updateCampaignPledgedAmountStmt!.run(roundedAmount, campaignId);
      tx.recordWrite('campaigns_pledged_amount_update');

      recordEvent(
        campaignId,
        'pledged',
        createdAt,
        input.contributor,
        roundedAmount,
        {
          newTotalPledged: nextPledgedAmount,
          assetCode,
          source: 'backend-mvp',
        },
        { source: 'local' } as BlockchainMetadata,
      );
      tx.recordWrite('campaign_events_insert');

      // Check if contributor has reached their limit and record event
      if (
        currentCampaign.maxPerContributor !== undefined &&
        currentCampaign.maxPerContributor > 0
      ) {
        const newContributorTotal = round(
          getContributorPledgedTotal(campaignId, input.contributor),
        );
        if (newContributorTotal >= currentCampaign.maxPerContributor) {
          recordEvent(
            campaignId,
            'pledge_limit_reached',
            createdAt,
            input.contributor,
            newContributorTotal,
            {
              maxPerContributor: currentCampaign.maxPerContributor,
              assetCode,
            },
            { source: 'local' } as BlockchainMetadata,
          );
          tx.recordWrite('campaign_events_limit_insert');
        }
      }
    },
    { immediate: true },
  );

  // Post-commit consistency pass (issue #1448): the pledge row, the
  // denormalized pledged_amount, and the event were written atomically, but
  // drift left by an earlier partial failure could still exist. Reconciling
  // the stored total against the pledges table keeps the response, the
  // stored state, and the remaining allowance (targetAmount - pledgedAmount
  // and the contributor cap remainder) in agreement — the repair is
  // idempotent, so concurrent or retried pledges cannot duplicate effects.
  reconcileCampaignPledgeTotals(campaignId);

  return getCampaign(campaignId)!;
}

/**
 * Reconciles an on-chain Soroban pledge into the local database, deduplicating by transaction hash.
 *
 * @param campaignId - The ID of the campaign the pledge belongs to.
 * @param input - The reconciled pledge payload including a mandatory `transactionHash`.
 * @returns The updated {@link CampaignRecord} after the pledge is applied (or the existing record if already reconciled).
 * @throws {ServiceError} 409 `TRANSACTION_HASH_CONFLICT` if the tx hash belongs to a different campaign.
 * @throws {ServiceError} 404 `NOT_FOUND` if the campaign does not exist.
 * @throws {ServiceError} 400 `INVALID_CAMPAIGN_STATE` if the campaign is no longer accepting pledges.
 * @throws {ServiceError} 400 `MAX_PER_CONTRIBUTOR_EXCEEDED` if the contributor limit is breached.
 * @throws {ServiceError} 400 `CAMPAIGN_FUNDING_CAP_EXCEEDED` if the pledge would exceed the target amount.
 */
export interface ReconcileOnChainPledgeResult {
  campaign: CampaignRecord;
  existing: boolean;
}

export function reconcileOnChainPledge(
  campaignId: string,
  input: ReconciledPledgeInput,
): ReconcileOnChainPledgeResult {
  const db = getDb();
  ensurePreparedStatementsForCurrentDb(db);
  const existingPledge = getPledgeByTransactionHash(input.transactionHash);
  if (existingPledge) {
    if (existingPledge.campaignId !== campaignId) {
      throw toServiceError(
        'transactionHash already belongs to a different campaign.',
        409,
        'TRANSACTION_HASH_CONFLICT',
      );
    }

    return { campaign: getCampaign(campaignId)!, existing: true };
  }

  const campaign = getCampaign(campaignId, { skipBalances: true });
  if (!campaign) {
    throw toServiceError('Campaign not found.', 404, 'NOT_FOUND');
  }

  const createdAt = input.confirmedAt ?? nowInSeconds();
  const roundedAmount = normalizePledgeAmount(input.amount);
  const assetCode = (input.assetCode || campaign.assetCode).toUpperCase();
  const tokenId = input.tokenId || assetCode;

  const isTokenAccepted = campaign.acceptedTokens.some((accepted) => {
    if (accepted === tokenId) return true;
    if (!accepted.includes(':')) {
      return accepted === assetCode;
    }
    return accepted.split(':')[0] === assetCode;
  });
  if (!isTokenAccepted) {
    throw toServiceError(
      `Token ${tokenId} is not accepted by this campaign.`,
      400,
      'INVALID_ASSET',
    );
  }

  const progress = calculateProgress(campaign, undefined, 0); // avoid DB count query since we only need canPledge
  if (!progress.canPledge) {
    throw toServiceError('Campaign is no longer accepting pledges.', 400, 'INVALID_CAMPAIGN_STATE');
  }

  const insertedNewPledge = runCampaignTransaction(
    'reconcileOnChainPledge',
    campaignId,
    (tx) => {
      const currentCampaign = getCampaign(campaignId, { skipBalances: true });
      if (!currentCampaign || !calculateProgress(currentCampaign, undefined, 0).canPledge) {
        throw toServiceError(
          'Campaign is no longer accepting pledges.',
          400,
          'INVALID_CAMPAIGN_STATE',
        );
      }

      const currentTokenAccepted = currentCampaign.acceptedTokens.some((accepted) => {
        if (accepted === tokenId) return true;
        if (!accepted.includes(':')) return accepted === assetCode;
        return accepted.split(':')[0] === assetCode;
      });
      if (!currentTokenAccepted) {
        throw toServiceError(
          `Token ${tokenId} is not accepted by this campaign.`,
          400,
          'INVALID_ASSET',
        );
      }

      // Re-check contributor limit within transaction to prevent race conditions
      const existingPledged = getContributorPledgedTotal(campaignId, input.contributor);
      if (
        currentCampaign.maxPerContributor !== undefined &&
        currentCampaign.maxPerContributor > 0
      ) {
        if (existingPledged + roundedAmount > currentCampaign.maxPerContributor) {
          throw toServiceError(
            'Pledge exceeds maximum allowed per contributor.',
            400,
            'MAX_PER_CONTRIBUTOR_EXCEEDED',
          );
        }
      }

      // Re-check campaign funding cap within transaction
      if (!getCampaignPledgedAmountStmt) {
        getCampaignPledgedAmountStmt = db.prepare(
          `SELECT pledged_amount FROM campaigns WHERE id = ?`,
        );
      }
      const currentPledgedAmount = getCampaignPledgedAmountStmt!.get(campaignId) as {
        pledged_amount: number;
      };
      const nextPledgedAmount = round(currentPledgedAmount.pledged_amount + roundedAmount);
      if (nextPledgedAmount > currentCampaign.targetAmount) {
        throw toServiceError(
          'Pledge exceeds campaign funding cap.',
          400,
          'CAMPAIGN_FUNDING_CAP_EXCEEDED',
        );
      }

      if (!reconcileOnChainPledgeInsertStmt) {
        reconcileOnChainPledgeInsertStmt = db.prepare(
          `INSERT OR IGNORE INTO pledges (
          campaign_id, contributor, amount, asset_code, token_id, created_at, refunded_at, transaction_hash
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
        );
      }
      const result = reconcileOnChainPledgeInsertStmt!.run(
        campaignId,
        input.contributor,
        roundedAmount,
        assetCode,
        tokenId,
        createdAt,
        input.transactionHash,
      );

      if (result.changes === 0) {
        const duplicatePledge = getPledgeByTransactionHash(input.transactionHash);
        if (!duplicatePledge) {
          throw toServiceError(
            'Failed to reconcile pledge due to database conflict.',
            500,
            'DB_CONFLICT',
          );
        }

        if (duplicatePledge.campaignId !== campaignId) {
          throw toServiceError(
            'transactionHash already belongs to a different campaign.',
            409,
            'TRANSACTION_HASH_CONFLICT',
          );
        }

        return false;
      }
      tx.recordWrite('pledges_insert');

      if (!updateCampaignPledgedAmountStmt) {
        updateCampaignPledgedAmountStmt = db.prepare(
          `UPDATE campaigns SET pledged_amount = pledged_amount + ? WHERE id = ?`,
        );
      }
      updateCampaignPledgedAmountStmt!.run(roundedAmount, campaignId);
      tx.recordWrite('campaigns_pledged_amount_update');

      recordEvent(
        campaignId,
        'pledged',
        createdAt,
        input.contributor,
        roundedAmount,
        {
          newTotalPledged: nextPledgedAmount,
          assetCode: assetCode,
          onChain: true,
          reconciled: true,
        },
        {
          source: 'soroban',
          txHash: input.transactionHash,
        } as BlockchainMetadata,
      );
      tx.recordWrite('campaign_events_insert');

      if (currentCampaign.creator !== input.contributor) {
        createNotification({
          campaignId,
          type: 'new_pledge',
          title: `New on-chain pledge on "${currentCampaign.title}"`,
          body: `${input.contributor.slice(0, 8)}… pledged ${roundedAmount} ${assetCode} (on-chain)`,
          targetWallet: currentCampaign.creator,
          actorWallet: input.contributor,
        });
      }

      const wasFunded = currentCampaign.pledgedAmount >= currentCampaign.targetAmount;
      const isFunded = nextPledgedAmount >= campaign.targetAmount;
      if (!wasFunded && isFunded) {
        void dispatchWebhook('campaign_funded', campaignId, {
          pledgedAmount: nextPledgedAmount,
          targetAmount: currentCampaign.targetAmount,
          assetCode,
          onChain: true,
        });
        createNotification({
          campaignId,
          type: 'campaign_funded',
          title: `"${currentCampaign.title}" is funded!`,
          body: `Campaign reached its goal of ${currentCampaign.targetAmount} ${assetCode}`,
          targetWallet: currentCampaign.creator,
        });
      }

      return true;
    },
    { immediate: true },
  );

  // Same post-commit consistency pass as addPledge (issue #1448): verify the
  // stored pledged total against the pledges table so the response reflects
  // the reconciled state even if earlier drift existed.
  if (insertedNewPledge) {
    reconcileCampaignPledgeTotals(campaignId);
  }

  return {
    campaign: getCampaign(campaignId)!,
    existing: !insertedNewPledge,
  };
}

/**
 * Returns aggregated statistics across all campaigns and pledges.
 *
 * @param at - Unix timestamp (seconds) used to classify campaign statuses; defaults to now.
 * @returns A {@link GlobalStats} object with total campaigns, per-status counts, total pledged, and unique contributor count.
 */
export function getGlobalStats(at = nowInMilliseconds()): GlobalStats {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT
        COUNT(*) AS total_campaigns,
        SUM(CASE WHEN claimed_at IS NOT NULL THEN 1 ELSE 0 END) AS claimed_count,
        SUM(CASE WHEN claimed_at IS NULL AND pledged_amount >= target_amount THEN 1 ELSE 0 END) AS funded_count,
        SUM(CASE WHEN claimed_at IS NULL AND pledged_amount < target_amount AND deadline * 1000 < ? THEN 1 ELSE 0 END) AS failed_count,
        SUM(CASE WHEN claimed_at IS NULL AND pledged_amount < target_amount AND deadline * 1000 >= ? THEN 1 ELSE 0 END) AS open_count,
        COALESCE(SUM(pledged_amount), 0) AS total_pledged,
        COALESCE(AVG(CASE WHEN target_amount > 0 THEN (pledged_amount / target_amount) * 100 ELSE NULL END), 0) AS avg_funding_rate_pct
      FROM campaigns`,
    )
    .get(at, at) as {
    total_campaigns: number;
    claimed_count: number;
    funded_count: number;
    failed_count: number;
    open_count: number;
    total_pledged: number;
    avg_funding_rate_pct: number;
  };

  const pledgeRow = db
    .prepare(
      `SELECT
        COUNT(DISTINCT contributor) AS total_contributors,
        COALESCE(SUM(CASE WHEN UPPER(asset_code) = 'USDC' THEN amount ELSE 0 END), 0) AS total_usdc,
        COALESCE(SUM(CASE WHEN UPPER(asset_code) = 'XLM' THEN amount ELSE 0 END), 0) AS total_xlm
       FROM pledges
       WHERE refunded_at IS NULL`,
    )
    .get() as {
    total_contributors: number;
    total_usdc: number;
    total_xlm: number;
  };

  return {
    totalCampaigns: row.total_campaigns ?? 0,
    campaignCountByStatus: {
      open: row.open_count ?? 0,
      funded: row.funded_count ?? 0,
      claimed: row.claimed_count ?? 0,
      failed: row.failed_count ?? 0,
    },
    totalPledgedAmount: round(row.total_pledged ?? 0),
    totalPledgedUsdc: round(pledgeRow?.total_usdc ?? 0),
    totalPledgedXlm: round(pledgeRow?.total_xlm ?? 0),
    totalContributors: pledgeRow?.total_contributors ?? 0,
    avgFundingRatePct: round(row.avg_funding_rate_pct ?? 0),
  };
}

export interface ReconciledClaimInput {
  creator: string;
  transactionHash: string;
  confirmedAt?: number;
}

function reconcileOnChainClaim(campaignId: string, input: ReconciledClaimInput): CampaignRecord {
  const campaign = getCampaign(campaignId);
  if (!campaign) {
    throw toServiceError('Campaign not found.', 404, 'NOT_FOUND');
  }
  if (campaign.creator !== input.creator) {
    throw toServiceError('Only the campaign creator can claim funds.', 403, 'FORBIDDEN');
  }

  if (campaign.claimedAt) {
    throw toServiceError('Campaign already claimed.', 409, 'CAMPAIGN_ALREADY_CLAIMED');
  }

  const progress = calculateProgress(campaign);
  if (!progress.canClaim) {
    throw toServiceError('Campaign cannot be claimed yet.', 400, 'INVALID_CAMPAIGN_STATE');
  }

  const claimedAt = input.confirmedAt ?? nowInSeconds();
  const db = getDb();

  runCampaignTransaction('reconcileOnChainClaim', campaignId, (tx) => {
    // The claimed_at write is guarded so a claim that loses a race against a
    // concurrent or retried claim writes nothing: the second UPDATE matches
    // zero rows and the transaction rolls back before the event is recorded
    // (issue #1457). The pre-transaction check above stays as the fast path.
    const changes = db
      .prepare(`UPDATE campaigns SET claimed_at = ? WHERE id = ? AND claimed_at IS NULL`)
      .run(claimedAt, campaignId);
    if (changes.changes === 0) {
      throw toServiceError('Campaign already claimed.', 409, 'CAMPAIGN_ALREADY_CLAIMED');
    }
    tx.recordWrite('campaigns_claimed_at_update');

    recordEvent(
      campaignId,
      'claimed',
      claimedAt,
      input.creator,
      campaign.pledgedAmount,
      { targetAmount: campaign.targetAmount },
      {
        source: 'soroban',
        txHash: input.transactionHash,
      } as BlockchainMetadata,
    );
    tx.recordWrite('campaign_events_insert');

    void dispatchWebhook('vault_claimed', campaignId, {
      creator: input.creator,
      claimedAmount: campaign.pledgedAmount,
      transactionHash: input.transactionHash,
      confirmedAt: claimedAt,
    });
  });

  return getCampaign(campaignId)!;
}

/**
 * Claims the funded balance of a campaign for its creator by reconciling an on-chain Soroban transaction.
 *
 * @param campaignId - The ID of the campaign to claim.
 * @param input - Claim payload with `creator` address and on-chain `transactionHash`.
 * @returns The updated {@link CampaignRecord} with `claimedAt` set.
 * @throws {ServiceError} 404 `NOT_FOUND` if the campaign does not exist.
 * @throws {ServiceError} 403 `FORBIDDEN` if the caller is not the campaign creator.
 * @throws {ServiceError} 400 `INVALID_CAMPAIGN_STATE` if the campaign cannot be claimed yet.
 */
export function claimCampaign(campaignId: string, input: ReconciledClaimInput): CampaignRecord {
  return reconcileOnChainClaim(campaignId, input);
}

/**
 * Soft-deletes (archives) a campaign by setting its `deleted_at` timestamp.
 * The record, its pledges, and its event history remain in the database
 * untouched but the campaign is excluded from the default campaign list.
 *
 * @param campaignId - The unique campaign identifier.
 * @returns The updated {@link CampaignRecord} with `deletedAt` set.
 * @throws {ServiceError} 404 `NOT_FOUND` if the campaign does not exist.
 * @throws {ServiceError} 409 `ALREADY_DELETED` if the campaign has already been soft-deleted.
 */
export function softDeleteCampaign(campaignId: string): CampaignRecord {
  const db = getDb();
  const campaign = getCampaign(campaignId);
  if (!campaign) {
    throw toServiceError('Campaign not found.', 404, 'NOT_FOUND');
  }
  if (campaign.deletedAt) {
    throw toServiceError('Campaign already soft-deleted.', 409, 'ALREADY_DELETED');
  }

  const deletedAt = nowInSeconds();
  // Explicit transaction: soft-delete UPDATE + archived event commit together
  // so partial failure leaves no inconsistent lifecycle state (#870).
  runCampaignTransaction('softDeleteCampaign', campaignId, (tx) => {
    const changes = db
      .prepare(`UPDATE campaigns SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL`)
      .run(deletedAt, campaignId);

    if (changes.changes === 0) {
      throw toServiceError('Campaign not found or already deleted.', 404, 'NOT_FOUND');
    }
    tx.recordWrite('campaigns_soft_delete_update');

    recordEvent(campaignId, 'archived', deletedAt, campaign.creator);
    tx.recordWrite('campaign_events_insert');
  });

  return getCampaign(campaignId)!;
}

/**
 * Restores a previously archived (soft-deleted) campaign, clearing `deleted_at`
 * so it reappears in the default campaign list. Pledges and history are untouched.
 *
 * @param campaignId - The unique campaign identifier.
 * @returns The updated {@link CampaignRecord} with `deletedAt` cleared.
 * @throws {ServiceError} 404 `NOT_FOUND` if the campaign does not exist.
 * @throws {ServiceError} 409 `NOT_ARCHIVED` if the campaign is not currently archived.
 */
export function restoreCampaign(campaignId: string): CampaignRecord {
  const db = getDb();
  const campaign = getCampaign(campaignId);
  if (!campaign) {
    throw toServiceError('Campaign not found.', 404, 'NOT_FOUND');
  }
  if (!campaign.deletedAt) {
    throw toServiceError('Campaign is not archived.', 409, 'NOT_ARCHIVED');
  }

  const restoredAt = nowInSeconds();
  // Explicit transaction: restore UPDATE + restored event commit together
  // so mid-operation failures leave no partial archived/restored state (#870).
  runCampaignTransaction('restoreCampaign', campaignId, (tx) => {
    const changes = db
      .prepare(`UPDATE campaigns SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL`)
      .run(campaignId);

    if (changes.changes === 0) {
      throw toServiceError('Campaign not found or not archived.', 404, 'NOT_FOUND');
    }
    tx.recordWrite('campaigns_restore_update');

    recordEvent(campaignId, 'restored', restoredAt, campaign.creator);
    tx.recordWrite('campaign_events_insert');
  });

  return getCampaign(campaignId)!;
}

/**
 * Marks all active pledges for a contributor as refunded and decrements the campaign's pledged total.
 *
 * @param campaignId - The ID of the campaign containing the pledges to refund.
 * @param contributor - The wallet address of the contributor to refund.
 * @param reconciliation - Optional on-chain reconciliation data (tx hash, ledger info, contract ID).
 * @returns An object with the updated {@link CampaignRecord} and the total `refundedAmount`.
 * @throws {ServiceError} 404 `NOT_FOUND` if the campaign or any refundable pledges do not exist.
 * @throws {ServiceError} 400 `INVALID_CAMPAIGN_STATE` if refunds are not available for this campaign.
 */
export function refundContributor(
  campaignId: string,
  contributor: string,
  reconciliation?: RefundReconciliationInput,
): {
  campaign: CampaignRecord;
  refundedAmount: number;
} {
  const db = getDb();
  const campaign = getCampaign(campaignId);
  if (!campaign) {
    throw toServiceError('Campaign not found.', 404, 'NOT_FOUND');
  }

  const progress = calculateProgress(campaign);
  if (!progress.canRefund) {
    throw toServiceError(
      'Refunds are not available for this campaign.',
      400,
      'INVALID_CAMPAIGN_STATE',
    );
  }

  const refundablePledges = db
    .prepare(
      `SELECT * FROM pledges
       WHERE campaign_id = ? AND contributor = ? AND refunded_at IS NULL
       ORDER BY created_at ASC, id ASC`,
    )
    .all(campaignId, contributor) as PledgeRow[];

  if (refundablePledges.length === 0) {
    throw toServiceError('No refundable pledges found for this contributor.', 404, 'NOT_FOUND');
  }

  const refundedAmount = round(refundablePledges.reduce((sum, pledge) => sum + pledge.amount, 0));
  const refundedAt = reconciliation?.createdAt ?? nowInSeconds();

  // Wrap all state mutations in an explicit transaction so that a mid-operation
  // failure (e.g. the campaign balance update or event insert failing) leaves no
  // partial state behind.  Both the pledge rows and the campaign total must be
  // updated together; if either step fails the entire operation rolls back and
  // the caller can safely retry.
  runCampaignTransaction('refundContributor', campaignId, (tx) => {
    db.prepare(
      `UPDATE pledges SET refunded_at = ? WHERE campaign_id = ? AND contributor = ? AND refunded_at IS NULL`,
    ).run(refundedAt, campaignId, contributor);
    tx.recordWrite('pledges_refund_update');

    db.prepare(`UPDATE campaigns SET pledged_amount = pledged_amount - ? WHERE id = ?`).run(
      refundedAmount,
      campaignId,
    );
    tx.recordWrite('campaigns_pledged_amount_update');

    recordEvent(campaignId, 'refunded', refundedAt, contributor, refundedAmount, {
      refundedPledgeCount: refundablePledges.length,
      refundSource: reconciliation?.source ?? 'local',
      txHash: reconciliation?.txHash,
      contractId: reconciliation?.contractId,
      networkPassphrase: reconciliation?.networkPassphrase,
      rpcUrl: reconciliation?.rpcUrl,
      walletAddress: reconciliation?.walletAddress,
      ledger: reconciliation?.ledger,
      latestLedger: reconciliation?.latestLedger,
    });
    tx.recordWrite('campaign_events_insert');
  });

  void dispatchWebhook('pledge_refunded', campaignId, {
    contributor,
    refundedAmount,
    refundedPledgeCount: refundablePledges.length,
    refundedAt,
  });
  createNotification({
    campaignId,
    type: 'refund_available',
    title: `Refund processed for "${campaign.title}"`,
    body: `${refundedAmount} ${campaign.assetCode} has been refunded to your wallet`,
    targetWallet: contributor,
  });

  return {
    campaign: getCampaign(campaignId)!,
    refundedAmount,
  };
}

/**
 * Retrieves the top contributors globally, ranked by total pledged amount.
 *
 * @param limit - Maximum number of top contributors to return (default: 10).
 * @returns An array of {@link LeaderboardEntry} objects sorted by total pledged amount (descending).
 */
/**
 * Returns per-token pledged balances for a campaign (non-refunded only).
 * Maps asset_code → total pledged amount for that token.
 */
export function getCampaignTokenBalances(campaignId: string): Record<string, number> {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT COALESCE(token_id, asset_code) AS token_id, COALESCE(SUM(amount), 0) AS balance
       FROM pledges
       WHERE campaign_id = ? AND refunded_at IS NULL
       GROUP BY COALESCE(token_id, asset_code)`,
    )
    .all(campaignId) as Array<{ token_id: string; balance: number }>;

  const result: Record<string, number> = {};
  for (const row of rows) {
    result[row.token_id] = round(row.balance);
  }
  return result;
}

/**
 * Partially updates a campaign record (title, description, metadata).
 * Used internally and by the event indexer to apply on-chain metadata changes.
 */
export function updateCampaign(
  campaignId: string,
  patch: Partial<Pick<CampaignRecord, 'title' | 'description' | 'metadata'>>,
): CampaignRecord {
  const db = getDb();
  const campaign = getCampaign(campaignId);
  if (!campaign) {
    throw Object.assign(new Error(`Campaign ${campaignId} not found`), {
      code: 'CAMPAIGN_NOT_FOUND',
    });
  }

  const updates: string[] = [];
  const params: unknown[] = [];

  if (patch.title !== undefined) {
    updates.push('title = ?');
    params.push(patch.title);
  }
  if (patch.description !== undefined) {
    updates.push('description = ?');
    params.push(patch.description);
  }
  if (patch.metadata !== undefined) {
    updates.push('metadata_json = ?');
    params.push(JSON.stringify(patch.metadata));
  }

  if (updates.length > 0) {
    params.push(campaignId);
    db.prepare(`UPDATE campaigns SET ${updates.join(', ')} WHERE id = ?`).run(...params);
  }

  return getCampaign(campaignId)!;
}

/**
 * Updates the campaign's metadata string as recorded on-chain.
 * Called by the event indexer when a MetadataUpdated event is received.
 */
export function updateCampaignMetadata(campaignId: string, newMetadata: string): void {
  const db = getDb();
  const campaign = getCampaign(campaignId);
  if (!campaign) return;

  const existing = campaign.metadata ?? {};
  const updated = { ...existing, onChainMetadata: newMetadata };
  db.prepare(`UPDATE campaigns SET metadata_json = ? WHERE id = ?`).run(
    JSON.stringify(updated),
    campaignId,
  );
}

export interface TrendingCampaignEntry {
  campaign: CampaignRecord;
  progress: CampaignProgress;
  pledgeVelocity: number; // pledges in last 24h / hours the campaign has been open
  recentPledgeCount: number; // raw count of non-refunded pledges in last 24h
}

/**
 * Returns the top 10 open campaigns ranked by pledge velocity.
 *
 * Velocity = (non-refunded pledges in last 24h) / hours the campaign has been open.
 * Only campaigns that are currently open (not funded, claimed, or failed) are included.
 *
 * @param limit - Maximum number of trending campaigns to return (default: 10).
 * @returns An array of {@link TrendingCampaignEntry} objects sorted by velocity descending.
 */
export function getTrendingCampaigns(limit = 10): TrendingCampaignEntry[] {
  const db = getDb();
  const now = nowInSeconds();
  const window24h = now - 86400; // 24 hours ago in unix seconds

  // Fetch open campaigns with their 24h pledge counts in one query.
  // "Open" = deadline in the future, not claimed, not yet at target (funded).
  // deleted_at IS NULL is always enforced.
  const rows = db
    .prepare(
      `SELECT
         c.*,
         COUNT(p.id) AS recent_pledge_count
       FROM campaigns c
       LEFT JOIN pledges p
         ON p.campaign_id = c.id
         AND p.refunded_at IS NULL
         AND p.created_at >= ?
       WHERE c.deleted_at IS NULL
         AND c.claimed_at IS NULL
         AND c.pledged_amount < c.target_amount
         AND c.deadline > ?
       GROUP BY c.id
       ORDER BY recent_pledge_count DESC, c.pledged_amount DESC
       LIMIT ?`,
    )
    .all(window24h, now, limit) as Array<CampaignRow & { recent_pledge_count: number }>;

  return rows.map((row) => {
    const { recent_pledge_count, ...campaignRow } = row;
    const campaign = rowToCampaign(campaignRow as CampaignRow);

    // hoursOpen: at least 1 hour floor to avoid division-by-zero on brand-new campaigns
    const hoursOpen = Math.max(1, (now - campaign.createdAt) / 3600);
    const pledgeVelocity = Number((recent_pledge_count / hoursOpen).toFixed(4));

    return {
      campaign,
      progress: calculateProgress(campaign, now),
      pledgeVelocity,
      recentPledgeCount: recent_pledge_count,
    };
  });
}

export function getTopContributors(limit: number = 10): LeaderboardEntry[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT 
         contributor,
         COALESCE(SUM(amount), 0) AS total_pledged,
         COUNT(DISTINCT campaign_id) AS campaign_count,
         COALESCE(AVG(amount), 0) AS avg_pledge
       FROM pledges
       WHERE refunded_at IS NULL
       GROUP BY contributor
       ORDER BY total_pledged DESC
       LIMIT ?`,
    )
    .all(limit) as Array<{
    contributor: string;
    total_pledged: number;
    campaign_count: number;
    avg_pledge: number;
  }>;

  return rows.map((row, index) => ({
    rank: index + 1,
    contributor: row.contributor,
    totalPledged: round(row.total_pledged),
    campaignCount: row.campaign_count,
    averagePledgeAmount: round(row.avg_pledge),
  }));
}

export interface CampaignAnalytics {
  fundingGap: number;
  status: CampaignStatus;
  percentFunded: number;
  pledgeCount: number;
  /**
   * Distinct contributors with money still in the campaign. Fully refunded
   * contributions are counted by `pledgeCount` but not here, so a contributor
   * who was refunded does not distort "who is currently funding this".
   */
  contributorCount: number;
}

/**
 * Computes basic analytics for a campaign.
 *
 * Read-only: every value is derived from the campaign row, its active pledges,
 * and the contributor rollup, so it never writes or fixes up state.
 *
 * @param campaignId - The unique campaign identifier.
 * @returns A {@link CampaignAnalytics} object with computed metrics, or undefined if campaign doesn't exist.
 */
export function getCampaignAnalytics(campaignId: string): CampaignAnalytics | undefined {
  const campaign = getCampaign(campaignId);
  if (!campaign) {
    return undefined;
  }

  const progress = calculateProgress(campaign);
  const contributorCount = getContributorSummary(campaignId).filter(
    (contributor) => !contributor.isFullyRefunded,
  ).length;

  return {
    fundingGap: round(Math.max(0, campaign.targetAmount - campaign.pledgedAmount)),
    status: progress.status,
    percentFunded: progress.percentFunded,
    pledgeCount: progress.pledgeCount,
    contributorCount,
  };
}
