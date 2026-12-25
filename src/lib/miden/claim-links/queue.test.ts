import type { IntercomRequestOptions } from 'lib/intercom/client';
import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { SpendingLimitAuthorizationRequiredError } from 'lib/miden/spending-limits/types';
import { resolveSpendsUsd } from 'lib/miden/spending-limits/valuation';
import { b64ToU8 } from 'lib/shared/helpers';
import { type QueueClaimPacketCreateRequest, WalletMessageType } from 'lib/shared/types';
import { getIntercom } from 'lib/store';

import { computePackId } from './crypto';
import {
  clearEphemeralClaimSecrets,
  deleteEphemeralClaimSecret,
  peekEphemeralClaimSecret,
  setEphemeralClaimSecret
} from './ephemeral-secrets';
import {
  ClaimPacketAlreadyClaimedError,
  ClaimPacketExpiredError,
  ClaimPacketPayloadError,
  ClaimPacketSpentError,
  ClaimPacketStatusUnavailableError
} from './errors';
import {
  getClaimPacketSyncHeight,
  inspectClaimPacketAvailability,
  queueBuiltRedPacket,
  queueClaimRedPacketTransaction,
  queueCreateRedPacketTransaction,
  queueReclaimRedPacketTransaction
} from './queue';
import { checkPacketSlotStatuses, reconstructPacketSlotFromPayload } from './transport';
import type { IClaimPacketRecord, ParsedClaimLinkPayload } from './types';

jest.mock('lib/miden/spending-limits/valuation', () => ({ resolveSpendsUsd: jest.fn() }));

const CREATED_WIRE_RESULT = {
  requestBytes: Uint8Array.of(1, 2, 3),
  approvedOutputNoteIds: ['0xnote0', '0xnote1'],
  packetRecord: {
    packId: 'pack-q-1',
    role: 'sent',
    mode: 'group',
    network: 'testnet',
    senderAccountId: '0x112233445566778899001122334455',
    faucetId: '0x998877665544332211009988776655',
    totalAmount: '200',
    slotCount: 2,
    createdAtBlock: 100,
    reclaimHeight: 200,
    createdAt: 1,
    updatedAt: 1,
    slots: [
      {
        index: 0,
        noteId: '0xnote0',
        nullifier: '0xnull0',
        serialHex: '0x'.padEnd(66, '1'),
        digestHex: '0x'.padEnd(66, '2'),
        tag: 1,
        amount: '100',
        status: 'pending'
      },
      {
        index: 1,
        noteId: '0xnote1',
        nullifier: '0xnull1',
        serialHex: '0x'.padEnd(66, '3'),
        digestHex: '0x'.padEnd(66, '4'),
        tag: 2,
        amount: '100',
        status: 'pending'
      }
    ]
  } satisfies IClaimPacketRecord,
  shareUrls: ['https://bread.miden.xyz/claim#v=1&p=test']
};

const mockBuildCreate = jest.fn(() => CREATED_WIRE_RESULT);
const defaultIntercomRequest = async (req: { type?: string }) => {
  if (req?.type === WalletMessageType.QueueClaimPacketCreateRequest) {
    const { input, options } = req as QueueClaimPacketCreateRequest;
    const result = await queueBuiltRedPacket(
      input,
      mockBuildCreate(),
      {
        txId: options?.txId,
        delegateTransaction: options?.delegateTransaction
      },
      async () => {}
    );
    return { type: WalletMessageType.QueueClaimPacketCreateResponse, result };
  }
  if (req?.type === 'GET_CLAIM_PACKET_SYNC_HEIGHT_REQUEST') {
    return { type: 'GET_CLAIM_PACKET_SYNC_HEIGHT_RESPONSE', syncHeight: 100 };
  }
  return { type: 'STAGE_EPHEMERAL_CLAIM_SECRET_RESPONSE' };
};
const mockIntercomRequest = jest.fn(defaultIntercomRequest);
const mockRequestSWTransactionProcessing = jest.fn();
const mockIsExtension = jest.fn(() => true);
const mockStartBackgroundTxProcessing = jest.fn();

jest.mock('lib/platform', () => ({
  isExtension: () => mockIsExtension()
}));

jest.mock('lib/store', () => ({
  getIntercom: () => ({
    request: mockIntercomRequest
  }),
  useWalletStore: {
    getState: jest.fn(() => ({
      status: jest.requireActual<typeof import('lib/shared/types')>('lib/shared/types').WalletStatus.Ready,
      signTransaction: jest.fn()
    }))
  }
}));

jest.mock('lib/miden/front/guardian-sync', () => ({
  zustandProvider: {}
}));

jest.mock('lib/miden/activity', () => ({
  requestSWTransactionProcessing: () => mockRequestSWTransactionProcessing(),
  startBackgroundTransactionProcessing: (...args: unknown[]) => mockStartBackgroundTxProcessing(...args)
}));

const mockRpcFree = jest.fn();
const mockGetNullifierCommitHeights = jest.fn();
jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  Endpoint: jest.fn((url: string) => ({ url })),
  RpcClient: jest.fn(() => ({
    free: (...args: unknown[]) => mockRpcFree(...args),
    getNullifierCommitHeights: (...args: unknown[]) => mockGetNullifierCommitHeights(...args)
  })),
  Word: { fromHex: jest.fn((hex: string) => ({ toHex: () => hex })) },
  NoteId: { fromHex: jest.fn((hex: string) => ({ toString: () => hex })) }
}));

const mockGetRpcEndpoint = jest.fn(() => 'https://rpc.testnet.miden.io');
const mockEnsureSdkWasmReady = jest.fn(async () => undefined);
jest.mock('lib/miden-chain/constants', () => ({
  getRpcEndpoint: () => mockGetRpcEndpoint(),
  ensureSdkWasmReady: () => mockEnsureSdkWasmReady()
}));
jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual('lib/miden-chain/effective-endpoints');
  return {
    ...actual,
    getEffectiveRpcUrl: jest.fn(actual.getEffectiveRpcUrl)
  };
});

const SENDER = '0x112233445566778899001122334455';
const FAUCET = '0x998877665544332211009988776655';
const claimPayload = (): ParsedClaimLinkPayload => ({
  version: 1,
  mode: 'group',
  network: 'testnet',
  equalSplit: true,
  slotCount: 2,
  slotIndex: 0,
  createdAtBlock: 100,
  reclaimHeight: 200,
  senderAccountIdHex: SENDER,
  faucetIdHex: FAUCET,
  amounts: [100n, 100n],
  keyBytes: new Uint8Array(16).fill(1)
});

jest.mock('./transport', () => ({
  reconstructPacketSlotFromPayload: jest.fn(async (payload: ParsedClaimLinkPayload, i: number) => ({
    slotIndex: i,
    noteId: `0xnote${i}`,
    nullifierHex: `0xnull${i}`,
    serialHex: '0x'.padEnd(66, String(i + 1)),
    digestHex: '0x'.padEnd(66, String(i + 2)),
    tag: i + 1,
    amount: 100n,
    feeDustAmount: payload.feeDustPerSlot,
    secretWord: { toU64s: () => [BigInt(i + 1), 2n, 3n, 4n] }
  })),
  checkPacketSlotStatuses: jest.fn(
    async ({ slots }: { slots: { noteId: string; nullifierHex: string }[] }) =>
      new Map(
        slots.map(s => [
          s.noteId.toLowerCase(),
          {
            noteId: s.noteId.toLowerCase(),
            nullifierHex: s.nullifierHex.toLowerCase(),
            isCommitted: true,
            isSpent: false
          }
        ])
      )
  ),
  withClaimRpcClient: <T>(read: (rpcClient: unknown) => Promise<T>) =>
    jest.requireActual<typeof import('./transport')>('./transport').withClaimRpcClient(read)
}));

describe('claim-links queue orchestration', () => {
  beforeEach(async () => {
    await Repo.db.open();
    await Repo.transactions.clear();
    await Repo.claimPackets.clear();
    await Repo.spendingLimits.clear();
    clearEphemeralClaimSecrets();
    mockIsExtension.mockReturnValue(true);
    jest.clearAllMocks();
  });

  it('reuses the same Red Packet request after the extension reconnects', async () => {
    jest.useFakeTimers();
    const result = { txId: 'queued-after-reconnect', packetRecord: CREATED_WIRE_RESULT.packetRecord, shareUrls: [] };
    mockIntercomRequest
      .mockRejectedValueOnce(new Error('Extension connection closed'))
      .mockResolvedValueOnce({ type: WalletMessageType.QueueClaimPacketCreateResponse, result });
    try {
      const request = queueCreateRedPacketTransaction({
        accountId: SENDER,
        faucetId: FAUCET,
        totalAmount: 200n,
        slotCount: 1,
        distribution: 'equal',
        mode: 'group',
        network: 'testnet',
        blocksUntilExpiry: 0
      });
      await jest.advanceTimersByTimeAsync(1_200);
      await expect(request).resolves.toEqual(result);
      expect(mockIntercomRequest).toHaveBeenCalledTimes(2);
      expect(mockIntercomRequest.mock.calls[0]?.[0]).toBe(mockIntercomRequest.mock.calls[1]?.[0]);
      expect(mockRequestSWTransactionProcessing).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('admits same-faucet gift and fee dust as one spend', async () => {
    await Repo.spendingLimits.put({
      accountId: SENDER,
      limit: '300',
      revision: 'combined',
      createdAt: 1,
      updatedAt: 1
    });
    const built = {
      ...CREATED_WIRE_RESULT,
      packetRecord: { ...CREATED_WIRE_RESULT.packetRecord, feeDustFaucetId: FAUCET, feeDustPerSlot: '20' }
    };
    mockBuildCreate.mockReturnValueOnce(built);
    jest.mocked(resolveSpendsUsd).mockResolvedValueOnce(240n);

    const created = await queueCreateRedPacketTransaction({
      accountId: SENDER,
      faucetId: FAUCET,
      totalAmount: 200n,
      feeDustFaucetId: FAUCET,
      feeDustPerSlot: 20n,
      slotCount: 2,
      distribution: 'equal',
      mode: 'group',
      network: 'testnet',
      blocksUntilExpiry: 100
    });

    expect(resolveSpendsUsd).toHaveBeenCalledWith([{ faucetId: FAUCET, amount: 240n }], expect.any(Number));
    expect(await Repo.transactions.get(created.txId)).toMatchObject({ spentUsd: 240n, amount: 200n });
  });

  it('admits the gift and bundled fee dust together before queueing a Red Packet', async () => {
    const dustFaucetId = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await Repo.spendingLimits.put({
      accountId: SENDER,
      limit: '220',
      revision: 'packet-limit',
      createdAt: 1,
      updatedAt: 1
    });
    const built = {
      ...CREATED_WIRE_RESULT,
      packetRecord: {
        ...CREATED_WIRE_RESULT.packetRecord,
        feeDustFaucetId: dustFaucetId,
        feeDustPerSlot: '20',
        slots: CREATED_WIRE_RESULT.packetRecord.slots.map(slot => ({ ...slot, feeDustAmount: '20' }))
      }
    };
    mockBuildCreate.mockReturnValueOnce(built);
    jest
      .mocked(resolveSpendsUsd)
      .mockImplementationOnce(async spends => spends.reduce((total, { amount }) => total + amount, 0n));

    const outcome = await queueCreateRedPacketTransaction({
      accountId: SENDER,
      faucetId: FAUCET,
      totalAmount: 200n,
      feeDustFaucetId: dustFaucetId,
      feeDustPerSlot: 20n,
      slotCount: 2,
      distribution: 'equal',
      mode: 'group',
      network: 'testnet',
      blocksUntilExpiry: 100
    }).then(
      () => null,
      (error: unknown) => error
    );

    expect(await Repo.claimPackets.get(built.packetRecord.packId)).toBeUndefined();
    expect(await Repo.transactions.count()).toBe(0);
    expect(outcome).toBeInstanceOf(SpendingLimitAuthorizationRequiredError);
    expect(mockRequestSWTransactionProcessing).not.toHaveBeenCalled();
  });

  it('treats a failed live lookup after reclaim height as retryable for recipients', async () => {
    const previousMockClient = process.env.MIDEN_USE_MOCK_CLIENT;
    delete process.env.MIDEN_USE_MOCK_CLIENT;
    const liveCheck = jest.requireActual<typeof import('./transport')>('./transport').checkPacketSlotStatuses;
    const failedLookup = new Error('RPC fixture unavailable');
    for (let i = 0; i < 3; i++) {
      jest.mocked(checkPacketSlotStatuses).mockImplementationOnce(liveCheck);
      mockGetNullifierCommitHeights.mockRejectedValueOnce(failedLookup);
    }
    mockIntercomRequest.mockImplementation(async request =>
      request.type === WalletMessageType.GetClaimPacketSyncHeightRequest
        ? { type: WalletMessageType.GetClaimPacketSyncHeightResponse, syncHeight: 250 }
        : defaultIntercomRequest(request)
    );

    try {
      const payload = claimPayload();
      const preview = await inspectClaimPacketAvailability(payload);
      const claim = await queueClaimRedPacketTransaction({ accountId: '0xclaimer', payload }).then(
        () => null,
        (error: unknown) => error
      );
      const reclaim = await queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet: {
          ...CREATED_WIRE_RESULT.packetRecord,
          slots: CREATED_WIRE_RESULT.packetRecord.slots.map(slot => ({ ...slot, status: 'unclaimed' }))
        },
        currentBlockHeight: 250
      });

      expect(preview.state).toBe('unavailable');
      expect(claim).toMatchObject({ name: 'ClaimPacketStatusUnavailableError' });
      expect(reclaim.noteIds).toEqual(['0xnote0', '0xnote1']);
      expect(await Repo.transactions.count()).toBe(1);
      expect(mockGetNullifierCommitHeights).toHaveBeenCalledTimes(3);
    } finally {
      if (previousMockClient === undefined) delete process.env.MIDEN_USE_MOCK_CLIENT;
      else process.env.MIDEN_USE_MOCK_CLIENT = previousMockClient;
      mockIntercomRequest.mockImplementation(defaultIntercomRequest);
    }
  });

  it('treats an unavailable direct RPC client after reclaim height as retryable', async () => {
    mockIntercomRequest.mockImplementation(async request =>
      request.type === WalletMessageType.GetClaimPacketSyncHeightRequest
        ? { type: WalletMessageType.GetClaimPacketSyncHeightResponse, syncHeight: 250 }
        : defaultIntercomRequest(request)
    );
    const payload = claimPayload();
    try {
      mockEnsureSdkWasmReady.mockRejectedValueOnce(new Error('SDK initialization unavailable'));
      expect(await inspectClaimPacketAvailability(payload)).toEqual({
        state: 'unavailable',
        remainingSlots: 0,
        totalSlots: 2
      });

      mockEnsureSdkWasmReady.mockRejectedValueOnce(new Error('SDK initialization unavailable'));
      await expect(queueClaimRedPacketTransaction({ accountId: '0xclaimer', payload })).rejects.toThrow(
        ClaimPacketStatusUnavailableError
      );
      expect(await Repo.transactions.count()).toBe(0);
    } finally {
      mockIntercomRequest.mockImplementation(defaultIntercomRequest);
    }
  });

  it('commits one of two overlapping claims and deletes only the rejected attempt secret', async () => {
    let releaseFirstStage = () => {};
    let firstStagedTxId = '';
    const firstStageReleased = new Promise<void>(resolve => {
      releaseFirstStage = resolve;
    });
    let signalFirstStage = () => {};
    const firstStaged = new Promise<void>(resolve => {
      signalFirstStage = resolve;
    });
    mockIntercomRequest.mockImplementationOnce(async request => {
      firstStagedTxId = 'txId' in request && typeof request.txId === 'string' ? request.txId : '';
      signalFirstStage();
      await firstStageReleased;
      return { type: WalletMessageType.StageEphemeralClaimSecretResponse };
    });

    const params = { accountId: '0xclaimer', payload: claimPayload() };
    const first = queueClaimRedPacketTransaction(params).then(
      () => null,
      (error: unknown) => error
    );
    await firstStaged;
    const winner = await queueClaimRedPacketTransaction(params).finally(releaseFirstStage);
    const loser = await first;

    const rows = await Repo.transactions.toArray();
    expect(rows.map(row => row.id)).toEqual([winner.txId]);
    expect(loser).toBeInstanceOf(ClaimPacketAlreadyClaimedError);
    expect((await Repo.claimPackets.get(winner.packId))?.slots[0]?.txId).toBe(winner.txId);
    const cleanupOptions = { rejectOnDisconnect: true, signal: expect.any(AbortSignal) };
    expect(mockIntercomRequest).toHaveBeenCalledWith(
      { type: WalletMessageType.DeleteEphemeralClaimSecretRequest, txId: firstStagedTxId },
      cleanupOptions
    );
    expect(mockIntercomRequest).not.toHaveBeenCalledWith(
      { type: WalletMessageType.DeleteEphemeralClaimSecretRequest, txId: winner.txId },
      cleanupOptions
    );
  });

  it.each([false, true])('clears the staged claim secret after disconnect (needs retry: %s)', async needsRetry => {
    const disconnect = new Error('Extension connection closed');
    let stagedTxId = '';
    let deletes = 0;
    mockIntercomRequest.mockImplementation(async (request: { type?: string; txId?: string; secretBase64?: string }) => {
      const { type, txId, secretBase64 } = request;
      if (type === WalletMessageType.StageEphemeralClaimSecretRequest && txId && secretBase64) {
        stagedTxId = txId;
        setEphemeralClaimSecret(txId, b64ToU8(secretBase64));
        throw disconnect;
      }
      if (type === WalletMessageType.DeleteEphemeralClaimSecretRequest && txId) {
        if (++deletes === 1 && needsRetry) throw disconnect;
        deleteEphemeralClaimSecret(txId);
        return { type: WalletMessageType.DeleteEphemeralClaimSecretResponse };
      }
      return defaultIntercomRequest(request);
    });

    try {
      await expect(queueClaimRedPacketTransaction({ accountId: '0xclaimer', payload: claimPayload() })).rejects.toBe(
        disconnect
      );
      expect(stagedTxId).not.toBe('');
      expect(peekEphemeralClaimSecret(stagedTxId)).toBeUndefined();
      expect(deletes).toBe(needsRetry ? 2 : 1);
      expect(await Repo.transactions.count()).toBe(0);
      expect(await Repo.claimPackets.count()).toBe(0);
      expect(mockRequestSWTransactionProcessing).not.toHaveBeenCalled();
      expect(mockStartBackgroundTxProcessing).not.toHaveBeenCalled();
      expect(mockIntercomRequest).toHaveBeenCalledWith(
        expect.objectContaining({ type: WalletMessageType.StageEphemeralClaimSecretRequest }),
        { rejectOnDisconnect: true }
      );
    } finally {
      mockIntercomRequest.mockImplementation(defaultIntercomRequest);
      clearEphemeralClaimSecrets();
    }
  });

  it('releases a packet history refresh when the height reply never arrives', async () => {
    jest.useFakeTimers();
    mockIntercomRequest.mockImplementationOnce((_request, options?: IntercomRequestOptions) => {
      return new Promise<never>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
      });
    });
    try {
      const completed = jest.fn();
      void getClaimPacketSyncHeight().then(completed);
      await jest.advanceTimersByTimeAsync(4_999);
      expect(completed).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(completed).toHaveBeenCalledWith(0);
      expect(mockIntercomRequest).toHaveBeenCalledWith(
        { type: WalletMessageType.GetClaimPacketSyncHeightRequest },
        { rejectOnDisconnect: true, signal: expect.any(AbortSignal) }
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('returns the original disconnect when claim cleanup gets no reply', async () => {
    const disconnect = new Error('Extension connection closed');
    let stageCalled = () => {};
    const stageStarted = new Promise<void>(resolve => {
      stageCalled = resolve;
    });
    mockIntercomRequest.mockImplementation(async (request, options?: IntercomRequestOptions) => {
      if (request.type === WalletMessageType.StageEphemeralClaimSecretRequest) {
        jest.useFakeTimers();
        stageCalled();
        throw disconnect;
      }
      if (request.type === WalletMessageType.DeleteEphemeralClaimSecretRequest) {
        return new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
        });
      }
      return defaultIntercomRequest(request);
    });

    try {
      const completed = jest.fn();
      const claim = queueClaimRedPacketTransaction({ accountId: '0xclaimer', payload: claimPayload() });
      void claim.then(completed, completed);
      await Promise.race([stageStarted, claim]);
      await jest.advanceTimersByTimeAsync(1_999);
      expect(completed).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(completed).toHaveBeenCalledWith(disconnect);
    } finally {
      jest.useRealTimers();
      mockIntercomRequest.mockImplementation(defaultIntercomRequest);
    }
  });

  it('queues red packet creation without secrets in Dexie and encrypts secrets via Vault IPC', async () => {
    const res = await queueCreateRedPacketTransaction({
      accountId: SENDER,
      faucetId: FAUCET,
      totalAmount: 200n,
      slotCount: 2,
      distribution: 'equal',
      mode: 'group',
      network: 'testnet',
      blocksUntilExpiry: 100
    });

    expect(mockIntercomRequest).toHaveBeenCalledTimes(1);
    expect(mockIntercomRequest).toHaveBeenCalledWith(
      expect.objectContaining({ type: WalletMessageType.QueueClaimPacketCreateRequest }),
      { rejectOnDisconnect: true }
    );
    expect(mockRequestSWTransactionProcessing).toHaveBeenCalledTimes(1);
    expect(res.shareUrls).toEqual(['https://bread.miden.xyz/claim#v=1&p=test']);

    const storedRow = await Repo.transactions.get(res.txId);
    expect(storedRow?.approvedOutputNoteIds).toEqual(['0xnote0', '0xnote1']);
    expect(storedRow?.extraInputs).toMatchObject({
      claimPacket: expect.objectContaining({ packId: 'pack-q-1' }),
      claimPacketReclaimMeta: expect.objectContaining({ network: 'testnet', createdAtBlock: 100 }),
      claimPacketReclaimSlots: expect.arrayContaining([
        expect.objectContaining({ index: 0, noteId: '0xnote0', status: 'pending' })
      ])
    });
    expect(JSON.stringify(storedRow, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain(
      'aa'.repeat(16)
    );
  });

  it('recognizes the completed recipient receipt after restoring history without packet records', async () => {
    const claimedNoteId = '0xnote0';
    await Repo.transactions.add({
      id: 'restored-packet-claim',
      type: 'consume',
      accountId: '0x111111111111111111111111111111',
      secondaryAccountId: SENDER,
      status: ITransactionStatus.Completed,
      initiatedAt: 100,
      completedAt: 101,
      displayMessage: 'Red Packet claimed',
      displayIcon: 'RECEIVE',
      noteId: claimedNoteId,
      noteIds: [claimedNoteId],
      inputNoteIds: [claimedNoteId],
      restoredFromBackup: true
    });

    const availability = await inspectClaimPacketAvailability(claimPayload());

    expect(availability).toEqual({ state: 'already-claimed', remainingSlots: 0, totalSlots: 2 });
    expect(mockIntercomRequest).not.toHaveBeenCalled();
  });

  it('uses only matching, confirmed receipt inputs to rule out a new claim', async () => {
    const payload = claimPayload();
    const packId = await computePackId(['0xnote0', '0xnote1']);
    const slot = CREATED_WIRE_RESULT.packetRecord.slots[0]!;
    const claimPacketClaim = {
      packId,
      slotIndex: slot.index,
      noteId: slot.noteId,
      faucetId: FAUCET,
      amount: slot.amount,
      senderAccountId: SENDER,
      serialHex: slot.serialHex,
      digestHex: slot.digestHex,
      tag: slot.tag,
      createdAtBlock: payload.createdAtBlock,
      reclaimHeight: payload.reclaimHeight,
      isReclaim: false
    };
    const receipt: ITransaction = {
      id: 'wallet-history-receipt',
      type: 'consume',
      accountId: '0xclaimer',
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      displayIcon: 'RECEIVE',
      noteIds: ['0xNOTE0']
    };
    for (const variant of [
      { displayMessage: 'Received token' },
      { displayMessage: 'Red Packet claimed', restoredOutcomeUnconfirmed: true },
      { extraInputs: { claimPacketClaim: { ...claimPacketClaim, packId: 'distinct-packet' } } },
      { extraInputs: { claimPacketClaim: { ...claimPacketClaim, isReclaim: true } } },
      { extraInputs: { claimPacketClaimedPackId: 'distinct-packet' } },
      { extraInputs: { claimPacketClaim }, inputNoteIds: ['0xother-note'] }
    ]) {
      await Repo.transactions.put({ ...receipt, ...variant });
      expect((await inspectClaimPacketAvailability(payload)).state).toBe('available');
    }

    await Repo.transactions.put({ ...receipt, extraInputs: { claimPacketClaim } });
    expect((await inspectClaimPacketAvailability(payload)).state).toBe('already-claimed');

    await Repo.transactions.put({
      ...receipt,
      restoredFromBackup: true,
      extraInputs: { claimPacketClaimedPackId: packId }
    });
    expect((await inspectClaimPacketAvailability(payload)).state).toBe('already-claimed');
  });

  it('reports expiration only after matching local sender reclaim evidence and spent nullifiers', async () => {
    const { packetRecord } = CREATED_WIRE_RESULT;
    const packId = await computePackId(['0xnote0', '0xnote1']);
    await Repo.claimPackets.put({
      ...packetRecord,
      packId,
      slots: packetRecord.slots.map(slot => ({ ...slot, status: 'reclaimed' as const }))
    });
    const spent = new Map(
      packetRecord.slots.map(slot => [
        slot.noteId,
        { noteId: slot.noteId, nullifierHex: slot.nullifier, isCommitted: true, isSpent: true }
      ])
    );
    jest.mocked(checkPacketSlotStatuses).mockResolvedValueOnce(spent).mockResolvedValueOnce(spent);
    const payload = claimPayload();

    expect(await inspectClaimPacketAvailability(payload)).toEqual({
      state: 'expired',
      remainingSlots: 0,
      totalSlots: 2
    });
    await expect(queueClaimRedPacketTransaction({ accountId: '0xclaimer', payload })).rejects.toThrow(
      ClaimPacketExpiredError
    );
    expect(await Repo.transactions.count()).toBe(0);
  });

  it('records bundled fee dust with a reconstructed individual gift', async () => {
    const feeDustFaucetId = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const payload: ParsedClaimLinkPayload = {
      ...claimPayload(),
      mode: 'individual',
      slotCount: 1,
      amounts: [100n],
      feeDustFaucetIdHex: feeDustFaucetId,
      feeDustPerSlot: 20n
    };
    const claim = await queueClaimRedPacketTransaction({ accountId: '0xclaimer', payload });
    expect(await Repo.claimPackets.get(claim.packId)).toMatchObject({
      feeDustPerSlot: '20',
      feeDustFaucetId,
      slots: [expect.objectContaining({ feeDustAmount: '20', status: 'pending' })]
    });
    expect((await Repo.transactions.get(claim.txId))?.extraInputs?.claimPacketClaim).toMatchObject({
      feeDustAmount: '20',
      feeDustFaucetId
    });
  });

  it('queues secret claim with zero secret/requestBytes in Dexie, stages secret over Intercom, enforces local prove and 1-claim guard', async () => {
    const payload = {
      version: 1 as const,
      mode: 'group' as const,
      network: 'testnet' as const,
      equalSplit: true,
      slotCount: 2,
      slotIndex: 0,
      createdAtBlock: 100,
      reclaimHeight: 200,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [100n, 100n],
      keyBytes: new Uint8Array(16).fill(1)
    };

    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.99);
    let claim;
    try {
      claim = await queueClaimRedPacketTransaction({
        accountId: '0xclaimer',
        payload
      });
    } finally {
      randomSpy.mockRestore();
    }
    expect(reconstructPacketSlotFromPayload).toHaveBeenCalledTimes(payload.slotCount);

    const row = await Repo.transactions.get(claim.txId);
    expect(row?.delegateTransaction).toBe(false);
    expect((row as { requestBytes?: Uint8Array }).requestBytes).toBeUndefined();
    expect(row?.extraInputs?.claimPacketClaim).toEqual(
      expect.objectContaining({ slotIndex: 0, noteId: '0xnote0', nullifierHex: '0xnull0' })
    );
    expect(mockIntercomRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        type: WalletMessageType.StageEphemeralClaimSecretRequest,
        txId: claim.txId,
        secretBase64: expect.any(String),
        fallbackCandidates: expect.arrayContaining([
          expect.objectContaining({
            link: expect.objectContaining({ slotIndex: 1, noteId: '0xnote1', nullifierHex: '0xnull1' }),
            secretBase64: expect.any(String)
          })
        ])
      }),
      { rejectOnDisconnect: true }
    );

    // Pending in-flight claim must also block a duplicate Group claim before settlement
    await expect(queueClaimRedPacketTransaction({ accountId: '0xclaimer', payload })).rejects.toThrow(
      ClaimPacketAlreadyClaimedError
    );
    expect(await inspectClaimPacketAvailability(payload)).toEqual({
      state: 'already-claimed',
      remainingSlots: 0,
      totalSlots: 2
    });

    // If the first attempt fails cleanly, retrying onto another slot upserts it into slots
    await Repo.transactions.update(claim.txId, { status: ITransactionStatus.Failed });
    jest.mocked(checkPacketSlotStatuses).mockResolvedValueOnce(
      new Map([
        ['0xnote0', { noteId: '0xnote0', nullifierHex: '0xnull0', isCommitted: true, isSpent: true }],
        ['0xnote1', { noteId: '0xnote1', nullifierHex: '0xnull1', isCommitted: true, isSpent: false }]
      ])
    );
    const retriedClaim = await queueClaimRedPacketTransaction({
      accountId: '0xclaimer',
      payload,
      displaySymbol: ' TOK ',
      displayDecimals: 0
    });
    expect(retriedClaim.slotIndex).toBe(1);
    const packAfterRetry = await Repo.claimPackets.get(claim.packId);
    expect(packAfterRetry?.claimedSlotIndex).toBe(1);
    expect(packAfterRetry?.slots.map(s => s.index)).toEqual([0, 1]);
    expect(packAfterRetry).toMatchObject({ displaySymbol: 'TOK', displayDecimals: 0 });

    // Mark claimed and verify 1-claim-per-wallet guard and inspectClaimPacketAvailability
    await Repo.claimPackets.put({
      ...packAfterRetry!,
      slots: packAfterRetry!.slots.map(s => ({ ...s, status: 'claimed' as const }))
    });
    await expect(queueClaimRedPacketTransaction({ accountId: '0xclaimer', payload })).rejects.toThrow(
      ClaimPacketAlreadyClaimedError
    );
    expect(await inspectClaimPacketAvailability(payload)).toEqual({
      state: 'already-claimed',
      remainingSlots: 0,
      totalSlots: 2
    });
  });

  it('does not expose uncommitted slots as claimable while waiting for the sender', async () => {
    const payload = claimPayload();
    const first = { noteId: '0xnote0', nullifierHex: '0xnull0', isCommitted: false, isSpent: false };
    const second = { noteId: '0xnote1', nullifierHex: '0xnull1', isCommitted: false, isSpent: false };
    const pending = new Map([
      [first.noteId, first],
      [second.noteId, second]
    ]);
    jest.mocked(checkPacketSlotStatuses).mockResolvedValueOnce(pending).mockResolvedValueOnce(pending);

    expect(await inspectClaimPacketAvailability(payload)).toEqual({
      state: 'unavailable',
      remainingSlots: 0,
      totalSlots: 2
    });
    await expect(queueClaimRedPacketTransaction({ accountId: '0xclaimer', payload })).rejects.toThrow(
      ClaimPacketStatusUnavailableError
    );
    expect(await Repo.transactions.count()).toBe(0);
    expect(mockIntercomRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: WalletMessageType.StageEphemeralClaimSecretRequest }),
      { rejectOnDisconnect: true }
    );

    jest.mocked(checkPacketSlotStatuses).mockResolvedValueOnce(
      new Map([
        [first.noteId, first],
        [second.noteId, { ...second, isCommitted: true }]
      ])
    );
    expect(await queueClaimRedPacketTransaction({ accountId: '0xclaimer', payload })).toMatchObject({ slotIndex: 1 });
  });

  it('returns the same reclaim for overlapping requests and lets a failed reclaim be attempted again', async () => {
    const params = { accountId: SENDER, packet: CREATED_WIRE_RESULT.packetRecord, currentBlockHeight: 200 };
    const [first, second] = await Promise.all([
      queueReclaimRedPacketTransaction(params),
      queueReclaimRedPacketTransaction(params)
    ]);
    expect(second).toEqual(first);
    expect(await Repo.transactions.count()).toBe(1);

    const firstRow = await Repo.transactions.get(first.txId);
    const nowSec = Math.floor(Date.now() / 1000);
    await Repo.transactions.update(first.txId, {
      status: ITransactionStatus.Unconfirmed,
      submitEvidence: [
        {
          attemptId: 'a-first',
          capturedAt: nowSec - 30,
          source: 'stage',
          transactionId: `0x${'1'.repeat(64)}`,
          initialCommitment: `0x${'2'.repeat(64)}`,
          finalCommitment: `0x${'3'.repeat(64)}`,
          initialNonce: '1',
          outputNoteIds: [],
          nullifiers: [],
          refBlock: 100,
          refBlockCommitment: `0x${'4'.repeat(64)}`,
          expirationBlock: 700
        }
      ],
      extraInputs: { claimPacketReclaimSlots: firstRow?.extraInputs?.claimPacketReclaimSlots }
    });
    expect(await queueReclaimRedPacketTransaction(params)).toEqual(first);
    expect(await Repo.transactions.count()).toBe(1);

    await Repo.transactions.update(first.txId, { status: ITransactionStatus.Failed, submitEvidence: [] });
    const retried = await queueReclaimRedPacketTransaction(params);
    expect(retried.txId).not.toBe(first.txId);
    expect(retried.noteIds).toEqual(first.noteIds);
    expect(await Repo.transactions.count()).toBe(2);
  });

  it('queues sender reclaim transaction without needing Vault secret', async () => {
    const created = await queueCreateRedPacketTransaction({
      accountId: SENDER,
      faucetId: FAUCET,
      totalAmount: 200n,
      slotCount: 2,
      distribution: 'equal',
      mode: 'group',
      network: 'testnet',
      blocksUntilExpiry: 100
    });

    await expect(
      queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet: created.packetRecord,
        currentBlockHeight: 150
      })
    ).rejects.toThrow(ClaimPacketPayloadError);

    const reclaim = await queueReclaimRedPacketTransaction({
      accountId: SENDER,
      packet: created.packetRecord,
      currentBlockHeight: 200
    });
    expect(reclaim.noteIds).toEqual(['0xnote0', '0xnote1']);
    const reclaimRow = await Repo.transactions.get(reclaim.txId);
    expect(reclaimRow?.extraInputs?.claimPacketReclaimSlots).toHaveLength(2);
    expect(getIntercom()).toBeDefined();
  });

  it('reconciles stored packet state before selecting reclaim candidates so stale UI packets throw spent', async () => {
    const stalePacket = CREATED_WIRE_RESULT.packetRecord;
    await Repo.claimPackets.put(stalePacket);
    await Repo.transactions.add({
      id: 'tx-already-reclaimed',
      transactionId: 'chain-already-reclaimed',
      type: 'consume',
      accountId: SENDER,
      status: ITransactionStatus.Completed,
      displayIcon: 'RECEIVE',
      initiatedAt: 1,
      completedAt: 10,
      extraInputs: {
        claimPacketReclaimSettlement: {
          packId: stalePacket.packId,
          noteIds: ['0xnote0', '0xnote1']
        }
      }
    });

    await expect(
      queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet: stalePacket,
        currentBlockHeight: 200
      })
    ).rejects.toThrow(ClaimPacketSpentError);
    expect(await Repo.transactions.count()).toBe(1);
    expect((await Repo.claimPackets.get(stalePacket.packId))?.slots.map(s => s.status)).toEqual([
      'reclaimed',
      'reclaimed'
    ]);
  });

  it('persists RPC-observed spent slots before throwing spent or queuing remaining reclaim candidates', async () => {
    const packet = CREATED_WIRE_RESULT.packetRecord;
    await Repo.claimPackets.put(packet);
    jest.mocked(checkPacketSlotStatuses).mockResolvedValueOnce(
      new Map([
        ['0xnote0', { noteId: '0xnote0', nullifierHex: '0xnull0', isCommitted: true, isSpent: true }],
        ['0xnote1', { noteId: '0xnote1', nullifierHex: '0xnull1', isCommitted: true, isSpent: false }]
      ])
    );

    const partial = await queueReclaimRedPacketTransaction({
      accountId: SENDER,
      packet,
      currentBlockHeight: 200
    });
    expect(partial.noteIds).toEqual(['0xnote1']);
    expect((await Repo.claimPackets.get(packet.packId))?.slots.map(s => s.status)).toEqual(['claimed', 'pending']);

    await Repo.transactions.update(partial.txId, { status: ITransactionStatus.Failed });
    jest
      .mocked(checkPacketSlotStatuses)
      .mockResolvedValueOnce(
        new Map([['0xnote1', { noteId: '0xnote1', nullifierHex: '0xnull1', isCommitted: true, isSpent: true }]])
      );
    await expect(
      queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet,
        currentBlockHeight: 200
      })
    ).rejects.toThrow(ClaimPacketSpentError);
    expect((await Repo.claimPackets.get(packet.packId))?.slots.map(s => s.status)).toEqual(['claimed', 'claimed']);
  });

  it('excludes pending slots carrying a local claim txId from reclaim candidates', async () => {
    const packet: IClaimPacketRecord = {
      ...CREATED_WIRE_RESULT.packetRecord,
      packId: 'pack-self-claim-reclaim',
      slots: [
        { ...CREATED_WIRE_RESULT.packetRecord.slots[0]!, status: 'pending', txId: 'local-self-claim' },
        { ...CREATED_WIRE_RESULT.packetRecord.slots[1]!, status: 'expired' }
      ]
    };
    await Repo.claimPackets.put(packet);

    const reclaim = await queueReclaimRedPacketTransaction({
      accountId: SENDER,
      packet,
      currentBlockHeight: 200
    });
    expect(reclaim.noteIds).toEqual(['0xnote1']);
  });

  it('re-reads Repo.claimPackets inside the final reclaim insert transaction after RPC resolves', async () => {
    const packet: IClaimPacketRecord = {
      ...CREATED_WIRE_RESULT.packetRecord,
      packId: 'pack-race-reclaim',
      slots: [
        { ...CREATED_WIRE_RESULT.packetRecord.slots[0]!, status: 'expired' },
        { ...CREATED_WIRE_RESULT.packetRecord.slots[1]!, status: 'expired' }
      ]
    };
    await Repo.claimPackets.put(packet);

    let releaseRpc!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    jest.mocked(checkPacketSlotStatuses).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          markStarted();
          releaseRpc = () => resolve(new Map());
        })
    );

    const reclaimPromise = queueReclaimRedPacketTransaction({
      accountId: SENDER,
      packet,
      currentBlockHeight: 200
    });
    await started;
    await Repo.claimPackets.put({
      ...packet,
      slots: [{ ...packet.slots[0]!, status: 'pending', txId: 'concurrent-self-claim' }, packet.slots[1]!]
    });
    releaseRpc();

    const reclaim = await reclaimPromise;
    expect(reclaim.noteIds).toEqual(['0xnote1']);
  });

  it('returns a concurrent Unconfirmed reclaim after RPC reports all slots spent without marking them claimed', async () => {
    const packet: IClaimPacketRecord = {
      ...CREATED_WIRE_RESULT.packetRecord,
      packId: 'pack-race-pending-after-rpc',
      slots: [
        { ...CREATED_WIRE_RESULT.packetRecord.slots[0]!, status: 'expired' },
        { ...CREATED_WIRE_RESULT.packetRecord.slots[1]!, status: 'expired' }
      ]
    };
    await Repo.claimPackets.put(packet);

    let releaseRpc!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    jest.mocked(checkPacketSlotStatuses).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          markStarted();
          releaseRpc = () =>
            resolve(
              new Map([
                ['0xnote0', { noteId: '0xnote0', nullifierHex: '0xnull0', isCommitted: true, isSpent: true }],
                ['0xnote1', { noteId: '0xnote1', nullifierHex: '0xnull1', isCommitted: true, isSpent: true }]
              ])
            );
        })
    );

    const reclaimPromise = queueReclaimRedPacketTransaction({
      accountId: SENDER,
      packet,
      currentBlockHeight: 200
    });
    await started;
    await Repo.transactions.add({
      id: 'tx-concurrent-unconfirmed-reclaim',
      type: 'consume',
      accountId: SENDER,
      status: ITransactionStatus.Unconfirmed,
      displayIcon: 'RECEIVE',
      initiatedAt: Math.floor(Date.now() / 1000) - 30,
      noteIds: ['0xnote0', '0xnote1'],
      submitEvidence: [
        {
          attemptId: 'a-conc',
          capturedAt: Math.floor(Date.now() / 1000) - 30,
          source: 'stage',
          transactionId: `0x${'5'.repeat(64)}`,
          initialCommitment: `0x${'6'.repeat(64)}`,
          finalCommitment: `0x${'7'.repeat(64)}`,
          initialNonce: '1',
          outputNoteIds: [],
          nullifiers: [],
          refBlock: 100,
          refBlockCommitment: `0x${'8'.repeat(64)}`,
          expirationBlock: 700
        }
      ],
      extraInputs: {
        claimPacketReclaimSlots: packet.slots.map(slot => ({
          packId: packet.packId,
          slotIndex: slot.index,
          noteId: slot.noteId,
          faucetId: packet.faucetId,
          amount: slot.amount,
          senderAccountId: SENDER,
          serialHex: slot.serialHex,
          digestHex: slot.digestHex,
          tag: slot.tag,
          createdAtBlock: packet.createdAtBlock,
          reclaimHeight: packet.reclaimHeight,
          isReclaim: true
        }))
      }
    } as ITransaction);
    releaseRpc();

    const result = await reclaimPromise;
    expect(result).toEqual({ txId: 'tx-concurrent-unconfirmed-reclaim', noteIds: ['0xnote0', '0xnote1'] });
    expect((await Repo.claimPackets.get(packet.packId))?.slots.map(s => s.status)).toEqual(['expired', 'expired']);
  });

  it('does not lock the sender out after a failed self-claim slot is later spent by a recipient', async () => {
    const payload = claimPayload();
    const slot0 = await reconstructPacketSlotFromPayload(payload, 0);
    const slot1 = await reconstructPacketSlotFromPayload(payload, 1);
    const packId = await computePackId([slot0.noteId, slot1.noteId]);
    const packet: IClaimPacketRecord = {
      ...CREATED_WIRE_RESULT.packetRecord,
      packId,
      claimedSlotIndex: 0,
      slots: [
        {
          index: 0,
          noteId: slot0.noteId,
          nullifier: slot0.nullifierHex,
          serialHex: slot0.serialHex,
          digestHex: slot0.digestHex,
          tag: slot0.tag,
          amount: '100',
          status: 'claimed',
          txId: undefined
        },
        {
          index: 1,
          noteId: slot1.noteId,
          nullifier: slot1.nullifierHex,
          serialHex: slot1.serialHex,
          digestHex: slot1.digestHex,
          tag: slot1.tag,
          amount: '100',
          status: 'unclaimed'
        }
      ]
    };
    await Repo.claimPackets.put(packet);
    jest.mocked(checkPacketSlotStatuses).mockResolvedValueOnce(
      new Map([
        [
          slot0.noteId.toLowerCase(),
          { noteId: slot0.noteId, nullifierHex: slot0.nullifierHex, isCommitted: true, isSpent: true }
        ],
        [
          slot1.noteId.toLowerCase(),
          { noteId: slot1.noteId, nullifierHex: slot1.nullifierHex, isCommitted: true, isSpent: false }
        ]
      ])
    );

    const status = await inspectClaimPacketAvailability(payload);
    expect(status.state).not.toBe('already-claimed');
  });

  it('aborts reclaim checkPacketSlotStatuses when effective endpoint changes during ensureSdkWasmReady', async () => {
    const packet: IClaimPacketRecord = {
      ...CREATED_WIRE_RESULT.packetRecord,
      packId: 'pack-endpoint-swap-reclaim',
      slots: [{ ...CREATED_WIRE_RESULT.packetRecord.slots[0]!, status: 'expired' }]
    };
    await Repo.claimPackets.put(packet);
    const { getEffectiveRpcUrl } =
      require('lib/miden-chain/effective-endpoints') as typeof import('lib/miden-chain/effective-endpoints');
    const urlMock = jest.mocked(getEffectiveRpcUrl);
    const prevUrlImpl = urlMock.getMockImplementation();
    const prevWasmImpl = mockEnsureSdkWasmReady.getMockImplementation();
    let currentEndpoint = 'https://rpc-a.example';
    urlMock.mockImplementation(() => currentEndpoint);
    mockEnsureSdkWasmReady.mockImplementationOnce(async () => {
      currentEndpoint = 'https://rpc-b.example';
    });
    jest.mocked(checkPacketSlotStatuses).mockClear();

    try {
      await expect(
        queueReclaimRedPacketTransaction({ accountId: SENDER, packet, currentBlockHeight: 200 })
      ).rejects.toThrow(ClaimPacketStatusUnavailableError);
      expect(checkPacketSlotStatuses).not.toHaveBeenCalled();
    } finally {
      if (prevUrlImpl) urlMock.mockImplementation(prevUrlImpl);
      else urlMock.mockImplementation(jest.requireActual('lib/miden-chain/effective-endpoints').getEffectiveRpcUrl);
      if (prevWasmImpl) mockEnsureSdkWasmReady.mockImplementation(prevWasmImpl);
      else mockEnsureSdkWasmReady.mockImplementation(async () => undefined);
    }
  });

  it('aligns hasActiveOrCompletedLocalClaim with holdsNotes across verdict-bound and unreconcilable Failed self-claims', async () => {
    const payload = claimPayload();
    const slot0 = await reconstructPacketSlotFromPayload(payload, 0);
    const slot1 = await reconstructPacketSlotFromPayload(payload, 1);
    const packId = await computePackId([slot0.noteId, slot1.noteId]);
    const nowSec = Math.floor(Date.now() / 1000);
    await Repo.transactions.add({
      id: 'tx-unconf-self-q',
      type: 'consume',
      accountId: SENDER,
      status: ITransactionStatus.Failed,
      mayHaveSubmitted: true,
      displayIcon: 'RECEIVE',
      initiatedAt: nowSec - 30,
      noteIds: [slot0.noteId]
    } as ITransaction);
    await Repo.claimPackets.put({
      ...CREATED_WIRE_RESULT.packetRecord,
      packId,
      claimedSlotIndex: 0,
      slots: [
        {
          index: 0,
          noteId: slot0.noteId,
          nullifier: slot0.nullifierHex,
          serialHex: slot0.serialHex,
          digestHex: slot0.digestHex,
          tag: slot0.tag,
          amount: '100',
          status: 'pending',
          txId: 'tx-unconf-self-q'
        },
        {
          index: 1,
          noteId: slot1.noteId,
          nullifier: slot1.nullifierHex,
          serialHex: slot1.serialHex,
          digestHex: slot1.digestHex,
          tag: slot1.tag,
          amount: '100',
          status: 'unclaimed'
        }
      ]
    });

    expect((await inspectClaimPacketAvailability(payload)).state).toBe('available');

    await Repo.transactions.update('tx-unconf-self-q', {
      submitEvidence: [
        {
          attemptId: 'a1',
          capturedAt: nowSec - 30,
          source: 'stage',
          transactionId: `0x${'1'.repeat(64)}`,
          initialCommitment: `0x${'2'.repeat(64)}`,
          finalCommitment: `0x${'3'.repeat(64)}`,
          initialNonce: '1',
          outputNoteIds: [],
          nullifiers: [],
          refBlock: 100,
          refBlockCommitment: `0x${'4'.repeat(64)}`,
          expirationBlock: 700
        }
      ]
    });
    expect((await inspectClaimPacketAvailability(payload)).state).toBe('already-claimed');

    await Repo.transactions.update('tx-unconf-self-q', {
      status: ITransactionStatus.Unconfirmed,
      submitEvidence: []
    });
    expect((await inspectClaimPacketAvailability(payload)).state).toBe('available');
  });

  it('rejects reclaim when effective network does not match packet network', async () => {
    const packet: IClaimPacketRecord = {
      ...CREATED_WIRE_RESULT.packetRecord,
      packId: 'pack-network-mismatch-reclaim',
      network: 'mainnet',
      slots: [{ ...CREATED_WIRE_RESULT.packetRecord.slots[0]!, status: 'expired' }]
    };
    await Repo.claimPackets.put(packet);
    jest.mocked(checkPacketSlotStatuses).mockClear();

    await expect(
      queueReclaimRedPacketTransaction({ accountId: SENDER, packet, currentBlockHeight: 200 })
    ).rejects.toThrow(ClaimPacketStatusUnavailableError);
    expect(checkPacketSlotStatuses).not.toHaveBeenCalled();
    expect(await Repo.transactions.count()).toBe(0);
  });

  it('skips blank-nullifier slots when checking reclaim status on chain so valid slots can still be reclaimed', async () => {
    const packet: IClaimPacketRecord = {
      ...CREATED_WIRE_RESULT.packetRecord,
      packId: 'pack-blank-nullifier-reclaim',
      slots: [
        { ...CREATED_WIRE_RESULT.packetRecord.slots[0]!, status: 'expired', nullifier: '' },
        { ...CREATED_WIRE_RESULT.packetRecord.slots[1]!, status: 'expired' }
      ]
    };
    await Repo.claimPackets.put(packet);
    jest.mocked(checkPacketSlotStatuses).mockClear();

    const reply = await queueReclaimRedPacketTransaction({
      accountId: SENDER,
      packet,
      currentBlockHeight: 200
    });

    expect(reply.txId).toBeDefined();
    expect(checkPacketSlotStatuses).toHaveBeenCalledTimes(1);
    expect(jest.mocked(checkPacketSlotStatuses).mock.calls[0]![0].slots).toEqual([
      { noteId: packet.slots[1]!.noteId, nullifierHex: packet.slots[1]!.nullifier }
    ]);
  });

  it('returns an existing Unconfirmed reclaim without running RPC or marking slots spent', async () => {
    const packet = CREATED_WIRE_RESULT.packetRecord;
    await Repo.claimPackets.put(packet);
    await Repo.transactions.add({
      id: 'tx-unconfirmed-reclaim',
      type: 'consume',
      accountId: SENDER,
      status: ITransactionStatus.Unconfirmed,
      displayIcon: 'RECEIVE',
      initiatedAt: Math.floor(Date.now() / 1000) - 30,
      noteIds: ['0xnote0', '0xnote1'],
      submitEvidence: [
        {
          attemptId: 'a-unconf',
          capturedAt: Math.floor(Date.now() / 1000) - 30,
          source: 'stage',
          transactionId: `0x${'9'.repeat(64)}`,
          initialCommitment: `0x${'a'.repeat(64)}`,
          finalCommitment: `0x${'b'.repeat(64)}`,
          initialNonce: '1',
          outputNoteIds: [],
          nullifiers: [],
          refBlock: 100,
          refBlockCommitment: `0x${'c'.repeat(64)}`,
          expirationBlock: 700
        }
      ],
      extraInputs: {
        claimPacketReclaimSlots: packet.slots.map(slot => ({
          packId: packet.packId,
          slotIndex: slot.index,
          noteId: slot.noteId,
          faucetId: packet.faucetId,
          amount: slot.amount,
          senderAccountId: SENDER,
          serialHex: slot.serialHex,
          digestHex: slot.digestHex,
          tag: slot.tag,
          createdAtBlock: packet.createdAtBlock,
          reclaimHeight: packet.reclaimHeight,
          isReclaim: true
        }))
      }
    });
    jest.mocked(checkPacketSlotStatuses).mockClear();
    const prevImpl = jest.mocked(checkPacketSlotStatuses).getMockImplementation();
    jest.mocked(checkPacketSlotStatuses).mockResolvedValueOnce(
      new Map([
        ['0xnote0', { noteId: '0xnote0', nullifierHex: '0xnull0', isCommitted: true, isSpent: true }],
        ['0xnote1', { noteId: '0xnote1', nullifierHex: '0xnull1', isCommitted: true, isSpent: true }]
      ])
    );

    try {
      const existing = await queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet,
        currentBlockHeight: 200
      });
      expect(existing).toEqual({ txId: 'tx-unconfirmed-reclaim', noteIds: ['0xnote0', '0xnote1'] });
      expect(checkPacketSlotStatuses).not.toHaveBeenCalled();
      expect((await Repo.claimPackets.get(packet.packId))?.slots.map(s => s.status)).toEqual(['pending', 'pending']);
    } finally {
      jest.mocked(checkPacketSlotStatuses).mockReset();
      if (prevImpl) jest.mocked(checkPacketSlotStatuses).mockImplementation(prevImpl);
    }
  });

  it('bounds hanging reclaim RPC availability checks and gates concurrent reads on the same endpoint until settled', async () => {
    let releaseHungRead: () => void = () => {};
    let markStarted: () => void = () => {};
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const packet: IClaimPacketRecord = { ...CREATED_WIRE_RESULT.packetRecord, packId: 'pack-hung-rpc' };
    await Repo.claimPackets.put(packet);
    jest.useFakeTimers();
    try {
      jest.mocked(checkPacketSlotStatuses).mockImplementationOnce(
        () =>
          new Promise(resolve => {
            markStarted();
            releaseHungRead = () => resolve(new Map());
          })
      );

      const first = queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet,
        currentBlockHeight: 200
      });
      let isStarted = false;
      void started.then(() => {
        isStarted = true;
      });
      await Promise.all([
        expect(first).rejects.toThrow(/red packet reclaim availability.*timed out/i),
        (async () => {
          for (let i = 0; i < 50 && !isStarted; i++) await jest.advanceTimersByTimeAsync(1);
          await started;
          await jest.advanceTimersByTimeAsync(15_000);
        })()
      ]);

      const second = queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet,
        currentBlockHeight: 200
      });
      await Promise.all([
        expect(second).rejects.toThrow(ClaimPacketStatusUnavailableError),
        (async () => {
          for (let i = 0; i < 50; i++) await jest.advanceTimersByTimeAsync(1);
        })()
      ]);

      jest.useRealTimers();
      releaseHungRead();
      await new Promise(resolve => setTimeout(resolve, 20));
      jest.mocked(checkPacketSlotStatuses).mockResolvedValueOnce(new Map());
      const afterSettled = await queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet,
        currentBlockHeight: 200
      });
      expect(afterSettled.noteIds).toEqual(['0xnote0', '0xnote1']);
    } finally {
      releaseHungRead();
      jest.useRealTimers();
    }
  });

  it('handles explicit createdAtBlock, feeDust metadata, mainnet, spent RPC slots, and invalid endpoints', async () => {
    mockGetRpcEndpoint.mockImplementation(() => {
      throw new Error('no endpoint');
    });

    const createdMainnet = await queueCreateRedPacketTransaction({
      accountId: SENDER,
      faucetId: FAUCET,
      totalAmount: 200n,
      slotCount: 2,
      distribution: 'equal',
      mode: 'group',
      network: 'mainnet',
      blocksUntilExpiry: 100,
      feeDustFaucetId: FAUCET,
      feeDustPerSlot: 20n,
      memo: 'Gift',
      displaySymbol: 'USDCx',
      displayDecimals: 6
    });
    expect(createdMainnet.packetRecord.packId).toBeTruthy();

    // An invalid endpoint makes recipient availability retryable.
    expect(
      await inspectClaimPacketAvailability({
        version: 1,
        mode: 'group',
        network: 'mainnet',
        equalSplit: true,
        slotCount: 2,
        slotIndex: 0,
        createdAtBlock: 100,
        reclaimHeight: 200,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        feeDustFaucetIdHex: FAUCET,
        feeDustPerSlot: 20n,
        amounts: [100n, 100n],
        keyBytes: new Uint8Array(16).fill(2),
        previewSymbol: 'USDCx',
        previewDecimals: 6
      })
    ).toEqual({
      state: 'unavailable',
      remainingSlots: 0,
      totalSlots: 2
    });

    // When RPC reports all slots spent, claiming throws ClaimPacketSpentError
    mockGetRpcEndpoint.mockReturnValue('https://rpc.testnet.miden.io');
    (checkPacketSlotStatuses as jest.Mock).mockResolvedValueOnce(
      new Map([
        ['0xnote0', { noteId: '0xnote0', nullifierHex: '0xnull0', isCommitted: true, isSpent: true }],
        ['0xnote1', { noteId: '0xnote1', nullifierHex: '0xnull1', isCommitted: true, isSpent: true }]
      ])
    );
    await expect(
      queueClaimRedPacketTransaction({
        accountId: '0xclaimer2',
        payload: {
          version: 1,
          mode: 'group',
          network: 'mainnet',
          equalSplit: true,
          slotCount: 2,
          slotIndex: 0,
          createdAtBlock: 100,
          reclaimHeight: 200,
          senderAccountIdHex: SENDER,
          faucetIdHex: FAUCET,
          feeDustFaucetIdHex: FAUCET,
          feeDustPerSlot: 20n,
          amounts: [100n, 100n],
          keyBytes: new Uint8Array(16).fill(2),
          previewSymbol: 'USDCx',
          previewDecimals: 6
        }
      })
    ).rejects.toThrow(ClaimPacketSpentError);

    // Additional queue branch coverage: blocksUntilExpiry = 0, existingPack partial claim, feeDust + memo/displayMeta, and reclaim with 0 eligible slots
    mockBuildCreate.mockReturnValueOnce({
      ...CREATED_WIRE_RESULT,
      packetRecord: { ...CREATED_WIRE_RESULT.packetRecord, packId: 'pack-without-expiry' }
    });
    const noExpiryCreated = await queueCreateRedPacketTransaction({
      accountId: SENDER,
      faucetId: FAUCET,
      totalAmount: 200n,
      slotCount: 1,
      distribution: 'equal',
      mode: 'group',
      network: 'testnet',
      blocksUntilExpiry: 0,
      delegateTransaction: false
    });
    expect(await Repo.transactions.get(noExpiryCreated.txId)).toMatchObject({ delegateTransaction: false });

    // Queue claim with existingPack in Repo.claimPackets (partial slot update) + feeDust + display meta + non-mock RPC
    mockGetRpcEndpoint.mockReturnValue('https://rpc.testnet.miden.io');
    const partialPayload = {
      version: 1 as const,
      mode: 'group' as const,
      network: 'testnet' as const,
      equalSplit: true,
      slotCount: 2,
      slotIndex: 0,
      createdAtBlock: 100,
      reclaimHeight: 200,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      feeDustFaucetIdHex: FAUCET,
      feeDustPerSlot: 20n,
      amounts: [100n, 100n],
      keyBytes: new Uint8Array(16).fill(2),
      memo: 'Gift',
      previewSymbol: 'USDCx',
      previewDecimals: 6
    };
    // Queue first claim -> creates pack record with memo/displayMeta/feeDust, then reclaim slot update hits existingPack
    const claim1 = await queueClaimRedPacketTransaction({
      accountId: '0xclaimer3',
      payload: partialPayload,
      displaySymbol: 'USDCx',
      displayDecimals: 6
    });
    const storedForReuse = await Repo.claimPackets.get(claim1.packId);
    await Repo.claimPackets.put({
      ...storedForReuse!,
      slots: [
        {
          index: 0,
          noteId: '0xnote0',
          nullifier: '0xnull0',
          serialHex: '0x01',
          digestHex: '0x02',
          tag: 1,
          amount: '100',
          feeDustAmount: '20',
          status: 'unclaimed'
        },
        {
          index: 1,
          noteId: '0xnote1',
          nullifier: '0xnull1',
          serialHex: '0x03',
          digestHex: '0x04',
          tag: 2,
          amount: '100',
          status: 'unclaimed'
        }
      ]
    });
    const existingClaim = await queueClaimRedPacketTransaction({
      accountId: '0xclaimer3',
      payload: partialPayload,
      displaySymbol: 'USDCx',
      displayDecimals: 6
    });
    expect(existingClaim.packId).toBe(claim1.packId);

    // Reclaim with feeDustFaucetId + feeDustAmount
    const dustPacket = {
      ...createdMainnet.packetRecord,
      packId: '0xpack_dust_reclaim',
      network: 'testnet' as const,
      feeDustFaucetId: FAUCET,
      slots: [
        {
          index: 0,
          noteId: '0xnote0',
          nullifier: '0xnull0',
          serialHex: '0x01',
          digestHex: '0x02',
          tag: 1,
          amount: '100',
          feeDustAmount: '20',
          status: 'unclaimed' as const
        }
      ]
    };
    const dustReclaim = await queueReclaimRedPacketTransaction({
      accountId: SENDER,
      packet: dustPacket,
      currentBlockHeight: 200,
      delegateTransaction: false
    });
    expect(dustReclaim.noteIds).toEqual(['0xnote0']);

    // Reclaim when 0 eligible slots remain -> throws ClaimPacketSpentError
    await expect(
      queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet: {
          ...dustPacket,
          packId: 'pack-dust-spent',
          slots: [{ ...dustPacket.slots[0]!, status: 'claimed' }]
        },
        currentBlockHeight: 200
      })
    ).rejects.toThrow(ClaimPacketSpentError);

    // Omitted display metadata & feeDust in claim packet, and default delegateTransaction/blockHeight in reclaim
    const plainClaim = await queueClaimRedPacketTransaction({
      accountId: '0xclaimer4',
      payload: {
        version: 1,
        mode: 'group',
        network: 'testnet',
        equalSplit: true,
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: 10,
        reclaimHeight: 50,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [100n],
        keyBytes: new Uint8Array(16).fill(3)
      }
    });
    expect(plainClaim.txId).toBeTruthy();

    await Repo.transactions.update(dustReclaim.txId, { status: ITransactionStatus.Failed });
    const noDustReclaim = await queueReclaimRedPacketTransaction({
      accountId: SENDER,
      packet: {
        ...dustPacket,
        reclaimHeight: 50,
        feeDustFaucetId: undefined,
        slots: [{ ...dustPacket.slots[0]!, feeDustAmount: undefined, status: 'unclaimed' }]
      },
      currentBlockHeight: 50
    });
    expect(noDustReclaim.txId).toBeTruthy();

    await expect(
      queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet: { ...dustPacket, reclaimHeight: 0 },
        currentBlockHeight: 0
      })
    ).rejects.toThrow(ClaimPacketPayloadError);

    // Off-extension triggers startBackgroundTransactionProcessing without forwarding baseUrl
    mockIsExtension.mockReturnValue(false);
    mockBuildCreate.mockReturnValueOnce({
      ...CREATED_WIRE_RESULT,
      packetRecord: { ...CREATED_WIRE_RESULT.packetRecord, packId: 'pack-off-extension' }
    });
    await (queueCreateRedPacketTransaction as (...args: unknown[]) => Promise<unknown>)({
      accountId: SENDER,
      faucetId: FAUCET,
      totalAmount: 200n,
      slotCount: 2,
      distribution: 'equal',
      mode: 'group',
      network: 'testnet',
      blocksUntilExpiry: 100,
      baseUrl: 'https://custom.example/claim'
    });
    expect(mockStartBackgroundTxProcessing).toHaveBeenCalledTimes(1);
    const lastCreateCall = mockIntercomRequest.mock.calls.at(-1)?.[0] as {
      type?: string;
      input?: Record<string, unknown>;
    };
    expect(lastCreateCall?.type).toBe(WalletMessageType.QueueClaimPacketCreateRequest);
    expect(lastCreateCall?.input).not.toHaveProperty('baseUrl');

    // Claim Dexie failure cleans up staged ephemeral secret over Intercom
    await Repo.claimPackets.clear();
    const txPutSpy = jest.spyOn(Repo.transactions, 'add').mockRejectedValueOnce(new Error('dexie down'));
    await expect(
      queueClaimRedPacketTransaction({
        accountId: '0xclaimer-rollback',
        payload: {
          version: 1,
          mode: 'group',
          network: 'testnet',
          equalSplit: true,
          slotCount: 1,
          slotIndex: 0,
          createdAtBlock: 10,
          reclaimHeight: 50,
          senderAccountIdHex: SENDER,
          faucetIdHex: FAUCET,
          amounts: [100n],
          keyBytes: new Uint8Array(16).fill(9)
        }
      })
    ).rejects.toThrow('dexie down');
    txPutSpy.mockRestore();
    expect(mockIntercomRequest).toHaveBeenCalledWith(
      expect.objectContaining({ type: WalletMessageType.DeleteEphemeralClaimSecretRequest }),
      { rejectOnDisconnect: true, signal: expect.any(AbortSignal) }
    );

    // Live RPC check skips already-spent slot in queueReclaimRedPacketTransaction
    (checkPacketSlotStatuses as jest.Mock).mockResolvedValueOnce(
      new Map([['0xnote0', { noteId: '0xnote0', nullifierHex: '0xnull0', isCommitted: true, isSpent: true }]])
    );
    await expect(
      queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet: {
          ...dustPacket,
          packId: 'pack-dust-rpc-spent',
          reclaimHeight: 50,
          slots: [{ ...dustPacket.slots[0]!, status: 'unclaimed' }]
        },
        currentBlockHeight: 60
      })
    ).rejects.toThrow(ClaimPacketSpentError);

    // Non-mock MIDEN_USE_MOCK_CLIENT=true path + feeDust metadata in claim + off-extension catch
    const prevMockClient = process.env.MIDEN_USE_MOCK_CLIENT;
    process.env.MIDEN_USE_MOCK_CLIENT = 'true';
    try {
      const dustClaim = await queueClaimRedPacketTransaction({
        accountId: '0xclaimer-dust',
        payload: {
          version: 1,
          mode: 'group',
          network: 'testnet',
          equalSplit: true,
          slotCount: 1,
          slotIndex: 0,
          createdAtBlock: 10,
          reclaimHeight: 200,
          senderAccountIdHex: SENDER,
          faucetIdHex: FAUCET,
          feeDustFaucetIdHex: '0x8888',
          feeDustPerSlot: 250n,
          amounts: [100n],
          keyBytes: new Uint8Array(16).fill(4)
        }
      });
      expect(dustClaim.packId).toBeTruthy();

      await Repo.transactions.update(noDustReclaim.txId, { status: ITransactionStatus.Failed });
      const { useWalletStore } = jest.requireMock('lib/store') as { useWalletStore: { getState: jest.Mock } };
      useWalletStore.getState.mockImplementationOnce(() => {
        throw new Error('store unavailable');
      });
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      await queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet: {
          ...dustPacket,
          packId: 'pack-dust-rpc-spent',
          reclaimHeight: 50,
          slots: [{ ...dustPacket.slots[0]!, status: 'unclaimed' }]
        },
        currentBlockHeight: 60
      });
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    } finally {
      process.env.MIDEN_USE_MOCK_CLIENT = prevMockClient;
    }
  });

  it('inspects live packet availability, sync height fallback, and BuildClaimPacketCreate error guard', async () => {
    const samplePayload = {
      version: 1 as const,
      mode: 'group' as const,
      network: 'testnet' as const,
      equalSplit: true,
      slotCount: 2,
      slotIndex: 0,
      createdAtBlock: 100,
      reclaimHeight: 200,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [100n, 100n],
      keyBytes: new Uint8Array(16).fill(12)
    };

    mockGetRpcEndpoint.mockReturnValue('https://rpc.testnet.miden.io');
    (checkPacketSlotStatuses as jest.Mock).mockResolvedValueOnce(
      new Map([
        ['0xnote0', { noteId: '0xnote0', nullifierHex: '0xnull0', isCommitted: true, isSpent: true }],
        ['0xnote1', { noteId: '0xnote1', nullifierHex: '0xnull1', isCommitted: true, isSpent: false }]
      ])
    );
    expect(await inspectClaimPacketAvailability(samplePayload)).toEqual({
      state: 'available',
      remainingSlots: 1,
      totalSlots: 2
    });

    (checkPacketSlotStatuses as jest.Mock).mockResolvedValueOnce(
      new Map([
        ['0xnote0', { noteId: '0xnote0', nullifierHex: '0xnull0', isCommitted: true, isSpent: true }],
        ['0xnote1', { noteId: '0xnote1', nullifierHex: '0xnull1', isCommitted: true, isSpent: true }]
      ])
    );
    expect(await inspectClaimPacketAvailability(samplePayload)).toEqual({
      state: 'all-claimed',
      remainingSlots: 0,
      totalSlots: 2
    });

    (checkPacketSlotStatuses as jest.Mock).mockResolvedValueOnce(new Map());
    expect(await inspectClaimPacketAvailability(samplePayload)).toEqual({
      state: 'unavailable',
      remainingSlots: 0,
      totalSlots: 2
    });

    mockIntercomRequest.mockResolvedValueOnce({ type: WalletMessageType.StageEphemeralClaimSecretResponse });
    expect(await getClaimPacketSyncHeight()).toBe(0);
    mockIntercomRequest.mockRejectedValueOnce(new Error('ipc offline'));
    expect(await getClaimPacketSyncHeight()).toBe(0);

    mockIntercomRequest.mockResolvedValueOnce({ type: 'BUILD_CLAIM_PACKET_CREATE_RESPONSE' });
    await expect(
      queueCreateRedPacketTransaction({
        accountId: SENDER,
        faucetId: FAUCET,
        totalAmount: 200n,
        slotCount: 1,
        distribution: 'equal',
        mode: 'group',
        network: 'testnet',
        blocksUntilExpiry: 0
      })
    ).rejects.toThrow(ClaimPacketPayloadError);
  });

  it('awaits ensureSdkWasmReady before constructing RpcClient and frees it across inspect, claim, and reclaim', async () => {
    const samplePayload = {
      version: 1 as const,
      mode: 'group' as const,
      network: 'testnet' as const,
      equalSplit: true,
      slotCount: 2,
      slotIndex: 0,
      createdAtBlock: 100,
      reclaimHeight: 200,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [100n, 100n],
      keyBytes: new Uint8Array(16).fill(15)
    };
    const { RpcClient } = jest.requireMock('@miden-sdk/miden-sdk/lazy') as { RpcClient: jest.Mock };
    const order: string[] = [];
    mockEnsureSdkWasmReady.mockImplementation(async () => {
      order.push('wasm-ready');
    });
    RpcClient.mockImplementation(() => {
      order.push('rpc-new');
      return {
        free: () => {
          order.push('rpc-free');
          mockRpcFree();
        }
      };
    });

    await inspectClaimPacketAvailability(samplePayload);
    expect(order).toEqual(['wasm-ready', 'rpc-new', 'rpc-free']);

    order.length = 0;
    const queued = await queueClaimRedPacketTransaction({
      accountId: '0x111111111111111111111111111111',
      payload: samplePayload
    });
    expect([0, 1]).toContain(queued.slotIndex);
    expect(order).toEqual(['wasm-ready', 'rpc-new', 'rpc-free']);

    const packetRecord = {
      packId: queued.packId,
      role: 'sent' as const,
      mode: 'group' as const,
      network: 'testnet' as const,
      senderAccountId: SENDER,
      faucetId: FAUCET,
      totalAmount: '200',
      slotCount: 2,
      createdAtBlock: 10,
      reclaimHeight: 200,
      createdAt: 1,
      updatedAt: 1,
      slots: [
        {
          index: 0,
          noteId: '0xnote0',
          nullifier: '0xnull0',
          serialHex: '0x11',
          digestHex: '0x22',
          tag: 1,
          amount: '100',
          status: 'expired' as const
        }
      ]
    };
    await Repo.claimPackets.put(packetRecord);
    jest.mocked(checkPacketSlotStatuses).mockRejectedValueOnce(new Error('rpc transient read error'));

    order.length = 0;
    await expect(
      queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet: packetRecord,
        currentBlockHeight: 250
      })
    ).rejects.toThrow('rpc transient read error');
    expect(order).toEqual(['wasm-ready', 'rpc-new', 'rpc-free']);
  });

  it('keeps confirmed unspent slots available and identifies confirmed spends at any height', async () => {
    const expiryPayload = {
      version: 1 as const,
      mode: 'group' as const,
      network: 'testnet' as const,
      equalSplit: true,
      slotCount: 2,
      slotIndex: 0,
      createdAtBlock: 100,
      reclaimHeight: 200,
      senderAccountIdHex: SENDER,
      faucetIdHex: FAUCET,
      amounts: [100n, 100n],
      keyBytes: new Uint8Array(16).fill(18)
    };

    const slotEntry = (noteId: string, nullifierHex: string, isSpent: boolean, spentAtBlock?: number) => ({
      noteId,
      nullifierHex,
      isCommitted: true,
      isSpent,
      ...(spentAtBlock === undefined ? {} : { spentAtBlock })
    });

    // Sync height is past reclaimHeight (250 >= 200), yet RPC reports 1 slot still unspent -> available per claim_packet.masm
    mockIntercomRequest.mockResolvedValue({
      type: WalletMessageType.GetClaimPacketSyncHeightResponse,
      syncHeight: 250
    } as never);
    jest.mocked(checkPacketSlotStatuses).mockResolvedValueOnce(
      new Map([
        ['0xnote0', slotEntry('0xnote0', '0xnull0', true, 150)],
        ['0xnote1', slotEntry('0xnote1', '0xnull1', false)]
      ])
    );
    expect(await inspectClaimPacketAvailability(expiryPayload)).toEqual({
      state: 'available',
      remainingSlots: 1,
      totalSlots: 2
    });

    // All slots spent BEFORE reclaimHeight -> all-claimed even after reclaimHeight passes
    jest.mocked(checkPacketSlotStatuses).mockResolvedValueOnce(
      new Map([
        ['0xnote0', slotEntry('0xnote0', '0xnull0', true, 150)],
        ['0xnote1', slotEntry('0xnote1', '0xnull1', true, 199)]
      ])
    );
    expect(await inspectClaimPacketAvailability(expiryPayload)).toEqual({
      state: 'all-claimed',
      remainingSlots: 0,
      totalSlots: 2
    });

    // A post-reclaim-height spend does not identify which party consumed the note.
    jest.mocked(checkPacketSlotStatuses).mockResolvedValueOnce(
      new Map([
        ['0xnote0', slotEntry('0xnote0', '0xnull0', true, 150)],
        ['0xnote1', slotEntry('0xnote1', '0xnull1', true, 200)]
      ])
    );
    expect(await inspectClaimPacketAvailability(expiryPayload)).toEqual({
      state: 'all-claimed',
      remainingSlots: 0,
      totalSlots: 2
    });

    jest.mocked(checkPacketSlotStatuses).mockResolvedValueOnce(
      new Map([
        ['0xnote0', slotEntry('0xnote0', '0xnull0', true, 150)],
        ['0xnote1', slotEntry('0xnote1', '0xnull1', true, 200)]
      ])
    );
    await expect(queueClaimRedPacketTransaction({ accountId: '0xclaimer', payload: expiryPayload })).rejects.toThrow(
      ClaimPacketSpentError
    );

    // A failed live nullifier read is inconclusive for recipients and keeps the sender's fallback.
    const actualTransport = jest.requireActual<typeof import('./transport')>('./transport');
    const prevCheckMock = jest.mocked(checkPacketSlotStatuses).getMockImplementation();
    jest.mocked(checkPacketSlotStatuses).mockImplementation(params => actualTransport.checkPacketSlotStatuses(params));
    try {
      const sdkLazy = require('@miden-sdk/miden-sdk/lazy');
      const rpcNullifierFail = {
        getNullifierCommitHeights: jest.fn(async () => {
          throw new Error('rpc down');
        }),
        getNotesById: jest.fn(async () => []),
        free: mockRpcFree
      };
      jest.mocked(sdkLazy.RpcClient).mockImplementationOnce(() => rpcNullifierFail);
      expect(await inspectClaimPacketAvailability(expiryPayload)).toEqual({
        state: 'unavailable',
        remainingSlots: 0,
        totalSlots: 2
      });

      jest.mocked(sdkLazy.RpcClient).mockImplementationOnce(() => rpcNullifierFail);
      await expect(queueClaimRedPacketTransaction({ accountId: '0xclaimer', payload: expiryPayload })).rejects.toThrow(
        ClaimPacketStatusUnavailableError
      );

      const reclaimPacket = {
        ...CREATED_WIRE_RESULT.packetRecord,
        packId: 'pack-reclaim-rpc-err',
        slots: CREATED_WIRE_RESULT.packetRecord.slots.map(s => ({ ...s }))
      };
      await Repo.claimPackets.put(reclaimPacket);
      jest.mocked(sdkLazy.RpcClient).mockImplementationOnce(() => rpcNullifierFail);
      const offlineReclaim = await queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet: reclaimPacket,
        currentBlockHeight: 250
      });
      expect(offlineReclaim.noteIds).toEqual(['0xnote0', '0xnote1']);
    } finally {
      if (prevCheckMock) {
        jest.mocked(checkPacketSlotStatuses).mockImplementation(prevCheckMock);
      }
    }
  });

  it('does not persist unverified link preview metadata when caller omits display metadata', async () => {
    await Repo.claimPackets.clear();
    mockIntercomRequest.mockResolvedValue({
      type: WalletMessageType.StageEphemeralClaimSecretResponse,
      ok: true
    } as never);
    const previewClaim = await queueClaimRedPacketTransaction({
      accountId: '0xclaimer',
      payload: {
        version: 1,
        mode: 'individual',
        network: 'testnet',
        equalSplit: true,
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: 100,
        reclaimHeight: 300,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [100n],
        keyBytes: new Uint8Array(16).fill(19),
        previewSymbol: 'USDCx https://phish.xyz',
        previewDecimals: 6
      }
    });
    const stored = await Repo.claimPackets.get(previewClaim.packId);
    expect(stored?.displaySymbol).toBeUndefined();
    expect(stored?.displayDecimals).toBeUndefined();
  });
});
