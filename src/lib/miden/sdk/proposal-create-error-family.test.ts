import {
  classifyProposalCreateFailure,
  classifyProposalCreateRejection,
  hasOwnPoisonedRequestNoteConsumedText,
  PROPOSAL_CREATE_FAMILIES,
  PROPOSAL_CREATE_NOTE_VERIFY_REASONS
} from './proposal-create-error-family';
import { WasmClientPoisonedError } from './wasm-client-poison';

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

it('classifies request_note_consumed only after typed errors, prefixes, and vault shortfall, excluding poisoned chains and opaque tails', () => {
  expect(PROPOSAL_CREATE_FAMILIES).toContain('request_note_consumed');
  const noteConsumedText =
    'failed to execute transaction: invalid transaction request: note with details commitment 0xdeadbeef has already been consumed';
  expect(classifyProposalCreateRejection(new Error(noteConsumedText))).toBe('request_note_consumed');
  expect(classifyProposalCreateRejection(new Error('proposal failed', { cause: new Error(noteConsumedText) }))).toBe(
    'request_note_consumed'
  );
  // Precedence checks: typed error, prefix, and vault shortfall win over request_note_consumed.
  expect(
    classifyProposalCreateRejection(
      Object.assign(new Error(noteConsumedText), {
        name: 'ConsumeNoteNotAuthenticatedError',
        code: 'consume_notes_note_not_authenticated'
      })
    )
  ).toBe('consume_note_authentication');
  expect(classifyProposalCreateRejection(new Error('failed to get input note: ' + noteConsumedText))).toBe(
    'sdk_input_note_read'
  );
  expect(
    classifyProposalCreateRejection(
      new Error('assertion failed with error code: 644413868907058392 ' + noteConsumedText)
    )
  ).toBe('vault_shortfall');
  // Opaque boundary and poisoned pipeline exclude request_note_consumed.
  expect(classifyProposalCreateRejection(new Error('RPC error: ' + noteConsumedText))).toBe('unmatched');
  expect(classifyProposalCreateRejection(new Error('data store error: ' + noteConsumedText))).toBe('unmatched');
  expect(classifyProposalCreateRejection(new Error('storage error: ' + noteConsumedText))).toBe('unmatched');
  expect(
    classifyProposalCreateRejection(new WasmClientPoisonedError('watchdog', { cause: new Error(noteConsumedText) }))
  ).toBe('unmatched');
  expect(
    classifyProposalCreateRejection(new Error(noteConsumedText, { cause: new WasmClientPoisonedError('watchdog') }))
  ).toBe('unmatched');
  expect(classifyProposalCreateFailure(new Error(noteConsumedText))).toEqual({ family: 'request_note_consumed' });
  // Non-own prototype cause and throwing cause accessor do not invoke getters.
  const getter = jest.fn(() => {
    throw new Error('private');
  });
  const withGetterCause = Object.defineProperty(new Error('outer'), 'cause', { get: getter });
  expect(classifyProposalCreateRejection(withGetterCause)).toBe('unmatched');
  expect(getter).not.toHaveBeenCalled();
  const protoCause = Object.setPrototypeOf(new Error('outer'), { cause: new Error(noteConsumedText) });
  expect(classifyProposalCreateRejection(protoCause)).toBe('unmatched');
  // Deep poison vetoes request_note_consumed; truncated chains fail closed; cycles remain classifiable.
  const wrapDepth = (leaf: Error, levels: number) => {
    let node = leaf;
    for (let i = 0; i < levels; i++) node = new Error('outer', { cause: node });
    return node;
  };
  expect(
    classifyProposalCreateRejection(
      Object.assign(new Error(noteConsumedText), { cause: wrapDepth(new WasmClientPoisonedError('watchdog'), 5) })
    )
  ).toBe('unmatched');
  expect(
    classifyProposalCreateRejection(
      Object.assign(new Error(noteConsumedText), { cause: wrapDepth(new WasmClientPoisonedError('watchdog'), 62) })
    )
  ).toBe('unmatched');
  expect(
    classifyProposalCreateRejection(
      Object.assign(new Error(noteConsumedText), { cause: wrapDepth(new Error('end'), 63) })
    )
  ).toBe('unmatched');
  expect(classifyProposalCreateRejection(wrapDepth(new Error(noteConsumedText), 6))).toBe('unmatched');
  const cycleA = new Error(noteConsumedText);
  const cycleB = new Error('mid', { cause: cycleA });
  Object.defineProperty(cycleA, 'cause', { value: cycleB, configurable: true });
  expect(classifyProposalCreateRejection(cycleA)).toBe('request_note_consumed');
  // Higher-precedence wrapped links do not fall through to request_note_consumed.
  expect(
    classifyProposalCreateRejection(
      new Error('outer', {
        cause: Object.assign(new Error(noteConsumedText), {
          name: 'ConsumeNoteNotAuthenticatedError',
          code: 'consume_notes_note_not_authenticated'
        })
      })
    )
  ).toBe('unmatched');
  expect(
    classifyProposalCreateRejection(
      new Error('outer', { cause: new Error('failed to get input note: ' + noteConsumedText) })
    )
  ).toBe('unmatched');
  expect(
    classifyProposalCreateRejection(
      new Error('outer', {
        cause: new Error('assertion failed with error code: 644413868907058392 ' + noteConsumedText)
      })
    )
  ).toBe('unmatched');
  // Inherited poison name tags, deep prototypes, accessors on causes, string causes, and nested higher-precedence causes.
  expect(
    classifyProposalCreateRejection(
      new Error(noteConsumedText, { cause: Object.create({ name: 'WasmClientPoisonedError' }) })
    )
  ).toBe('unmatched');
  let deepProto: object = { name: 'WasmClientPoisonedError' };
  for (let i = 0; i < 17; i++) deepProto = Object.create(deepProto);
  expect(classifyProposalCreateRejection(new Error(noteConsumedText, { cause: deepProto }))).toBe('unmatched');
  const blockedCauseGetter = jest.fn(() => new WasmClientPoisonedError('watchdog'));
  expect(
    classifyProposalCreateRejection(
      Object.defineProperty(new Error(noteConsumedText), 'cause', { get: blockedCauseGetter })
    )
  ).toBe('unmatched');
  const throwingCauseGetter = jest.fn(() => {
    throw new Error('trap');
  });
  expect(
    classifyProposalCreateRejection(
      Object.defineProperty(new Error(noteConsumedText), 'cause', { get: throwingCauseGetter })
    )
  ).toBe('unmatched');
  const nameGetter = jest.fn(() => 'WasmClientPoisonedError');
  expect(
    classifyProposalCreateRejection(
      new Error(noteConsumedText, { cause: Object.defineProperty(new Error('trap'), 'name', { get: nameGetter }) })
    )
  ).toBe('unmatched');
  const codeGetter = jest.fn(() => 'consume_notes_note_not_authenticated');
  expect(
    classifyProposalCreateRejection(
      new Error(noteConsumedText, { cause: Object.defineProperty(new Error('trap'), 'code', { get: codeGetter }) })
    )
  ).toBe('unmatched');
  const msgGetter = jest.fn(() => 'trap');
  expect(
    classifyProposalCreateRejection(
      new Error(noteConsumedText, { cause: Object.defineProperty({}, 'message', { get: msgGetter }) })
    )
  ).toBe('unmatched');
  expect(blockedCauseGetter).not.toHaveBeenCalled();
  expect(throwingCauseGetter).not.toHaveBeenCalled();
  expect(nameGetter).not.toHaveBeenCalled();
  expect(codeGetter).not.toHaveBeenCalled();
  expect(msgGetter).not.toHaveBeenCalled();
  expect(classifyProposalCreateRejection(new Error('outer', { cause: noteConsumedText }))).toBe(
    'request_note_consumed'
  );
  expect(
    classifyProposalCreateRejection(wrapDepth(Object.assign(new Error('outer'), { cause: noteConsumedText }), 6))
  ).toBe('unmatched');
  expect(
    classifyProposalCreateRejection(new Error('outer', { cause: 'failed to get input note: ' + noteConsumedText }))
  ).toBe('unmatched');
  expect(
    classifyProposalCreateRejection(
      new Error('outer', { cause: 'assertion failed with error code: 644413868907058392 ' + noteConsumedText })
    )
  ).toBe('unmatched');
  expect(
    classifyProposalCreateRejection(
      new Error('outer', {
        cause: Object.assign(
          { name: 'ConsumeNoteNotAuthenticatedError', code: 'consume_notes_note_not_authenticated' },
          { cause: new Error(noteConsumedText) }
        )
      })
    )
  ).toBe('unmatched');
  expect(
    classifyProposalCreateRejection(
      new Error('outer', {
        cause: new Error('failed to get input note: wrapper', { cause: new Error(noteConsumedText) })
      })
    )
  ).toBe('unmatched');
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

describe('message-less root errors and hasOwnPoisonedRequestNoteConsumedText', () => {
  const noteConsumedText =
    'failed to execute transaction: invalid transaction request: note with details commitment 0xdeadbeef has already been consumed';
  const wrapDepth = (leaf: Error, levels: number) => {
    let node = leaf;
    for (let i = 0; i < levels; i++) node = new Error('outer', { cause: node });
    return node;
  };

  it('classifies a message-less Error wrapping consumed-note text while rejecting non-string message objects', () => {
    expect(classifyProposalCreateRejection(new Error(undefined, { cause: new Error(noteConsumedText) }))).toBe(
      'request_note_consumed'
    );
    const read = jest.fn(() => {
      throw new Error('private');
    });
    expect(classifyProposalCreateRejection({ message: { toString: read }, cause: new Error(noteConsumedText) })).toBe(
      'unmatched'
    );
    expect(
      classifyProposalCreateRejection(
        new Error(undefined, { cause: { message: { toString: read }, cause: new Error(noteConsumedText) } })
      )
    ).toBe('unmatched');
    expect(classifyProposalCreateRejection(new Error(undefined, { cause: { message: { toString: read } } }))).toBe(
      'unmatched'
    );
    expect(read).not.toHaveBeenCalled();
  });

  it('matches poisoned own-data consumed-note chains and fails closed on non-own, accessor, precedence, opaque, and bound violations', () => {
    expect(
      hasOwnPoisonedRequestNoteConsumedText(new WasmClientPoisonedError('watchdog', new Error(noteConsumedText)))
    ).toBe(true);
    expect(hasOwnPoisonedRequestNoteConsumedText(new Error(noteConsumedText))).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        new WasmClientPoisonedError('watchdog', new Error(undefined, { cause: new Error(noteConsumedText) }))
      )
    ).toBe(true);
    expect(hasOwnPoisonedRequestNoteConsumedText(new WasmClientPoisonedError('watchdog', noteConsumedText))).toBe(true);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        Object.setPrototypeOf(new Error(noteConsumedText), { cause: new WasmClientPoisonedError('watchdog') })
      )
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        new WasmClientPoisonedError('watchdog', Object.create({ message: noteConsumedText }))
      )
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        new WasmClientPoisonedError('watchdog', Object.setPrototypeOf({}, { cause: new Error(noteConsumedText) }))
      )
    ).toBe(false);

    const getter = jest.fn(() => noteConsumedText);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        Object.defineProperty(new WasmClientPoisonedError('watchdog'), 'name', { get: getter })
      )
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        Object.defineProperty(new WasmClientPoisonedError('watchdog'), 'code', { get: getter })
      )
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        Object.defineProperty(new WasmClientPoisonedError('watchdog'), 'message', { get: getter })
      )
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        Object.defineProperty(new WasmClientPoisonedError('watchdog'), 'cause', { get: getter })
      )
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        new WasmClientPoisonedError('watchdog', Object.defineProperty(new Error('trap'), 'message', { get: getter }))
      )
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        new WasmClientPoisonedError(
          'watchdog',
          Object.defineProperty(new Error(noteConsumedText), 'name', { get: getter })
        )
      )
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        new WasmClientPoisonedError(
          'watchdog',
          Object.defineProperty(new Error(noteConsumedText), 'code', { get: getter })
        )
      )
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        new WasmClientPoisonedError('watchdog', Object.defineProperty(new Error('mid'), 'cause', { get: getter }))
      )
    ).toBe(false);
    expect(getter).not.toHaveBeenCalled();

    const coerce = jest.fn(() => noteConsumedText);
    expect(
      hasOwnPoisonedRequestNoteConsumedText({
        name: 'WasmClientPoisonedError',
        message: { toString: coerce },
        cause: new Error(noteConsumedText)
      })
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        new WasmClientPoisonedError('watchdog', { message: { toString: coerce }, cause: new Error(noteConsumedText) })
      )
    ).toBe(false);
    expect(coerce).not.toHaveBeenCalled();

    // Higher-precedence vetoes at root and wrapped cause links.
    expect(
      hasOwnPoisonedRequestNoteConsumedText({
        name: 'ConsumeNoteNotAuthenticatedError',
        code: 'consume_notes_note_not_authenticated',
        message: noteConsumedText,
        cause: new WasmClientPoisonedError('watchdog')
      })
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        Object.assign(new WasmClientPoisonedError('watchdog', new Error(noteConsumedText)), {
          message: 'failed to get input note: ' + noteConsumedText
        })
      )
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        Object.assign(new WasmClientPoisonedError('watchdog', new Error(noteConsumedText)), {
          message: 'assertion failed with error code: 644413868907058392 ' + noteConsumedText
        })
      )
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        new WasmClientPoisonedError(
          'watchdog',
          Object.assign(new Error(noteConsumedText), {
            name: 'ConsumeNoteNotAuthenticatedError',
            code: 'consume_notes_note_not_authenticated'
          })
        )
      )
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        new WasmClientPoisonedError('watchdog', new Error('failed to get input note: ' + noteConsumedText))
      )
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        new WasmClientPoisonedError(
          'watchdog',
          new Error('assertion failed with error code: 644413868907058392 ' + noteConsumedText)
        )
      )
    ).toBe(false);

    // Opaque boundaries on root and cause.
    for (const prefix of ['RPC error: ', 'data store error: ', 'storage error: ']) {
      expect(
        hasOwnPoisonedRequestNoteConsumedText(
          Object.assign(new WasmClientPoisonedError('watchdog'), { message: prefix + noteConsumedText })
        )
      ).toBe(false);
      expect(
        hasOwnPoisonedRequestNoteConsumedText(
          new WasmClientPoisonedError('watchdog', new Error(prefix + noteConsumedText))
        )
      ).toBe(false);
    }

    // Depth, truncation, cycle, and throwing Proxy handling.
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        new WasmClientPoisonedError('watchdog', wrapDepth(new Error(noteConsumedText), 5))
      )
    ).toBe(false);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(
        Object.assign(new WasmClientPoisonedError('watchdog', wrapDepth(new Error('end'), 63)), {
          message: noteConsumedText
        })
      )
    ).toBe(false);
    const poisonedCycleA = new WasmClientPoisonedError('watchdog');
    const poisonedCycleB = new Error(noteConsumedText, { cause: poisonedCycleA });
    Object.defineProperty(poisonedCycleA, 'cause', { value: poisonedCycleB, configurable: true });
    expect(hasOwnPoisonedRequestNoteConsumedText(poisonedCycleA)).toBe(true);
    const cleanCycleA = new Error(noteConsumedText);
    const cleanCycleB = new Error('mid', { cause: cleanCycleA });
    Object.defineProperty(cleanCycleA, 'cause', { value: cleanCycleB, configurable: true });
    expect(hasOwnPoisonedRequestNoteConsumedText(cleanCycleA)).toBe(false);
    const proxyTrap = jest.fn(() => {
      throw new Error('trap');
    });
    expect(hasOwnPoisonedRequestNoteConsumedText(new Proxy({}, { getOwnPropertyDescriptor: proxyTrap }))).toBe(false);
    expect(proxyTrap).toHaveBeenCalled();
    let deepProto: object = { name: 'WasmClientPoisonedError' };
    for (let i = 0; i < 17; i++) deepProto = Object.create(deepProto);
    expect(
      hasOwnPoisonedRequestNoteConsumedText(Object.assign(Object.create(deepProto), { message: noteConsumedText }))
    ).toBe(false);
  });
});

describe('classifyProposalCreateFailure', () => {
  const noteId = `0x${'ab'.repeat(32)}`;
  const authError = (reason: string, id = noteId) =>
    Object.assign(new Error(`consume_notes: note ${id} could not be authenticated: ${reason}`), {
      name: 'ConsumeNoteNotAuthenticatedError',
      code: 'consume_notes_note_not_authenticated',
      noteId: id,
      reason
    });
  const verify = (family: string, noteVerifyReason: string) => ({ family, noteVerifyReason });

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
      classifyProposalCreateFailure(
        authError(`failed to fetch inclusion proofs from the node: https://rpc.mainnet.miden.io timeout amount=12345`)
      )
    ).toEqual(verify('consume_note_authentication', 'proof_fetch_failed'));
    expect(classifyProposalCreateFailure(authError('failed to fetch inclusion proofs from the node: '))).toEqual(
      verify('consume_note_authentication', 'proof_fetch_failed')
    );
    expect(
      classifyProposalCreateFailure(authError('the node has no inclusion proof for it (not committed on chain yet)'))
    ).toEqual(verify('consume_note_authentication', 'no_node_proof'));
    expect(
      classifyProposalCreateFailure(
        authError(`failed to import it with its inclusion proof: store rejected ${noteId} amount=42`)
      )
    ).toEqual(verify('consume_note_authentication', 'proof_import_failed'));
    expect(classifyProposalCreateFailure(authError('failed to import it with its inclusion proof: '))).toEqual(
      verify('consume_note_authentication', 'proof_import_failed')
    );
    expect(
      classifyProposalCreateFailure(
        authError(
          'its inclusion proof was imported but the local store could not verify it against the chain even after a sync'
        )
      )
    ).toEqual(verify('consume_note_authentication', 'post_sync_unverified'));
    expect(classifyProposalCreateFailure(authError('the local store holds no inclusion proof to pin it with'))).toEqual(
      verify('consume_note_authentication', 'local_proof_missing')
    );
    expect(
      classifyProposalCreateFailure(authError('the local store holds no inclusion proof to pin it with', 'mtst1nonhex'))
    ).toEqual(verify('consume_note_authentication', 'local_proof_missing'));
  });

  it('returns unmatched for unrecognized reason strings or trailing text on exact templates', () => {
    for (const reason of [
      'unknown future reason',
      'the local store holds no inclusion proof to pin it with extra',
      'the node has no inclusion proof for it (not committed on chain yet) extra',
      'its inclusion proof was imported but the local store could not verify it against the chain even after a sync extra',
      `consume_notes: note ${noteId} could not be authenticated: the local store holds no inclusion proof to pin it with`,
      ''
    ])
      expect(classifyProposalCreateFailure(authError(reason))).toEqual(
        verify('consume_note_authentication', 'unmatched')
      );
  });

  it('returns unreadable for throwing, missing, or non-string own reason without invoking getters', () => {
    const read = jest.fn(() => {
      throw new Error('private');
    });
    const throwingReason = Object.defineProperty(
      { name: 'ConsumeNoteNotAuthenticatedError', code: 'consume_notes_note_not_authenticated' },
      'reason',
      { get: read }
    );
    expect(classifyProposalCreateFailure(throwingReason)).toEqual(verify('consume_note_authentication', 'unreadable'));
    expect(read).not.toHaveBeenCalled();
    expect(
      classifyProposalCreateFailure({
        name: 'ConsumeNoteNotAuthenticatedError',
        code: 'consume_notes_note_not_authenticated',
        reason: 42
      })
    ).toEqual(verify('consume_note_authentication', 'unreadable'));
    expect(
      classifyProposalCreateFailure({
        name: 'ConsumeNoteNotAuthenticatedError',
        code: 'consume_notes_note_not_authenticated'
      })
    ).toEqual(verify('consume_note_authentication', 'unreadable'));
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
    expect(classifyProposalCreateFailure(throwingProxy)).toEqual(verify('consume_note_authentication', 'unreadable'));
  });

  it('omits noteVerifyReason for non-matching errors, wrong pairs, primitives, or throwing identity reads', () => {
    const read = jest.fn(() => {
      throw new Error('private');
    });
    for (const error of [
      new Error('private'),
      {
        name: 'ConsumeNoteNotAuthenticatedError',
        code: 'wrong',
        reason: 'the local store holds no inclusion proof to pin it with'
      },
      {
        name: 'WrongError',
        code: 'consume_notes_note_not_authenticated',
        reason: 'the local store holds no inclusion proof to pin it with'
      },
      null,
      undefined,
      'private',
      7,
      Symbol('private')
    ]) {
      const result = classifyProposalCreateFailure(error);
      expect(result).toEqual({ family: 'unmatched' });
      expect(Object.prototype.hasOwnProperty.call(result, 'noteVerifyReason')).toBe(false);
    }
    const throwingIdentity = classifyProposalCreateFailure(Object.defineProperty({}, 'name', { get: read }));
    expect(throwingIdentity).toEqual({ family: 'unreadable' });
    expect(Object.prototype.hasOwnProperty.call(throwingIdentity, 'noteVerifyReason')).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });
});
