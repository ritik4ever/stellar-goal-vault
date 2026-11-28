import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAK3IM';
  process.env.SOROBAN_RPC_URL = 'https://soroban-testnet.stellar.org';
});

vi.mock('axios', () => ({
  default: { post: vi.fn() },
}));

import axios from 'axios';
import { nativeToScVal, rpc } from '@stellar/stellar-sdk';

import { config } from '../config';
import { AppError } from '../types/errors';
import {
  ensureSorobanRefundConfig,
  getCampaignCountFromContract,
  verifyRefundTransaction,
} from './sorobanRpc';

const postMock = vi.mocked(axios.post);

function expectAppError(error: unknown, status: number, code: string): void {
  expect(error).toBeInstanceOf(AppError);
  const appError = error as AppError;
  expect(appError.statusCode).toBe(status);
  expect(appError.code).toBe(code);
}

describe('sorobanRpc', () => {
  const originalContractId = config.contractId;
  const originalRpcUrl = config.sorobanRpcUrl;

  beforeEach(() => {
    vi.clearAllMocks();
    config.contractId = originalContractId;
    config.sorobanRpcUrl = originalRpcUrl;
  });

  afterEach(() => {
    config.contractId = originalContractId;
    config.sorobanRpcUrl = originalRpcUrl;
    vi.restoreAllMocks();
  });

  describe('ensureSorobanRefundConfig', () => {
    it('accepts a configured contract and RPC URL', () => {
      expect(() => ensureSorobanRefundConfig()).not.toThrow();
    });

    it('rejects a missing contract id', () => {
      config.contractId = '';
      try {
        ensureSorobanRefundConfig();
        expect.unreachable('expected configuration error');
      } catch (error) {
        expectAppError(error, 503, 'SOROBAN_REFUND_NOT_CONFIGURED');
      }
    });

    it('rejects a missing RPC URL', () => {
      config.sorobanRpcUrl = '';
      try {
        ensureSorobanRefundConfig();
        expect.unreachable('expected configuration error');
      } catch (error) {
        expectAppError(error, 503, 'SOROBAN_RPC_NOT_CONFIGURED');
      }
    });
  });

  describe('verifyRefundTransaction', () => {
    const txHash = 'ab'.repeat(32);

    it('returns the transaction metadata for a successful transaction', async () => {
      postMock.mockResolvedValueOnce({
        data: {
          result: {
            status: 'SUCCESS',
            txHash,
            ledger: 1234,
            createdAt: 1700000000,
            latestLedger: 1240,
          },
        },
      });

      await expect(verifyRefundTransaction(txHash)).resolves.toEqual({
        txHash,
        status: 'SUCCESS',
        ledger: 1234,
        createdAt: 1700000000,
        latestLedger: 1240,
      });

      expect(postMock).toHaveBeenCalledWith(
        config.sorobanRpcUrl,
        expect.objectContaining({
          method: 'getTransaction',
          params: { hash: txHash },
        }),
        expect.objectContaining({ headers: { 'Content-Type': 'application/json' } }),
      );
    });

    it('reports a pending transaction as retryable', async () => {
      postMock.mockResolvedValueOnce({ data: { result: { status: 'NOT_FOUND' } } });

      await expect(verifyRefundTransaction(txHash)).rejects.toSatisfy((error: unknown) => {
        expectAppError(error, 409, 'SOROBAN_TX_PENDING');
        return true;
      });
    });

    it('reports a failed transaction without updating local state', async () => {
      postMock.mockResolvedValueOnce({ data: { result: { status: 'FAILED' } } });

      await expect(verifyRefundTransaction(txHash)).rejects.toSatisfy((error: unknown) => {
        expectAppError(error, 400, 'SOROBAN_TX_FAILED');
        return true;
      });
    });

    it('rejects an empty RPC result', async () => {
      postMock.mockResolvedValueOnce({ data: {} });

      await expect(verifyRefundTransaction(txHash)).rejects.toSatisfy((error: unknown) => {
        expectAppError(error, 502, 'SOROBAN_RPC_INVALID_RESPONSE');
        return true;
      });
    });

    it('maps transport failures to an unavailable RPC error', async () => {
      postMock.mockRejectedValueOnce(new Error('socket hang up'));

      await expect(verifyRefundTransaction(txHash)).rejects.toSatisfy((error: unknown) => {
        expectAppError(error, 502, 'SOROBAN_RPC_UNAVAILABLE');
        return true;
      });
    });
  });

  describe('getCampaignCountFromContract', () => {
    it('decodes the on-chain campaign count', async () => {
      vi.spyOn(rpc.Server.prototype, 'simulateTransaction').mockResolvedValueOnce({
        result: { retval: nativeToScVal(7, { type: 'u64' }), auth: [] },
        transactionData: '',
        latestLedger: 99,
      } as unknown as rpc.Api.SimulateTransactionResponse);

      await expect(getCampaignCountFromContract()).resolves.toBe(7);
    });

    it('returns zero when simulation reports an error', async () => {
      vi.spyOn(rpc.Server.prototype, 'simulateTransaction').mockResolvedValueOnce({
        error: 'host invocation failed',
      } as unknown as rpc.Api.SimulateTransactionResponse);

      await expect(getCampaignCountFromContract()).resolves.toBe(0);
    });

    it('returns zero when the decoded value is not numeric', async () => {
      vi.spyOn(rpc.Server.prototype, 'simulateTransaction').mockResolvedValueOnce({
        result: { retval: nativeToScVal('seven', { type: 'symbol' }), auth: [] },
        transactionData: '',
        latestLedger: 99,
      } as unknown as rpc.Api.SimulateTransactionResponse);

      await expect(getCampaignCountFromContract()).resolves.toBe(0);
    });

    it('returns zero instead of throwing when the RPC call fails', async () => {
      vi.spyOn(rpc.Server.prototype, 'simulateTransaction').mockRejectedValueOnce(
        new Error('rpc down'),
      );

      await expect(getCampaignCountFromContract()).resolves.toBe(0);
    });
  });
});
