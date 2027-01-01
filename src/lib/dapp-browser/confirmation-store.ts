/**
 * Store for managing DApp confirmation requests on mobile.
 *
 * On mobile we can't open popup windows like the extension does, so the
 * backend (`lib/miden/back/dapp.ts`) hands off to this store and waits
 * for the React frontend to render a confirmation modal that resolves
 * the request.
 *
 * PR-4 chunk 8 — multi-session refactor:
 *  - PR-3 used a single `pendingRequest` slot, which prevented two dApps
 *    from having confirmations in flight at the same time. With multi-
 *    instance dApps (PR-4 chunk 7), the store now keys requests by
 *    `sessionId`, so an arbitrary number of confirmations can be in
 *    flight in parallel — one per session.
 *  - The frontend modal still shows ONE request at a time (the one for
 *    the current foreground session), so the bubble for a parked dApp
 *    with a pending confirmation can later restore that session and
 *    immediately surface the confirmation.
 *  - Backwards compat: callers that don't supply a `sessionId` (the
 *    extension flow, faucet-webview, native-notifications) get a
 *    "default" key. Their behavior is unchanged.
 */

import { PrivateDataPermission, AllowedPrivateData } from '@miden-sdk/miden-wallet-adapter-base';

import type { NoteFlow } from 'app/confirm/note-flow';
import type { SpendingLimitAssessment } from 'lib/miden/spending-limits/types';
import { DappMetadata } from 'lib/miden/types';
import type { UiFailureKind } from 'lib/telemetry/ui-producer-diagnostics';

interface DAppConfirmationRequestFields {
  id: string;
  /**
   * Multi-instance session id (matches the `id` of the
   * `DappWebViewInstance` that originated the request). Optional —
   * non-multi-instance callers (extension popup, faucet-webview, etc.)
   * may omit this and the store keys them under the legacy "default"
   * slot. PR-4 chunk 8.
   */
  sessionId?: string;
  origin: string;
  appMeta: DappMetadata;
  network: string;
  networkRpc: string;
  privateDataPermission: PrivateDataPermission;
  allowedPrivateData: AllowedPrivateData;
  existingPermission: boolean;
  /**
   * Set on a connect asked again because the account key read after its approval failed (#1471): that read's error
   * message, empty when it had none. The sheet shows it, and its approve button reads Retry.
   */
  previousAttemptError?: string;
  /** Closed classification of the caught error behind `previousAttemptError`. */
  previousAttemptErrorKind?: UiFailureKind;
  // Transaction-specific fields
  transactionMessages?: string[];
  /** Verified custom transaction notes; null when simulation did not expose their details. */
  noteFlow?: NoteFlow | null;
  sourcePublicKey?: string;
  spendingLimitAssessment?: SpendingLimitAssessment;
}

/** A login signature: the site's registrable domain, and the account whose login key for that domain signs. */
export interface DAppLoginSignConfirmationRequest extends DAppConfirmationRequestFields {
  type: 'loginSign';
  domain: string;
  accountId: string;
}

/**
 * A request for the user's approval. `type` says what they are being asked to approve.
 *
 * `connect` and `loginSign` render the account panel; every other kind renders the
 * `transactionMessages` detail list (see {@link isDetailsConfirmation}), the
 * shape both the mobile modal and the desktop overlay already use for
 * transactions. `sign`, `importPrivateNote` and `privateData` exist so the
 * non-extension platforms can prompt for `signBytes`, `importPrivateNote` and
 * the `UponRequest` private-data reads instead of leaving the dApp's promise
 * unsettled (those handlers previously had no non-extension branch at all).
 */
export type DAppConfirmationRequest =
  | DAppLoginSignConfirmationRequest
  | (DAppConfirmationRequestFields & {
      type:
        | 'connect'
        | 'sign'
        | 'guardianAuth'
        | 'multisigProposalApproval'
        | 'transaction'
        | 'consume'
        | 'importPrivateNote'
        | 'privateData';
    });

/**
 * True for the request kinds whose modal body is the `transactionMessages`
 * detail list rather than the connect-style account panel. Shared by the mobile
 * modal and the desktop overlay so the two can't drift.
 */
export function isDetailsConfirmation(type: DAppConfirmationRequest['type']): boolean {
  return type !== 'connect' && type !== 'loginSign';
}

/**
 * i18n key for the one-line prompt above the detail list, per request kind.
 */
export function confirmationPromptKey(type: DAppConfirmationRequest['type']): string {
  switch (type) {
    case 'connect':
      return 'dappConnectionRequest';
    case 'sign':
      return 'dappSignRequest';
    case 'loginSign':
      return 'dappLoginSignRequest';
    case 'guardianAuth':
      return 'dappGuardianAuthRequest';
    case 'multisigProposalApproval':
      return 'dappMultisigProposalApprovalRequest';
    case 'importPrivateNote':
      return 'dappImportNoteRequest';
    case 'privateData':
      return 'dappPrivateDataRequest';
    default:
      return 'dappTransactionRequest';
  }
}

/**
 * Interpolation values for {@link confirmationPromptKey}'s prompt: a login names the site it signs in to.
 */
export function confirmationPromptValues(request: DAppConfirmationRequest): { domain: string } | undefined {
  return request.type === 'loginSign' ? { domain: request.domain } : undefined;
}

export interface DAppConfirmationResult {
  confirmed: boolean;
  accountPublicKey?: string;
  privateDataPermission?: PrivateDataPermission;
  // Transaction-specific result
  delegate?: boolean;
  spendingLimitAuthenticated?: true;
}

type ConfirmationResolver = (result: DAppConfirmationResult) => void;

/** The subset of a telemetry flow handle an approval needs. */
export interface ApprovalFlow {
  complete(): void;
  cancel(): void;
}

export type ApprovalFlowReporter = (type: DAppConfirmationRequest['type']) => ApprovalFlow;

let approvalFlowReporter: ApprovalFlowReporter | null = null;

/**
 * Install approval telemetry. Called by the UI; see below for why it is
 * injected rather than imported.
 *
 * Pass `null` to uninstall (tests).
 */
export function setApprovalFlowReporter(reporter: ApprovalFlowReporter | null): void {
  approvalFlowReporter = reporter;
}

interface PendingEntry {
  request: DAppConfirmationRequest;
  resolver: ConfirmationResolver;
  /**
   * The telemetry flow for this approval, when the UI has installed a reporter.
   *
   * Instrumented here because this store is where every approval that goes
   * through a confirmation *modal* arrives — the in-app browser's sheet and the
   * desktop dialog, for all four request types — rather than in each component.
   * The extension is NOT one of them: `lib/miden/back/dapp.ts` guards these
   * calls with `!isExtension()` and takes an intercom + popup-window path, which
   * reports for itself from `ConfirmPage` via `useApprovalPrompt`.
   *
   * Injected rather than imported because this module is reachable from the
   * background service worker's graph, and `lib/telemetry` reaches
   * `lib/miden/front` and therefore React. A static import would pull React
   * into the worker bundle; `guarantees.test.ts` forbids exactly that. In the
   * worker no reporter is installed and this stays null.
   */
  flow: ApprovalFlow | null;
}

const DEFAULT_SESSION_KEY = '__default__';

function keyFor(sessionId: string | undefined): string {
  return sessionId ?? DEFAULT_SESSION_KEY;
}

/**
 * Multi-session confirmation coordinator. One pending request per session
 * key. Frontend subscribers re-render whenever a request is added or
 * resolved on any session.
 */
class DAppConfirmationStore {
  private pending: Map<string, PendingEntry> = new Map();
  private listeners: Set<() => void> = new Set();
  private instanceId = Math.random().toString(36).substring(7);

  getInstanceId(): string {
    return this.instanceId;
  }

  /**
   * Request confirmation from the user. Returns a promise that resolves
   * when the user approves or denies the request via the React modal.
   *
   * If a confirmation is already pending for the same session id, the
   * existing pending request is implicit-rejected (treated as canceled)
   * before being replaced, so the old promise never leaks. In practice
   * dappQueue serializes requests per dApp so this edge case is rare —
   * the guard is defensive.
   */
  requestConfirmation(request: DAppConfirmationRequest): Promise<DAppConfirmationResult> {
    const key = keyFor(request.sessionId);
    const previous = this.pending.get(key);
    if (previous) {
      previous.flow?.cancel();
      previous.resolver({ confirmed: false });
    }
    const flow = approvalFlowReporter?.(request.type) ?? null;
    return new Promise(resolve => {
      this.pending.set(key, { request, resolver: resolve, flow });
      this.notifyListeners();
    });
  }

  /**
   * Resolve the pending confirmation for a session id. If sessionId is
   * undefined, resolves the legacy default slot (extension/desktop
   * single-session callers).
   *
   * With a `requestId`, resolves only while that request is still the one
   * pending at the slot: a decision made on a request that has since been
   * replaced must not settle its replacement. Without one, resolves whatever
   * is pending (session close, the watchdog). Returns whether it resolved.
   */
  resolveConfirmation(sessionId: string | undefined, result: DAppConfirmationResult, requestId?: string): boolean {
    const key = keyFor(sessionId);
    const entry = this.pending.get(key);
    if (!entry || (requestId !== undefined && entry.request.id !== requestId)) return false;
    this.pending.delete(key);
    // Denying is a completed decision for the user and a cancelled flow for
    // analysis: what this measures is approvals reached versus approvals given,
    // so a refusal must not read the same as an approval.
    if (result.confirmed) {
      entry.flow?.complete();
    } else {
      entry.flow?.cancel();
    }
    entry.resolver(result);
    this.notifyListeners();
    return true;
  }

  /**
   * Get the pending request for a specific session id, or for the legacy
   * default slot if undefined.
   */
  getPendingRequest(sessionId?: string): DAppConfirmationRequest | null {
    return this.pending.get(keyFor(sessionId))?.request ?? null;
  }

  /**
   * Get all pending requests across every session. Used by the React
   * provider to surface badge counts on parked-bubble overlays.
   */
  getAllPendingRequests(): DAppConfirmationRequest[] {
    return Array.from(this.pending.values()).map(entry => entry.request);
  }

  /**
   * Check if there's any pending confirmation. Without a sessionId
   * argument, returns true if ANY session has a pending request.
   */
  hasPendingRequest(sessionId?: string): boolean {
    if (sessionId === undefined) {
      return this.pending.size > 0;
    }
    return this.pending.has(keyFor(sessionId));
  }

  /** Subscribe to store changes. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notifyListeners(): void {
    this.listeners.forEach(listener => listener());
  }
}

// Export singleton instance
export const dappConfirmationStore = new DAppConfirmationStore();
