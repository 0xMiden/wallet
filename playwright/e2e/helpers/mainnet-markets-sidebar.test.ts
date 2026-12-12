import type { Page } from '@playwright/test';

import {
  pendingNoteTotal,
  vaultReadingOfCurrentAccount,
  walletDiscoveredNativeFaucetId,
  type VaultReading
} from './balance-truth';
import { waitForMarketsFundingAccount } from './mainnet-markets-sidebar';

jest.mock('@playwright/test', () => ({
  expect: {
    poll: (probe: () => Promise<boolean>) => ({
      toBe: async (expected: boolean) => {
        const first = await probe();
        const observed = first === expected ? first : await probe();
        expect(observed).toBe(expected);
      }
    })
  }
}));
jest.mock('./balance-truth', () => ({
  pendingNoteTotal: jest.fn(),
  vaultReadingOfCurrentAccount: jest.fn(),
  walletDiscoveredNativeFaucetId: jest.fn()
}));
jest.mock('./import-wallet', () => ({ importWallet: jest.fn() }));

const page = {} as Page;
const restoredAfter = 2_000;
const freshSync = restoredAfter + 1;
const nativeFaucet = 'test-native-faucet';
const readVault = jest.mocked(vaultReadingOfCurrentAccount);
const readPendingNotes = jest.mocked(pendingNoteTotal);
const readNativeFaucet = jest.mocked(walletDiscoveredNativeFaucetId);

function reading(syncedAtMs: number): VaultReading {
  return { storeAccount: 'test-account', store: {}, sync: { account: 'test-account', syncedAtMs, vault: {} } };
}

describe('funded Markets account readiness', () => {
  beforeEach(() => {
    readVault.mockReset().mockResolvedValue(reading(freshSync));
    readPendingNotes.mockReset().mockResolvedValue(0n);
    readNativeFaucet.mockReset().mockResolvedValue(nativeFaucet);
  });

  it.each([
    { blockedBy: 'a stale sync', syncedAtMs: restoredAfter, pending: 0n, faucet: nativeFaucet },
    { blockedBy: 'pending USDCx', syncedAtMs: freshSync, pending: 1n, faucet: nativeFaucet },
    { blockedBy: 'an undiscovered native faucet', syncedAtMs: freshSync, pending: 0n, faucet: null }
  ])('waits when blocked by $blockedBy', async ({ syncedAtMs, pending, faucet }) => {
    readVault.mockResolvedValueOnce(reading(syncedAtMs));
    readPendingNotes.mockResolvedValueOnce(pending);
    readNativeFaucet.mockResolvedValueOnce(faucet);

    await expect(waitForMarketsFundingAccount(page, restoredAfter)).resolves.toBe(nativeFaucet);
    expect(readVault).toHaveBeenCalledTimes(2);
    expect(readPendingNotes).toHaveBeenCalledWith(page, 'USDCX');
  });

  it('is ready on the first observation of a fresh settled account with a native faucet', async () => {
    await expect(waitForMarketsFundingAccount(page, restoredAfter)).resolves.toBe(nativeFaucet);
    expect(readVault).toHaveBeenCalledTimes(1);
  });
});
