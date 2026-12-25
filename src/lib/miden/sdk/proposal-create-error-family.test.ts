import {
  classifyConsumeNoteVerifyReason,
  classifyProposalCreateRejection,
  PROPOSAL_CREATE_NOTE_VERIFY_REASONS
} from './proposal-create-error-family';

const pairs = [
  ['LegacyConsumeNotesNoteMissingError', 'consume_notes_legacy_note_missing', 'consume_note_missing'],
  ['ConsumeNoteNotAuthenticatedError', 'consume_notes_note_not_authenticated', 'consume_note_authentication'],
  ['ConsumeNotesMetadataOversizeError', 'consume_notes_metadata_oversize', 'consume_metadata_oversize'],
  ['MultisigAuthArgsMissingError', 'multisig_auth_args_missing', 'multisig_auth_args_missing'],
  ['BoundBlockNotDeclaredError', 'bound_block_not_declared', 'bound_block_not_declared'],
  ['TransactionSummaryLayoutError', 'transaction_summary_layout_unsupported', 'summary_layout_unsupported']
];
const prefixes = [
  ['failed to get input note: ', 'sdk_input_note_read'],
  ['failed to get account: ', 'sdk_account_read'],
  ['failed to read the latest block header for the auth args: ', 'sdk_auth_header_read'],
  ['failed to read the registered protocol configuration: ', 'sdk_protocol_config_read'],
  ['failed to build transaction request: ', 'sdk_request_build']
];
it.each(pairs)('requires the exact typed pair %s', (name, code, family) => {
  expect(
    classifyProposalCreateRejection(Object.assign(new Error('failed to get input note: canary'), { name, code }))
  ).toBe(family);
  expect(classifyProposalCreateRejection({ name, code: 'wrong', message: 'private' })).toBe('unmatched');
  expect(classifyProposalCreateRejection({ name: 'wrong', code, message: 'private' })).toBe('unmatched');
});
it.each(prefixes)('requires exact leading context %s including delimiter', (prefix, family) => {
  expect(classifyProposalCreateRejection(new Error(prefix + 'private-canary'))).toBe(family);
  for (const message of [
    'outer: ' + prefix,
    prefix.toUpperCase(),
    prefix.slice(0, -2) + ' private',
    prefix.slice(0, -1)
  ])
    expect(classifyProposalCreateRejection(new Error(message))).toBe('unmatched');
});
it('classifies vault shortfall codes and wording while keeping prefix precedence', () => {
  expect(classifyProposalCreateRejection(new Error('assertion failed with error code: 644413868907058392'))).toBe(
    'vault_shortfall'
  );
  expect(
    classifyProposalCreateRejection(new Error('amount of the asset in the vault is less than the amount to remove'))
  ).toBe('vault_shortfall');
  expect(
    classifyProposalCreateRejection(new Error('ERR_VAULT_FUNGIBLE_ASSET_AMOUNT_LESS_THAN_AMOUNT_TO_WITHDRAW'))
  ).toBe('vault_shortfall');
  expect(classifyProposalCreateRejection(new Error('failed to get account: 644413868907058392'))).toBe(
    'sdk_account_read'
  );
});

it('never invokes accessors or coercion and contains reflective failures', () => {
  const read = jest.fn(() => {
    throw new Error('private');
  });
  expect(classifyProposalCreateRejection(Object.defineProperty({}, 'message', { get: read }))).toBe('unreadable');
  expect(classifyProposalCreateRejection(new Proxy({}, { getOwnPropertyDescriptor: read }))).toBe('unreadable');
  expect(classifyProposalCreateRejection({ message: { toString: read } })).toBe('unmatched');
  expect(read).toHaveBeenCalledTimes(1);
  for (const value of [null, undefined, 'private', 7, Symbol('private')])
    expect(classifyProposalCreateRejection(value)).toBe('unmatched');
});

describe('classifyConsumeNoteVerifyReason', () => {
  const noteId = `0x${'ab'.repeat(32)}`;
  const authError = (message: string) =>
    Object.assign(new Error(message), {
      name: 'ConsumeNoteNotAuthenticatedError',
      code: 'consume_notes_note_not_authenticated'
    });

  it('matches every @openzeppelin/miden-multisig-client@0.22.0 template verbatim', () => {
    expect(PROPOSAL_CREATE_NOTE_VERIFY_REASONS).toEqual([
      'proof_fetch_failed',
      'no_node_proof',
      'proof_import_failed',
      'post_sync_unverified',
      'local_proof_missing',
      'unmatched',
      'unreadable'
    ]);
    expect(
      classifyConsumeNoteVerifyReason(
        authError(
          `consume_notes: note ${noteId} could not be authenticated: failed to fetch inclusion proofs from the node: https://rpc.mainnet.miden.io timeout amount=12345`
        )
      )
    ).toBe('proof_fetch_failed');
    expect(
      classifyConsumeNoteVerifyReason(
        authError(
          `consume_notes: note ${noteId} could not be authenticated: failed to fetch inclusion proofs from the node: `
        )
      )
    ).toBe('proof_fetch_failed');
    expect(
      classifyConsumeNoteVerifyReason(
        authError(
          `consume_notes: note ${noteId} could not be authenticated: the node has no inclusion proof for it (not committed on chain yet)`
        )
      )
    ).toBe('no_node_proof');
    expect(
      classifyConsumeNoteVerifyReason(
        authError(
          `consume_notes: note ${noteId} could not be authenticated: failed to import it with its inclusion proof: store rejected ${noteId} amount=42`
        )
      )
    ).toBe('proof_import_failed');
    expect(
      classifyConsumeNoteVerifyReason(
        authError(
          `consume_notes: note ${noteId} could not be authenticated: failed to import it with its inclusion proof: `
        )
      )
    ).toBe('proof_import_failed');
    expect(
      classifyConsumeNoteVerifyReason(
        authError(
          `consume_notes: note ${noteId} could not be authenticated: its inclusion proof was imported but the local store could not verify it against the chain even after a sync`
        )
      )
    ).toBe('post_sync_unverified');
    expect(
      classifyConsumeNoteVerifyReason(
        authError(
          `consume_notes: note ${noteId} could not be authenticated: the local store holds no inclusion proof to pin it with`
        )
      )
    ).toBe('local_proof_missing');
  });

  it('returns unmatched for unrecognized wording, bad note IDs, or trailing text on exact templates', () => {
    for (const message of [
      `consume_notes: note ${noteId} could not be authenticated: unknown future reason`,
      `consume_notes: note ${noteId.toUpperCase()} could not be authenticated: the local store holds no inclusion proof to pin it with`,
      'consume_notes: note not-hex could not be authenticated: the local store holds no inclusion proof to pin it with',
      'consume_notes: note 0x could not be authenticated: the local store holds no inclusion proof to pin it with',
      `consume_notes: note ${noteId} could not be authenticated: the local store holds no inclusion proof to pin it with extra`,
      `consume_notes: note ${noteId} missing delimiter`,
      `outer: consume_notes: note ${noteId} could not be authenticated: the local store holds no inclusion proof to pin it with`
    ])
      expect(classifyConsumeNoteVerifyReason(authError(message))).toBe('unmatched');
  });

  it('returns unreadable for throwing or non-string own message without invoking getters', () => {
    const read = jest.fn(() => {
      throw new Error('private');
    });
    const throwingMessage = Object.defineProperty(
      { name: 'ConsumeNoteNotAuthenticatedError', code: 'consume_notes_note_not_authenticated' },
      'message',
      { get: read }
    );
    expect(classifyConsumeNoteVerifyReason(throwingMessage)).toBe('unreadable');
    expect(read).not.toHaveBeenCalled();
    expect(
      classifyConsumeNoteVerifyReason({
        name: 'ConsumeNoteNotAuthenticatedError',
        code: 'consume_notes_note_not_authenticated',
        message: 42
      })
    ).toBe('unreadable');
    expect(
      classifyConsumeNoteVerifyReason({
        name: 'ConsumeNoteNotAuthenticatedError',
        code: 'consume_notes_note_not_authenticated'
      })
    ).toBe('unreadable');
    const throwingProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor(_target, prop) {
          if (prop === 'name') return { configurable: true, value: 'ConsumeNoteNotAuthenticatedError' };
          if (prop === 'code') return { configurable: true, value: 'consume_notes_note_not_authenticated' };
          throw new Error('private');
        }
      }
    );
    expect(classifyConsumeNoteVerifyReason(throwingProxy)).toBe('unreadable');
  });

  it('returns undefined for non-matching errors, wrong pairs, primitives, or throwing identity reads', () => {
    const read = jest.fn(() => {
      throw new Error('private');
    });
    expect(classifyConsumeNoteVerifyReason(new Error('private'))).toBeUndefined();
    expect(
      classifyConsumeNoteVerifyReason({
        name: 'ConsumeNoteNotAuthenticatedError',
        code: 'wrong',
        message: `consume_notes: note ${noteId} could not be authenticated: the local store holds no inclusion proof to pin it with`
      })
    ).toBeUndefined();
    expect(
      classifyConsumeNoteVerifyReason({
        name: 'WrongError',
        code: 'consume_notes_note_not_authenticated',
        message: `consume_notes: note ${noteId} could not be authenticated: the local store holds no inclusion proof to pin it with`
      })
    ).toBeUndefined();
    expect(classifyConsumeNoteVerifyReason(Object.defineProperty({}, 'name', { get: read }))).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    for (const value of [null, undefined, 'private', 7, Symbol('private')])
      expect(classifyConsumeNoteVerifyReason(value)).toBeUndefined();
  });
});
