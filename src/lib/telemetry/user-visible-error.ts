import type { StartupEligibilityDiagnostics } from 'lib/remote-config/geo';

import { captureCrash } from './crash';
import { annotateCrash } from './crash-diagnostics';
import { buildClosedNames, createDiagnosticRateLimiter } from './diagnostic-limit';
import { annotateUiProducer, validateUiEvidence, type UiEvidenceInput } from './ui-producer-diagnostics';
import {
  USER_ERROR_IDS,
  USER_ERROR_SURFACES,
  isUserErrorId,
  type UserErrorId,
  type UserErrorSurface
} from './user-visible-error-contract';

export {
  USER_ERROR_IDS,
  USER_ERROR_SURFACES,
  isUserErrorId,
  type UserErrorId,
  type UserErrorSurface
} from './user-visible-error-contract';

// Closed compound names and their words must survive recovery-phrase scrubbing intact.
const CLOSED_NAMES = buildClosedNames([...USER_ERROR_IDS, ...USER_ERROR_SURFACES]);
const limiter = createDiagnosticRateLimiter();

function isUserErrorSurface(value: unknown): value is UserErrorSurface {
  return USER_ERROR_SURFACES.some(surface => surface === value);
}

export function reportUserVisibleError(
  id: UserErrorId,
  surface: UserErrorSurface,
  diagnostics?: StartupEligibilityDiagnostics | UiEvidenceInput
): void {
  try {
    if (!isUserErrorId(id) || !isUserErrorSurface(surface)) return;
    const pair = `${id}:${surface}`;
    if (!limiter.allow(pair)) return;

    const report = new Error(`User-visible error: ${id}; surface ${surface}`);
    report.name = 'WalletUserVisibleError';
    // A reporter stack identifies this call site, not the failure, and can contain private paths.
    report.stack = undefined;
    annotateCrash(report, {
      ...(id === 'walletAccessUnavailableBody' && surface === 'startup' ? diagnostics : {}),
      userErrorId: id,
      userErrorSurface: surface
    });
    const evidence = validateUiEvidence(id, surface, diagnostics);
    if (evidence) annotateUiProducer(report, id, surface, evidence);
    limiter.record(pair);
    captureCrash(report, 'manual', { initializeIfNeeded: true, level: 'warning', closedNames: CLOSED_NAMES });
  } catch {
    // Reporting must never interrupt the error display.
  }
}

export function _resetUserVisibleErrorLimitsForTest(): void {
  limiter.reset();
}
