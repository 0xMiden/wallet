import {
  classifyProposalCreateFailure,
  PROPOSAL_CREATE_NOTE_VERIFY_REASONS,
  type ProposalCreateFamily,
  type ProposalCreateNoteVerifyReason
} from 'lib/miden/sdk/proposal-create-error-family';

import { closedDiagnosticPair, rootDiagnosticStore, safeOwnDiagnosticData } from './closed-root-diagnostics';
export { PROPOSAL_CREATE_NOTE_VERIFY_REASONS } from 'lib/miden/sdk/proposal-create-error-family';
export type { ProposalCreateFamily, ProposalCreateNoteVerifyReason } from 'lib/miden/sdk/proposal-create-error-family';
export const PROPOSAL_CREATE_APIS = [
  'consume_notes',
  'send_p2id',
  'recallable_send',
  'claim_packet_send',
  'swap',
  'pswap_cancel',
  'pswap_consume',
  'claim_packet_consume',
  'claim_packet_reclaim',
  'custom_proposal'
] as const;
export type ProposalCreateApi = (typeof PROPOSAL_CREATE_APIS)[number];
const wireFamilies = {
  consume_note_missing: 'consume_note_missing',
  consume_note_authentication: 'consume_note_not_verified',
  consume_metadata_oversize: 'consume_metadata_oversize',
  multisig_auth_args_missing: 'multisig_required_args_missing',
  bound_block_not_declared: 'bound_block_not_declared',
  summary_layout_unsupported: 'summary_layout_unsupported',
  sdk_input_note_read: 'sdk_input_note_read',
  sdk_account_read: 'sdk_account_read',
  sdk_auth_header_read: 'sdk_latest_block_header_read',
  sdk_protocol_config_read: 'sdk_protocol_config_read',
  sdk_request_build: 'sdk_request_build',
  vault_shortfall: 'vault_shortfall',
  request_note_consumed: 'request_note_consumed',
  empty_ignored_input_notes: 'empty_ignored_input_notes',
  unmatched: 'unmatched',
  unreadable: 'unreadable'
} as const satisfies Record<ProposalCreateFamily, string>;
type ProposalCreateWireFamily = (typeof wireFamilies)[ProposalCreateFamily];
export const PROPOSAL_CREATE_WIRE_FAMILIES: readonly ProposalCreateWireFamily[] = Object.values(wireFamilies);
const CUSTOM_PROPOSAL_API_BY_TYPE = new Map<string, ProposalCreateApi>([
  ['recallable_send', 'recallable_send'],
  ['claim_packet_send', 'claim_packet_send'],
  ['swap', 'swap']
]);
export function proposalCreateApiOfType(proposalType: string): ProposalCreateApi {
  return CUSTOM_PROPOSAL_API_BY_TYPE.get(proposalType.trim().toLowerCase()) ?? 'custom_proposal';
}
export interface ProposalCreateDiagnostics {
  proposalCreateApi: ProposalCreateApi;
  proposalCreateFamily: ProposalCreateWireFamily;
  proposalCreateNoteVerifyReason?: ProposalCreateNoteVerifyReason;
}
const PROPOSAL_CREATE_WIRE_FAMILIES_WITHOUT_VERIFY = PROPOSAL_CREATE_WIRE_FAMILIES.filter(
  family => family !== 'consume_note_not_verified'
);
const BASE_DIAGNOSTIC_FIELDS = {
  proposalCreateApi: PROPOSAL_CREATE_APIS,
  proposalCreateFamily: PROPOSAL_CREATE_WIRE_FAMILIES_WITHOUT_VERIFY
};
const NOTE_VERIFY_DIAGNOSTIC_FIELDS = {
  proposalCreateApi: PROPOSAL_CREATE_APIS,
  proposalCreateFamily: ['consume_note_not_verified'] as const,
  proposalCreateNoteVerifyReason: PROPOSAL_CREATE_NOTE_VERIFY_REASONS
};
export const validateProposalCreateDiagnostics = (value: unknown): ProposalCreateDiagnostics | undefined =>
  closedDiagnosticPair(
    value,
    safeOwnDiagnosticData(value, 'proposalCreateFamily') === 'consume_note_not_verified'
      ? NOTE_VERIFY_DIAGNOSTIC_FIELDS
      : BASE_DIAGNOSTIC_FIELDS
  );
const store = rootDiagnosticStore(validateProposalCreateDiagnostics);
export const snapshotProposalCreateDiagnostics = store.snapshot;
export function observeProposalCreateRejection(error: unknown, api: ProposalCreateApi = 'consume_notes'): void {
  const { family, noteVerifyReason } = classifyProposalCreateFailure(error);
  const wireFamily = wireFamilies[family];
  store.annotate(
    error,
    noteVerifyReason !== undefined
      ? {
          proposalCreateApi: api,
          proposalCreateFamily: wireFamily,
          proposalCreateNoteVerifyReason: noteVerifyReason
        }
      : { proposalCreateApi: api, proposalCreateFamily: wireFamily }
  );
}
export function clearProposalCreateDiagnostics(error: unknown): void {
  store.annotate(error, undefined);
}
export function transferProposalCreateDiagnostics(source: unknown, target: unknown): void {
  store.annotate(target, store.snapshot(source));
}
