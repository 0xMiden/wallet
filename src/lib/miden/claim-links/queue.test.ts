import { ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { SpendingLimitAuthorizationRequiredError } from 'lib/miden/spending-limits/types';
import { resolveSpendsUsd } from 'lib/miden/spending-limits/valuation';
import { WalletMessageType } from 'lib/shared/types';
import { getIntercom } from 'lib/store';

import { clearEphemeralClaimSecrets } from './ephemeral-secrets';
import {
  ClaimPacketAlreadyClaimedError,
  ClaimPacketPayloadError,
  ClaimPacketSpentError,
  ClaimPacketStatusUnavailableError
} from './errors';
import {
  getClaimPacketSyncHeight,
  inspectClaimPacketAvailability,
  queueClaimRedPacketTransaction,
  queueCreateRedPacketTransaction,
  queueReclaimRedPacketTransaction
} from './queue';
import { checkPacketSlotStatuses, reconstructPacketSlotFromPayload } from './transport';
import type { IClaimPacketRecord, ParsedClaimLinkPayload } from './types';

jest.mock('lib/miden/spending-limits/valuation', () => ({ resolveSpendsUsd: jest.fn() }));

const CREATED_WIRE_RESULT = {
  requestBytesB64: 'AQID',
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

const defaultIntercomRequest = async (req: { type?: string }) => {
  if (req?.type === 'BUILD_CLAIM_PACKET_CREATE_REQUEST') {
    return { type: 'BUILD_CLAIM_PACKET_CREATE_RESPONSE', result: CREATED_WIRE_RESULT };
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
  reconstructPacketSlotFromPayload: jest.fn(async (_payload: unknown, i: number) => ({
    slotIndex: i,
    noteId: `0xnote${i}`,
    nullifierHex: `0xnull${i}`,
    serialHex: '0x'.padEnd(66, String(i + 1)),
    digestHex: '0x'.padEnd(66, String(i + 2)),
    tag: i + 1,
    amount: 100n,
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
    mockIntercomRequest.mockResolvedValueOnce({
      type: WalletMessageType.BuildClaimPacketCreateResponse,
      result: built
    });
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
    expect(mockIntercomRequest).toHaveBeenCalledWith({
      type: WalletMessageType.DeleteEphemeralClaimSecretRequest,
      txId: firstStagedTxId
    });
    expect(mockIntercomRequest).not.toHaveBeenCalledWith({
      type: WalletMessageType.DeleteEphemeralClaimSecretRequest,
      txId: winner.txId
    });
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
      expect.objectContaining({ type: WalletMessageType.BuildClaimPacketCreateRequest })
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
      noteId: claimedNoteId,
      noteIds: [claimedNoteId],
      inputNoteIds: [claimedNoteId],
      restoredFromBackup: true
    });

    const availability = await inspectClaimPacketAvailability(claimPayload());

    expect(availability).toEqual({ state: 'already-claimed', remainingSlots: 0, totalSlots: 2 });
    expect(mockIntercomRequest).not.toHaveBeenCalled();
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
      })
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
    const retriedClaim = await queueClaimRedPacketTransaction({ accountId: '0xclaimer', payload });
    expect(retriedClaim.slotIndex).toBe(1);
    const packAfterRetry = await Repo.claimPackets.get(claim.packId);
    expect(packAfterRetry?.claimedSlotIndex).toBe(1);
    expect(packAfterRetry?.slots.map(s => s.index)).toEqual([0, 1]);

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

    // Invalid endpoint falls back gracefully when inspecting packet availability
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
      state: 'available',
      remainingSlots: 2,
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
    expect(noExpiryCreated.txId).toBeTruthy();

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
    expect(lastCreateCall?.type).toBe(WalletMessageType.BuildClaimPacketCreateRequest);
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
      expect.objectContaining({ type: WalletMessageType.DeleteEphemeralClaimSecretRequest })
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

      const { useWalletStore } = jest.requireMock('lib/store') as { useWalletStore: { getState: jest.Mock } };
      useWalletStore.getState.mockImplementationOnce(() => {
        throw new Error('store unavailable');
      });
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      await queueReclaimRedPacketTransaction({
        accountId: SENDER,
        packet: {
          ...dustPacket,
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

    mockIntercomRequest.mockRejectedValueOnce(new Error('ipc offline'));
    expect(await getClaimPacketSyncHeight()).toBe(0);

    mockIntercomRequest.mockResolvedValueOnce({ type: WalletMessageType.UnlockResponse } as never);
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

  it('persists sanitized payload previewSymbol and previewDecimals onto Repo.claimPackets when caller omits display metadata', async () => {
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
    expect(stored?.displaySymbol).toBe('USDCx');
    expect(stored?.displayDecimals).toBe(6);
  });
});
