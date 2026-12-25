import {
  classifyConsumeNoteVerifyReason,
  classifyProposalCreateRejection,
  PROPOSAL_CREATE_NOTE_VERIFY_REASONS,
  type ProposalCreateFamily,
  type ProposalCreateNoteVerifyReason
} from 'lib/miden/sdk/proposal-create-error-family';

import { ownDiagnosticData, rootDiagnosticStore } from './closed-root-diagnostics';
export { PROPOSAL_CREATE_NOTE_VERIFY_REASONS } from 'lib/miden/sdk/proposal-create-error-family';
export type { ProposalCreateFamily, ProposalCreateNoteVerifyReason } from 'lib/miden/sdk/proposal-create-error-family';
export const PROPOSAL_CREATE_APIS = [
  'consume_notes',
  'send_p2id',
  'recallable_send',
  'claim_packet_send',
  'swap',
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
const PROPOSAL_CREATE_KEYS = ['proposalCreateApi', 'proposalCreateFamily', 'proposalCreateNoteVerifyReason'];
export const validateProposalCreateDiagnostics = (value: unknown): ProposalCreateDiagnostics | undefined => {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.some(key => typeof key !== 'string' || !PROPOSAL_CREATE_KEYS.includes(key))) return undefined;
    const api = PROPOSAL_CREATE_APIS.find(item => item === ownDiagnosticData(value, 'proposalCreateApi'));
    const family = PROPOSAL_CREATE_WIRE_FAMILIES.find(
      item => item === ownDiagnosticData(value, 'proposalCreateFamily')
    );
    if (api === undefined || family === undefined) return undefined;
    if (family !== 'consume_note_not_verified') {
      return ownKeys.includes('proposalCreateNoteVerifyReason')
        ? undefined
        : { proposalCreateApi: api, proposalCreateFamily: family };
    }
    const reason = PROPOSAL_CREATE_NOTE_VERIFY_REASONS.find(
      item => item === ownDiagnosticData(value, 'proposalCreateNoteVerifyReason')
    );
    return reason === undefined
      ? undefined
      : { proposalCreateApi: api, proposalCreateFamily: family, proposalCreateNoteVerifyReason: reason };
  } catch {
    return undefined;
  }
};
const store = rootDiagnosticStore(validateProposalCreateDiagnostics);
export const snapshotProposalCreateDiagnostics = store.snapshot;
export function observeProposalCreateRejection(error: unknown, api: ProposalCreateApi = 'consume_notes'): void {
  const family = wireFamilies[classifyProposalCreateRejection(error)];
  store.annotate(
    error,
    family === 'consume_note_not_verified'
      ? {
          proposalCreateApi: api,
          proposalCreateFamily: family,
          proposalCreateNoteVerifyReason: classifyConsumeNoteVerifyReason(error) ?? 'unreadable'
        }
      : { proposalCreateApi: api, proposalCreateFamily: family }
  );
}
export function clearProposalCreateDiagnostics(error: unknown): void {
  store.annotate(error, undefined);
}
export function transferProposalCreateDiagnostics(source: unknown, target: unknown): void {
  store.annotate(target, store.snapshot(source));
}
