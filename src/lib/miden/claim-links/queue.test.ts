import * as Repo from 'lib/miden/repo';
import { getIntercom } from 'lib/store';

import { clearEphemeralClaimSecrets, peekEphemeralClaimSecret } from './ephemeral-secrets';
import {
  ClaimPacketAlreadyClaimedError,
  ClaimPacketDelegationForbiddenError,
  ClaimPacketPayloadError,
  ClaimPacketSpentError
} from './errors';
import {
  queueClaimRedPacketTransaction,
  queueCreateRedPacketTransaction,
  queueReclaimRedPacketTransaction
} from './queue';
import { checkPacketSlotStatuses } from './transport';

const mockIntercomRequest = jest.fn(async () => ({ type: 'SAVE_CLAIM_PACKET_SECRET_RESPONSE' }));
const mockRequestSWTransactionProcessing = jest.fn();

jest.mock('lib/store', () => ({
  getIntercom: () => ({
    request: mockIntercomRequest
  })
}));

jest.mock('lib/miden/activity', () => ({
  requestSWTransactionProcessing: () => mockRequestSWTransactionProcessing()
}));

jest.mock('lib/miden/sdk/miden-client', () => ({
  getMidenClient: jest.fn(async () => ({
    network: 'mock',
    client: {
      getSyncHeight: jest.fn(async () => 100)
    }
  }))
}));

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  Endpoint: jest.fn((url: string) => ({ url })),
  RpcClient: jest.fn(() => ({}))
}));

const mockGetRpcEndpoint = jest.fn(() => 'https://rpc.testnet.miden.io');
jest.mock('lib/miden-chain/constants', () => ({
  getRpcEndpoint: () => mockGetRpcEndpoint()
}));

const SENDER = '0x112233445566778899001122334455';
const FAUCET = '0x998877665544332211009988776655';

jest.mock('./lifecycle', () => {
  const actual = jest.requireActual('./lifecycle');
  return {
    ...actual,
    buildCreateRedPacketRequest: jest.fn(async () => ({
      requestBytes: Uint8Array.of(1, 2, 3),
      approvedOutputNoteIds: ['0xnote0', '0xnote1'],
      packetRecord: {
        packId: 'pack-q-1',
        role: 'sent',
        mode: 'group',
        network: 'testnet',
        senderAccountId: SENDER,
        faucetId: FAUCET,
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
      },
      secretBundle: {
        packId: 'pack-q-1',
        mode: 'group',
        network: 'testnet',
        createdAtBlock: 100,
        reclaimHeight: 200,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: ['100', '100'],
        slotKeysHex: ['aa'.repeat(16)],
        createdAt: 1
      },
      shareUrls: ['https://bread.miden.xyz/claim#v=1&p=test']
    })),
    buildClaimPacketSlotRequest: jest.fn(async ({ ephemeralTokenId }: { ephemeralTokenId: string }) => {
      const { setEphemeralClaimSecret } = jest.requireActual('./ephemeral-secrets');
      setEphemeralClaimSecret(ephemeralTokenId, new Uint8Array(32).fill(7));
      return {
        slotIndex: 0,
        noteId: '0xnote0',
        nullifierHex: '0xnull0',
        serialHex: '0x'.padEnd(66, '1'),
        digestHex: '0x'.padEnd(66, '2'),
        tag: 1,
        amount: 100n,
        requestBytes: Uint8Array.of(9, 9),
        secretWordBytes32: new Uint8Array(32).fill(7)
      };
    })
  };
});

jest.mock('./transport', () => ({
  reconstructPacketSlotFromPayload: jest.fn(async (_payload: unknown, i: number) => ({
    slotIndex: i,
    noteId: `0xnote${i}`,
    nullifierHex: `0xnull${i}`
  })),
  checkPacketSlotStatuses: jest.fn(async () => new Map())
}));

describe('claim-links queue orchestration', () => {
  beforeEach(async () => {
    await Repo.db.open();
    await Repo.transactions.clear();
    await Repo.claimPackets.clear();
    clearEphemeralClaimSecrets();
    jest.clearAllMocks();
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
    expect(mockRequestSWTransactionProcessing).toHaveBeenCalledTimes(1);
    expect(res.shareUrls).toEqual(['https://bread.miden.xyz/claim#v=1&p=test']);

    const storedRow = await Repo.transactions.get(res.txId);
    expect(storedRow?.approvedOutputNoteIds).toEqual(['0xnote0', '0xnote1']);
    expect(JSON.stringify(storedRow, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain(
      'aa'.repeat(16)
    );
  });

  it('queues secret claim with zero secret/requestBytes in Dexie, enforces local prove and 1-claim guard', async () => {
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

    await expect(
      queueClaimRedPacketTransaction({
        accountId: '0xclaimer',
        payload,
        delegateTransaction: true
      })
    ).rejects.toThrow(ClaimPacketDelegationForbiddenError);

    const claim = await queueClaimRedPacketTransaction({
      accountId: '0xclaimer',
      payload
    });

    const row = await Repo.transactions.get(claim.txId);
    expect(row?.delegateTransaction).toBe(false);
    expect((row as { requestBytes?: Uint8Array }).requestBytes).toBeUndefined();
    expect(peekEphemeralClaimSecret(claim.txId)).toEqual(new Uint8Array(32).fill(7));

    // Mark claimed and verify 1-claim-per-wallet guard
    const storedPack = await Repo.claimPackets.get(claim.packId);
    await Repo.claimPackets.put({
      ...storedPack!,
      slots: storedPack!.slots.map(s => ({ ...s, status: 'claimed' as const }))
    });
    await expect(queueClaimRedPacketTransaction({ accountId: '0xclaimer', payload })).rejects.toThrow(
      ClaimPacketAlreadyClaimedError
    );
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

    // When RPC reports all slots spent, claiming throws ClaimPacketSpentError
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
    const { getMidenClient } = jest.requireMock('lib/miden/sdk/miden-client') as {
      getMidenClient: jest.Mock;
    };
    getMidenClient.mockResolvedValueOnce({
      network: 'testnet',
      client: { getSyncHeight: jest.fn(async () => 100) }
    });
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
  });
});
