import { classifyError } from 'lib/telemetry/classify';
import { snapshotPreflightSyncError, type PreflightSyncIpcErrorClass } from 'lib/telemetry/state-conflict-diagnostics';

import { causeChain, isClientTerminatedError, isWasmTrap } from './sdk-error-code';
import { isWasmClientPoisonedError, poisonReasonOf } from './wasm-client-poison';
import { errorNameOf, isOperationAbortedError } from '../back/offscreen-codec';

const MAX_CAUSE_LINKS = 64;
const GRPC_REQUEST_FAILED = /grpc request failed/i;

function safeReason(value: unknown): unknown {
  try {
    return typeof value === 'object' && value !== null ? Reflect.get(value, 'reason') : undefined;
  } catch {
    return undefined;
  }
}

function safeMessage(value: unknown): string | undefined {
  try {
    if (typeof value === 'string') return value;
    if (typeof value !== 'object' || value === null) return undefined;
    const message: unknown = Reflect.get(value, 'message');
    return typeof message === 'string' ? message : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Map a pre-flight `syncState` rejection to a closed error class without returning raw error text.
 * Precedence keeps outer kills ahead of inner causes, preserves validated offscreen IPC classes,
 * and recognizes storage classes before text heuristics so a storage stall mentioning a timeout
 * remains `storage`.
 */
export function classifyPreflightSyncError(error: unknown): PreflightSyncIpcErrorClass {
  try {
    const chain: unknown[] = [];
    for (const link of causeChain(error)) {
      chain.push(link);
      if (chain.length === MAX_CAUSE_LINKS) break;
    }

    for (const link of chain) {
      try {
        if (isWasmClientPoisonedError(link)) {
          const reason = poisonReasonOf(link);
          if (reason === 'watchdog') return 'lock_watchdog';
          if (reason === 'realm-error') return 'lock_realm_error';
          return 'other';
        }
        if (isOperationAbortedError(link)) {
          const reason = safeReason(link);
          if (reason === 'deadline' || reason === 'deadline-no-kill') return 'offscreen_deadline';
          if (reason === 'doc-closed') return 'offscreen_doc_closed';
          if (reason === 'transport') return 'offscreen_transport';
          return 'other';
        }
      } catch {
        // Ignore hostile link accessors and continue inspecting the chain.
      }
    }

    const fromOffscreen = snapshotPreflightSyncError(error);
    if (fromOffscreen !== undefined) return fromOffscreen;

    for (const link of chain) {
      try {
        if (isClientTerminatedError(link)) return 'client_terminated';
        const name = errorNameOf(link);
        if (isWasmTrap(link) || name === 'RuntimeError') return 'wasm_trap';
        if (name === 'WalletStorageUnavailableError' || name === 'StorageStalledError') return 'storage';
      } catch {
        // Ignore hostile link accessors.
      }
    }

    for (const link of chain) {
      const message = safeMessage(link);
      if (message === undefined) continue;
      const category = classifyError(message);
      if (category === 'timeout') return 'timeout';
      if (category === 'network') return 'network';
      if (category === 'rpc' || GRPC_REQUEST_FAILED.test(message)) return 'grpc';
      if (category === 'storage') return 'storage';
    }

    return 'other';
  } catch {
    return 'other';
  }
}
