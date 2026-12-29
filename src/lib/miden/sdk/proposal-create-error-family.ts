import { ownDiagnosticData } from 'lib/telemetry/closed-root-diagnostics';
import { isVaultShortfallMessage } from 'lib/telemetry/vault-shortfall-diagnostics';

import { isRequestNoteConsumedMessage } from './sdk-error-code';
import { WasmClientPoisonedError } from './wasm-client-poison';

const MAX_OWN_CAUSE_DEPTH = 5;
const MAX_POISON_SCAN_DEPTH = 64;
const MAX_PROTO_DEPTH = 16;

export const PROPOSAL_CREATE_FAMILIES = [
  'consume_note_missing',
  'consume_note_authentication',
  'consume_metadata_oversize',
  'multisig_auth_args_missing',
  'bound_block_not_declared',
  'summary_layout_unsupported',
  'sdk_input_note_read',
  'sdk_account_read',
  'sdk_auth_header_read',
  'sdk_protocol_config_read',
  'sdk_request_build',
  'vault_shortfall',
  'request_note_consumed',
  'unmatched',
  'unreadable'
] as const;
export type ProposalCreateFamily = (typeof PROPOSAL_CREATE_FAMILIES)[number];
export const PROPOSAL_CREATE_NOTE_VERIFY_REASONS = [
  'proof_fetch_failed',
  'no_node_proof',
  'proof_import_failed',
  'post_sync_unverified',
  'local_proof_missing',
  'unmatched',
  'unreadable'
] as const;
export type ProposalCreateNoteVerifyReason = (typeof PROPOSAL_CREATE_NOTE_VERIFY_REASONS)[number];
const typed: ReadonlyArray<readonly [string, string, ProposalCreateFamily]> = [
  ['LegacyConsumeNotesNoteMissingError', 'consume_notes_legacy_note_missing', 'consume_note_missing'],
  ['ConsumeNoteNotAuthenticatedError', 'consume_notes_note_not_authenticated', 'consume_note_authentication'],
  ['ConsumeNotesMetadataOversizeError', 'consume_notes_metadata_oversize', 'consume_metadata_oversize'],
  ['MultisigAuthArgsMissingError', 'multisig_auth_args_missing', 'multisig_auth_args_missing'],
  ['BoundBlockNotDeclaredError', 'bound_block_not_declared', 'bound_block_not_declared'],
  ['TransactionSummaryLayoutError', 'transaction_summary_layout_unsupported', 'summary_layout_unsupported']
];
const prefixes: ReadonlyArray<readonly [string, ProposalCreateFamily]> = [
  ['failed to get input note: ', 'sdk_input_note_read'],
  ['failed to get account: ', 'sdk_account_read'],
  ['failed to read the latest block header for the auth args: ', 'sdk_auth_header_read'],
  ['failed to read the registered protocol configuration: ', 'sdk_protocol_config_read'],
  ['failed to build transaction request: ', 'sdk_request_build']
];
const consumeNoteVerifyExact: ReadonlyArray<readonly [string, ProposalCreateNoteVerifyReason]> = [
  ['the node has no inclusion proof for it (not committed on chain yet)', 'no_node_proof'],
  [
    'its inclusion proof was imported but the local store could not verify it against the chain even after a sync',
    'post_sync_unverified'
  ],
  ['the local store holds no inclusion proof to pin it with', 'local_proof_missing']
];
const consumeNoteVerifyPrefixes: ReadonlyArray<readonly [string, ProposalCreateNoteVerifyReason]> = [
  ['failed to fetch inclusion proofs from the node: ', 'proof_fetch_failed'],
  ['failed to import it with its inclusion proof: ', 'proof_import_failed']
];
function readConsumeNoteVerifyReason(error: unknown): ProposalCreateNoteVerifyReason {
  try {
    const reason = ownDiagnosticData(error, 'reason');
    if (typeof reason !== 'string') return 'unreadable';
    const exact = consumeNoteVerifyExact.find(([template]) => reason === template)?.[1];
    if (exact) return exact;
    return consumeNoteVerifyPrefixes.find(([prefix]) => reason.startsWith(prefix))?.[1] ?? 'unmatched';
  } catch {
    return 'unreadable';
  }
}
function isOwnPoisonLink(link: object, linkName: unknown): 'poison' | 'clean' | 'unreadable' {
  if (linkName === 'WasmClientPoisonedError') return 'poison';
  try {
    if (link instanceof WasmClientPoisonedError) return 'poison';
  } catch {
    return 'unreadable';
  }
  if (linkName !== undefined) return 'clean';
  try {
    let proto: unknown = Object.getPrototypeOf(link);
    for (let hop = 0; hop < MAX_PROTO_DEPTH && typeof proto === 'object' && proto !== null; hop++) {
      const protoName = ownDiagnosticData(proto, 'name');
      if (protoName === 'WasmClientPoisonedError') return 'poison';
      if (typeof protoName === 'string') return 'clean';
      proto = Object.getPrototypeOf(proto);
    }
    return typeof proto === 'object' && proto !== null ? 'unreadable' : 'clean';
  } catch {
    return 'unreadable';
  }
}

function hasHigherPrecedenceClassification(linkName: unknown, linkCode: unknown, linkMessage: unknown): boolean {
  if (typed.some(([expectedName, expectedCode]) => linkName === expectedName && linkCode === expectedCode)) return true;
  if (typeof linkMessage !== 'string') return false;
  if (prefixes.some(([prefix]) => linkMessage.startsWith(prefix))) return true;
  return isVaultShortfallMessage(linkMessage);
}

function hasPrototypeCause(link: object): boolean {
  try {
    if (Object.getOwnPropertyDescriptor(link, 'cause') !== undefined) return false;
    let proto: unknown = Object.getPrototypeOf(link);
    for (let hop = 0; hop < MAX_PROTO_DEPTH && typeof proto === 'object' && proto !== null; hop++) {
      if (Object.getOwnPropertyDescriptor(proto, 'cause') !== undefined) return true;
      proto = Object.getPrototypeOf(proto);
    }
    return typeof proto === 'object' && proto !== null;
  } catch {
    return true;
  }
}

function isRequestNoteConsumedOwnChain(
  error: unknown,
  rootName: unknown,
  rootMessage: string,
  requirePoison = false
): boolean {
  const seen = new Set<unknown>();
  let matched = isRequestNoteConsumedMessage(rootMessage);
  let seenPoison = false;
  let current: unknown = error;
  for (let depth = 0; depth < MAX_POISON_SCAN_DEPTH; depth++) {
    if (typeof current === 'string') {
      if (depth > 0 && depth <= MAX_OWN_CAUSE_DEPTH) {
        if (hasHigherPrecedenceClassification(undefined, undefined, current)) return false;
        if (isRequestNoteConsumedMessage(current)) matched = true;
      }
      return matched && (!requirePoison || seenPoison);
    }
    if (typeof current !== 'object' || current === null) return matched && (!requirePoison || seenPoison);
    if (seen.has(current)) return matched && (!requirePoison || seenPoison);
    seen.add(current);
    let linkName: unknown;
    try {
      linkName = depth === 0 ? rootName : ownDiagnosticData(current, 'name');
    } catch {
      return false;
    }
    const linkPoison = isOwnPoisonLink(current, linkName);
    if (linkPoison === 'unreadable') return false;
    if (!requirePoison && linkPoison === 'poison') return false;
    if (requirePoison && linkPoison === 'poison') seenPoison = true;
    if (depth > 0 && depth <= MAX_OWN_CAUSE_DEPTH) {
      let linkCode: unknown;
      let linkMessage: unknown;
      try {
        linkCode = ownDiagnosticData(current, 'code');
        linkMessage = ownDiagnosticData(current, 'message');
      } catch {
        return false;
      }
      if (linkMessage !== undefined && typeof linkMessage !== 'string') return false;
      if (hasHigherPrecedenceClassification(linkName, linkCode, linkMessage)) return false;
      if (typeof linkMessage === 'string' && isRequestNoteConsumedMessage(linkMessage)) {
        matched = true;
      }
    }
    if (hasPrototypeCause(current)) return false;
    try {
      current = ownDiagnosticData(current, 'cause');
    } catch {
      return false;
    }
  }
  if (typeof current === 'object' && current !== null && !seen.has(current)) return false;
  if (typeof current === 'string') return false;
  return matched && (!requirePoison || seenPoison);
}

/** True when an own-data, getter-free, bounded error chain contains both a poison link and consumed-note text. */
export function hasOwnPoisonedRequestNoteConsumedText(error: unknown): boolean {
  try {
    if (typeof error !== 'object' || error === null) return false;
    const name = ownDiagnosticData(error, 'name');
    const code = ownDiagnosticData(error, 'code');
    const message = ownDiagnosticData(error, 'message');
    if (message !== undefined && typeof message !== 'string') return false;
    const rootMessage = typeof message === 'string' ? message : '';
    if (hasHigherPrecedenceClassification(name, code, rootMessage)) return false;
    return isRequestNoteConsumedOwnChain(error, name, rootMessage, true);
  } catch {
    return false;
  }
}

export function classifyProposalCreateRejection(error: unknown): ProposalCreateFamily {
  try {
    const name = ownDiagnosticData(error, 'name');
    const code = ownDiagnosticData(error, 'code');
    const family = typed.find(([expectedName, expectedCode]) => name === expectedName && code === expectedCode)?.[2];
    if (family) return family;
    const message = ownDiagnosticData(error, 'message');
    if (typeof message === 'string') {
      const matched = prefixes.find(([prefix]) => message.startsWith(prefix))?.[1];
      if (matched) return matched;
      if (isVaultShortfallMessage(message)) return 'vault_shortfall';
    } else if (message !== undefined) {
      return 'unmatched';
    }
    if (isRequestNoteConsumedOwnChain(error, name, typeof message === 'string' ? message : '')) {
      return 'request_note_consumed';
    }
    return 'unmatched';
  } catch {
    return 'unreadable';
  }
}
export function classifyProposalCreateFailure(error: unknown): {
  family: ProposalCreateFamily;
  noteVerifyReason?: ProposalCreateNoteVerifyReason;
} {
  const family = classifyProposalCreateRejection(error);
  return family === 'consume_note_authentication'
    ? { family, noteVerifyReason: readConsumeNoteVerifyReason(error) }
    : { family };
}
