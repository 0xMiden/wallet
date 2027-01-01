import { annotateCrash, type ServiceAccountReadOutcome } from 'lib/telemetry/crash-diagnostics';

import { causeChain, isClientTerminatedError, isLockEvictedLink, isWasmTrap } from './sdk-error-code';
import { isWasmClientPoisonedError } from './wasm-client-poison';
import { errorNameOf, isOperationAbortedError } from '../back/offscreen-codec';

const MAX_CAUSE_LINKS = 64;

/**
 * Classify a rejected `service_account_read` operation strictly into a closed outcome without
 * returning raw error text, identifiers, URLs, or stack frames. `missing_local` is emitted only
 * where `getAccount` resolves empty, never inferred from error text.
 */
export function classifyServiceAccountReadError(error: unknown): Exclude<ServiceAccountReadOutcome, 'missing_local'> {
  try {
    const chain: unknown[] = [];
    for (const link of causeChain(error)) {
      chain.push(link);
      if (chain.length === MAX_CAUSE_LINKS) break;
    }

    for (const link of chain) {
      try {
        if (isWasmClientPoisonedError(link) || isLockEvictedLink(link)) return 'lock_evicted';
        if (isOperationAbortedError(link)) return 'offscreen_aborted';
      } catch {
        // Ignore hostile link accessors and continue inspecting the chain.
      }
    }

    for (const link of chain) {
      try {
        if (isClientTerminatedError(link)) return 'client_terminated';
        const name = errorNameOf(link);
        if (isWasmTrap(link) || name === 'RuntimeError') return 'wasm_trap';
        if (name === 'WalletStorageUnavailableError') return 'storage_unavailable';
        if (name === 'StorageStalledError') return 'storage_stalled';
      } catch {
        // Ignore hostile link accessors and continue inspecting the chain.
      }
    }

    return 'read_rejected';
  } catch {
    return 'read_rejected';
  }
}

export function recordServiceAccountReadError(error: unknown): void {
  annotateCrash(error, {
    proposalStep: 'service_account_read',
    serviceAccountReadOutcome: classifyServiceAccountReadError(error)
  });
}
