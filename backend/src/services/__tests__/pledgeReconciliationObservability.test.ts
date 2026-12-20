import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, resetDbForTests } from '../db';

const logInfoMock = vi.fn();
const logErrorMock = vi.fn();
const logLineMock = vi.fn();

vi.mock('../../logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger')>();

  return {
    ...actual,
    logInfo: logInfoMock,
    logError: logErrorMock,
    logLine: logLineMock,
  };
});

const CONTRACT_ID = 'test-contract-id';
process.env.DB_PATH = ':memory:';
process.env.CONTRACT_ID = CONTRACT_ID;

const CREATOR = `G${'A'.repeat(55)}`;
const CONTRIBUTOR = `G${'B'.repeat(55)}`;
const TX_HASH = 'd'.repeat(64);

describe('pledge reconciliation observability', () => {
  beforeEach(() => {
    resetDbForTests();
    initDb();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDbForTests();
    vi.clearAllMocks();
  });

  it('records a redacted success outcome with the ambient request ID', async () => {
    const { logPledgeReconcileOutcome } = await import('../pledgeReconciliationObservability');
    const { requestContext } = await import('../../requestContext');

    requestContext.run({ requestId: 'req-abc-123' }, () => {
      logPledgeReconcileOutcome({
        outcome: 'success',
        source: 'route',
        campaignId: '42',
        transactionHash: TX_HASH,
        contributor: CONTRIBUTOR,
        amount: 100,
        assetCode: 'USDC',
      });
    });

    expect(logInfoMock).toHaveBeenCalledWith(
      'pledge_reconcile_outcome',
      expect.objectContaining({
        outcome: 'success',
        source: 'route',
        requestId: 'req-abc-123',
        campaignRef: '***',
        txRef: 'dddd...dddd',
        contributorRef: 'GBBB...BBBB',
        amount: 100,
        assetCode: 'USDC',
      }),
      expect.any(String),
    );

    const loggedFields = logInfoMock.mock.calls.find(
      ([event]) => event === 'pledge_reconcile_outcome',
    )?.[1] as Record<string, unknown>;
    expect(JSON.stringify(loggedFields)).not.toContain(TX_HASH);
    expect(JSON.stringify(loggedFields)).not.toContain(CONTRIBUTOR);
  });

  it('classifies axios timeouts as RPC confirmation timeouts', async () => {
    const { isRpcConfirmationTimeout } = await import('../pledgeReconciliationObservability');

    const timeoutError = new Error('timeout of 10000ms exceeded');
    (timeoutError as Error & { code?: string }).code = 'ECONNABORTED';
    expect(isRpcConfirmationTimeout(timeoutError)).toBe(true);
    expect(isRpcConfirmationTimeout(new Error('timeout of 5000ms exceeded'))).toBe(true);
    expect(isRpcConfirmationTimeout(new Error('socket hang up'))).toBe(false);
    expect(isRpcConfirmationTimeout('timeout')).toBe(false);
    expect(isRpcConfirmationTimeout(null)).toBe(false);
  });

  it('warns with an rpc_timeout outcome when the getEvents confirmation lookup times out', async () => {
    const axios = await import('axios');
    const timeoutError = new Error('timeout of 10000ms exceeded');
    (timeoutError as Error & { code?: string }).code = 'ECONNABORTED';
    vi.spyOn(axios.default, 'post').mockRejectedValue(timeoutError);

    const { pollSorobanEventsOnce } = await import('../eventIndexer');

    await expect(pollSorobanEventsOnce()).rejects.toThrow('timeout of 10000ms exceeded');

    expect(logLineMock).toHaveBeenCalledWith(
      'warn',
      'pledge_reconcile_outcome',
      expect.objectContaining({
        outcome: 'rpc_timeout',
        source: 'rpc_lookup',
        rpcMethod: 'getEvents',
        timeoutMs: 10_000,
        startLedger: expect.any(Number),
      }),
      expect.any(String),
    );
    expect(logInfoMock).not.toHaveBeenCalledWith(
      'pledge_reconcile_outcome',
      expect.objectContaining({ outcome: 'rpc_timeout' }),
      expect.anything(),
    );
  });

  it('does not emit an rpc_timeout outcome for non-timeout RPC failures', async () => {
    const axios = await import('axios');
    vi.spyOn(axios.default, 'post').mockRejectedValue(new Error('connection refused'));

    const { pollSorobanEventsOnce } = await import('../eventIndexer');

    await expect(pollSorobanEventsOnce()).rejects.toThrow('connection refused');

    expect(logLineMock).not.toHaveBeenCalledWith(
      'warn',
      'pledge_reconcile_outcome',
      expect.anything(),
      expect.anything(),
    );
  });

  it('records indexer success and rejection outcomes for pledge events', async () => {
    const { createCampaign, initCampaignStore } = await import('../campaignStore');
    const { processSorobanEvents } = await import('../eventIndexer');

    initCampaignStore();
    const campaign = createCampaign({
      creator: CREATOR,
      title: 'Indexer observability campaign',
      description: 'Campaign used to verify pledge reconciliation outcome logging.',
      assetCode: 'USDC',
      targetAmount: 1_000,
      deadline: Math.floor(Date.now() / 1000) + 86_400,
    });

    const pledgeEvent = {
      type: 'contract',
      contract_id: CONTRACT_ID,
      txHash: TX_HASH,
      ledger: 5,
      ledgerCloseTime: 1_700_000_000,
      event_index: 0,
      topic: ['CampaignPledged'],
      value: {
        campaign_id: String(campaign.id),
        contributor: CONTRIBUTOR,
        amount: 100,
      },
    };

    const result = processSorobanEvents([pledgeEvent]);
    expect(result.committed).toBe(1);

    expect(logInfoMock).toHaveBeenCalledWith(
      'pledge_reconcile_outcome',
      expect.objectContaining({
        outcome: 'success',
        source: 'indexer',
        txRef: 'dddd...dddd',
        contributorRef: 'GBBB...BBBB',
        ledger: 5,
      }),
      expect.any(String),
    );

    // A pledge for an unknown campaign is a final rejection, not a retry.
    const unknownCampaignEvent = {
      ...pledgeEvent,
      txHash: 'e'.repeat(64),
      event_index: 1,
      ledger: 6,
      value: {
        campaign_id: '999999',
        contributor: CONTRIBUTOR,
        amount: 50,
      },
    };

    const rejected = processSorobanEvents([unknownCampaignEvent]);
    expect(rejected.rejected).toBe(1);

    expect(logInfoMock).toHaveBeenCalledWith(
      'pledge_reconcile_outcome',
      expect.objectContaining({
        outcome: 'rejected',
        source: 'indexer',
        reason: 'unknown_campaign',
        txRef: 'eeee...eeee',
      }),
      expect.any(String),
    );
  });
});
