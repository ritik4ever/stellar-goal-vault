import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, resetDbForTests, getDb } from '../db';

/**
 * Bounded-retry coverage for the Soroban `getEvents` confirmation lookup
 * (issue #1452).
 *
 * The chain may already hold a pledge while the RPC read times out. The
 * lookup retries transient failures a bounded number of times inside the
 * poll, then stops clearly by propagating to the scheduler backoff. Because
 * the read is side-effect free and the cursor only advances after events
 * are persisted, retries never duplicate a pledge, claim, refund, or
 * on-chain side effect — verified here by polling through a timeout,
 * recovering, and re-polling the same ledger range.
 */

const logInfoMock = vi.fn();
const logErrorMock = vi.fn();

vi.mock('../../logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger')>();

  return {
    ...actual,
    logInfo: logInfoMock,
    logError: logErrorMock,
  };
});

process.env.DB_PATH = ':memory:';
process.env.CONTRACT_ID = 'test-contract-id';
process.env.SOROBAN_RPC_RETRY_DELAY_MS = '0';

const CREATOR = `G${'A'.repeat(55)}`;
const CONTRIBUTOR = `G${'B'.repeat(55)}`;
const TX_HASH = 'ab'.repeat(32);

type EventIndexerModule = typeof import('../eventIndexer');
let pollSorobanEventsOnce: EventIndexerModule['pollSorobanEventsOnce'];
let isRetryableRpcError: EventIndexerModule['isRetryableRpcError'];
let createCampaign: (typeof import('../campaignStore'))['createCampaign'];
let initCampaignStore: (typeof import('../campaignStore'))['initCampaignStore'];

function timeoutError(): Error & { code: string } {
  return Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' });
}

function rpcPage(events: unknown[], latestLedger = 200) {
  return { data: { result: { latestLedger, events } } };
}

function pledgeEvent(campaignId: string, overrides: Record<string, unknown> = {}) {
  return {
    type: 'contract',
    contract_id: 'test-contract-id',
    txHash: TX_HASH,
    ledger: 100,
    ledgerCloseTime: 1_700_000_000,
    event_index: 0,
    topic: ['CampaignPledged'],
    value: {
      campaign_id: campaignId,
      contributor: CONTRIBUTOR,
      amount: 50,
      ...overrides,
    },
  };
}

function seedOpenCampaign() {
  return createCampaign({
    creator: CREATOR,
    title: 'RPC retry fixture',
    description: 'Campaign used to verify bounded RPC retry behaviour.',
    assetCode: 'USDC',
    targetAmount: 1_000,
    deadline: Math.floor(Date.now() / 1000) + 3_600,
  });
}

function pledgeRows(campaignId: string) {
  return getDb()
    .prepare(`SELECT * FROM pledges WHERE campaign_id = ?`)
    .all(campaignId) as Array<{ amount: number; transaction_hash: string | null }>;
}

function storedTotal(campaignId: string) {
  return (
    getDb()
      .prepare(`SELECT pledged_amount FROM campaigns WHERE id = ?`)
      .get(campaignId) as { pledged_amount: number }
  ).pledged_amount;
}

beforeEach(async () => {
  // eventIndexer reads CONTRACT_ID at module load, so it must be imported
  // after the env above is set; db must be (re)initialised before use.
  ({ pollSorobanEventsOnce, isRetryableRpcError } = await import('../eventIndexer'));
  ({ createCampaign, initCampaignStore } = await import('../campaignStore'));

  resetDbForTests();
  initDb();
  initCampaignStore();
  vi.clearAllMocks();
});

afterEach(() => {
  resetDbForTests();
  vi.restoreAllMocks();
});

describe('isRetryableRpcError', () => {
  it('classifies timeouts, network errors, and 429/5xx as retryable', () => {
    expect(isRetryableRpcError(timeoutError())).toBe(true);
    expect(isRetryableRpcError(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))).toBe(
      true,
    );
    expect(isRetryableRpcError({ response: { status: 503 } })).toBe(true);
    expect(isRetryableRpcError({ response: { status: 429 } })).toBe(true);
  });

  it('does not retry client errors or malformed responses', () => {
    expect(isRetryableRpcError({ response: { status: 400 } })).toBe(false);
    expect(isRetryableRpcError(new Error('soroban getEvents: malformed RPC response'))).toBe(
      false,
    );
    expect(isRetryableRpcError(null)).toBe(false);
  });
});

describe('pollSorobanEventsOnce RPC retry', () => {
  it('retries a timed-out confirmation lookup and indexes the event once', async () => {
    const axios = await import('axios');
    const postSpy = vi.spyOn(axios.default, 'post');
    const campaign = seedOpenCampaign();

    postSpy
      .mockRejectedValueOnce(timeoutError())
      .mockRejectedValueOnce(timeoutError())
      .mockResolvedValueOnce(rpcPage([pledgeEvent(campaign.id)]));

    const result = await pollSorobanEventsOnce();

    expect(result).toMatchObject({ confirmed: 1, tentative: 0, latestLedger: 200 });
    expect(postSpy).toHaveBeenCalledTimes(3);
    expect(logInfoMock).toHaveBeenCalledWith(
      'soroban_rpc_retry',
      expect.objectContaining({ rpcMethod: 'getEvents', attempt: expect.any(Number) }),
      expect.any(String),
    );

    expect(pledgeRows(campaign.id)).toHaveLength(1);
    expect(pledgeRows(campaign.id)[0].transaction_hash).toBe(TX_HASH);
    expect(storedTotal(campaign.id)).toBe(50);
  });

  it('stops clearly after bounded attempts and does not duplicate on recovery', async () => {
    const axios = await import('axios');
    const postSpy = vi.spyOn(axios.default, 'post');
    const campaign = seedOpenCampaign();
    const { getIndexerCursor } = await import('../eventIndexerCursor');
    const cursorBefore = getIndexerCursor();

    // Every attempt times out: the poll fails after the bounded number of
    // tries and the cursor does not move.
    postSpy.mockRejectedValue(timeoutError());
    await expect(pollSorobanEventsOnce()).rejects.toThrow('timeout of 10000ms exceeded');
    expect(postSpy).toHaveBeenCalledTimes(3);
    expect(getIndexerCursor()).toEqual(cursorBefore);
    expect(pledgeRows(campaign.id)).toHaveLength(0);

    // The RPC recovers and re-serves the same ledger range; the pledge is
    // indexed exactly once — the earlier timed-out attempts had no effect.
    postSpy.mockResolvedValue(rpcPage([pledgeEvent(campaign.id)]));
    const recovered = await pollSorobanEventsOnce();

    expect(recovered).toMatchObject({ confirmed: 1 });
    expect(pledgeRows(campaign.id)).toHaveLength(1);
    expect(storedTotal(campaign.id)).toBe(50);
  });

  it('does not retry a non-transient RPC client error', async () => {
    const axios = await import('axios');
    const postSpy = vi.spyOn(axios.default, 'post');
    const campaign = seedOpenCampaign();

    postSpy.mockRejectedValue({ response: { status: 400 }, message: 'bad request' });
    await expect(pollSorobanEventsOnce()).rejects.toMatchObject({
      response: { status: 400 },
    });
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(pledgeRows(campaign.id)).toHaveLength(0);
  });
});
