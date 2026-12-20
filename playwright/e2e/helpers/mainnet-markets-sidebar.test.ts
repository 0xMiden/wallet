import type { Page } from '@playwright/test';

import { waitForMarketsFundingAccount } from './mainnet-markets-sidebar';
import { NATIVE_ASSET_ID_CACHE } from '../../../src/lib/miden-chain/native-asset-cache-keys';

jest.mock('@playwright/test', () => ({
  expect: {
    poll: (probe: () => Promise<boolean>) => ({
      toBe: async (expected: boolean) => {
        for (let attempt = 0; attempt < 3; attempt++) {
          if ((await probe()) === expected) return;
        }
        throw new Error('The funding account did not become ready');
      }
    })
  }
}));
jest.mock('./wallet-page', () => ({ PASSWORD: 'Test1234!Wallet' }));

const restoredAfter = 1_800_000_000_000;
const freshSync = restoredAfter + 1;
const currentAccount = 'test-account';
const nativeFaucet = 'test-native-faucet';
const settledSync = { accountPublicKey: currentAccount, syncedAt: freshSync, vaultAssets: [], notes: [] };
const pendingNativeNote = { faucetId: nativeFaucet, amountBaseUnits: '1' };

function fundingPage(
  publications: readonly unknown[],
  faucets: readonly (string | null)[] = [nativeFaucet],
  recoveryPendingStates: readonly boolean[] = [false]
) {
  let syncRead = 0;
  let faucetRead = 0;
  let recoveryRead = 0;
  const readSync = jest.fn(() => publications[Math.min(syncRead++, publications.length - 1)]);
  const readNativeFaucet = jest.fn(() => faucets[Math.min(faucetRead++, faucets.length - 1)]);
  const readRecoveryPending = jest.fn(
    () => recoveryPendingStates[Math.min(recoveryRead++, recoveryPendingStates.length - 1)] ?? false
  );
  const page = {
    evaluate: async <Arg>(fn: (arg: Arg) => unknown, arg: Arg) => {
      const chrome = Reflect.get(globalThis, 'chrome');
      const store = Reflect.get(window, '__TEST_STORE__');
      Reflect.set(globalThis, 'chrome', {
        storage: {
          local: {
            get: (keys: unknown, callback?: (values: Record<string, unknown>) => void) => {
              const entries =
                keys === null
                  ? { [`${NATIVE_ASSET_ID_CACHE}:test-scope`]: readNativeFaucet() }
                  : { miden_sync_data: readSync() };
              if (callback) callback(entries);
              return Promise.resolve(entries);
            }
          }
        }
      });
      Reflect.set(window, '__TEST_STORE__', {
        getState: () => ({
          currentAccount: { publicKey: currentAccount, guardianNoteRecoveryPending: readRecoveryPending() }
        })
      });
      try {
        return await fn(arg);
      } finally {
        Reflect.set(globalThis, 'chrome', chrome);
        Reflect.set(window, '__TEST_STORE__', store);
      }
    }
  } as unknown as Page;
  return { page, readSync, readNativeFaucet };
}

describe('funded Markets account readiness', () => {
  it.each([
    { blockedBy: 'a stale sync', sync: { ...settledSync, syncedAt: restoredAfter } },
    { blockedBy: 'a fresh sync for another account', sync: { ...settledSync, accountPublicKey: 'other-account' } },
    { blockedBy: 'pending native notes without token metadata', sync: { ...settledSync, notes: [pendingNativeNote] } }
  ])('waits when blocked by $blockedBy', async ({ sync }) => {
    const { page, readSync } = fundingPage([sync, settledSync]);
    await expect(waitForMarketsFundingAccount(page, restoredAfter)).resolves.toBe(nativeFaucet);
    expect(readSync).toHaveBeenCalledTimes(2);
  });

  it('waits for discovery of the native faucet', async () => {
    const { page, readNativeFaucet } = fundingPage([settledSync], [null, nativeFaucet]);
    await expect(waitForMarketsFundingAccount(page, restoredAfter)).resolves.toBe(nativeFaucet);
    expect(readNativeFaucet).toHaveBeenCalledTimes(2);
  });

  it('does not combine current-account freshness with notes from another publication', async () => {
    const { page, readSync } = fundingPage([
      { ...settledSync, notes: [{ ...pendingNativeNote, metadata: { symbol: 'USDCX' } }] },
      { ...settledSync, accountPublicKey: 'other-account' },
      settledSync
    ]);

    await expect(waitForMarketsFundingAccount(page, restoredAfter)).resolves.toBe(nativeFaucet);
    expect(readSync).toHaveBeenCalledTimes(3);
  });

  it('requires an actual notes collection on a fresh current-account publication', async () => {
    const incompleteSync = { ...settledSync, notes: undefined };
    const { page, readSync } = fundingPage([incompleteSync, incompleteSync, settledSync]);

    await expect(waitForMarketsFundingAccount(page, restoredAfter)).resolves.toBe(nativeFaucet);
    expect(readSync).toHaveBeenCalledTimes(3);
  });

  it('is ready on the first complete sync with no native notes, even with other assets pending', async () => {
    const { page, readSync } = fundingPage([
      { ...settledSync, notes: [{ faucetId: 'other-faucet', amountBaseUnits: '1', metadata: { symbol: 'USDCX' } }] }
    ]);
    await expect(waitForMarketsFundingAccount(page, restoredAfter)).resolves.toBe(nativeFaucet);
    expect(readSync).toHaveBeenCalledTimes(1);
  });

  it('waits until Guardian pending-note recovery clears before settling', async () => {
    const { page, readSync } = fundingPage([settledSync], [nativeFaucet], [true, true, false]);
    await expect(waitForMarketsFundingAccount(page, restoredAfter)).resolves.toBe(nativeFaucet);
    expect(readSync).toHaveBeenCalledTimes(3);
  });
});
