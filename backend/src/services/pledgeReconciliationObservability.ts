import { config } from '../config';
import { logInfo, logLine } from '../logger';
import { getRequestId } from '../requestContext';
import { redactReference } from './indexerBackfill';

/**
 * Observable outcomes for on-chain pledge reconciliation (issue #1454).
 *
 * - `success`  — a reconciled pledge was recorded (or an identical resubmission
 *   was recognised as already applied).
 * - `rejected` — reconciliation was refused: unknown campaign, duplicate
 *   transaction hash on a different campaign, cap/state violations, etc.
 * - `rpc_timeout` — the Soroban RPC confirmation lookup timed out. The pledge
 *   transaction may already be confirmed on-chain; reconciliation is delayed,
 *   not rejected, so operators must be able to tell this apart from `rejected`.
 */
export type PledgeReconcileOutcome = 'success' | 'rejected' | 'rpc_timeout';

export type PledgeReconcileSource = 'route' | 'indexer' | 'rpc_lookup';

export interface PledgeReconcileOutcomeFields {
  outcome: PledgeReconcileOutcome;
  source: PledgeReconcileSource;
  campaignId?: string;
  transactionHash?: string;
  contributor?: string;
  existing?: boolean;
  amount?: number;
  assetCode?: string;
  ledger?: number;
  errorCode?: string;
  reason?: string;
  requestId?: string;
  rpcMethod?: string;
  startLedger?: number;
  latestLedger?: number;
  timeoutMs?: number;
}

/**
 * True when an error looks like an RPC client-side timeout (axios
 * `ECONNABORTED`, or a message reporting a timeout) rather than an RPC-level
 * rejection. Used to classify confirmation-lookup failures distinctly.
 */
export function isRpcConfirmationTimeout(error: unknown): boolean {
  if (error == null || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; message?: unknown };
  if (candidate.code === 'ECONNABORTED') return true;
  return typeof candidate.message === 'string' && /timeout/i.test(candidate.message);
}

/**
 * Emits a single structured `pledge_reconcile_outcome` record.
 *
 * All identifying context is redacted through {@link redactReference} so logs
 * never carry full campaign IDs, transaction hashes, or contributor addresses.
 * `requestId` is taken from the explicit field or the ambient request context,
 * letting operators correlate route-level outcomes with `http_request` records.
 *
 * `rpc_timeout` is logged at warn level because it is actionable (the chain
 * may already hold the pledge) but not a hard failure; `rejected` stays at
 * info level since most rejections are expected client-facing refusals.
 */
export function logPledgeReconcileOutcome(fields: PledgeReconcileOutcomeFields): void {
  const safeFields = {
    outcome: fields.outcome,
    source: fields.source,
    requestId: fields.requestId ?? getRequestId(),
    campaignRef: fields.campaignId ? redactReference(fields.campaignId) : undefined,
    txRef: fields.transactionHash ? redactReference(fields.transactionHash) : undefined,
    contributorRef: fields.contributor ? redactReference(fields.contributor) : undefined,
    existing: fields.existing,
    amount: fields.amount,
    assetCode: fields.assetCode,
    ledger: fields.ledger,
    errorCode: fields.errorCode,
    reason: fields.reason,
    rpcMethod: fields.rpcMethod,
    startLedger: fields.startLedger,
    latestLedger: fields.latestLedger,
    timeoutMs: fields.timeoutMs,
  };

  if (fields.outcome === 'rpc_timeout') {
    logLine(
      'warn',
      'pledge_reconcile_outcome',
      {
        message:
          'Soroban RPC confirmation lookup timed out; on-chain pledges may be confirmed but not yet reconciled.',
        ...safeFields,
      },
      config.logLevel,
    );
    return;
  }

  logInfo('pledge_reconcile_outcome', safeFields, config.logLevel);
}
