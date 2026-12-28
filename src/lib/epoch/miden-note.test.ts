/* eslint-disable import/first -- the jest.mock() factories above must be registered before the modules under test are imported. */
/**
 * Regression guard for the Epoch id-encoding seam.
 *
 * The Epoch SDK hands `createMidenP2IDNote` HEX account ids, and the wallet has to
 * store them in the SAME bech32 form every other producer of a transaction row uses
 * - otherwise `getTokenMetadata` misses (row renders as "Unknown" with the 6-decimal
 * fallback) and `matchesTokenId` drops the row out of that token's history. The
 * encoding must therefore follow the EFFECTIVE network (`getNetworkId()`), not a
 * hardcoded testnet HRP: on a localnet / devnet / mainnet build, or under a
 * dev-settings endpoint override, the same faucet is keyed under a different HRP.
 *
 * `getNetworkId` is stubbed to the localnet HRP so a hardcoded `NetworkId.testnet()`
 * shows up as an `mtst1…` id where an `mlcl1…` one is expected.
 */
const mockInitiateBridgedSendTransaction = jest.fn(async (...args: unknown[]): Promise<string> => {
  void args;
  return 'tx-bridge';
});
const mockInitiateEarnDepositTransaction = jest.fn(async (...args: unknown[]): Promise<string> => {
  void args;
  return 'tx-earn';
});

jest.mock('lib/miden/activity', () => ({
  initiateBridgedSendTransaction: (...args: unknown[]) => mockInitiateBridgedSendTransaction(...args),
  initiateEarnDepositTransaction: (...args: unknown[]) => mockInitiateEarnDepositTransaction(...args),
  requestSWTransactionProcessing: jest.fn(),
  startBackgroundTransactionProcessing: jest.fn(),
  waitForTransactionCompletion: jest.fn(async () => ({ txHash: '0xhash' }))
}));
const mockReadTransaction = jest.fn(async () => ({
  outputNoteIds: ['note-1'],
  approvedOutputNoteIds: ['note-stamped'],
  requestBytes: new Uint8Array([1, 2, 3]),
  extraInputs: { epochCollateralRequestBytes: new Uint8Array([1, 2, 3]) }
}));
jest.mock('lib/miden/repo', () => ({
  transactions: { where: () => ({ first: mockReadTransaction }) }
}));
jest.mock('lib/platform', () => ({ isExtension: () => true }));
jest.mock('lib/miden/types', () => ({ NoteTypeEnum: { Public: 'public', Private: 'private' } }));
jest.mock('./chain', () => ({
  MIDEN_MIN_RECLAIM_BLOCKS: 1000,
  MIDEN_RECLAIM_BUFFER_BLOCKS: 200,
  getCurrentMidenBlock: jest.fn(async () => 1000)
}));

// The effective network is localnet here, so every id must come out `mlcl1…`.
jest.mock('lib/miden-chain/constants', () => ({ getNetworkId: () => 'mlcl' }));

// This suite is about ID ENCODING, not note construction. The collateral note is
// built by `buildEpochCollateralRequestBytes`, which reaches deep into the SDK
// (assets, note scripts, attachments) and has its own tests - stubbing it keeps
// these cases from drifting every time the builder gains a dependency.
jest.mock('./collateral-note', () => ({
  buildEpochCollateralRequestBytes: jest.fn(async () => ({
    requestBytes: new Uint8Array([1, 2, 3]),
    reclaimHeight: 6000,
    noteId: 'note-stamped'
  }))
}));

// Minimal SDK stand-in. `AccountId.fromHex(...).toBech32(net)` is kept working so a
// regression to the hardcoded `NetworkId.testnet()` encoding fails with a readable
// `mtst1…` vs `mlcl1…` diff rather than a TypeError. Like the SDK's, fromHex takes only a literal `0x`.
jest.mock('@miden-sdk/miden-sdk', () => ({
  AccountId: {
    fromHex: (hex: string) => {
      if (!hex.startsWith('0x')) throw new Error('hex encoded data must start with 0x');
      return { hex, toBech32: (net: string) => `${net}1${hex.slice(2)}` };
    }
  },
  Address: {
    fromBech32: (addr: string) => ({
      accountId: () => ({ hex: addr, toString: () => addr, toBech32: (net: string) => `${net}1${addr.slice(2)}` })
    }),
    fromAccountId: (accountId: { hex: string }) => ({ toBech32: (net: string) => `${net}1${accountId.hex.slice(2)}` })
  },
  NetworkId: { testnet: () => 'mtst', devnet: () => 'mdev', mainnet: () => 'mm', custom: (p: string) => p },
  AccountInterface: { BasicWallet: 'BasicWallet' }
}));

import { requestSWTransactionProcessing, waitForTransactionCompletion } from 'lib/miden/activity';

import { createEarnP2IDENote } from './earn-note';
import { createBridgeP2IDENote, ifHextoBech32 } from './miden-note';

const deps = { signTransaction: jest.fn(), guardianProvider: {} } as never;

describe('epoch id encoding (ifHextoBech32)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('encodes a hex id under the EFFECTIVE network HRP, not a hardcoded testnet one', () => {
    expect(ifHextoBech32('0xdeadbeef')).toBe('mlcl1deadbeef');
  });

  it('encodes an id written with an uppercase 0X prefix the same as its 0x form', () => {
    expect(ifHextoBech32('0Xdeadbeef')).toBe('mlcl1deadbeef');
  });

  it('passes an already-bech32 id through untouched', () => {
    expect(ifHextoBech32('mlcl1alreadyencoded')).toBe('mlcl1alreadyencoded');
  });

  it('stores the effective-network faucet + allocator ids on the bridged-send row', async () => {
    const result = await createBridgeP2IDENote({
      senderAccountId: 'mlcl1sender',
      faucetId: '0xfaucet',
      amount: '250',
      allocatorId: '0xallocator',
      // Both SDK-supplied since #726; this suite only asserts id encoding, so
      // representative values are enough.
      recallBlocks: 5_000,
      bindingAttachmentFelts: [1n, 2n],
      destinationAddress: '0xevm',
      destinationNetwork: 8453,
      deps
    });

    // The SDK gets the committed note id; the stamped one only rides on the row (#1250).
    expect(result).toEqual({ success: true, noteId: 'note-1', txId: 'tx-bridge' });
    const [senderArg, , faucetArg, , , , , requestBytesArg, , sendParams] =
      mockInitiateBridgedSendTransaction.mock.calls[0]!;
    expect(faucetArg).toBe('mlcl1faucet');
    expect(senderArg).toBe('mlcl1sender');
    expect(requestBytesArg).toEqual(new Uint8Array([1, 2, 3]));
    expect(sendParams).toEqual({
      recipientId: 'mlcl1allocator',
      noteType: 'public',
      recallBlocks: 5_000,
      reclaimHeight: 6000,
      reclaimNoteId: 'note-stamped'
    });
  });

  it('retains the queued collateral id without proceeding when its first audit read fails', async () => {
    mockReadTransaction.mockRejectedValueOnce(new Error('Collateral audit read interrupted'));
    const onRowCreated = jest.fn();
    const result = await createBridgeP2IDENote({
      senderAccountId: 'mlcl1sender',
      faucetId: '0xfaucet',
      amount: '250',
      allocatorId: '0xallocator',
      recallBlocks: 5_000,
      bindingAttachmentFelts: [1n, 2n],
      destinationAddress: '0xevm',
      destinationNetwork: 8453,
      deps,
      onRowCreated
    });
    expect(result).toEqual({ success: false, txId: 'tx-bridge' });
    expect(onRowCreated).not.toHaveBeenCalled();
    expect(mockInitiateBridgedSendTransaction).toHaveBeenCalledTimes(1);
    expect(requestSWTransactionProcessing).not.toHaveBeenCalled();
    expect(waitForTransactionCompletion).not.toHaveBeenCalled();
  });

  it('stores the effective-network faucet + allocator ids on the earn-deposit row', async () => {
    // earn-note.ts shares the one helper rather than carrying its own copy, so the
    // same guard has to hold for the Earn leg.
    const result = await createEarnP2IDENote({
      senderAccountId: 'mlcl1sender',
      faucetId: '0xfaucet',
      amount: '250',
      allocatorId: '0xallocator',
      recallBlocks: 5_000,
      bindingAttachmentFelts: [1n, 2n],
      evmRecipient: '0xevm',
      marketUid: 'AAVE:11155111:USDC',
      deps
    });

    expect(result).toEqual({ success: true, noteId: 'note-1', txId: 'tx-earn' });
    const [senderArg, , , , faucetArg, sendParams, , requestBytesArg] =
      mockInitiateEarnDepositTransaction.mock.calls[0]!;
    expect(faucetArg).toBe('mlcl1faucet');
    expect(senderArg).toBe('mlcl1sender');
    expect(requestBytesArg).toEqual(new Uint8Array([1, 2, 3]));
    expect(sendParams).toEqual({ recipientId: 'mlcl1allocator', noteType: 'public', recallBlocks: 5_000 });
    expect(mockInitiateEarnDepositTransaction.mock.calls[0]![11]).toBeUndefined();
    expect(mockInitiateEarnDepositTransaction.mock.calls[0]![12]).toBeUndefined();
  });

  it('passes the deposit protocol and chain through to transaction initiation', async () => {
    await createEarnP2IDENote({
      senderAccountId: 'mlcl1sender',
      faucetId: '0xfaucet',
      amount: '250',
      allocatorId: '0xallocator',
      recallBlocks: 5_000,
      bindingAttachmentFelts: [1n, 2n],
      evmRecipient: '0xevm',
      marketUid: 'AAVE_V3:8453:0xusdc',
      protocol: '1delta',
      chainId: 8453,
      deps
    });

    expect(mockInitiateEarnDepositTransaction.mock.calls[0]![11]).toBe('1delta');
    expect(mockInitiateEarnDepositTransaction.mock.calls[0]![12]).toBe(8453);
  });

  it('threads exact spending-limit authorizations to both atomic row insertions', async () => {
    const authorization = {
      kind: 'usd' as const,
      id: 'authorization-1',
      accountId: 'mlcl1sender',
      usdAmount: 250n,
      spendsDigest: 'digest-1',
      revision: 'revision-1',
      issuedAt: 100,
      expiresAt: 220
    };

    await createBridgeP2IDENote({
      senderAccountId: 'mlcl1sender',
      faucetId: '0xfaucet',
      amount: '250',
      allocatorId: '0xallocator',
      recallBlocks: 5_000,
      bindingAttachmentFelts: [1n, 2n],
      destinationAddress: '0xevm',
      destinationNetwork: 8453,
      deps,
      spendingLimitAuthorization: authorization
    });
    await createEarnP2IDENote({
      senderAccountId: 'mlcl1sender',
      faucetId: '0xfaucet',
      amount: '250',
      allocatorId: '0xallocator',
      recallBlocks: 5_000,
      bindingAttachmentFelts: [1n, 2n],
      evmRecipient: '0xevm',
      marketUid: 'AAVE:11155111:USDC',
      deps,
      spendingLimitAuthorization: authorization
    });

    expect(mockInitiateBridgedSendTransaction.mock.calls[0]![10]).toBe(authorization);
    expect(mockInitiateEarnDepositTransaction.mock.calls[0]![9]).toBe(authorization);
  });

  // Signing may create only this note, so both rows record the id the collateral request was built with.
  it('records the note the collateral request was built with on the bridged-send and earn-deposit rows', async () => {
    await createBridgeP2IDENote({
      senderAccountId: 'mlcl1sender',
      faucetId: '0xfaucet',
      amount: '250',
      allocatorId: '0xallocator',
      recallBlocks: 5_000,
      bindingAttachmentFelts: [1n, 2n],
      destinationAddress: '0xevm',
      destinationNetwork: 8453,
      deps
    });
    await createEarnP2IDENote({
      senderAccountId: 'mlcl1sender',
      faucetId: '0xfaucet',
      amount: '250',
      allocatorId: '0xallocator',
      recallBlocks: 5_000,
      bindingAttachmentFelts: [1n, 2n],
      evmRecipient: '0xevm',
      marketUid: 'AAVE:11155111:USDC',
      deps
    });

    expect(mockInitiateBridgedSendTransaction.mock.calls[0]![6]).toBe('note-stamped');
    expect(mockInitiateEarnDepositTransaction.mock.calls[0]![8]).toBe('note-stamped');
  });

  it('preserves structured spending-limit rejections for the calling flow', async () => {
    const error = {
      code: 'SPENDING_LIMIT_AUTHORIZATION_REQUIRED',
      assessment: {
        accountId: 'mlcl1sender',
        usdAmount: 250_000_000n,
        revision: 'revision-2',
        assessedAt: 220,
        breach: {
          spent: 90_000_000n,
          proposedTotal: 340_000_000n,
          limit: 100_000_000n,
          overBy: 240_000_000n,
          resetAt: 300
        }
      }
    };
    mockInitiateBridgedSendTransaction.mockRejectedValueOnce(error);
    mockInitiateEarnDepositTransaction.mockRejectedValueOnce(error);

    await expect(
      createBridgeP2IDENote({
        senderAccountId: 'mlcl1sender',
        faucetId: '0xfaucet',
        amount: '250',
        allocatorId: '0xallocator',
        recallBlocks: 5_000,
        bindingAttachmentFelts: [1n, 2n],
        destinationAddress: '0xevm',
        destinationNetwork: 8453,
        deps
      })
    ).rejects.toBe(error);
    await expect(
      createEarnP2IDENote({
        senderAccountId: 'mlcl1sender',
        faucetId: '0xfaucet',
        amount: '250',
        allocatorId: '0xallocator',
        recallBlocks: 5_000,
        bindingAttachmentFelts: [1n, 2n],
        evmRecipient: '0xevm',
        marketUid: 'AAVE:11155111:USDC',
        deps
      })
    ).rejects.toBe(error);
  });

  it('keeps generic note-creation failures as unsuccessful callback results', async () => {
    mockInitiateBridgedSendTransaction.mockRejectedValueOnce(new Error('bridge failed'));
    mockInitiateEarnDepositTransaction.mockRejectedValueOnce(new Error('earn failed'));

    await expect(
      createBridgeP2IDENote({
        senderAccountId: 'mlcl1sender',
        faucetId: '0xfaucet',
        amount: '250',
        allocatorId: '0xallocator',
        recallBlocks: 5_000,
        bindingAttachmentFelts: [1n, 2n],
        destinationAddress: '0xevm',
        destinationNetwork: 8453,
        deps
      })
    ).resolves.toEqual({ success: false });
    await expect(
      createEarnP2IDENote({
        senderAccountId: 'mlcl1sender',
        faucetId: '0xfaucet',
        amount: '250',
        allocatorId: '0xallocator',
        recallBlocks: 5_000,
        bindingAttachmentFelts: [1n, 2n],
        evmRecipient: '0xevm',
        marketUid: 'AAVE:11155111:USDC',
        deps
      })
    ).resolves.toEqual({ success: false });

    const priceUnavailableErr = { code: 'SPENDING_LIMIT_PRICE_UNAVAILABLE', symbol: 'USDC' };
    mockInitiateEarnDepositTransaction.mockRejectedValueOnce(priceUnavailableErr);
    await expect(
      createEarnP2IDENote({
        senderAccountId: 'mlcl1sender',
        faucetId: '0xfaucet',
        amount: '250',
        allocatorId: '0xallocator',
        recallBlocks: 5_000,
        bindingAttachmentFelts: [1n, 2n],
        evmRecipient: '0xevm',
        marketUid: 'AAVE:11155111:USDC',
        deps
      })
    ).rejects.toBe(priceUnavailableErr);

    const reviewChangedErr = Object.assign(new Error('earnDepositRefresh'), {
      name: 'EarnDepositReviewChangedError'
    });
    mockInitiateEarnDepositTransaction.mockRejectedValueOnce(reviewChangedErr);
    await expect(
      createEarnP2IDENote({
        senderAccountId: 'mlcl1sender',
        faucetId: '0xfaucet',
        amount: '250',
        allocatorId: '0xallocator',
        recallBlocks: 5_000,
        bindingAttachmentFelts: [1n, 2n],
        evmRecipient: '0xevm',
        marketUid: 'AAVE:11155111:USDC',
        deps
      })
    ).rejects.toBe(reviewChangedErr);

    (waitForTransactionCompletion as jest.Mock).mockRejectedValueOnce(priceUnavailableErr);
    await expect(
      createEarnP2IDENote({
        senderAccountId: 'mlcl1sender',
        faucetId: '0xfaucet',
        amount: '250',
        allocatorId: '0xallocator',
        recallBlocks: 5_000,
        bindingAttachmentFelts: [1n, 2n],
        evmRecipient: '0xevm',
        marketUid: 'AAVE:11155111:USDC',
        deps
      })
    ).resolves.toEqual({ success: false });
  });

  it('aborts pre-row Earn note creation without initiating a row, but completes once onRowCreated fires', async () => {
    const { buildEpochCollateralRequestBytes } = jest.requireMock<{ buildEpochCollateralRequestBytes: jest.Mock }>(
      './collateral-note'
    );

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      createEarnP2IDENote({
        senderAccountId: 'mlcl1sender',
        faucetId: '0xfaucet',
        amount: '250',
        allocatorId: '0xallocator',
        recallBlocks: 5_000,
        bindingAttachmentFelts: [1n, 2n],
        evmRecipient: '0xevm',
        marketUid: 'AAVE:11155111:USDC',
        deps,
        signal: preAborted.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(buildEpochCollateralRequestBytes).not.toHaveBeenCalled();
    expect(mockInitiateEarnDepositTransaction).not.toHaveBeenCalled();

    let resolveBuild!: (value: unknown) => void;
    buildEpochCollateralRequestBytes.mockImplementationOnce(() => new Promise(resolve => (resolveBuild = resolve)));
    const buildController = new AbortController();
    const pending = createEarnP2IDENote({
      senderAccountId: 'mlcl1sender',
      faucetId: '0xfaucet',
      amount: '250',
      allocatorId: '0xallocator',
      recallBlocks: 5_000,
      bindingAttachmentFelts: [1n, 2n],
      evmRecipient: '0xevm',
      marketUid: 'AAVE:11155111:USDC',
      deps,
      signal: buildController.signal
    });
    buildController.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(buildEpochCollateralRequestBytes).toHaveBeenCalledWith(
      expect.objectContaining({ signal: buildController.signal })
    );
    resolveBuild({ requestBytes: new Uint8Array([1, 2, 3]), reclaimHeight: 6000, noteId: 'note-stamped' });
    expect(mockInitiateEarnDepositTransaction).not.toHaveBeenCalled();

    const postRowController = new AbortController();
    const onRowCreated = jest.fn(() => postRowController.abort());
    await expect(
      createEarnP2IDENote({
        senderAccountId: 'mlcl1sender',
        faucetId: '0xfaucet',
        amount: '250',
        allocatorId: '0xallocator',
        recallBlocks: 5_000,
        bindingAttachmentFelts: [1n, 2n],
        evmRecipient: '0xevm',
        marketUid: 'AAVE:11155111:USDC',
        deps,
        onRowCreated,
        signal: postRowController.signal
      })
    ).resolves.toEqual({ success: true, noteId: 'note-1', txId: 'tx-earn' });
    expect(mockInitiateEarnDepositTransaction.mock.calls.at(-1)?.[13]).toEqual(
      expect.objectContaining({ signal: postRowController.signal })
    );
    expect(requestSWTransactionProcessing).toHaveBeenCalledTimes(1);
    expect(waitForTransactionCompletion).toHaveBeenCalledWith('tx-earn');

    const postRowAbortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });
    (waitForTransactionCompletion as jest.Mock).mockRejectedValueOnce(postRowAbortErr);
    await expect(
      createEarnP2IDENote({
        senderAccountId: 'mlcl1sender',
        faucetId: '0xfaucet',
        amount: '250',
        allocatorId: '0xallocator',
        recallBlocks: 5_000,
        bindingAttachmentFelts: [1n, 2n],
        evmRecipient: '0xevm',
        marketUid: 'AAVE:11155111:USDC',
        deps,
        onRowCreated: jest.fn()
      })
    ).resolves.toEqual({ success: false });

    mockInitiateEarnDepositTransaction.mockClear();
    const preRowUpstreamAbort = new AbortController();
    buildEpochCollateralRequestBytes.mockRejectedValueOnce(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    await expect(
      createEarnP2IDENote({
        senderAccountId: 'mlcl1sender',
        faucetId: '0xfaucet',
        amount: '250',
        allocatorId: '0xallocator',
        recallBlocks: 5_000,
        bindingAttachmentFelts: [1n, 2n],
        evmRecipient: '0xevm',
        marketUid: 'AAVE:11155111:USDC',
        deps,
        signal: preRowUpstreamAbort.signal
      })
    ).resolves.toEqual({ success: false });
    expect(mockInitiateEarnDepositTransaction).not.toHaveBeenCalled();

    // Forwards onRowCommitting and beforeCommit into initiateEarnDepositTransaction.
    const onRowCommitting = jest.fn();
    const beforeCommit = jest.fn();
    await expect(
      createEarnP2IDENote({
        senderAccountId: 'mlcl1sender',
        faucetId: '0xfaucet',
        amount: '250',
        allocatorId: '0xallocator',
        recallBlocks: 5_000,
        bindingAttachmentFelts: [1n, 2n],
        evmRecipient: '0xevm',
        marketUid: 'AAVE:11155111:USDC',
        deps,
        onRowCommitting,
        beforeCommit,
        onRowCreated: jest.fn()
      })
    ).resolves.toEqual({ success: true, noteId: 'note-1', txId: 'tx-earn' });
    expect(mockInitiateEarnDepositTransaction.mock.calls.at(-1)?.[13]).toEqual(
      expect.objectContaining({ onRowCommitting, beforeCommit })
    );

    // Microtask abort arriving as buildEpochCollateralRequestBytes resolves stops before initiateEarnDepositTransaction.
    mockInitiateEarnDepositTransaction.mockClear();
    const microResolveAbort = new AbortController();
    buildEpochCollateralRequestBytes.mockImplementationOnce(async () => {
      void Promise.resolve().then(() => Promise.resolve().then(() => microResolveAbort.abort()));
      return { requestBytes: new Uint8Array([1, 2, 3]), reclaimHeight: 6000, noteId: 'note-stamped' };
    });
    await expect(
      createEarnP2IDENote({
        senderAccountId: 'mlcl1sender',
        faucetId: '0xfaucet',
        amount: '250',
        allocatorId: '0xallocator',
        recallBlocks: 5_000,
        bindingAttachmentFelts: [1n, 2n],
        evmRecipient: '0xevm',
        marketUid: 'AAVE:11155111:USDC',
        deps,
        signal: microResolveAbort.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockInitiateEarnDepositTransaction).not.toHaveBeenCalled();

    // Microtask abort arriving as buildEpochCollateralRequestBytes rejects with non-abort error rejects AbortError pre-row.
    const microRejectAbort = new AbortController();
    buildEpochCollateralRequestBytes.mockImplementationOnce(async () => {
      void Promise.resolve().then(() => Promise.resolve().then(() => microRejectAbort.abort()));
      throw new Error('rpc failed during build');
    });
    await expect(
      createEarnP2IDENote({
        senderAccountId: 'mlcl1sender',
        faucetId: '0xfaucet',
        amount: '250',
        allocatorId: '0xallocator',
        recallBlocks: 5_000,
        bindingAttachmentFelts: [1n, 2n],
        evmRecipient: '0xevm',
        marketUid: 'AAVE:11155111:USDC',
        deps,
        signal: microRejectAbort.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
