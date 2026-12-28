import { AccountId, Address, FungibleAsset, Note, TransactionRequestBuilder } from '@miden-sdk/miden-sdk/lazy';

import { EXPIRATION_DELTA_BLOCKS } from 'lib/miden/helpers';

import {
  _resetCanonicalWalletAccountIdsForTest,
  accountIdStringToSdk,
  accountRefToSdk,
  buildConsumeTransactionRequest,
  buildPswapCreateRequest,
  buildSendTransactionRequest,
  canonicalWalletAccountId,
  feeAwareRequestBuilder,
  getBech32AddressFromAccountId,
  sameWalletAccountId,
  walletAccountIdToSdk
} from './helpers';

const mockNormalizeMidenAddress = jest.fn<void, [string]>();
jest.mock('./normalize-miden-address', () => {
  const actual = jest.requireActual<typeof import('./normalize-miden-address')>('./normalize-miden-address');
  return {
    ...actual,
    normalizeMidenAddress: (address: string) => {
      mockNormalizeMidenAddress(address);
      return actual.normalizeMidenAddress(address);
    }
  };
});

const mockCanonicalOverrides = new Map<string, string>();

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  AccountId: {
    fromHex: jest.fn((hex: string) => ({
      toString: () => mockCanonicalOverrides.get(hex) ?? `accountId-${hex}`
    }))
  },
  Address: {
    fromAccountId: jest.fn((id: unknown) => ({
      toBech32: () => `bech32-${id}`
    })),
    fromBech32: jest.fn((str: string) => ({
      accountId: () => mockCanonicalOverrides.get(str) ?? `accountId-${str}`
    }))
  },
  NetworkId: { testnet: jest.fn(() => 'testnet'), devnet: jest.fn(() => 'devnet') },
  FungibleAsset: Object.assign(
    jest.fn((faucetId: any, amount: any) => ({ kind: 'ctor-asset', faucetId, amount })),
    { fromVaultKey: jest.fn((key: any, amount: any) => ({ kind: 'vault-key-asset', key, amount })) }
  ),
  Note: {
    createP2IDNote: jest.fn((...args: any[]) => ({ kind: 'p2id', args })),
    createP2IDENote: jest.fn((...args: any[]) => ({ kind: 'p2ide', args })),
    withAttachments: jest.fn((assets: any, metadata: any, recipient: any, attachments: any) => ({
      kind: 'rebuilt',
      assets,
      metadata,
      recipient,
      attachments
    }))
  },
  NoteAssets: jest.fn(function (this: any, assets: any) {
    this.assets = assets;
  }),
  NoteAttachment: jest.fn(function (this: any) {
    this.empty = true;
  }),
  NoteArray: jest.fn(function (this: any, notes: any) {
    this.notes = notes;
  }),
  NoteAndArgs: jest.fn(function (this: any, note: any, args: any) {
    this.note = note;
    this.args = args;
  }),
  NoteAndArgsArray: jest.fn(function (this: any, items: any) {
    this.items = items;
  }),
  NoteType: { Private: 'Private', Public: 'Public' },
  TransactionRequestBuilder: jest.fn(function (this: any) {
    this.withOwnOutputNotes = (notes: any) => {
      this.ownOutputNotes = notes;
      return this;
    };
    // Present so a regression back to the two-word salt commit is observable, not a TypeError.
    this.withFeeConversionSalt = jest.fn(() => this);
    this.withExpirationDelta = (delta: number) => {
      this.expirationDelta = delta;
      return this;
    };
    this.withInputNotes = (pairs: any) => {
      this.inputNotes = pairs;
      return this;
    };
    this.build = () => ({
      kind: 'request',
      ownOutputNotes: this.ownOutputNotes,
      inputNotes: this.inputNotes,
      expirationDelta: this.expirationDelta
    });
  })
}));

/**
 * A builder as `feeAwareTransactionRequestBuilder` resolves it. Since protocol 0.17 it carries the
 * three words of fee auth args a multisig resolves, which `withFeeConversionSalt` (two words) could
 * not, so a request handed one must be built from it and never from a fresh builder.
 */
const feeAwareBaseBuilder = () => {
  const builder = {
    withOwnOutputNotes: jest.fn(),
    withExpirationDelta: jest.fn(),
    withFeeConversionSalt: jest.fn(),
    build: jest.fn(() => ({ kind: 'fee-aware-request' }))
  };
  builder.withOwnOutputNotes.mockReturnValue(builder);
  builder.withExpirationDelta.mockReturnValue(builder);
  return builder;
};

/** The builder instances `new TransactionRequestBuilder()` produced in this test. */
const freshBuilders = () => jest.mocked(TransactionRequestBuilder).mock.instances;

/** A vault entry: one fungible asset slot as `account.vault().fungibleAssets()` returns it. */
const vaultAsset = (faucetHex: string, amount: bigint, flag: string) => ({
  faucetId: () => ({ toString: () => faucetHex }),
  amount: () => amount,
  vaultKey: () => `vaultKey-${faucetHex}-${flag}`
});

const accountHolding = (...assets: ReturnType<typeof vaultAsset>[]) => ({
  vault: () => ({ fungibleAssets: () => assets })
});

jest.mock('lib/miden-chain/constants', () => ({
  getNetworkId: jest.fn(() => 'testnet')
}));

describe('miden sdk helpers', () => {
  beforeEach(() => {
    // Call history only — the factory's implementations must survive.
    jest.clearAllMocks();
    mockCanonicalOverrides.clear();
    _resetCanonicalWalletAccountIdsForTest();
  });

  it('converts accountId to bech32', () => {
    const res = getBech32AddressFromAccountId('abc' as any);
    expect(Address.fromAccountId).toHaveBeenCalledWith('abc', 'BasicWallet');
    expect(res).toBe('bech32-abc');
  });

  it('converts a bech32 string back to an AccountId', () => {
    const res = accountIdStringToSdk('mtst1qabc');
    expect(Address.fromBech32).toHaveBeenCalledWith('mtst1qabc');
    expect(res).toBe('accountId-mtst1qabc');
  });

  it('disposes WASM Address and AccountId handles and skips free on WebAssembly traps', () => {
    const addrFree = jest.fn();
    jest
      .mocked(Address.fromAccountId)
      .mockImplementationOnce(() => ({ toBech32: () => 'mtst1bech', free: addrFree }) as never);
    expect(getBech32AddressFromAccountId('id' as never)).toBe('mtst1bech');
    expect(addrFree).toHaveBeenCalledTimes(1);

    const addrTrapFree = jest.fn();
    jest.mocked(Address.fromAccountId).mockImplementationOnce(
      () =>
        ({
          toBech32: () => {
            throw new WebAssembly.RuntimeError('unreachable');
          },
          free: addrTrapFree
        }) as never
    );
    expect(() => getBech32AddressFromAccountId('id' as never)).toThrow(WebAssembly.RuntimeError);
    expect(addrTrapFree).not.toHaveBeenCalled();

    const bechFree = jest.fn();
    jest
      .mocked(Address.fromBech32)
      .mockImplementationOnce(() => ({ accountId: () => 'sdk-id', free: bechFree }) as never);
    expect(accountIdStringToSdk('mtst1qfree')).toBe('sdk-id');
    expect(bechFree).toHaveBeenCalledTimes(1);

    const bechTrapFree = jest.fn();
    jest.mocked(Address.fromBech32).mockImplementationOnce(
      () =>
        ({
          accountId: () => {
            throw new WebAssembly.RuntimeError('unreachable');
          },
          free: bechTrapFree
        }) as never
    );
    expect(() => accountIdStringToSdk('mtst1qtrap')).toThrow(WebAssembly.RuntimeError);
    expect(bechTrapFree).not.toHaveBeenCalled();

    const accFree = jest.fn();
    jest
      .mocked(AccountId.fromHex)
      .mockImplementationOnce(() => ({ toString: () => '0xcanon', free: accFree }) as never);
    expect(canonicalWalletAccountId(`0x${'ab'.repeat(15)}`)).toBe('0xcanon');
    expect(accFree).toHaveBeenCalledTimes(1);

    const accTrapFree = jest.fn();
    jest.mocked(AccountId.fromHex).mockImplementationOnce(
      () =>
        ({
          toString: () => {
            throw new WebAssembly.RuntimeError('unreachable');
          },
          free: accTrapFree
        }) as never
    );
    expect(() => canonicalWalletAccountId(`0x${'cd'.repeat(15)}`)).toThrow(WebAssembly.RuntimeError);
    expect(accTrapFree).not.toHaveBeenCalled();
  });

  describe('sameWalletAccountId', () => {
    it('matches a bare bech32 address against a composite `<address>_<suffix>` publicKey', () => {
      // dApp/adapter passes the bare address; WalletAccount.publicKey is composite.
      expect(sameWalletAccountId('mtst1qabc_qr7suffix', 'mtst1qabc')).toBe(true);
      expect(sameWalletAccountId('mtst1qabc', 'mtst1qabc_qr7suffix')).toBe(true);
    });

    it('does not match different accounts', () => {
      expect(sameWalletAccountId('mtst1qabc_x', 'mtst1qdef')).toBe(false);
    });

    it('unifies two different address encodings of the same account via the SDK round-trip', () => {
      // Distinct address strings that resolve to the same on-chain account id must
      // match — the value the SDK canonicalization adds over a plain prefix compare.
      (Address.fromBech32 as jest.Mock)
        .mockReturnValueOnce({ accountId: () => 'same-account-id' })
        .mockReturnValueOnce({ accountId: () => 'same-account-id' });
      expect(sameWalletAccountId('mtst1AAA_suffix', 'mtst1BBB')).toBe(true);
    });

    it('falls back to the address portion when the id cannot be parsed', () => {
      (Address.fromBech32 as jest.Mock).mockImplementationOnce(() => {
        throw new Error('not bech32');
      });
      // First arg fails to parse → falls back to the raw address portion; the
      // second still canonicalizes, so they must NOT coincidentally match.
      expect(sameWalletAccountId('rawid_suffix', 'mtst1qdef')).toBe(false);
    });

    // A bech32-only parser sends hex down the unparseable path, where the id
    // canonicalizes to its own raw text and can never equal the same account in
    // bech32 form — answering "different account" for one that is the same, and
    // misrouting a Guardian account through the non-guardian path.
    it('canonicalizes a hex id instead of falling back to its raw text', () => {
      (Address.fromBech32 as jest.Mock).mockReturnValueOnce({ accountId: () => 'shared-account-id' });
      (AccountId.fromHex as jest.Mock).mockReturnValueOnce('shared-account-id');
      expect(sameWalletAccountId('0xABCDEF', 'mtst1qabc')).toBe(true);
    });

    it('skips SDK parsing in sameWalletAccountId when stripped prefixes match', () => {
      expect(sameWalletAccountId('mtst1qfast_qr7suffix', 'mtst1qfast')).toBe(true);
      expect(sameWalletAccountId('mtst1qfast_one', 'mtst1qfast_two')).toBe(true);
      expect(Address.fromBech32).not.toHaveBeenCalled();
      expect(AccountId.fromHex).not.toHaveBeenCalled();
    });

    it('normalizes bare and tagged uniform-uppercase Bech32 addresses in sameWalletAccountId and canonicalWalletAccountId fallback', () => {
      expect(sameWalletAccountId('MTST1QFAST_qr7suffix', 'mtst1qfast')).toBe(true);
      expect(sameWalletAccountId('MTST1QFAST_QR7SUFFIX', 'mtst1qfast_other')).toBe(true);
      expect(Address.fromBech32).not.toHaveBeenCalled();

      expect(canonicalWalletAccountId('MTST1QCACHED_qr7qqq9wr6w')).toBe('accountId-mtst1qcached');
      expect(Address.fromBech32).toHaveBeenCalledWith('mtst1qcached');
      expect(canonicalWalletAccountId('mtst1qcached')).toBe('accountId-mtst1qcached');
      expect(Address.fromBech32).toHaveBeenCalledTimes(1);

      const wasmNotReady = () => {
        throw new Error('WASM not ready');
      };
      jest
        .mocked(Address.fromBech32)
        .mockImplementationOnce(wasmNotReady)
        .mockImplementationOnce(wasmNotReady)
        .mockImplementationOnce(wasmNotReady)
        .mockImplementationOnce(wasmNotReady)
        .mockImplementationOnce(wasmNotReady);
      jest.mocked(AccountId.fromHex).mockImplementationOnce(wasmNotReady);

      expect(canonicalWalletAccountId('MTST1QLATE')).toBe('mtst1qlate');
      expect(canonicalWalletAccountId('MTST1QLATE_qr7qqq9wr6w')).toBe('mtst1qlate');
      expect(canonicalWalletAccountId('MTST1QLATE_QR7QQQ9WR6W')).toBe('mtst1qlate');
      expect(canonicalWalletAccountId('  MTST1QLATE_qr7qqq9wr6w  ')).toBe('mtst1qlate');
      expect(canonicalWalletAccountId('mtst1AAA_suffix')).toBe('mtst1AAA');
      expect(canonicalWalletAccountId('0XABCDEF')).toBe('0XABCDEF');
    });

    it('rejects empty, whitespace, and tag-only account ids without SDK parsing and normalizes once per id', () => {
      expect(sameWalletAccountId(' _tag1', '_tag2')).toBe(false);
      expect(sameWalletAccountId('   ', '')).toBe(false);
      expect(sameWalletAccountId('', '')).toBe(false);
      expect(canonicalWalletAccountId(' _tag1')).toBe('');
      expect(Address.fromBech32).not.toHaveBeenCalled();
      expect(AccountId.fromHex).not.toHaveBeenCalled();

      mockNormalizeMidenAddress.mockClear();
      expect(sameWalletAccountId('MTST1ONE', '0xother')).toBe(false);
      expect(mockNormalizeMidenAddress).toHaveBeenCalledTimes(2);
    });

    it('caches successful canonicalWalletAccountId parses with a bounded LRU cap', () => {
      for (let i = 0; i < 50; i += 1) {
        expect(sameWalletAccountId('0xcachehex', 'mtst1qcachea_tag')).toBe(false);
      }
      expect(AccountId.fromHex).toHaveBeenCalledTimes(1);
      expect(Address.fromBech32).toHaveBeenCalledTimes(1);

      jest.clearAllMocks();
      for (let i = 0; i < 300; i += 1) {
        canonicalWalletAccountId(`mtst1qcap${i}`);
      }
      expect(Address.fromBech32).toHaveBeenCalledTimes(300);

      jest.clearAllMocks();
      expect(canonicalWalletAccountId('mtst1qcap299')).toBe('accountId-mtst1qcap299');
      expect(Address.fromBech32).not.toHaveBeenCalled();

      expect(canonicalWalletAccountId('mtst1qcap0')).toBe('accountId-mtst1qcap0');
      expect(Address.fromBech32).toHaveBeenCalledTimes(1);
    });

    it('does not cache parse failures so later calls succeed once SDK parsing is available', () => {
      jest.mocked(Address.fromBech32).mockImplementationOnce(() => {
        throw new Error('WASM not ready');
      });
      expect(canonicalWalletAccountId('mtst1qlate')).toBe('mtst1qlate');
      expect(canonicalWalletAccountId('mtst1qlate')).toBe('accountId-mtst1qlate');

      mockCanonicalOverrides.set('0xLATEHEX', 'late-shared');
      mockCanonicalOverrides.set('mtst1qlate2', 'late-shared');
      jest.mocked(AccountId.fromHex).mockImplementationOnce(() => {
        throw new Error('WASM not ready');
      });
      jest.mocked(Address.fromBech32).mockImplementationOnce(() => {
        throw new Error('WASM not ready');
      });
      expect(sameWalletAccountId('0xLATEHEX', 'mtst1qlate2')).toBe(false);
      expect(sameWalletAccountId('0xLATEHEX', 'mtst1qlate2')).toBe(true);
    });
  });

  describe('accountRefToSdk', () => {
    it('parses a 0x-prefixed reference as hex', () => {
      accountRefToSdk('0xABCDEF');
      expect(AccountId.fromHex).toHaveBeenCalledWith('0xABCDEF');
      expect(Address.fromBech32).not.toHaveBeenCalled();
    });

    // `AccountId.fromHex` throws on an uppercase '0X', so a reference that is
    // otherwise perfectly valid would fail to canonicalize and fall back to its
    // raw text — a different account, as far as every comparison downstream is
    // concerned. Only the prefix is lowercased; the digits are left alone.
    it('accepts an uppercase 0X prefix, which the SDK parser rejects', () => {
      accountRefToSdk('0XABCDEF');
      expect(AccountId.fromHex).toHaveBeenCalledWith('0xABCDEF');
      expect(Address.fromBech32).not.toHaveBeenCalled();
    });

    it('parses anything else as bech32', () => {
      accountRefToSdk('mtst1qabc');
      expect(Address.fromBech32).toHaveBeenCalledWith('mtst1qabc');
      expect(AccountId.fromHex).not.toHaveBeenCalled();
    });
  });

  describe('walletAccountIdToSdk', () => {
    it('strips the composite publicKey suffix', () => {
      walletAccountIdToSdk('mtst1qabc_qr7suffix');
      expect(Address.fromBech32).toHaveBeenCalledWith('mtst1qabc');
    });

    // Must stay at least as permissive as the SDK's own resolveAccountRef, which
    // every id handed to transactions.* goes through — a sender the SDK accepts
    // but this rejects fails the send before it is built.
    it('accepts a hex sender id', () => {
      walletAccountIdToSdk('0xABCDEF');
      expect(AccountId.fromHex).toHaveBeenCalledWith('0xABCDEF');
    });
  });

  describe('feeAwareRequestBuilder', () => {
    // An approval expiration is bound only when one is given (#1081).
    it.each([undefined, 180])(
      'asks the SDK for the executing account with the salt as its fee conversion salt (approval expiration %s)',
      async approvalExpirationDelta => {
        const builder = feeAwareBaseBuilder();
        const salt = { kind: 'salt' };
        const feeAwareTransactionRequestBuilder = jest.fn(async () => builder);

        const result = await feeAwareRequestBuilder(
          { feeAwareTransactionRequestBuilder } as any,
          'accountId-guarded',
          salt as any,
          approvalExpirationDelta
        );

        expect(feeAwareTransactionRequestBuilder).toHaveBeenCalledTimes(1);
        expect(feeAwareTransactionRequestBuilder).toHaveBeenCalledWith(
          'accountId-guarded',
          approvalExpirationDelta === undefined
            ? { feeConversionSalt: salt }
            : { feeConversionSalt: salt, approvalExpirationDelta }
        );
        expect(result).toBe(builder);
        expect(builder.withFeeConversionSalt).not.toHaveBeenCalled();
      }
    );
  });

  describe('buildSendTransactionRequest', () => {
    const sender = { id: 'sender' } as any;
    const recipient = { id: 'recipient' } as any;
    // accountRefToSdk('0xfaucet') resolves through the AccountId.fromHex mock,
    // whose toString is what the vault slots are matched against.
    const FAUCET_REF = '0xfaucet';
    const FAUCET_HEX = 'accountId-0xfaucet';
    /** The SDK's documented maximum fungible asset amount. */
    const MAX_AMOUNT = (1n << 63n) - (1n << 31n);

    it('rebuilds the asset from the held vault key so the callback flag survives', () => {
      const request = buildSendTransactionRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
        sender,
        recipient,
        FAUCET_REF,
        100n,
        'Private' as any,
        EXPIRATION_DELTA_BLOCKS
      );

      expect(FungibleAsset.fromVaultKey).toHaveBeenCalledWith(`vaultKey-${FAUCET_HEX}-enabled`, 100n);
      expect(FungibleAsset).not.toHaveBeenCalled();
      expect(request).toEqual({
        kind: 'request',
        ownOutputNotes: expect.anything(),
        expirationDelta: EXPIRATION_DELTA_BLOCKS
      });
    });

    it('starts from a fresh builder when no base builder is given, declaring no fee salt', () => {
      const request = buildSendTransactionRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
        sender,
        recipient,
        FAUCET_REF,
        100n,
        'Private' as any,
        EXPIRATION_DELTA_BLOCKS
      );

      expect(freshBuilders()).toHaveLength(1);
      expect(freshBuilders()[0]!.withFeeConversionSalt).not.toHaveBeenCalled();
      expect(request).toEqual({
        kind: 'request',
        ownOutputNotes: { notes: [(Note.createP2IDNote as jest.Mock).mock.results[0]!.value] },
        expirationDelta: EXPIRATION_DELTA_BLOCKS
      });
    });

    // A guarded (multisig) sender's fee auth args live on the builder `feeAwareRequestBuilder`
    // returned; building from a fresh one would drop them and fail the proposal.
    it('adds the note to the base builder it is given and builds from THAT builder', () => {
      const base = feeAwareBaseBuilder();

      const request = buildSendTransactionRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
        sender,
        recipient,
        FAUCET_REF,
        100n,
        'Public' as any,
        180,
        125,
        base as any
      );

      expect(request).toEqual({ kind: 'fee-aware-request' });
      expect(base.withOwnOutputNotes).toHaveBeenCalledWith({
        notes: [(Note.createP2IDENote as jest.Mock).mock.results[0]!.value]
      });
      // The delta rides on the same builder, after the fee auth args it carries (#1081).
      expect(base.withExpirationDelta).toHaveBeenCalledWith(180);
      expect(base.build).toHaveBeenCalledTimes(1);
      expect(base.withFeeConversionSalt).not.toHaveBeenCalled();
      expect(freshBuilders()).toHaveLength(0);
    });

    // The flag is part of the vault key, so one faucet can occupy two slots.
    // Matching on faucet id alone would take whichever comes first — here the
    // one that cannot fund the note, reproducing the very kernel abort the
    // vault-key derivation exists to prevent.
    it('prefers the slot that can fund the amount when a faucet occupies two', () => {
      buildSendTransactionRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 10n, 'disabled'), vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
        sender,
        recipient,
        FAUCET_REF,
        100n,
        'Private' as any,
        EXPIRATION_DELTA_BLOCKS
      );

      expect(FungibleAsset.fromVaultKey).toHaveBeenCalledWith(`vaultKey-${FAUCET_HEX}-enabled`, 100n);
    });

    // The discriminating case: the slot that can fund is NOT the largest. Both
    // slots cover 50, so what the preference actually decides is which CALLBACK
    // FLAG the outgoing asset carries — pick by size instead and the note is
    // built against the wrong vault slot.
    it('prefers the funding slot even when a larger slot exists', () => {
      buildSendTransactionRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 60n, 'enabled'), vaultAsset(FAUCET_HEX, 500n, 'disabled')) as any,
        sender,
        recipient,
        FAUCET_REF,
        50n,
        'Private' as any,
        EXPIRATION_DELTA_BLOCKS
      );

      expect(FungibleAsset.fromVaultKey).toHaveBeenCalledWith(`vaultKey-${FAUCET_HEX}-enabled`, 50n);
    });

    it('falls back to the largest slot when no single slot covers the amount', () => {
      buildSendTransactionRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 10n, 'disabled'), vaultAsset(FAUCET_HEX, 60n, 'enabled')) as any,
        sender,
        recipient,
        FAUCET_REF,
        100n,
        'Private' as any,
        EXPIRATION_DELTA_BLOCKS
      );

      // Largest slot, so the resulting kernel error names the real shortfall.
      expect(FungibleAsset.fromVaultKey).toHaveBeenCalledWith(`vaultKey-${FAUCET_HEX}-enabled`, 100n);
    });

    // Same fallback, slots in DESCENDING order, so the reduce has to keep its
    // running best rather than take the last one it sees.
    it('falls back to the largest slot regardless of vault order', () => {
      buildSendTransactionRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 60n, 'enabled'), vaultAsset(FAUCET_HEX, 10n, 'disabled')) as any,
        sender,
        recipient,
        FAUCET_REF,
        100n,
        'Private' as any,
        EXPIRATION_DELTA_BLOCKS
      );

      expect(FungibleAsset.fromVaultKey).toHaveBeenCalledWith(`vaultKey-${FAUCET_HEX}-enabled`, 100n);
    });

    it('ignores slots belonging to a different faucet', () => {
      buildSendTransactionRequest(
        accountHolding(vaultAsset('accountId-0xother', 900n, 'enabled')) as any,
        sender,
        recipient,
        FAUCET_REF,
        100n,
        'Private' as any,
        EXPIRATION_DELTA_BLOCKS
      );

      expect(FungibleAsset.fromVaultKey).not.toHaveBeenCalled();
      expect(FungibleAsset).toHaveBeenCalledWith(expect.objectContaining({ toString: expect.any(Function) }), 100n);
    });

    it('constructs the asset directly when the sender account is unavailable', () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      buildSendTransactionRequest(
        undefined,
        sender,
        recipient,
        FAUCET_REF,
        100n,
        'Private' as any,
        EXPIRATION_DELTA_BLOCKS
      );

      expect(FungibleAsset.fromVaultKey).not.toHaveBeenCalled();
      expect(FungibleAsset).toHaveBeenCalledWith(expect.objectContaining({ toString: expect.any(Function) }), 100n);
      // The fallback reinstates the default Disabled flag, so it must be visible.
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('sender account unavailable'));
      warn.mockRestore();
    });

    it('builds a plain P2ID when no reclaim height is given', () => {
      buildSendTransactionRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
        sender,
        recipient,
        FAUCET_REF,
        100n,
        'Public' as any,
        EXPIRATION_DELTA_BLOCKS
      );

      expect(Note.createP2IDNote).toHaveBeenCalled();
      expect(Note.createP2IDENote).not.toHaveBeenCalled();
    });

    it('builds a P2IDE carrying the reclaim height when one is given', () => {
      buildSendTransactionRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
        sender,
        recipient,
        FAUCET_REF,
        100n,
        'Public' as any,
        EXPIRATION_DELTA_BLOCKS,
        230
      );

      expect(Note.createP2IDNote).not.toHaveBeenCalled();
      // (sender, target, assets, reclaimHeight, timelockHeight, noteType, attachment)
      expect(Note.createP2IDENote).toHaveBeenCalledWith(
        sender,
        recipient,
        expect.anything(),
        230,
        null,
        'Public',
        expect.anything()
      );
    });

    // Reclaim height 0 is a real height, not "no reclaim" — `!= null`, not falsy.
    it('treats a zero reclaim height as a P2IDE', () => {
      buildSendTransactionRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
        sender,
        recipient,
        FAUCET_REF,
        100n,
        'Public' as any,
        EXPIRATION_DELTA_BLOCKS,
        0
      );

      expect(Note.createP2IDENote).toHaveBeenCalledWith(
        sender,
        recipient,
        expect.anything(),
        0,
        null,
        'Public',
        expect.anything()
      );
      expect(Note.createP2IDNote).not.toHaveBeenCalled();
    });

    // The SDK's documented ceiling is 2^63 - 2^31, which it enforces itself —
    // but it cannot catch a value at or above 2^64, because wasm-bindgen
    // truncates the BigInt at the boundary BEFORE validation runs: 2^64 arrives
    // as 0 and 2^64 + 50 as 50, building a note for a fraction of the approved
    // amount without error. The amount comes straight from `BigInt(amount)` on
    // a dApp-supplied string. (The mock accepts anything, so only the wallet's
    // own bound is under test here.)
    it.each([MAX_AMOUNT + 1n, 1n << 63n, 1n << 64n, (1n << 64n) + 50n, -1n])(
      'rejects the out-of-range amount %p rather than wrapping it',
      amount => {
        expect(() =>
          buildSendTransactionRequest(
            accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
            sender,
            recipient,
            FAUCET_REF,
            amount,
            'Public' as any,
            EXPIRATION_DELTA_BLOCKS
          )
        ).toThrow('outside the representable range');
        expect(Note.createP2IDNote).not.toHaveBeenCalled();
      }
    );

    it('allows the largest amount the SDK accepts', () => {
      expect(() =>
        buildSendTransactionRequest(
          accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
          sender,
          recipient,
          FAUCET_REF,
          MAX_AMOUNT,
          'Public' as any,
          EXPIRATION_DELTA_BLOCKS
        )
      ).not.toThrow();
    });

    it('carries the expiration delta it is given (#1081)', () => {
      const request = buildSendTransactionRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
        sender,
        recipient,
        FAUCET_REF,
        100n,
        'Private' as any,
        180
      );
      expect(request).toMatchObject({ expirationDelta: 180 });
    });
  });

  describe('buildConsumeTransactionRequest (#1081)', () => {
    it('pairs every note with no argument and sets the delta', () => {
      const request = buildConsumeTransactionRequest(['note-a', 'note-b'] as any, 600);
      expect(request).toMatchObject({
        expirationDelta: 600,
        inputNotes: {
          items: [
            { note: 'note-a', args: null },
            { note: 'note-b', args: null }
          ]
        }
      });
    });
  });

  /**
   * The PSWAP API takes a faucet id and an amount rather than an asset, and the
   * Rust side builds the offered asset with the constructor that always yields
   * the Disabled callback flag — so unlike the send paths there is no argument
   * to pass better, and offering a callback-ENABLED asset addressed an empty
   * vault slot and was rejected by the kernel.
   *
   * `buildPswapCreateRequest` re-emits the note the SDK built with only its
   * assets replaced. That the rest is carried over verbatim is what makes it a
   * substitution: verified against the real SDK, rebuilding with the same asset
   * reproduces the note id exactly.
   */
  describe('buildPswapCreateRequest', () => {
    const FAUCET_REF = '0xfaucet';
    const FAUCET_HEX = 'accountId-0xfaucet';
    const MAX_AMOUNT = (1n << 63n) - (1n << 31n);

    /** A PSWAP-create request as `newPswapCreateTransactionRequest` returns it. */
    const referenceRequest = (note: unknown) => ({ expectedOutputOwnNotes: () => [note] }) as any;

    const referenceNote = () => ({
      metadata: () => 'sdk-metadata',
      recipient: () => 'sdk-recipient',
      attachments: () => ['sdk-attachment']
    });

    const rebuilt = () => (Note.withAttachments as jest.Mock).mock.calls[0]!;

    it('offers the asset from the slot the creator actually holds, flag included', () => {
      buildPswapCreateRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
        referenceRequest(referenceNote()),
        FAUCET_REF,
        100n,
        EXPIRATION_DELTA_BLOCKS
      );

      expect(FungibleAsset.fromVaultKey).toHaveBeenCalledWith(`vaultKey-${FAUCET_HEX}-enabled`, 100n);
      expect(FungibleAsset).not.toHaveBeenCalled();
      expect(rebuilt()[0].assets).toEqual([
        { kind: 'vault-key-asset', key: `vaultKey-${FAUCET_HEX}-enabled`, amount: 100n }
      ]);
    });

    // Everything that identifies the swap. The serial number lives in the
    // recipient, and it IS the order id, so carrying these over unchanged is what
    // keeps lineage lookup, cancel-by-order and settlement matching working.
    it('carries the SDK note\u2019s metadata, recipient and attachments over untouched', () => {
      buildPswapCreateRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
        referenceRequest(referenceNote()),
        FAUCET_REF,
        100n,
        EXPIRATION_DELTA_BLOCKS
      );

      const [, metadata, recipient, attachments] = rebuilt();
      expect(metadata).toBe('sdk-metadata');
      expect(recipient).toBe('sdk-recipient');
      expect(attachments).toEqual(['sdk-attachment']);
    });

    // A faucet issuing callback-enabled assets occupies a separate slot per
    // variant, so picking by vault order could offer from a slot too small to
    // cover the amount and be rejected for insufficient funds while the other
    // slot covered it.
    it('prefers the slot that can fund the offer when the faucet occupies two', () => {
      buildPswapCreateRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 10n, 'disabled'), vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
        referenceRequest(referenceNote()),
        FAUCET_REF,
        100n,
        EXPIRATION_DELTA_BLOCKS
      );

      expect(FungibleAsset.fromVaultKey).toHaveBeenCalledWith(`vaultKey-${FAUCET_HEX}-enabled`, 100n);
    });

    it('still builds a request when the vault shows nothing from that faucet', () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation();

      try {
        const request = buildPswapCreateRequest(
          accountHolding(vaultAsset('accountId-0xother', 500n, 'enabled')) as any,
          referenceRequest(referenceNote()),
          FAUCET_REF,
          100n,
          EXPIRATION_DELTA_BLOCKS
        );

        expect(request).toBeDefined();
        expect(FungibleAsset).toHaveBeenCalledWith({ toString: expect.any(Function) }, 100n);
      } finally {
        warn.mockRestore();
      }
    });

    it('starts from a fresh builder when no base builder is given, declaring no fee salt', () => {
      const request = buildPswapCreateRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
        referenceRequest(referenceNote()),
        FAUCET_REF,
        100n,
        EXPIRATION_DELTA_BLOCKS
      );

      expect(freshBuilders()).toHaveLength(1);
      expect(freshBuilders()[0]!.withFeeConversionSalt).not.toHaveBeenCalled();
      expect(request).toEqual({
        kind: 'request',
        ownOutputNotes: { notes: [(Note.withAttachments as jest.Mock).mock.results[0]!.value] },
        expirationDelta: EXPIRATION_DELTA_BLOCKS
      });
    });

    it('adds the rebuilt note to the base builder it is given and builds from THAT builder', () => {
      const base = feeAwareBaseBuilder();

      const request = buildPswapCreateRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
        referenceRequest(referenceNote()),
        FAUCET_REF,
        100n,
        180,
        base as any
      );

      expect(request).toEqual({ kind: 'fee-aware-request' });
      expect(base.withOwnOutputNotes).toHaveBeenCalledWith({
        notes: [(Note.withAttachments as jest.Mock).mock.results[0]!.value]
      });
      expect(base.withExpirationDelta).toHaveBeenCalledWith(180);
      expect(base.build).toHaveBeenCalledTimes(1);
      expect(base.withFeeConversionSalt).not.toHaveBeenCalled();
      expect(freshBuilders()).toHaveLength(0);
    });

    it('rejects an amount outside the representable range', () => {
      expect(() =>
        buildPswapCreateRequest(
          accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
          referenceRequest(referenceNote()),
          FAUCET_REF,
          MAX_AMOUNT + 1n,
          EXPIRATION_DELTA_BLOCKS
        )
      ).toThrow('outside the representable range');
      expect(Note.withAttachments).not.toHaveBeenCalled();
    });

    // Rather than indexing into nothing and reporting a property access on
    // undefined from somewhere deeper.
    it('names the cause when the reference request carries no own output note', () => {
      expect(() =>
        buildPswapCreateRequest(
          accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
          referenceRequest(undefined),
          FAUCET_REF,
          100n,
          EXPIRATION_DELTA_BLOCKS
        )
      ).toThrow('carried no own output note');
    });

    it('carries the expiration delta it is given (#1081)', () => {
      const request = buildPswapCreateRequest(
        accountHolding(vaultAsset(FAUCET_HEX, 500n, 'enabled')) as any,
        referenceRequest(referenceNote()),
        FAUCET_REF,
        100n,
        180
      );
      expect(request).toMatchObject({ expirationDelta: 180 });
    });
  });
});
