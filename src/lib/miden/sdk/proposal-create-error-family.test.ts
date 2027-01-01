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

it('classifies empty_ignored_input_notes strictly and preserves higher-precedence classifications', () => {
  expect(PROPOSAL_CREATE_FAMILIES).toContain('empty_ignored_input_notes');
  const exactMessage = 'No valid input notes remain to consume; all input notes were already spent or invalid';
  const emptyIgnored = Object.assign(new Error(exactMessage), { name: 'EmptyIgnoredInputNotesError' });
  expect(classifyProposalCreateRejection(emptyIgnored)).toBe('empty_ignored_input_notes');
  expect(classifyProposalCreateFailure(emptyIgnored)).toEqual({ family: 'empty_ignored_input_notes' });

  // Wrong message or unexpected own code does not match.
  expect(
    classifyProposalCreateRejection(Object.assign(new Error('private canary'), { name: 'EmptyIgnoredInputNotesError' }))
  ).toBe('unmatched');
  expect(
    classifyProposalCreateRejection(
      Object.assign(new Error(exactMessage), { name: 'EmptyIgnoredInputNotesError', code: 'other' })
    )
  ).toBe('unmatched');
  expect(
    classifyProposalCreateRejection(
      Object.assign(new Error(exactMessage), { name: 'EmptyIgnoredInputNotesError', code: undefined })
    )
  ).toBe('unmatched');

  // Higher-precedence typed error and prefix checks win over empty_ignored_input_notes.
  expect(
    classifyProposalCreateRejection(
      Object.assign(new Error(exactMessage), {
        name: 'ConsumeNoteNotAuthenticatedError',
        code: 'consume_notes_note_not_authenticated'
      })
    )
  ).toBe('consume_note_authentication');
  expect(
    classifyProposalCreateRejection(
      Object.assign(new Error('failed to get input note: canary'), { name: 'EmptyIgnoredInputNotesError' })
    )
  ).toBe('sdk_input_note_read');

  // EmptyIgnoredInputNotesError wins over a nested request_note_consumed cause.
  const noteConsumedText =
    'failed to execute transaction: invalid transaction request: note with details commitment 0xdeadbeef has already been consumed';
  expect(
    classifyProposalCreateRejection(
      Object.assign(new Error(exactMessage, { cause: new Error(noteConsumedText) }), {
        name: 'EmptyIgnoredInputNotesError'
      })
    )
  ).toBe('empty_ignored_input_notes');
  expect(classifyProposalCreateRejection(new Error('outer', { cause: emptyIgnored }))).toBe('unmatched');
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
  const poisoned = (cause?: unknown) => new WasmClientPoisonedError('watchdog', cause);
  const check = hasOwnPoisonedRequestNoteConsumedText;
  const wrapDepth = (leaf: Error, levels: number) => {
    let node = leaf;
    for (let i = 0; i < levels; i++) node = new Error('outer', { cause: node });
    return node;
  };

  it('classifies a message-less Error wrapping consumed-note text while rejecting non-string message objects', () => {
    const read = jest.fn(() => {
      throw new Error('private');
    });
    expect(classifyProposalCreateRejection(new Error(undefined, { cause: new Error(noteConsumedText) }))).toBe(
      'request_note_consumed'
    );
    for (const err of [
      { message: { toString: read }, cause: new Error(noteConsumedText) },
      new Error(undefined, { cause: { message: { toString: read }, cause: new Error(noteConsumedText) } }),
      new Error(undefined, { cause: { message: { toString: read } } })
    ]) {
      expect(classifyProposalCreateRejection(err)).toBe('unmatched');
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('matches poisoned own-data consumed-note chains and fails closed on non-own, accessor, precedence, opaque, and bound violations', () => {
    const getter = jest.fn(() => noteConsumedText);
    const coerce = jest.fn(() => noteConsumedText);
    const authTag = { name: 'ConsumeNoteNotAuthenticatedError', code: 'consume_notes_note_not_authenticated' };
    const wrapProp = (base: object, key: string) => Object.defineProperty(base, key, { get: getter });

    expect(check(poisoned(new Error(noteConsumedText)))).toBe(true);
    expect(check(poisoned(new Error(undefined, { cause: new Error(noteConsumedText) })))).toBe(true);
    expect(check(poisoned(noteConsumedText))).toBe(true);
    expect(check(new Error(noteConsumedText))).toBe(false);

    const protoCauseGetter = jest.fn(() => new Error('trap'));
    for (const err of [
      Object.setPrototypeOf(new Error(noteConsumedText), { cause: poisoned() }),
      Object.setPrototypeOf(new Error(noteConsumedText), { cause: new Error('failed to get input note: x') }),
      Object.setPrototypeOf(new Error(noteConsumedText), Object.defineProperty({}, 'cause', { get: protoCauseGetter }))
    ]) {
      expect(classifyProposalCreateRejection(err)).toBe('unmatched');
    }
    expect(protoCauseGetter).not.toHaveBeenCalled();

    for (const err of [
      Object.setPrototypeOf(new Error(noteConsumedText), { cause: poisoned() }),
      poisoned(Object.setPrototypeOf(new Error(noteConsumedText), { cause: new Error('failed to get input note: x') })),
      poisoned(Object.create({ message: noteConsumedText })),
      poisoned(Object.setPrototypeOf({}, { cause: new Error(noteConsumedText) })),
      ...['name', 'code', 'message', 'cause'].map(k => wrapProp(poisoned(), k)),
      poisoned(wrapProp(new Error('trap'), 'message')),
      poisoned(wrapProp(new Error(noteConsumedText), 'name')),
      poisoned(wrapProp(new Error(noteConsumedText), 'code')),
      poisoned(wrapProp(new Error('mid'), 'cause')),
      { name: 'WasmClientPoisonedError', message: { toString: coerce }, cause: new Error(noteConsumedText) },
      poisoned({ message: { toString: coerce }, cause: new Error(noteConsumedText) }),
      { ...authTag, message: noteConsumedText, cause: poisoned() },
      Object.assign(poisoned(new Error(noteConsumedText)), {
        message: 'failed to get input note: ' + noteConsumedText
      }),
      Object.assign(poisoned(new Error(noteConsumedText)), {
        message: 'assertion failed with error code: 644413868907058392 ' + noteConsumedText
      }),
      poisoned(Object.assign(new Error(noteConsumedText), authTag)),
      poisoned(new Error('failed to get input note: ' + noteConsumedText)),
      poisoned(new Error('assertion failed with error code: 644413868907058392 ' + noteConsumedText)),
      ...['RPC error: ', 'data store error: ', 'storage error: '].flatMap(p => [
        Object.assign(poisoned(), { message: p + noteConsumedText }),
        poisoned(new Error(p + noteConsumedText))
      ]),
      poisoned(wrapDepth(new Error(noteConsumedText), 5)),
      Object.assign(poisoned(wrapDepth(new Error('end'), 63)), { message: noteConsumedText })
    ]) {
      expect(check(err)).toBe(false);
    }
    expect(getter).not.toHaveBeenCalled();
    expect(coerce).not.toHaveBeenCalled();

    const poisonedCycleA = poisoned();
    const poisonedCycleB = new Error(noteConsumedText, { cause: poisonedCycleA });
    Object.defineProperty(poisonedCycleA, 'cause', { value: poisonedCycleB, configurable: true });
    expect(check(poisonedCycleA)).toBe(true);
    const cleanCycleA = new Error(noteConsumedText);
    Object.defineProperty(cleanCycleA, 'cause', {
      value: new Error('mid', { cause: cleanCycleA }),
      configurable: true
    });
    expect(check(cleanCycleA)).toBe(false);
    const proxyTrap = jest.fn(() => {
      throw new Error('trap');
    });
    expect(check(new Proxy({}, { getOwnPropertyDescriptor: proxyTrap }))).toBe(false);
    expect(proxyTrap).toHaveBeenCalled();
    let deepProto: object = { name: 'WasmClientPoisonedError' };
    for (let i = 0; i < 17; i++) deepProto = Object.create(deepProto);
    expect(check(Object.assign(Object.create(deepProto), { message: noteConsumedText }))).toBe(false);
    const wrappedProtoNameGetter = jest.fn(() => 'OtherError');
    const wrappedDeep = Object.assign(Object.create(deepProto), { message: noteConsumedText, cause: undefined });
    const wrappedNameGetter = Object.assign(
      Object.create(Object.defineProperty({}, 'name', { get: wrappedProtoNameGetter })),
      { message: noteConsumedText, cause: undefined }
    );
    const wrappedProtoThrow = new Proxy(
      { message: noteConsumedText, cause: undefined },
      {
        getPrototypeOf() {
          throw new Error('proto trap');
        }
      }
    );
    for (const bad of [wrappedDeep, wrappedNameGetter, wrappedProtoThrow]) {
      expect(check(poisoned(bad))).toBe(false);
    }
    expect(wrappedProtoNameGetter).not.toHaveBeenCalled();
    // Bounded prototype cycles, 16-read cap, function prototypes, shadowing, and subclass identity.
    const classify = classifyProposalCreateRejection;
    const makeProxy = (ownName?: string, omitCause = false, kind: 'cycle' | 'chain' = 'cycle') => {
      let reads = 0;
      const base: Record<string, unknown> = { message: noteConsumedText, ...(omitCause ? {} : { cause: undefined }) };
      if (ownName !== undefined) base.name = ownName;
      const next = (idx: number): object =>
        new Proxy(idx === 0 ? base : {}, {
          getPrototypeOf: () => {
            if (++reads > 16) throw new Error('exceeded 16 prototype reads');
            return kind === 'cycle' ? root : idx < 17 ? next(idx + 1) : null;
          }
        });
      const root: object = next(0);
      return { root, reads: () => reads };
    };
    const [c1, c2] = [makeProxy(), makeProxy('WasmClientPoisonedError', true)];
    const [ch1, ch2] = [makeProxy(undefined, false, 'chain'), makeProxy('WasmClientPoisonedError', true, 'chain')];
    expect([classify(c1.root), c1.reads(), check(c2.root), c2.reads()]).toEqual(['unmatched', 1, false, 1]);
    expect([classify(ch1.root), ch1.reads(), check(ch2.root), ch2.reads()]).toEqual(['unmatched', 16, false, 16]);
    let twoReads = 0;
    const bump = <T>(v: T): T => {
      twoReads += 1;
      return v;
    };
    const pA: object = new Proxy({ message: noteConsumedText, cause: undefined }, { getPrototypeOf: () => bump(pB) });
    const pB: object = new Proxy({}, { getPrototypeOf: () => bump(pA) });
    expect([classify(pA), twoReads]).toEqual(['unmatched', 2]);
    for (const proto of [
      Object.setPrototypeOf(() => {}, WasmClientPoisonedError.prototype),
      Object.assign(() => {}, { cause: poisoned() })
    ]) {
      expect(classify(Object.setPrototypeOf(new Error(noteConsumedText), proto))).toBe('unmatched');
    }
    const fnName = Object.defineProperty(() => {}, 'name', { value: 'WasmClientPoisonedError' });
    expect(classify(Object.assign(Object.create(fnName), { message: noteConsumedText }))).toBe('unmatched');
    const poisonTag = { name: 'WasmClientPoisonedError' };
    const shadowOwn = Object.defineProperty(Object.create(poisonTag), 'name', { value: undefined });
    const shadowMid = Object.create(Object.defineProperty(Object.create(poisonTag), 'name', { value: 42 }));
    expect([
      check(Object.assign(shadowOwn, { message: noteConsumedText })),
      check(Object.assign(shadowMid, { message: noteConsumedText }))
    ]).toEqual([false, false]);
    const subProto = Object.assign(Object.create(WasmClientPoisonedError.prototype), { name: 'Error' });
    const subPoison = Object.assign(Object.create(subProto), { name: 'CustomError', message: noteConsumedText });
    expect([classify(subPoison), check(subPoison)]).toEqual(['unmatched', true]);
    const fnAuth = Object.defineProperties(() => {}, {
      name: { value: 'ConsumeNoteNotAuthenticatedError' },
      code: { value: 'consume_notes_note_not_authenticated' }
    });
    const fnMsg = Object.defineProperty(() => {}, 'message', { value: noteConsumedText });
    const fnCausePoison = Object.defineProperty(() => {}, 'name', { value: 'WasmClientPoisonedError' });
    const depth6Indef = wrapDepth(new Error('submission came back without a definite outcome'), 5);
    expect([classify(fnAuth), check(fnAuth), classify(fnMsg), check(fnMsg)]).toEqual([
      'unmatched',
      false,
      'unmatched',
      false
    ]);
    expect([classify(new Error(noteConsumedText, { cause: fnCausePoison })), check(poisoned(fnCausePoison))]).toEqual([
      'unmatched',
      false
    ]);
    expect(
      classify(
        Object.assign(new Error(noteConsumedText), { cause: wrapDepth(new Error('mid', { cause: fnAuth }), 62) })
      )
    ).toBe('unmatched');
    expect(check(poisoned(new Error(noteConsumedText, { cause: depth6Indef })))).toBe(false);
    expect(check(poisoned(new Error(noteConsumedText, { cause: 'came back without a definite outcome' })))).toBe(false);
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
