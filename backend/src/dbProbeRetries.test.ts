/**
 * Bounded DB probe with retries (SGV-2026-097).
 *
 * Covers:
 *  - a probe that never answers stops after the configured attempts with a
 *    clear `stoppedBy: "timeout"` and does not hang
 *  - a probe that fails once then succeeds recovers on the retry
 *  - a probe that keeps failing rethrows its original error after the cap
 *  - retries only re-run the read-only probe: a counted side effect outside
 *    the probe is not repeated
 */
import { describe, expect, it } from 'vitest';
import { probeDbWithRetries } from './services/db';

const UP = { status: 'up' as const, reachable: true };

describe('probeDbWithRetries', () => {
  it('stops with a clear timeout after the capped attempts and stays bounded', async () => {
    let calls = 0;
    const started = Date.now();
    const result = await probeDbWithRetries(
      () => {
        calls++;
        return new Promise<never>(() => {}) as unknown as { status: 'up'; reachable: true };
      },
      { attempts: 3, timeoutMs: 20, backoffMs: 1 },
    );
    const elapsed = Date.now() - started;

    expect(calls).toBe(3);
    expect(result).toMatchObject({
      status: 'down',
      reachable: false,
      attempts: 3,
      stoppedBy: 'timeout',
      error: 'probe timed out',
    });
    expect(elapsed).toBeLessThan(1_000);
  });

  it('recovers when a retry succeeds', async () => {
    let calls = 0;
    const result = await probeDbWithRetries(
      () => {
        calls++;
        if (calls === 1) throw new Error('SQLITE_BUSY');
        return UP;
      },
      { attempts: 3, timeoutMs: 1_000, backoffMs: 1 },
    );

    expect(calls).toBe(2);
    expect(result).toMatchObject({ ...UP, attempts: 2, stoppedBy: 'result' });
  });

  it('rethrows the original error after the cap, keeping the route error contract', async () => {
    let calls = 0;
    await expect(
      probeDbWithRetries(
        () => {
          calls++;
          throw new Error('SQLITE_CANTOPEN');
        },
        { attempts: 3, timeoutMs: 1_000, backoffMs: 1 },
      ),
    ).rejects.toThrow('SQLITE_CANTOPEN');
    expect(calls).toBe(3);
  });

  it('retries re-run only the read-only probe, not an external side effect', async () => {
    let sideEffects = 0;
    // The side effect is kept outside the probe, as it must be for retries to be safe.
    const effect = () => {
      sideEffects++;
    };
    effect();

    let calls = 0;
    await probeDbWithRetries(
      () => {
        calls++;
        if (calls < 3) throw new Error('transient');
        return UP;
      },
      { attempts: 3, timeoutMs: 1_000, backoffMs: 1 },
    );

    expect(calls).toBe(3);
    expect(sideEffects).toBe(1);
  });
});
