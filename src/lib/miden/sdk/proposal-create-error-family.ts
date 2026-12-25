import { ownDiagnosticData } from 'lib/telemetry/closed-root-diagnostics';
import { isVaultShortfallMessage } from 'lib/telemetry/vault-shortfall-diagnostics';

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
const CONSUME_NOTE_VERIFY_PREFIX = 'consume_notes: note ';
const CONSUME_NOTE_VERIFY_DELIMITER = ' could not be authenticated: ';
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
export function classifyProposalCreateRejection(error: unknown): ProposalCreateFamily {
  try {
    const name = ownDiagnosticData(error, 'name');
    const code = ownDiagnosticData(error, 'code');
    const family = typed.find(([expectedName, expectedCode]) => name === expectedName && code === expectedCode)?.[2];
    if (family) return family;
    const message = ownDiagnosticData(error, 'message');
    if (typeof message !== 'string') return 'unmatched';
    const matched = prefixes.find(([prefix]) => message.startsWith(prefix))?.[1];
    if (matched) return matched;
    return isVaultShortfallMessage(message) ? 'vault_shortfall' : 'unmatched';
  } catch {
    return 'unreadable';
  }
}
export function classifyConsumeNoteVerifyReason(error: unknown): ProposalCreateNoteVerifyReason | undefined {
  try {
    if (
      ownDiagnosticData(error, 'name') !== 'ConsumeNoteNotAuthenticatedError' ||
      ownDiagnosticData(error, 'code') !== 'consume_notes_note_not_authenticated'
    )
      return undefined;
  } catch {
    return undefined;
  }
  try {
    const message = ownDiagnosticData(error, 'message');
    if (typeof message !== 'string') return 'unreadable';
    if (!message.startsWith(CONSUME_NOTE_VERIFY_PREFIX)) return 'unmatched';
    const delimiter = message.indexOf(CONSUME_NOTE_VERIFY_DELIMITER, CONSUME_NOTE_VERIFY_PREFIX.length);
    if (delimiter === -1) return 'unmatched';
    const noteId = message.slice(CONSUME_NOTE_VERIFY_PREFIX.length, delimiter);
    if (!/^0x[0-9a-f]+$/.test(noteId)) return 'unmatched';
    const reason = message.slice(delimiter + CONSUME_NOTE_VERIFY_DELIMITER.length);
    const exact = consumeNoteVerifyExact.find(([template]) => reason === template)?.[1];
    if (exact) return exact;
    return consumeNoteVerifyPrefixes.find(([prefix]) => reason.startsWith(prefix))?.[1] ?? 'unmatched';
  } catch {
    return 'unreadable';
  }
}
