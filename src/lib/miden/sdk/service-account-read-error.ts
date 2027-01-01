import { rootDiagnosticStore } from 'lib/telemetry/closed-root-diagnostics';
import {
  annotateCrash,
  SERVICE_ACCOUNT_READ_OUTCOMES,
  type ServiceAccountReadOutcome
} from 'lib/telemetry/crash-diagnostics';

import { boundedCauseChain, classifySdkFaultLink } from './sdk-error-code';
import { isWasmClientPoisonedError } from './wasm-client-poison';
import { isOperationAbortedError } from '../back/offscreen-codec';

type ServiceAccountReadErrorOutcome = Exclude<ServiceAccountReadOutcome, 'missing_local'>;
type WireServiceAccountReadOutcome = Exclude<ServiceAccountReadErrorOutcome, 'read_rejected'>;

function validateServiceAccountReadErrorOutcome(value: unknown): WireServiceAccountReadOutcome | undefined {
  return SERVICE_ACCOUNT_READ_OUTCOMES.find(
    (outcome): outcome is WireServiceAccountReadOutcome =>
      outcome !== 'missing_local' && outcome !== 'read_rejected' && outcome === value
  );
}

const serviceAccountReadOutcomeStore = rootDiagnosticStore<WireServiceAccountReadOutcome>(
  validateServiceAccountReadErrorOutcome
);
export const annotateServiceAccountReadOutcome = serviceAccountReadOutcomeStore.annotate;
const snapshotServiceAccountReadOutcome = serviceAccountReadOutcomeStore.snapshot;

/**
 * Classify a rejected `service_account_read` operation strictly into a closed outcome without
 * returning raw error text, identifiers, URLs, or stack frames. `missing_local` is emitted only
 * where `getAccount` resolves empty, never inferred from error text.
 */
export function classifyServiceAccountReadError(error: unknown): ServiceAccountReadErrorOutcome {
  try {
    const chain = boundedCauseChain(error);

    for (const link of chain) {
      try {
        if (isWasmClientPoisonedError(link)) return 'lock_evicted';
        if (isOperationAbortedError(link)) return 'offscreen_aborted';
      } catch {
        // Ignore hostile link accessors and continue inspecting the chain.
      }
    }

    const fromOffscreen = snapshotServiceAccountReadOutcome(error);
    if (fromOffscreen !== undefined) return fromOffscreen;

    for (const link of chain) {
      const fault = classifySdkFaultLink(link);
      if (fault !== undefined) return fault;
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
