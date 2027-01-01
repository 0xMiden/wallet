import { ownDiagnosticData } from 'lib/telemetry/closed-root-diagnostics';
import { isVaultShortfallMessage } from 'lib/telemetry/vault-shortfall-diagnostics';

import { isIndefiniteSubmitOutcomeMessage, isRequestNoteConsumedMessage } from './sdk-error-code';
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
  'empty_ignored_input_notes',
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
export const EMPTY_IGNORED_INPUT_NOTES_NAME = 'EmptyIgnoredInputNotesError';
export const EMPTY_IGNORED_INPUT_NOTES_MESSAGE =
  'No valid input notes remain to consume; all input notes were already spent or invalid';
function isEmptyIgnoredInputNotes(linkName: unknown, hasOwnCode: boolean, linkMessage: unknown): boolean {
  return (
    linkName === EMPTY_IGNORED_INPUT_NOTES_NAME && !hasOwnCode && linkMessage === EMPTY_IGNORED_INPUT_NOTES_MESSAGE
  );
}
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
const isObjectLike = (value: unknown): value is object =>
  (typeof value === 'object' && value !== null) || typeof value === 'function';

function readOwnData(
  value: unknown,
  key: PropertyKey,
  allowFunction = false
): { ok: true; exists: boolean; value: unknown } | { ok: false } {
  if (allowFunction ? !isObjectLike(value) : typeof value !== 'object' || value === null) {
    return { ok: true, exists: false, value: undefined };
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc === undefined) return { ok: true, exists: false, value: undefined };
    if ('get' in desc || 'set' in desc) return { ok: false };
    return { ok: true, exists: true, value: desc.value };
  } catch {
    return { ok: false };
  }
}

function inspectLinkPrototypes(
  link: object,
  hasOwnName: boolean,
  linkName: unknown,
  checkCause: boolean
): 'poison' | 'clean' | 'unreadable' {
  let poison: 'poison' | 'clean' = linkName === 'WasmClientPoisonedError' ? 'poison' : 'clean';
  if (poison === 'poison' && !checkCause) return 'poison';
  let sawShadowName = hasOwnName;
  try {
    const seen = new Set<object>([link]);
    let proto: unknown = Object.getPrototypeOf(link);
    for (let hop = 0; hop < MAX_PROTO_DEPTH && isObjectLike(proto); hop++) {
      if (seen.has(proto)) return 'unreadable';
      seen.add(proto);
      if (proto === WasmClientPoisonedError.prototype) poison = 'poison';
      if (poison !== 'poison' && !sawShadowName) {
        const nameDesc = readOwnData(proto, 'name', true);
        if (!nameDesc.ok) return 'unreadable';
        if (nameDesc.exists) {
          if (nameDesc.value === 'WasmClientPoisonedError') poison = 'poison';
          else sawShadowName = true;
        }
      }
      if (checkCause && Object.getOwnPropertyDescriptor(proto, 'cause') !== undefined) return 'unreadable';
      if (hop + 1 === MAX_PROTO_DEPTH) return 'unreadable';
      proto = Object.getPrototypeOf(proto);
    }
    return isObjectLike(proto) ? 'unreadable' : poison;
  } catch {
    return 'unreadable';
  }
}

function hasHigherPrecedenceClassification(
  linkName: unknown,
  linkCode: unknown,
  linkMessage: unknown,
  hasOwnCode = true
): boolean {
  if (typed.some(([expectedName, expectedCode]) => linkName === expectedName && linkCode === expectedCode)) return true;
  if (typeof linkMessage !== 'string') return false;
  if (prefixes.some(([prefix]) => linkMessage.startsWith(prefix))) return true;
  if (isVaultShortfallMessage(linkMessage)) return true;
  return isEmptyIgnoredInputNotes(linkName, hasOwnCode, linkMessage);
}

function isRequestNoteConsumedOwnChain(
  error: unknown,
  rootHasOwnName: boolean,
  rootName: unknown,
  rootMessage: string,
  requirePoison = false
): boolean {
  const seen = new Set<unknown>();
  if (requirePoison && isIndefiniteSubmitOutcomeMessage(rootMessage)) return false;
  let matched = isRequestNoteConsumedMessage(rootMessage);
  let seenPoison = false;
  let current: unknown = error;
  for (let depth = 0; depth < MAX_POISON_SCAN_DEPTH; depth++) {
    if (typeof current === 'string') {
      if (depth > 0 && requirePoison && isIndefiniteSubmitOutcomeMessage(current)) return false;
      if (depth > 0 && depth <= MAX_OWN_CAUSE_DEPTH) {
        if (hasHigherPrecedenceClassification(undefined, undefined, current)) return false;
        if (isRequestNoteConsumedMessage(current)) matched = true;
      }
      return matched && (!requirePoison || seenPoison);
    }
    if (typeof current === 'function') return false;
    if (typeof current !== 'object' || current === null) return matched && (!requirePoison || seenPoison);
    if (seen.has(current)) return matched && (!requirePoison || seenPoison);
    seen.add(current);
    let linkHasOwnName = rootHasOwnName;
    let linkName = rootName;
    if (depth > 0) {
      const nameRead = readOwnData(current, 'name');
      if (!nameRead.ok) return false;
      linkHasOwnName = nameRead.exists;
      linkName = nameRead.value;
    }
    const causeRead = readOwnData(current, 'cause');
    if (!causeRead.ok) return false;
    const linkPoison = inspectLinkPrototypes(current, linkHasOwnName, linkName, !causeRead.exists);
    if (linkPoison === 'unreadable') return false;
    if (!requirePoison && linkPoison === 'poison') return false;
    if (requirePoison && linkPoison === 'poison') seenPoison = true;
    if (depth > 0 && depth <= MAX_OWN_CAUSE_DEPTH) {
      const codeRead = readOwnData(current, 'code');
      const messageRead = readOwnData(current, 'message');
      if (!codeRead.ok || !messageRead.ok) return false;
      if (messageRead.value !== undefined && typeof messageRead.value !== 'string') return false;
      if (
        requirePoison &&
        typeof messageRead.value === 'string' &&
        isIndefiniteSubmitOutcomeMessage(messageRead.value)
      ) {
        return false;
      }
      if (hasHigherPrecedenceClassification(linkName, codeRead.value, messageRead.value, codeRead.exists)) return false;
      if (typeof messageRead.value === 'string' && isRequestNoteConsumedMessage(messageRead.value)) {
        matched = true;
      }
    } else if (depth > MAX_OWN_CAUSE_DEPTH && requirePoison) {
      const messageRead = readOwnData(current, 'message');
      if (!messageRead.ok) return false;
      if (typeof messageRead.value === 'string' && isIndefiniteSubmitOutcomeMessage(messageRead.value)) {
        return false;
      }
    }
    current = causeRead.value;
  }
  if ((typeof current === 'object' && current !== null && !seen.has(current)) || typeof current === 'function') {
    return false;
  }
  if (typeof current === 'string') return false;
  return matched && (!requirePoison || seenPoison);
}

/** True when an own-data, getter-free, bounded error chain contains both a poison link and consumed-note text. */
export function hasOwnPoisonedRequestNoteConsumedText(error: unknown): boolean {
  try {
    if (typeof error !== 'object' || error === null) return false;
    const nameRead = readOwnData(error, 'name');
    if (!nameRead.ok) return false;
    const codeRead = readOwnData(error, 'code');
    if (!codeRead.ok) return false;
    const messageRead = readOwnData(error, 'message');
    if (!messageRead.ok) return false;
    if (messageRead.value !== undefined && typeof messageRead.value !== 'string') return false;
    const rootMessage = typeof messageRead.value === 'string' ? messageRead.value : '';
    if (isIndefiniteSubmitOutcomeMessage(rootMessage)) return false;
    if (hasHigherPrecedenceClassification(nameRead.value, codeRead.value, rootMessage, codeRead.exists)) return false;
    return isRequestNoteConsumedOwnChain(error, nameRead.exists, nameRead.value, rootMessage, true);
  } catch {
    return false;
  }
}

export function classifyProposalCreateRejection(error: unknown): ProposalCreateFamily {
  try {
    const nameRead = readOwnData(error, 'name');
    if (!nameRead.ok) return 'unreadable';
    const codeRead = readOwnData(error, 'code');
    if (!codeRead.ok) return 'unreadable';
    const family = typed.find(
      ([expectedName, expectedCode]) => nameRead.value === expectedName && codeRead.value === expectedCode
    )?.[2];
    if (family) return family;
    const messageRead = readOwnData(error, 'message');
    if (!messageRead.ok) return 'unreadable';
    const message = messageRead.value;
    if (typeof message === 'string') {
      const matched = prefixes.find(([prefix]) => message.startsWith(prefix))?.[1];
      if (matched) return matched;
      if (isVaultShortfallMessage(message)) return 'vault_shortfall';
      if (isEmptyIgnoredInputNotes(nameRead.value, codeRead.exists, message)) return 'empty_ignored_input_notes';
    } else if (message !== undefined) {
      return 'unmatched';
    }
    if (
      isRequestNoteConsumedOwnChain(error, nameRead.exists, nameRead.value, typeof message === 'string' ? message : '')
    ) {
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
