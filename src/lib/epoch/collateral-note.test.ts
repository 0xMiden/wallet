import { FungibleAsset, Note, TransactionRequestBuilder, Word } from '@miden-sdk/miden-sdk/lazy';

import { midenClientProxy } from 'lib/miden/back/miden-client-proxy';

import { buildEpochCollateralRequestBytes } from './collateral-note';

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  // `randomFeeSalt` builds the declared fee-conversion salt from these; it used to run
  // inside the (mocked-away) fee-auth helper, so the SDK mock never needed them.
  Felt: jest.fn((v: any) => ({ v })),
  Word: { newFromFelts: jest.fn((felts: any) => ({ kind: 'word', felts })) },
  // As strict as the SDK where it matters: fromHex takes only a literal `0x`, and fromBech32 rejects a hex
  // id and an underscore (a routing suffix it cannot decode).
  AccountId: {
    fromHex: jest.fn((hex: any) => {
      if (!hex.startsWith('0x')) throw new Error('hex encoded data must start with 0x');
      return { toString: () => `accountId-${hex}` };
    })
  },
  Address: {
    fromBech32: jest.fn((str: any) => {
      if (/^0x/i.test(str) || str.includes('_')) throw new Error(`invalid bech32 address: ${str}`);
      return { accountId: () => ({ toString: () => `accountId-${str}` }) };
    }),
    fromAccountId: jest.fn((id: any) => ({ toBech32: () => `bech32-${id}` }))
  },
  NetworkId: { testnet: jest.fn(() => 'testnet'), devnet: jest.fn(() => 'devnet') },
  FungibleAsset: Object.assign(
    jest.fn((faucetId: any, amount: any) => ({ kind: 'ctor-asset', faucetId, amount })),
    { fromVaultKey: jest.fn((key: any, amount: any) => ({ kind: 'vault-key-asset', key, amount })) }
  ),
  Note: {
    createP2IDNote: jest.fn((...args: any[]) => ({ kind: 'p2id', args })),
    createP2IDENote: jest.fn((...args: any[]) => {
      let taken = false;
      return {
        kind: 'p2ide',
        args,
        take: () => {
          taken = true;
        },
        id: () => {
          if (taken) throw new Error('null pointer passed to rust');
          return { toString: () => 'note-p2ide-id' };
        }
      };
    })
  },
  NoteAssets: jest.fn(function (this: any, assets: any) {
    this.assets = assets;
  }),
  NoteAttachment: jest.fn(function (this: any, felts: any) {
    this.felts = felts;
  }),
  // Takes each note by value, as the browser build's glue does, so a later `note.id()` throws.
  NoteArray: jest.fn(function (this: any, notes: any) {
    for (const note of notes) note.take();
    this.notes = notes;
  }),
  NoteType: { Private: 'Private', Public: 'Public' },
  // The request starts from the fee-aware builder, never a fresh one: constructing this
  // would mean the multisig fee auth args were dropped.
  TransactionRequestBuilder: jest.fn()
}));

// The own notes a built request reports creating: copies of the note, as the SDK hands them out, so they stay readable
// after the builder took the note. The id is upper case to show the row records it as the summary decode spells it.
const ownNote = (id = '0xC0FFEE') => ({ id: () => ({ toString: () => id }) });
const builtRequest = (notes = [ownNote()]) => ({
  serialize: () => new Uint8Array([1, 2, 3]),
  expectedOutputOwnNotes: () => notes
});
// The builder `feeAwareTransactionRequestBuilder` hands back. The request has to be built
// from THIS object, since it is the one carrying the committed fee auth args.
const feeAwareBuilder = {
  withOwnOutputNotes: jest.fn(),
  withFeeConversionSalt: jest.fn(),
  build: jest.fn(() => builtRequest())
};
const mockFeeAwareTransactionRequestBuilder = jest.fn(
  async (_account: string, _options: { feeConversionSalt: unknown }) => feeAwareBuilder
);

// The lock hands its callback a HOLD, and the builder re-checks ownership after
// the account read (#788 follow-up). Model both here: a hold-less pass-through
// would make `assertWasmHoldCurrent` throw on the happy path, and a mock with no
// way to revoke ownership could not exercise the eviction guard at all.
let currentWasmHold: object | null = null;
const revokeWasmHold = () => {
  currentWasmHold = null;
};

jest.mock('lib/miden/sdk/miden-client', () => ({
  getCurrentWasmLockHold: () => currentWasmHold,
  // Re-implements the real comparison against the mock's current hold - a no-op
  // here would make the eviction test below vacuously green.
  assertWasmHoldCurrent: (hold: object | null, where: string) => {
    if (hold !== null && hold === currentWasmHold) return;
    throw new Error(`operation abandoned ${where}`);
  },
  getMidenClient: async () => ({
    client: { feeAwareTransactionRequestBuilder: mockFeeAwareTransactionRequestBuilder }
  }),
  withWasmClientLock: async (fn: (hold: object) => unknown) => {
    const hold = { mock: 'wasm-lock-hold' };
    currentWasmHold = hold;
    try {
      return await fn(hold);
    } finally {
      if (currentWasmHold === hold) currentWasmHold = null;
    }
  }
}));

jest.mock('lib/miden/back/miden-client-proxy', () => ({
  midenClientProxy: { getAccount: jest.fn() }
}));

jest.mock('./chain', () => ({
  getCurrentMidenBlock: jest.fn(async () => 1000)
}));

const mockGetAccount = midenClientProxy.getAccount as jest.Mock;

/** One fungible slot, as `account.vault().fungibleAssets()` returns it. */
const vaultAsset = (faucetHex: string, amount: bigint, flag: string) => ({
  faucetId: () => ({ toString: () => faucetHex }),
  amount: () => amount,
  vaultKey: () => `vaultKey-${faucetHex}-${flag}`
});

const accountHolding = (...assets: ReturnType<typeof vaultAsset>[]) => ({
  vault: () => ({ fungibleAssets: () => assets })
});

const SENDER = '0xsender';
const FAUCET = '0xfaucet';
const FAUCET_HEX = 'accountId-0xfaucet';

const build = (overrides: Partial<Parameters<typeof buildEpochCollateralRequestBytes>[0]> = {}) =>
  buildEpochCollateralRequestBytes({
    senderAccountId: SENDER,
    allocatorId: '0xallocator',
    faucetId: FAUCET,
    amount: 100n,
    recallBlocks: 2016,
    bindingAttachmentFelts: [1n, 2n, 3n],
    ...overrides
  });

beforeEach(() => {
  jest.clearAllMocks();
  feeAwareBuilder.withOwnOutputNotes.mockReturnValue(feeAwareBuilder);
});

// The collateral note REMOVES the asset from the sender's vault, so it is subject
// to exactly the callback-flag rule every send is: the flag is part of the vault
// key, and an asset rebuilt from faucet id + amount carries the default Disabled
// flag. This path used to do precisely that, so an Epoch bridge or Earn deposit of
// a callback-enabled collateral asset addressed an empty slot and was rejected by
// the kernel - the whole flow failing at the first note it mints.
describe('the collateral asset is taken from the slot the sender actually holds', () => {
  it('derives it from the vault key, flag included', async () => {
    mockGetAccount.mockResolvedValue(accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')));

    await build();

    expect(FungibleAsset.fromVaultKey).toHaveBeenCalledWith(`vaultKey-${FAUCET_HEX}-enabled`, 100n);
    expect(FungibleAsset).not.toHaveBeenCalled();
  });

  // A faucet occupies one slot per callback flag, so both variants can be held at
  // once and matching on faucet id alone takes whichever comes first.
  it('picks the slot that can fund the amount when a faucet occupies two', async () => {
    mockGetAccount.mockResolvedValue(
      accountHolding(vaultAsset(FAUCET_HEX, 10n, 'disabled'), vaultAsset(FAUCET_HEX, 500n, 'enabled'))
    );

    await build();

    expect(FungibleAsset.fromVaultKey).toHaveBeenCalledWith(`vaultKey-${FAUCET_HEX}-enabled`, 100n);
  });

  it('reads the sender account by its canonical id', async () => {
    mockGetAccount.mockResolvedValue(accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')));

    await build({ senderAccountId: '0xsender_guardiansuffix' });

    // The composite guardian form names the account in its address part only.
    expect(mockGetAccount).toHaveBeenCalledWith('accountId-0xsender');
  });

  it('builds the note for a sender id written with an uppercase 0X prefix', async () => {
    mockGetAccount.mockResolvedValue(accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')));

    await expect(build({ senderAccountId: '0Xsender' })).resolves.toMatchObject({ noteId: '0xc0ffee' });

    expect(mockGetAccount).toHaveBeenCalledWith('accountId-0xsender');
    const [sender] = (Note.createP2IDENote as jest.Mock).mock.calls[0]!;
    expect(sender.toString()).toBe('accountId-0xsender');
  });

  it('still builds a request when the vault shows nothing, rather than blocking the bridge', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockGetAccount.mockResolvedValue(accountHolding());

    await expect(build()).resolves.toEqual({
      requestBytes: new Uint8Array([1, 2, 3]),
      reclaimHeight: 3016,
      noteId: '0xc0ffee'
    });

    expect(FungibleAsset.fromVaultKey).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does the same when the account cannot be read at all', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockGetAccount.mockResolvedValue(null);

    await expect(build()).resolves.toEqual({
      requestBytes: new Uint8Array([1, 2, 3]),
      reclaimHeight: 3016,
      noteId: '0xc0ffee'
    });

    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('rejects an amount the asset type cannot represent', async () => {
    mockGetAccount.mockResolvedValue(accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')));

    await expect(build({ amount: 1n << 64n })).rejects.toThrow(/outside the representable range/);
  });
});

// #788 follow-up: an eviction during the account read hands the mutex to a
// successor without stopping this callback, and the very next step reads
// `vault().fungibleAssets()` on the returned account - a WASM call on an object
// borrowed from the client's RefCell, i.e. the double borrow, not a stale read.
// Everything in this hold is write PREP (nothing is submitted), so aborting is
// always safe.
describe('the build is abandoned when the WASM lock hold is evicted', () => {
  it('during the account read: neither the vault nor the note is touched', async () => {
    mockGetAccount.mockImplementation(async () => {
      revokeWasmHold();
      return accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled'));
    });

    await expect(build()).rejects.toThrow('operation abandoned before the collateral vault read');

    expect(FungibleAsset.fromVaultKey).not.toHaveBeenCalled();
    expect(Note.createP2IDENote).not.toHaveBeenCalled();
  });
});

// Since protocol 0.17 a guarded (multisig) sender resolves three words of fee auth args;
// `withFeeConversionSalt` committed two and the proposal died with `advice stack read failed`.
// The request therefore starts from the SDK's fee-aware builder for the account that will
// execute it, and that builder is the one the collateral note lands on.
describe('the request carries the fee auth args of the executing account', () => {
  beforeEach(() => {
    mockGetAccount.mockResolvedValue(accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')));
  });

  it('asks the fee-aware builder for the sender, with the declared salt', async () => {
    await build({ senderAccountId: '0xsender_guardiansuffix' });

    expect(mockFeeAwareTransactionRequestBuilder).toHaveBeenCalledTimes(1);
    // The composite guardian form names the account in its address part only; the salt is
    // the one `randomFeeSalt` drew for this build.
    expect(mockFeeAwareTransactionRequestBuilder).toHaveBeenCalledWith('accountId-0xsender', {
      feeConversionSalt: (Word.newFromFelts as jest.Mock).mock.results[0]!.value
    });
    expect(Word.newFromFelts).toHaveBeenCalledTimes(1);
  });

  it('adds the collateral note to that builder and builds from it', async () => {
    await expect(build()).resolves.toEqual(expect.objectContaining({ requestBytes: new Uint8Array([1, 2, 3]) }));

    const [notes] = feeAwareBuilder.withOwnOutputNotes.mock.calls[0];
    expect(notes.notes).toEqual([(Note.createP2IDENote as jest.Mock).mock.results[0]!.value]);
    expect(feeAwareBuilder.build).toHaveBeenCalledTimes(1);
    expect(feeAwareBuilder.withFeeConversionSalt).not.toHaveBeenCalled();
    expect(TransactionRequestBuilder).not.toHaveBeenCalled();
  });

  it('is abandoned when the hold is evicted while the fee-aware builder resolves', async () => {
    mockFeeAwareTransactionRequestBuilder.mockImplementationOnce(async () => {
      revokeWasmHold();
      return feeAwareBuilder;
    });

    await expect(build()).rejects.toThrow('operation abandoned after the fee-aware collateral builder');

    expect(feeAwareBuilder.withOwnOutputNotes).not.toHaveBeenCalled();
    expect(feeAwareBuilder.build).not.toHaveBeenCalled();
  });
});

// Guarding the parts of the note the allocator validates, which the asset change
// runs alongside and must not disturb.
describe('the rest of the allocator contract is unchanged', () => {
  beforeEach(() => {
    mockGetAccount.mockResolvedValue(accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')));
  });

  it('addresses the allocator and measures the reclaim window from the fresh head', async () => {
    await build();

    const [sender, allocator, , reclaimAfter, timelock, noteType] = (Note.createP2IDENote as jest.Mock).mock.calls[0];
    expect(sender.toString()).toBe('accountId-0xsender');
    expect(allocator.toString()).toBe('accountId-0xallocator');
    expect(reclaimAfter).toBe(1000 + 2016);
    expect(timelock).toBeNull();
    // Private would be "not found on-chain" to the allocator.
    expect(noteType).toBe('Public');
  });

  it("returns the note's own reclaim height and id with the request bytes (#1250)", async () => {
    const result = await build();

    expect(result).toEqual({ requestBytes: new Uint8Array([1, 2, 3]), reclaimHeight: 3016, noteId: '0xc0ffee' });
    expect(result.reclaimHeight).toBe((Note.createP2IDENote as jest.Mock).mock.calls[0][3]);
  });

  // The row binds signing to this id, so it is read from the request whose bytes are queued, not from the note handed in.
  it('takes the id from the one note the built request creates', async () => {
    feeAwareBuilder.build.mockReturnValueOnce(builtRequest([ownNote('0xBUILT')]));

    await expect(build()).resolves.toMatchObject({ noteId: '0xbuilt' });
  });

  it.each([
    ['no note', []],
    ['two notes', [ownNote('0xBUILT'), ownNote('0xOTHER')]]
  ])('returns no request when the built request creates %s rather than one', async (_count, notes) => {
    feeAwareBuilder.build.mockReturnValueOnce(builtRequest(notes));

    await expect(build()).rejects.toThrow(`the request creates ${notes.length} own output notes, not one`);
  });

  it('writes the mandate-binding felts verbatim', async () => {
    await build({ bindingAttachmentFelts: [7n, 8n, 9n] });

    const attachment = (Note.createP2IDENote as jest.Mock).mock.calls[0][6];
    expect(attachment.felts).toEqual(BigUint64Array.from([7n, 8n, 9n]));
  });

  it('aborts before acquiring the WASM lock or creating the P2IDE note', async () => {
    const { getCurrentMidenBlock } = jest.requireMock<{ getCurrentMidenBlock: jest.Mock }>('./chain');
    getCurrentMidenBlock.mockClear();

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      buildEpochCollateralRequestBytes({
        senderAccountId: '0xsender',
        allocatorId: '0xallocator',
        faucetId: FAUCET_HEX,
        amount: 500n,
        recallBlocks: 2016,
        bindingAttachmentFelts: [1n],
        signal: preAborted.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(getCurrentMidenBlock).not.toHaveBeenCalled();

    let resolveBlock!: (block: number) => void;
    getCurrentMidenBlock.mockImplementationOnce(() => new Promise(resolve => (resolveBlock = resolve)));

    const controller = new AbortController();
    const pending = buildEpochCollateralRequestBytes({
      senderAccountId: '0xsender',
      allocatorId: '0xallocator',
      faucetId: FAUCET_HEX,
      amount: 500n,
      recallBlocks: 2016,
      bindingAttachmentFelts: [1n],
      signal: controller.signal
    });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    resolveBlock(1000);
    expect(mockGetAccount).not.toHaveBeenCalled();
    expect(Note.createP2IDENote).not.toHaveBeenCalled();

    const lockController = new AbortController();
    const midenClientMod = jest.requireMock<{
      withWasmClientLock: (fn: (hold: object) => unknown) => Promise<unknown>;
    }>('lib/miden/sdk/miden-client');
    jest.spyOn(midenClientMod, 'withWasmClientLock').mockImplementationOnce(async fn => {
      lockController.abort();
      return fn({ mock: 'wasm-lock-hold' });
    });
    await expect(
      buildEpochCollateralRequestBytes({
        senderAccountId: '0xsender',
        allocatorId: '0xallocator',
        faucetId: FAUCET_HEX,
        amount: 500n,
        recallBlocks: 2016,
        bindingAttachmentFelts: [1n],
        signal: lockController.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockGetAccount).not.toHaveBeenCalled();

    const insideController = new AbortController();
    mockGetAccount.mockImplementationOnce(async () => {
      insideController.abort();
      return accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled'));
    });
    await expect(
      buildEpochCollateralRequestBytes({
        senderAccountId: '0xsender',
        allocatorId: '0xallocator',
        faucetId: FAUCET_HEX,
        amount: 500n,
        recallBlocks: 2016,
        bindingAttachmentFelts: [1n],
        signal: insideController.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(Note.createP2IDENote).not.toHaveBeenCalled();

    const builderController = new AbortController();
    mockGetAccount.mockResolvedValueOnce(accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')));
    mockFeeAwareTransactionRequestBuilder.mockImplementationOnce(async () => {
      builderController.abort();
      return feeAwareBuilder;
    });
    await expect(
      buildEpochCollateralRequestBytes({
        senderAccountId: '0xsender',
        allocatorId: '0xallocator',
        faucetId: FAUCET_HEX,
        amount: 500n,
        recallBlocks: 2016,
        bindingAttachmentFelts: [1n],
        signal: builderController.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(feeAwareBuilder.withOwnOutputNotes).not.toHaveBeenCalled();

    // Microtask abort after getCurrentMidenBlock resolves never enters withWasmClientLock.
    const scheduleMicrotaskAbort = (c: AbortController) => {
      void Promise.resolve().then(() => Promise.resolve().then(() => c.abort()));
    };
    const lockSpy = jest.spyOn(midenClientMod, 'withWasmClientLock');
    lockSpy.mockClear();
    const blockResolveAbort = new AbortController();
    getCurrentMidenBlock.mockImplementationOnce(async () => {
      scheduleMicrotaskAbort(blockResolveAbort);
      return 1000;
    });
    await expect(build({ signal: blockResolveAbort.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(lockSpy).not.toHaveBeenCalled();
    lockSpy.mockRestore();

    // Microtask abort after getMidenClient resolves inside withWasmClientLock skips feeAwareTransactionRequestBuilder.
    const clientAbort = new AbortController();
    mockGetAccount.mockResolvedValueOnce(accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')));
    const clientSpy = jest
      .spyOn(midenClientMod as unknown as { getMidenClient: () => Promise<unknown> }, 'getMidenClient')
      .mockImplementationOnce(async () => {
        void Promise.resolve().then(() => clientAbort.abort());
        return { client: { feeAwareTransactionRequestBuilder: mockFeeAwareTransactionRequestBuilder } };
      });
    mockFeeAwareTransactionRequestBuilder.mockClear();
    await expect(build({ amount: 500n, signal: clientAbort.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockFeeAwareTransactionRequestBuilder).not.toHaveBeenCalled();
    clientSpy.mockRestore();

    // Generic non-abort rejections on getCurrentMidenBlock, getAccount, and feeAwareTransactionRequestBuilder surface AbortError when microtask-aborted.
    const blockErrAbort = new AbortController();
    getCurrentMidenBlock.mockImplementationOnce(async () => {
      scheduleMicrotaskAbort(blockErrAbort);
      throw new Error('block rpc down');
    });
    await expect(build({ signal: blockErrAbort.signal })).rejects.toMatchObject({ name: 'AbortError' });

    const accountErrAbort = new AbortController();
    mockGetAccount.mockImplementationOnce(async () => {
      scheduleMicrotaskAbort(accountErrAbort);
      throw new Error('account read failed');
    });
    await expect(build({ signal: accountErrAbort.signal })).rejects.toMatchObject({ name: 'AbortError' });

    const builderErrAbort = new AbortController();
    mockGetAccount.mockResolvedValueOnce(accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')));
    mockFeeAwareTransactionRequestBuilder.mockImplementationOnce(async () => {
      scheduleMicrotaskAbort(builderErrAbort);
      throw new Error('builder failed');
    });
    await expect(build({ amount: 500n, signal: builderErrAbort.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('keeps withWasmClientLock held until getMidenClient settles when signal aborts', async () => {
    mockGetAccount.mockResolvedValueOnce(accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')));
    mockFeeAwareTransactionRequestBuilder.mockClear();

    const midenClientMod = jest.requireMock<{ getMidenClient: () => Promise<unknown> }>('lib/miden/sdk/miden-client');
    let resolveClient!: (value: unknown) => void;
    const clientSpy = jest.spyOn(midenClientMod, 'getMidenClient').mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveClient = resolve;
        })
    );

    const controller = new AbortController();
    let settled = false;
    let outcome: { status: 'fulfilled'; value: unknown } | { status: 'rejected'; reason: unknown } | undefined;
    const pending = build({ amount: 500n, signal: controller.signal }).then(
      value => {
        settled = true;
        outcome = { status: 'fulfilled', value };
      },
      reason => {
        settled = true;
        outcome = { status: 'rejected', reason };
      }
    );

    await new Promise(resolve => setTimeout(resolve, 0));
    expect(resolveClient).toBeDefined();
    expect(currentWasmHold).not.toBeNull();

    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(currentWasmHold).not.toBeNull();

    resolveClient({ client: { feeAwareTransactionRequestBuilder: mockFeeAwareTransactionRequestBuilder } });
    await pending;
    expect(outcome).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
    expect(currentWasmHold).toBeNull();
    expect(mockFeeAwareTransactionRequestBuilder).not.toHaveBeenCalled();
    clientSpy.mockRestore();
  });
});
