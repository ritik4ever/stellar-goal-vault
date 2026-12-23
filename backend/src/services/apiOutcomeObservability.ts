import { config } from '../config';
import { logInfo, logLine } from '../logger';
import { getRequestId } from '../requestContext';
import { redactReference } from './indexerBackfill';
import { isTransientSqliteError } from './boundedRetry';

/**
 * Actionable outcome records for the campaign detail and pledge creation
 * APIs (issues #1444 and #1449).
 *
 * Every request emits exactly one `api_outcome` record so operators can
 * distinguish:
 *
 * - `success` — the operation completed and its response was produced.
 * - `rejected` — the request was refused at the boundary (validation, 404,
 *   cap/state violations, idempotency conflicts). Expected client-facing
 *   outcomes; `errorCode` carries the machine-readable reason.
 * - `failed` — the operation could not complete. `failureKind` separates a
 *   `transient_timeout` (storage lock/busy exhausted after bounded retries —
 *   retry may succeed) from a `permanent` failure, so a timeout is never
 *   mistaken for a rejection.
 * - `idempotency_key_reused` — a repeated Idempotency-Key arrived with a
 *   changed request body (pledge creation only).
 *
 * All identifying context is emitted as redacted references; the request ID
 * comes from the explicit field or the ambient request context so records
 * correlate with `http_request` log lines.
 */
export type ApiOutcome = 'success' | 'rejected' | 'failed' | 'idempotency_key_reused';

export type ApiFailureKind = 'transient_timeout' | 'permanent';

export interface ApiOutcomeFields {
  api: 'campaign_detail' | 'pledge_create';
  outcome: ApiOutcome;
  campaignId?: string;
  contributor?: string;
  amount?: number;
  assetCode?: string;
  idempotencyKey?: string;
  errorCode?: string;
  reason?: string;
  cache?: 'hit' | 'miss';
  failureKind?: ApiFailureKind;
  requestId?: string;
}

export interface ClassifiedFailure {
  outcome: 'rejected' | 'failed';
  errorCode?: string;
  reason: string;
  failureKind?: ApiFailureKind;
}

/**
 * Maps a thrown route error to an outcome classification. Client-facing
 * errors (4xx) are `rejected`; transient storage timeouts exhausted after
 * bounded retries are `failed`/`transient_timeout`; everything else is
 * `failed`/`permanent`.
 */
export function classifyRouteFailure(error: unknown): ClassifiedFailure {
  const candidate = error as { code?: unknown; statusCode?: unknown; message?: unknown } | null;
  const errorCode = typeof candidate?.code === 'string' ? candidate.code : undefined;
  const reason =
    error instanceof Error ? error.message : typeof candidate?.message === 'string'
      ? candidate.message
      : String(error);

  if (isTransientSqliteError(error)) {
    return { outcome: 'failed', errorCode, reason, failureKind: 'transient_timeout' };
  }

  const statusCode = typeof candidate?.statusCode === 'number' ? candidate.statusCode : undefined;
  if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
    return { outcome: 'rejected', errorCode, reason };
  }

  return { outcome: 'failed', errorCode, reason, failureKind: 'permanent' };
}

/**
 * Emits the structured `api_outcome` record. `transient_timeout` failures
 * are logged at warn level (actionable but retryable); everything else at
 * info level since rejections are routine and permanent failures are already
 * captured by the central `request_error` log.
 */
export function logApiOutcome(fields: ApiOutcomeFields): void {
  const safeFields = {
    api: fields.api,
    outcome: fields.outcome,
    requestId: fields.requestId ?? getRequestId(),
    campaignRef: fields.campaignId ? redactReference(fields.campaignId) : undefined,
    contributorRef: fields.contributor ? redactReference(fields.contributor) : undefined,
    idempotencyKeyRef: fields.idempotencyKey
      ? redactReference(fields.idempotencyKey)
      : undefined,
    amount: fields.amount,
    assetCode: fields.assetCode,
    cache: fields.cache,
    errorCode: fields.errorCode,
    reason: fields.reason,
    failureKind: fields.failureKind,
  };

  if (fields.outcome === 'failed' && fields.failureKind === 'transient_timeout') {
    logLine(
      'warn',
      'api_outcome',
      {
        message: `Transient storage timeout exhausted bounded retries for ${fields.api}; the request may succeed on retry.`,
        ...safeFields,
      },
      config.logLevel,
    );
    return;
  }

  logInfo('api_outcome', safeFields, config.logLevel);
}
