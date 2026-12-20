/**
 * Bounded retry for transient storage failures (issue #1442).
 *
 * The campaign detail read model performs several SQLite reads per request.
 * A momentarily locked database (`SQLITE_BUSY`, `SQLITE_LOCKED`) is transient:
 * retrying a bounded number of times lets the request recover instead of
 * surfacing a 500. Any other error — including permanent ones like a missing
 * table — stops immediately, so callers keep a clear failure boundary.
 */

export interface BoundedRetryOptions {
  /** Total attempts including the first. Defaults to 3. */
  maxAttempts?: number;
  /** Delay before attempt N+1 is `baseDelayMs * N`. Defaults to 5ms. */
  baseDelayMs?: number;
  /** Predicate deciding whether an error is worth retrying. */
  retryOn?: (error: unknown) => boolean;
}

/** True for SQLite lock/busy errors that a short retry can plausibly resolve. */
export function isTransientSqliteError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && /^(SQLITE_BUSY|SQLITE_LOCKED)/.test(code);
}

function sleepSync(ms: number): void {
  // better-sqlite3 is synchronous, so the retry delay must block the thread.
  // Atomics.wait is the only synchronous sleep available; the buffer is
  // private to this call and never shared.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Runs `fn` up to `maxAttempts` times while it throws a retryable error.
 * Non-retryable errors and exhausted attempts rethrow the original error —
 * there is no silent fallback, so callers keep a clear stop.
 */
export function withBoundedRetry<T>(fn: () => T, options: BoundedRetryOptions = {}): T {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 5);
  const retryOn = options.retryOn ?? isTransientSqliteError;

  for (let attempt = 1; ; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      if (attempt >= maxAttempts || !retryOn(error)) {
        throw error;
      }
      sleepSync(baseDelayMs * attempt);
    }
  }
}
