import {
  observeProposalCreateRejection,
  PROPOSAL_CREATE_APIS,
  PROPOSAL_CREATE_NOTE_VERIFY_REASONS,
  PROPOSAL_CREATE_WIRE_FAMILIES,
  proposalCreateApiOfType,
  snapshotProposalCreateDiagnostics,
  validateProposalCreateDiagnostics
} from './proposal-create-diagnostics';

it.each([
  [
    'ConsumeNoteNotAuthenticatedError',
    'consume_notes_note_not_authenticated',
    'consume_note_not_verified',
    'unreadable'
  ],
  ['MultisigAuthArgsMissingError', 'multisig_auth_args_missing', 'multisig_required_args_missing', undefined]
])('publishes a finite unfiltered category for %s', (name, code, expected, reason) => {
  const error = Object.assign(new Error('private canary'), { name, code });
  observeProposalCreateRejection(error);
  expect(snapshotProposalCreateDiagnostics(error)).toEqual({
    proposalCreateApi: 'consume_notes',
    proposalCreateFamily: expected,
    ...(reason === undefined ? {} : { proposalCreateNoteVerifyReason: reason })
  });
});

it('records proposalCreateNoteVerifyReason only for consume_note_not_verified without raw text', () => {
  const noteId = `0x${'cd'.repeat(32)}`;
  const reason =
    'its inclusion proof was imported but the local store could not verify it against the chain even after a sync';
  const error = Object.assign(new Error(`consume_notes: note ${noteId} could not be authenticated: ${reason}`), {
    name: 'ConsumeNoteNotAuthenticatedError',
    code: 'consume_notes_note_not_authenticated',
    noteId,
    reason
  });
  observeProposalCreateRejection(error);
  expect(snapshotProposalCreateDiagnostics(error)).toEqual({
    proposalCreateApi: 'consume_notes',
    proposalCreateFamily: 'consume_note_not_verified',
    proposalCreateNoteVerifyReason: 'post_sync_unverified'
  });

  const reads = new Map<PropertyKey, number>();
  const singleReadError = new Proxy(error, {
    getOwnPropertyDescriptor(target, prop) {
      reads.set(prop, (reads.get(prop) ?? 0) + 1);
      return Object.getOwnPropertyDescriptor(target, prop);
    }
  });
  observeProposalCreateRejection(singleReadError);
  expect(reads.get('name')).toBe(1);
  expect(reads.get('code')).toBe(1);
  expect(reads.get('reason')).toBe(1);
  expect(snapshotProposalCreateDiagnostics(singleReadError)).toEqual({
    proposalCreateApi: 'consume_notes',
    proposalCreateFamily: 'consume_note_not_verified',
    proposalCreateNoteVerifyReason: 'post_sync_unverified'
  });

  const throwingReason = Object.defineProperty(
    { name: 'ConsumeNoteNotAuthenticatedError', code: 'consume_notes_note_not_authenticated' },
    'reason',
    {
      get() {
        throw new Error('private');
      }
    }
  );
  observeProposalCreateRejection(throwingReason);
  expect(snapshotProposalCreateDiagnostics(throwingReason)).toEqual({
    proposalCreateApi: 'consume_notes',
    proposalCreateFamily: 'consume_note_not_verified',
    proposalCreateNoteVerifyReason: 'unreadable'
  });
});

it('publishes the latest block header category without raw error data', () => {
  const error = new Error('failed to read the latest block header for the auth args: private canary');
  observeProposalCreateRejection(error);
  expect(snapshotProposalCreateDiagnostics(error)).toEqual({
    proposalCreateApi: 'consume_notes',
    proposalCreateFamily: 'sdk_latest_block_header_read'
  });
});

it.each(['consume_note_authentication', 'multisig_auth_args_missing', 'sdk_auth_header_read'])(
  'rejects the filtered legacy wire category %s',
  family => {
    expect(
      validateProposalCreateDiagnostics({ proposalCreateApi: 'consume_notes', proposalCreateFamily: family })
    ).toBeUndefined();
  }
);

it.each([
  'consume_note_missing',
  'consume_note_not_verified',
  'consume_metadata_oversize',
  'multisig_required_args_missing',
  'bound_block_not_declared',
  'summary_layout_unsupported',
  'sdk_input_note_read',
  'sdk_account_read',
  'sdk_latest_block_header_read',
  'sdk_protocol_config_read',
  'sdk_request_build',
  'vault_shortfall',
  'request_note_consumed',
  'empty_ignored_input_notes',
  'unmatched',
  'unreadable'
])('accepts the closed wire category %s', family => {
  const pair =
    family === 'consume_note_not_verified'
      ? {
          proposalCreateApi: 'consume_notes',
          proposalCreateFamily: family,
          proposalCreateNoteVerifyReason: 'local_proof_missing'
        }
      : { proposalCreateApi: 'consume_notes', proposalCreateFamily: family };
  expect(validateProposalCreateDiagnostics(pair)).toEqual(pair);
});

it('validates proposalCreateNoteVerifyReason strictly and keeps it clear of Sentry default scrub patterns', () => {
  const sensitive = /auth|token|secret|password|passwd|pwd|credential|api_?key|private_?key|bearer|session/i;
  expect(
    ['proposalCreateNoteVerifyReason', ...PROPOSAL_CREATE_NOTE_VERIFY_REASONS].filter(v => sensitive.test(v))
  ).toEqual([]);
  for (const reason of PROPOSAL_CREATE_NOTE_VERIFY_REASONS) {
    const valid = {
      proposalCreateApi: 'consume_notes',
      proposalCreateFamily: 'consume_note_not_verified',
      proposalCreateNoteVerifyReason: reason
    };
    expect(validateProposalCreateDiagnostics(valid)).toEqual(valid);
  }
  for (const family of PROPOSAL_CREATE_WIRE_FAMILIES) {
    if (family === 'consume_note_not_verified') continue;
    expect(
      validateProposalCreateDiagnostics({
        proposalCreateApi: 'consume_notes',
        proposalCreateFamily: family,
        proposalCreateNoteVerifyReason: 'post_sync_unverified'
      })
    ).toBeUndefined();
    expect(
      validateProposalCreateDiagnostics({
        proposalCreateApi: 'consume_notes',
        proposalCreateFamily: family,
        proposalCreateNoteVerifyReason: undefined
      })
    ).toBeUndefined();
  }
  for (const invalid of [
    { proposalCreateApi: 'consume_notes', proposalCreateFamily: 'consume_note_not_verified' },
    {
      proposalCreateApi: 'consume_notes',
      proposalCreateFamily: 'consume_note_not_verified',
      proposalCreateNoteVerifyReason: 'unlisted'
    },
    {
      proposalCreateApi: 'consume_notes',
      proposalCreateFamily: 'consume_note_not_verified',
      proposalCreateNoteVerifyReason: 'post_sync_unverified',
      extra: 'canary'
    },
    {
      proposalCreateApi: 'consume_notes',
      proposalCreateFamily: 'consume_note_not_verified',
      proposalCreateNoteVerifyReason: 'post_sync_unverified',
      [Symbol('extra')]: 'canary'
    },
    Object.defineProperty(
      { proposalCreateApi: 'consume_notes', proposalCreateFamily: 'consume_note_not_verified' },
      'proposalCreateNoteVerifyReason',
      {
        enumerable: true,
        get() {
          throw new Error('accessor');
        }
      }
    )
  ])
    expect(validateProposalCreateDiagnostics(invalid)).toBeUndefined();
  let familyReads = 0;
  const flippingProxy = new Proxy(
    {
      proposalCreateApi: 'consume_notes',
      proposalCreateFamily: 'sdk_account_read'
    },
    {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'proposalCreateFamily') {
          familyReads += 1;
          return {
            configurable: true,
            enumerable: true,
            writable: false,
            value: familyReads === 1 ? 'sdk_account_read' : 'consume_note_not_verified'
          };
        }
        return Object.getOwnPropertyDescriptor(target, prop);
      }
    }
  );
  expect(validateProposalCreateDiagnostics(flippingProxy)).toBeUndefined();
  expect(familyReads).toBe(2);
  let reverseReads = 0;
  const reverseFlippingProxy = new Proxy(
    {
      proposalCreateApi: 'consume_notes',
      proposalCreateFamily: 'consume_note_not_verified',
      proposalCreateNoteVerifyReason: 'post_sync_unverified'
    },
    {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'proposalCreateFamily') {
          reverseReads += 1;
          return {
            configurable: true,
            enumerable: true,
            writable: false,
            value: reverseReads === 1 ? 'consume_note_not_verified' : 'sdk_account_read'
          };
        }
        return Object.getOwnPropertyDescriptor(target, prop);
      }
    }
  );
  expect(validateProposalCreateDiagnostics(reverseFlippingProxy)).toBeUndefined();
  expect(reverseReads).toBe(2);
});

it('accepts all closed proposalCreateApi values and maps custom proposal types strictly', () => {
  expect(PROPOSAL_CREATE_APIS).toEqual([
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
  ]);
  const sensitive = /auth|token|secret|password|passwd|pwd|credential|api_?key|private_?key|bearer|session/i;
  expect([...PROPOSAL_CREATE_APIS, ...PROPOSAL_CREATE_WIRE_FAMILIES].filter(v => sensitive.test(v))).toEqual([]);
  for (const api of PROPOSAL_CREATE_APIS) {
    expect(
      validateProposalCreateDiagnostics({ proposalCreateApi: api, proposalCreateFamily: 'vault_shortfall' })
    ).toEqual({
      proposalCreateApi: api,
      proposalCreateFamily: 'vault_shortfall'
    });
    expect(
      validateProposalCreateDiagnostics({
        proposalCreateApi: api,
        proposalCreateFamily: 'empty_ignored_input_notes'
      })
    ).toEqual({
      proposalCreateApi: api,
      proposalCreateFamily: 'empty_ignored_input_notes'
    });
  }
  const emptyIgnored = Object.assign(
    new Error('No valid input notes remain to consume; all input notes were already spent or invalid'),
    { name: 'EmptyIgnoredInputNotesError' }
  );
  observeProposalCreateRejection(emptyIgnored, 'claim_packet_reclaim');
  expect(snapshotProposalCreateDiagnostics(emptyIgnored)).toEqual({
    proposalCreateApi: 'claim_packet_reclaim',
    proposalCreateFamily: 'empty_ignored_input_notes'
  });
  expect(proposalCreateApiOfType('recallable_send')).toBe('recallable_send');
  expect(proposalCreateApiOfType('claim_packet_send')).toBe('claim_packet_send');
  expect(proposalCreateApiOfType(' swap ')).toBe('swap');
  expect(proposalCreateApiOfType('register_name')).toBe('custom_proposal');
  expect(proposalCreateApiOfType('constructor')).toBe('custom_proposal');
  const shortfall = new Error('assertion failed with error code: 644413868907058392');
  observeProposalCreateRejection(shortfall, 'send_p2id');
  expect(snapshotProposalCreateDiagnostics(shortfall)).toEqual({
    proposalCreateApi: 'send_p2id',
    proposalCreateFamily: 'vault_shortfall'
  });
  const consumed = new Error(
    'failed to execute transaction: invalid transaction request: note with details commitment 0xabcd has already been consumed'
  );
  observeProposalCreateRejection(consumed);
  expect(snapshotProposalCreateDiagnostics(consumed)).toEqual({
    proposalCreateApi: 'consume_notes',
    proposalCreateFamily: 'request_note_consumed'
  });
});

it('replaces reused root evidence, rejects structural/cause injection and requires the complete closed pair', () => {
  const error = new Error('failed to get account: private');
  observeProposalCreateRejection(error);
  expect(snapshotProposalCreateDiagnostics(error)).toEqual({
    proposalCreateApi: 'consume_notes',
    proposalCreateFamily: 'sdk_account_read'
  });
  error.message = 'private';
  observeProposalCreateRejection(error);
  expect(snapshotProposalCreateDiagnostics(error)?.proposalCreateFamily).toBe('unmatched');
  expect(snapshotProposalCreateDiagnostics(new Error('wrapper', { cause: error }))).toBeUndefined();
  expect(
    snapshotProposalCreateDiagnostics(
      Object.assign(new Error('forged'), {
        proposalCreateApi: 'consume_notes',
        proposalCreateFamily: 'sdk_account_read'
      })
    )
  ).toBeUndefined();
  for (const value of [
    { proposalCreateApi: 'consume_notes' },
    { proposalCreateApi: 'other', proposalCreateFamily: 'unmatched' },
    { proposalCreateApi: 'consume_notes', proposalCreateFamily: 'private' },
    { proposalCreateApi: 'consume_notes', proposalCreateFamily: 'unmatched', raw: 'canary' }
  ])
    expect(validateProposalCreateDiagnostics(value)).toBeUndefined();
  expect(() => observeProposalCreateRejection('primitive')).not.toThrow();
});
