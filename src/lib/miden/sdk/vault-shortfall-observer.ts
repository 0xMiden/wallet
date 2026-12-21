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
import { isWasmClientPoisonedError } from './wasm-client-poison';

export interface ObserveVaultShortfallInHoldInput {
  error: unknown;
  hold: WasmLockHold;
  readAccount: () => Promise<Account | undefined | null>;
  outgoing?: { readonly faucetId: string; readonly amount: bigint };
  nativeAssetId?: string | null;
  verificationBaseFee?: number | null;
  consumeNoteCount?: VaultShortfallNoteCount;
}

function retireIfTrap(hold: WasmLockHold, caught: unknown): boolean {
  if (!isWasmTrap(caught)) return false;
  try {
    retireWasmClientForCaughtTrap(hold, caught);
  } catch {
    /* Retire failure cannot replace the original vault-shortfall rejection. */
  }
  return true;
}

/**
 * Observe closed-enum vault-shortfall diagnostics inside an active WASM lock hold.
 * Re-checks hold ownership after `readAccount()`, retires the poisoned client on any
 * trapped WASM call, frees owned handles when safe, and never replaces the original rejection.
 */
export async function observeVaultShortfallInHold(input: ObserveVaultShortfallInHoldInput): Promise<void> {
  const { error, hold, readAccount } = input;
  const owned: Array<{ free?: () => void }> = [];
  const own = <T>(handle: T): T => {
    if (typeof handle === 'object' && handle !== null && 'free' in handle) {
      owned.push(handle as { free?: () => void });
    }
    return handle;
  };
  let trapped = false;
  try {
    if (typeof error !== 'object' || error === null || !isVaultShortfallErrorValue(error)) return;
    let vault:
      | { ok: true; assets: { faucetId: string; amount: bigint }[] }
      | { ok: false; reason: 'lock_busy' | 'account_missing' | 'vault_read_failed' };
    if (isWasmTrap(error) || getCurrentWasmLockHold() !== hold) {
      if (isWasmTrap(error)) trapped = true;
      vault = { ok: false, reason: 'lock_busy' };
    } else {
      try {
        const account = await readAccount();
        if (getCurrentWasmLockHold() !== hold) {
          vault = { ok: false, reason: 'lock_busy' };
        } else if (!account) {
          vault = { ok: false, reason: 'account_missing' };
        } else {
          own(account);
          const accountVault = own(account.vault());
          const fungibleAssets = accountVault.fungibleAssets();
          for (const asset of fungibleAssets) own(asset);
          const assets = fungibleAssets.map(asset => ({
            faucetId: getBech32AddressFromAccountId(own(asset.faucetId())),
            amount: asset.amount()
          }));
          vault = { ok: true, assets };
        }
      } catch (readError) {
        const trappedRead = retireIfTrap(hold, readError);
        if (trappedRead) trapped = true;
        const evicted = !trappedRead && (getCurrentWasmLockHold() !== hold || isWasmClientPoisonedError(readError));
        vault = { ok: false, reason: evicted ? 'lock_busy' : 'vault_read_failed' };
      }
    }
    let outgoing: { faucetId: string; amount: bigint } | undefined;
    if (input.outgoing && vault.ok && !trapped && getCurrentWasmLockHold() === hold) {
      try {
        outgoing = {
          faucetId: getBech32AddressFromAccountId(own(accountRefToSdk(input.outgoing.faucetId))),
          amount: input.outgoing.amount
        };
      } catch (outgoingError) {
        if (retireIfTrap(hold, outgoingError)) trapped = true;
        outgoing = undefined;
      }
    }
    const hasCallerPair = input.nativeAssetId !== undefined || input.verificationBaseFee !== undefined;
    annotateVaultShortfall(
      error,
      classifyVaultShortfallSnapshot({
        vault,
        nativeAssetId: hasCallerPair ? (input.nativeAssetId ?? null) : getNativeAssetIdSync(),
        verificationBaseFee: hasCallerPair ? (input.verificationBaseFee ?? null) : getVerificationBaseFeeSync(),
        feeReserveMultiple: FEE_RESERVE_MULTIPLE,
        outgoing,
        consumeNoteCount: input.consumeNoteCount
      })
    );
  } catch (caught) {
    if (retireIfTrap(hold, caught)) trapped = true;
    /* Observation cannot replace the original rejection. */
  } finally {
    if (!trapped && getCurrentWasmLockHold() === hold) {
      for (const handle of owned.reverse()) {
        try {
          handle.free?.();
        } catch {
          /* Best-effort handle release cannot replace the original rejection. */
        }
      }
    }
  }
}
