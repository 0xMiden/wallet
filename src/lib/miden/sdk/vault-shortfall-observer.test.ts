import { FEE_RESERVE_MULTIPLE } from 'lib/miden/fees/spendable';
import { getNativeAssetIdSync, getVerificationBaseFeeSync } from 'lib/miden-chain/native-asset';
import { snapshotVaultShortfall, VAULT_SHORTFALL_CODE } from 'lib/telemetry/vault-shortfall-diagnostics';

import { getCurrentWasmLockHold, retireWasmClientForCaughtTrap, type WasmLockHold } from './miden-client';
import { observeVaultShortfallInHold } from './vault-shortfall-observer';

const mockAccountRefToSdk = jest.fn((id: string) => ({ raw: id }));
const mockGetBech32 = jest.fn((id: unknown) => (typeof id === 'string' ? id : (id as { raw: string }).raw));

jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetIdSync: jest.fn(() => 'mtst1native'),
  getVerificationBaseFeeSync: jest.fn(() => 100)
}));
jest.mock('./helpers', () => ({
  accountRefToSdk: (id: string) => mockAccountRefToSdk(id),
  getBech32AddressFromAccountId: (id: unknown) => mockGetBech32(id)
}));
jest.mock('./miden-client', () => ({
  getCurrentWasmLockHold: jest.fn(),
  retireWasmClientForCaughtTrap: jest.fn()
}));

const hold = { id: 1 } as unknown as WasmLockHold;
const otherHold = { id: 2 } as unknown as WasmLockHold;
const mockHold = jest.mocked(getCurrentWasmLockHold);
const mockRetire = jest.mocked(retireWasmClientForCaughtTrap);

beforeEach(() => {
  jest.clearAllMocks();
  mockHold.mockReturnValue(hold);
  mockAccountRefToSdk.mockImplementation((id: string) => ({ raw: id }));
  mockGetBech32.mockImplementation((id: unknown) => (typeof id === 'string' ? id : (id as { raw: string }).raw));
  jest.mocked(getNativeAssetIdSync).mockReturnValue('mtst1native');
  jest.mocked(getVerificationBaseFeeSync).mockReturnValue(100);
});

it('retires a poisoned client when readAccount or fungibleAssets throws a WASM trap', async () => {
  const err1 = new Error(`assertion failed with error code: ${VAULT_SHORTFALL_CODE}`);
  const trap = new WebAssembly.RuntimeError('unreachable');
  await observeVaultShortfallInHold({
    error: err1,
    hold,
    readAccount: async () => {
      throw trap;
    },
    consumeNoteCount: 'one'
  });
  expect(mockRetire).toHaveBeenCalledTimes(1);
  expect(mockRetire).toHaveBeenCalledWith(hold, trap);
  expect(snapshotVaultShortfall(err1)).toEqual({
    vaultShortfallKind: 'unavailable',
    vaultBalanceState: 'vault_read_failed',
    hasPendingSend: 'unavailable',
    consumeNoteCount: 'one'
  });

  mockRetire.mockClear();
  const err2 = new Error(`assertion failed with error code: ${VAULT_SHORTFALL_CODE}`);
  await observeVaultShortfallInHold({
    error: err2,
    hold,
    readAccount: async () =>
      ({
        vault: () => ({
          fungibleAssets: () => {
            throw trap;
          }
        })
      }) as never,
    consumeNoteCount: 'not_applicable'
  });
  expect(mockRetire).toHaveBeenCalledTimes(1);
  expect(mockRetire).toHaveBeenCalledWith(hold, trap);
  expect(snapshotVaultShortfall(err2)?.vaultBalanceState).toBe('vault_read_failed');
});

it('re-checks hold ownership after readAccount resolves and skips reading a displaced account', async () => {
  const err = new Error(`assertion failed with error code: ${VAULT_SHORTFALL_CODE}`);
  const vault = jest.fn();
  await observeVaultShortfallInHold({
    error: err,
    hold,
    readAccount: async () => {
      mockHold.mockReturnValue(otherHold);
      return { vault } as never;
    },
    consumeNoteCount: 'not_applicable'
  });
  expect(vault).not.toHaveBeenCalled();
  expect(snapshotVaultShortfall(err)).toEqual({
    vaultShortfallKind: 'unavailable',
    vaultBalanceState: 'lock_busy',
    hasPendingSend: 'unavailable',
    consumeNoteCount: 'not_applicable'
  });
});

it('classifies normalized outgoing assets and ignores non-shortfall errors', async () => {
  const nonShortfall = new Error('unrelated');
  const readAccount = jest.fn();
  await observeVaultShortfallInHold({ error: nonShortfall, hold, readAccount });
  expect(readAccount).not.toHaveBeenCalled();
  expect(snapshotVaultShortfall(nonShortfall)).toBeUndefined();

  const err = new Error(`assertion failed with error code: ${VAULT_SHORTFALL_CODE}`);
  await observeVaultShortfallInHold({
    error: err,
    hold,
    readAccount: async () =>
      ({
        vault: () => ({
          fungibleAssets: () => [
            { faucetId: () => 'mtst1native', amount: () => BigInt(100 * FEE_RESERVE_MULTIPLE + 1) },
            { faucetId: () => 'mtst1token', amount: () => 50n }
          ]
        })
      }) as never,
    outgoing: { faucetId: 'mtst1token', amount: 100n },
    consumeNoteCount: 'not_applicable'
  });
  expect(snapshotVaultShortfall(err)).toEqual({
    vaultShortfallKind: 'send_asset',
    vaultBalanceState: 'sufficient_reserve',
    hasPendingSend: 'unavailable',
    consumeNoteCount: 'not_applicable'
  });
});

it('skips outgoing WASM normalization after eviction or trapped read and retires traps from outgoing normalization', async () => {
  const evictedErr = new Error(`assertion failed with error code: ${VAULT_SHORTFALL_CODE}`);
  await observeVaultShortfallInHold({
    error: evictedErr,
    hold,
    readAccount: async () => {
      mockHold.mockReturnValue(otherHold);
      return { vault: jest.fn(), free: jest.fn() } as never;
    },
    outgoing: { faucetId: 'mtst1token', amount: 10n },
    consumeNoteCount: 'not_applicable'
  });
  expect(mockAccountRefToSdk).not.toHaveBeenCalled();
  expect(snapshotVaultShortfall(evictedErr)?.vaultBalanceState).toBe('lock_busy');

  mockHold.mockReturnValue(hold);
  mockRetire.mockClear();
  const trappedReadErr = new Error(`assertion failed with error code: ${VAULT_SHORTFALL_CODE}`);
  const readTrap = new WebAssembly.RuntimeError('unreachable');
  await observeVaultShortfallInHold({
    error: trappedReadErr,
    hold,
    readAccount: async () => {
      throw readTrap;
    },
    outgoing: { faucetId: 'mtst1token', amount: 10n },
    consumeNoteCount: 'not_applicable'
  });
  expect(mockAccountRefToSdk).not.toHaveBeenCalled();
  expect(mockRetire).toHaveBeenCalledWith(hold, readTrap);

  mockRetire.mockClear();
  const freeOrder: string[] = [];
  const accountFree = jest.fn(() => freeOrder.push('account'));
  const vaultFree = jest.fn(() => freeOrder.push('vault'));
  const assetFree = jest.fn(() => freeOrder.push('asset'));
  const faucetFree = jest.fn(() => freeOrder.push('faucet'));
  const outgoingFree = jest.fn(() => freeOrder.push('outgoing'));
  const outgoingTrap = new WebAssembly.RuntimeError('memory access out of bounds');
  mockAccountRefToSdk.mockImplementationOnce(() => {
    throw outgoingTrap;
  });
  const trapOutgoingErr = new Error(`assertion failed with error code: ${VAULT_SHORTFALL_CODE}`);
  await observeVaultShortfallInHold({
    error: trapOutgoingErr,
    hold,
    readAccount: async () =>
      ({
        free: accountFree,
        vault: () => ({
          free: vaultFree,
          fungibleAssets: () => [
            {
              free: assetFree,
              faucetId: () => ({ raw: 'mtst1native', free: faucetFree }),
              amount: () => BigInt(100 * FEE_RESERVE_MULTIPLE + 1)
            }
          ]
        })
      }) as never,
    outgoing: { faucetId: 'mtst1token', amount: 10n },
    consumeNoteCount: 'not_applicable'
  });
  expect(mockRetire).toHaveBeenCalledTimes(1);
  expect(mockRetire).toHaveBeenCalledWith(hold, outgoingTrap);
  expect(accountFree).not.toHaveBeenCalled();
  expect(vaultFree).not.toHaveBeenCalled();
  expect(assetFree).not.toHaveBeenCalled();
  expect(faucetFree).not.toHaveBeenCalled();
  expect(snapshotVaultShortfall(trapOutgoingErr)).toEqual({
    vaultShortfallKind: 'stale_or_unknown',
    vaultBalanceState: 'sufficient_reserve',
    hasPendingSend: 'unavailable',
    consumeNoteCount: 'not_applicable'
  });

  mockRetire.mockClear();
  freeOrder.length = 0;
  mockAccountRefToSdk.mockImplementationOnce((id: string) => ({ raw: id, free: outgoingFree }));
  const happyErr = new Error(`assertion failed with error code: ${VAULT_SHORTFALL_CODE}`);
  await observeVaultShortfallInHold({
    error: happyErr,
    hold,
    readAccount: async () =>
      ({
        free: accountFree,
        vault: () => ({
          free: vaultFree,
          fungibleAssets: () => [
            {
              free: assetFree,
              faucetId: () => ({ raw: 'mtst1native', free: faucetFree }),
              amount: () => BigInt(100 * FEE_RESERVE_MULTIPLE + 1)
            }
          ]
        })
      }) as never,
    outgoing: { faucetId: 'mtst1token', amount: 10n },
    consumeNoteCount: 'not_applicable'
  });
  expect(freeOrder).toEqual(['outgoing', 'faucet', 'asset', 'vault', 'account']);
});

it('skips primitive string errors, maps non-trap eviction rejections to lock_busy, and falls back fee config atomically', async () => {
  const readAccount = jest.fn();
  await observeVaultShortfallInHold({
    error: `assertion failed with error code: ${VAULT_SHORTFALL_CODE}`,
    hold,
    readAccount
  });
  expect(readAccount).not.toHaveBeenCalled();

  const evictedRejectErr = new Error(`assertion failed with error code: ${VAULT_SHORTFALL_CODE}`);
  await observeVaultShortfallInHold({
    error: evictedRejectErr,
    hold,
    readAccount: async () => {
      mockHold.mockReturnValue(otherHold);
      throw new Error('client terminated');
    },
    consumeNoteCount: 'one'
  });
  expect(snapshotVaultShortfall(evictedRejectErr)).toEqual({
    vaultShortfallKind: 'unavailable',
    vaultBalanceState: 'lock_busy',
    hasPendingSend: 'unavailable',
    consumeNoteCount: 'one'
  });

  mockHold.mockReturnValue(hold);
  jest.mocked(getVerificationBaseFeeSync).mockReturnValue(100);
  const partialPairErr = new Error(`assertion failed with error code: ${VAULT_SHORTFALL_CODE}`);
  await observeVaultShortfallInHold({
    error: partialPairErr,
    hold,
    nativeAssetId: 'mtst1native',
    verificationBaseFee: null,
    readAccount: async () =>
      ({
        vault: () => ({
          fungibleAssets: () => [{ faucetId: () => 'mtst1native', amount: () => 50n }]
        })
      }) as never,
    consumeNoteCount: 'one'
  });
  expect(snapshotVaultShortfall(partialPairErr)).toEqual({
    vaultShortfallKind: 'stale_or_unknown',
    vaultBalanceState: 'fee_config_unknown',
    hasPendingSend: 'unavailable',
    consumeNoteCount: 'one'
  });
});
