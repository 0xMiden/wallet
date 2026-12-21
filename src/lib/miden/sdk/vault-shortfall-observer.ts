import type { Account } from '@miden-sdk/miden-sdk/lazy';

import { FEE_RESERVE_MULTIPLE } from 'lib/miden/fees/spendable';
import { getNativeAssetIdSync, getVerificationBaseFeeSync } from 'lib/miden-chain/native-asset';
import {
  annotateVaultShortfall,
  classifyVaultShortfallSnapshot,
  isVaultShortfallErrorValue,
  type VaultShortfallNoteCount
} from 'lib/telemetry/vault-shortfall-diagnostics';

import { accountRefToSdk, getBech32AddressFromAccountId } from './helpers';
import { getCurrentWasmLockHold, retireWasmClientForCaughtTrap, type WasmLockHold } from './miden-client';
import { isWasmTrap } from './sdk-error-code';

export interface ObserveVaultShortfallInHoldInput {
  error: unknown;
  hold: WasmLockHold;
  readAccount: () => Promise<Account | undefined | null>;
  outgoing?: { readonly faucetId: string; readonly amount: bigint };
  nativeAssetId?: string | null;
  verificationBaseFee?: number | null;
  consumeNoteCount?: VaultShortfallNoteCount;
}

/**
 * Observe closed-enum vault-shortfall diagnostics inside an active WASM lock hold.
 * Re-checks hold ownership after `readAccount()`, retires the poisoned client on a
 * trapped read, and never replaces the original shortfall rejection.
 */
export async function observeVaultShortfallInHold(input: ObserveVaultShortfallInHoldInput): Promise<void> {
  const { error, hold, readAccount } = input;
  try {
    if (!isVaultShortfallErrorValue(error)) return;
    let vault:
      | { ok: true; assets: { faucetId: string; amount: bigint }[] }
      | { ok: false; reason: 'lock_busy' | 'account_missing' | 'vault_read_failed' };
    if (isWasmTrap(error) || getCurrentWasmLockHold() !== hold) {
      vault = { ok: false, reason: 'lock_busy' };
    } else {
      try {
        const account = await readAccount();
        if (getCurrentWasmLockHold() !== hold) {
          vault = { ok: false, reason: 'lock_busy' };
        } else if (!account) {
          vault = { ok: false, reason: 'account_missing' };
        } else {
          const assets = account
            .vault()
            .fungibleAssets()
            .map(asset => ({
              faucetId: getBech32AddressFromAccountId(asset.faucetId()),
              amount: asset.amount()
            }));
          vault = { ok: true, assets };
        }
      } catch (readError) {
        if (isWasmTrap(readError)) {
          try {
            retireWasmClientForCaughtTrap(hold, readError);
          } catch {
            /* Retire failure cannot replace the original vault-shortfall rejection. */
          }
        }
        vault = { ok: false, reason: 'vault_read_failed' };
      }
    }
    let outgoing: { faucetId: string; amount: bigint } | undefined;
    if (input.outgoing) {
      try {
        outgoing = {
          faucetId: getBech32AddressFromAccountId(accountRefToSdk(input.outgoing.faucetId)),
          amount: input.outgoing.amount
        };
      } catch {
        outgoing = undefined;
      }
    }
    annotateVaultShortfall(
      error,
      classifyVaultShortfallSnapshot({
        vault,
        nativeAssetId: input.nativeAssetId ?? getNativeAssetIdSync(),
        verificationBaseFee: input.verificationBaseFee ?? getVerificationBaseFeeSync(),
        feeReserveMultiple: FEE_RESERVE_MULTIPLE,
        outgoing,
        consumeNoteCount: input.consumeNoteCount
      })
    );
  } catch {
    /* Observation cannot replace the original rejection. */
  }
}
