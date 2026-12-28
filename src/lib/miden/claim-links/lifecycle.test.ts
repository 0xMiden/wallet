import { MidenClient, RpcClient, Word } from '@miden-sdk/miden-sdk/lazy';

import { WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';

import { deriveSlotMaterial, limbsToBytes32 } from './crypto';
import { ClaimPacketPayloadError } from './errors';
import {
  buildConsumeClaimRequestFromLink,
  buildCreateRedPacketRequest,
  buildShareUrlsForSecretBundle,
  selectCandidateSlotOrder,
  toClaimPacketBackupHeader
} from './lifecycle';
import { encodeClaimLinkUrl, parseClaimLinkUrl } from './payload';
import * as transportModule from './transport';
import {
  checkPacketSlotStatuses,
  createClaimHistorySpentLookup,
  importReconstructedPacketNote,
  listClaimablePacketSlotIndices
} from './transport';

const mockRpcFree = jest.fn();
const mockRpcClientCtor = jest.fn((..._args: unknown[]) => ({ free: mockRpcFree }));
const mockRetainIncomingNotes = jest.fn(async (..._args: unknown[]) => undefined);

jest.mock('lib/miden/sdk/storage-recovery-bridge', () => ({
  retainIncomingNotes: (...args: unknown[]) => mockRetainIncomingNotes(...args)
}));

const SENDER = '0x112233445566778899001122334455';
const FAUCET = '0x998877665544332211009988776655';
const DUST_FAUCET = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

interface MockBuilderChain {
  withOwnOutputNotes: jest.Mock<MockBuilderChain>;
  withInputNotes: jest.Mock<MockBuilderChain>;
  withExpirationDelta: jest.Mock<MockBuilderChain>;
  ignoreInvalidInputNotes: jest.Mock<MockBuilderChain>;
  build: jest.Mock<{ serialize: () => Uint8Array }>;
}

const mockBuilderChain: MockBuilderChain = {
  withOwnOutputNotes: jest.fn(() => mockBuilderChain),
  withInputNotes: jest.fn(() => mockBuilderChain),
  withExpirationDelta: jest.fn(() => mockBuilderChain),
  ignoreInvalidInputNotes: jest.fn(() => mockBuilderChain),
  build: jest.fn(() => ({ serialize: () => Uint8Array.of(9, 8, 7, 6) }))
};

const mockFeeAwareRequestBuilder = jest.fn(async (..._args: unknown[]) => mockBuilderChain);

jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  class FakeFelt {
    constructor(readonly value: bigint) {}
  }
  class FakeFeltArray {
    constructor(readonly items: FakeFelt[]) {}
  }
  class FakeWord {
    readonly limbs: BigUint64Array;
    constructor(limbs: BigUint64Array) {
      this.limbs = limbs;
    }
    static fromHex(hex: string): FakeWord {
      const clean = (hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex).padEnd(64, '0');
      const arr = new BigUint64Array(4);
      for (let i = 0; i < 4; i++) {
        let limb = 0n;
        for (let b = 0; b < 8; b++) {
          limb |= BigInt(`0x${clean.slice(i * 16 + b * 2, i * 16 + b * 2 + 2)}`) << BigInt(b * 8);
        }
        arr[i] = limb;
      }
      return new FakeWord(arr);
    }
    toFelts(): FakeFelt[] {
      return Array.from(this.limbs).map(v => new FakeFelt(v));
    }
    toU64s(): BigUint64Array {
      return this.limbs;
    }
    toHex(): string {
      let out = '0x';
      for (let i = 0; i < 4; i++) {
        const limb = this.limbs[i] ?? 0n;
        for (let b = 0; b < 8; b++) {
          out += Number((limb >> BigInt(b * 8)) & 0xffn)
            .toString(16)
            .padStart(2, '0');
        }
      }
      return out;
    }
  }
  class FakeFungibleAsset {
    constructor(
      readonly faucetId: { toString(): string },
      readonly amount: bigint
    ) {}
  }
  class FakeNoteAssets {
    constructor(readonly assets: FakeFungibleAsset[]) {}
  }
  class FakeNoteTag {
    constructor(readonly value: number) {}
  }
  class FakeNoteMetadata {
    constructor(
      readonly sender: unknown,
      readonly noteType: unknown,
      readonly tag: FakeNoteTag
    ) {}
  }
  class FakeNoteStorage {
    constructor(readonly felts: FakeFeltArray) {}
  }
  class FakeNoteRecipient {
    constructor(
      readonly serial: FakeWord,
      readonly script: unknown,
      readonly storage: FakeNoteStorage
    ) {}
    serialNum(): FakeWord {
      return this.serial;
    }
  }
  class FakeNoteDetails {
    constructor(
      readonly assets: FakeNoteAssets,
      readonly recipient: FakeNoteRecipient
    ) {}
  }
  class FakeNote {
    constructor(
      readonly assetsVal: FakeNoteAssets,
      readonly metaVal: FakeNoteMetadata,
      readonly recVal: FakeNoteRecipient
    ) {}
    assets(): FakeNoteAssets {
      return this.assetsVal;
    }
    recipient(): FakeNoteRecipient {
      return this.recVal;
    }
    id(): { toString(): string } {
      const tagHex = this.metaVal.tag.value.toString(16).padStart(8, '0');
      const ser = this.recVal.serial.limbs[0]!.toString(16).padStart(16, '0');
      return { toString: () => `0x${ser.slice(0, 12)}${tagHex}` };
    }
    nullifier(): FakeWord {
      const s = this.recVal.serial.limbs;
      return new FakeWord(BigUint64Array.from([s[0]! ^ 1n, s[1]!, s[2]!, s[3]!]));
    }
  }
  class FakeNoteArray {
    constructor(readonly notes: FakeNote[]) {}
  }
  class FakeNoteAndArgs {
    constructor(
      readonly note: FakeNote,
      readonly args?: FakeWord
    ) {}
  }
  class FakeNoteAndArgsArray {
    constructor(readonly items: FakeNoteAndArgs[]) {}
  }
  class FakeTransactionRequestBuilder {
    withInputNotes(): this {
      return this;
    }
    withOwnOutputNotes(): this {
      return this;
    }
    withExpirationDelta(): this {
      return this;
    }
    ignoreInvalidInputNotes(): this {
      return this;
    }
    build() {
      return { serialize: () => Uint8Array.of(1, 2, 3, 4) };
    }
  }

  return {
    Felt: FakeFelt,
    FeltArray: FakeFeltArray,
    Word: FakeWord,
    FungibleAsset: FakeFungibleAsset,
    NoteAssets: FakeNoteAssets,
    NoteTag: FakeNoteTag,
    NoteMetadata: FakeNoteMetadata,
    NoteStorage: FakeNoteStorage,
    NoteRecipient: FakeNoteRecipient,
    NoteDetails: FakeNoteDetails,
    Note: FakeNote,
    NoteArray: FakeNoteArray,
    NoteAndArgs: FakeNoteAndArgs,
    NoteAndArgsArray: FakeNoteAndArgsArray,
    NoteType: { Private: 'Private', Public: 'Public' },
    NoteId: { fromHex: (hex: string) => ({ toString: () => hex }) },
    NoteFile: {
      fromExpectedNote: jest.fn((details, tag, afterBlock) => ({
        kind: 'expected',
        details,
        tag,
        afterBlock,
        noteType: () => 'NoteDetails',
        serialize: () => Uint8Array.of(1, 2, 3),
        free: jest.fn()
      })),
      fromInputNote: jest.fn(inputNote => ({
        kind: 'input',
        inputNote,
        noteType: () => 'NoteWithProof',
        serialize: () => Uint8Array.of(4, 5, 6),
        free: jest.fn()
      }))
    },
    InputNote: {
      authenticated: jest.fn((note, proof) => ({ note, proof }))
    },
    Poseidon2: {
      hashElements: jest.fn(
        (arr: FakeFeltArray) => new FakeWord(BigUint64Array.from(arr.items.slice(0, 4).map(f => f.value ^ 0x5555n)))
      )
    },
    RpcClient: jest.fn((...args: unknown[]) => mockRpcClientCtor(...args)),
    TransactionRequestBuilder: FakeTransactionRequestBuilder
  };
});

jest.mock('./script', () => ({
  loadClaimPacketScript: jest.fn(async () => ({ root: () => ({ toHex: () => '0xscript' }) }))
}));

jest.mock('lib/miden-chain/constants', () => ({
  ensureSdkWasmReady: jest.fn(async () => undefined),
  getRpcEndpoint: jest.fn(() => 'https://rpc.testnet.miden.io')
}));

jest.mock('lib/miden/sdk/helpers', () => ({
  accountRefToSdk: jest.fn((ref: string) => ({ toString: () => ref.toLowerCase() })),
  walletAccountIdToSdk: jest.fn((ref: string) => ({ toString: () => ref.toLowerCase() })),
  resolveHeldFungibleAsset: jest.fn((_acc: unknown, faucet: string, amount: bigint) => ({
    faucetId: { toString: () => faucet },
    amount
  })),
  randomFeeSalt: jest.fn(() => ({ fakeSalt: true })),
  feeAwareRequestBuilder: (...args: unknown[]) => mockFeeAwareRequestBuilder(...args)
}));

const fakeClient = {
  accounts: { get: jest.fn(async () => ({ id: SENDER })) },
  notes: { import: jest.fn(async () => undefined) }
} as unknown as MidenClient;

describe('claim-links lifecycle & transport', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('creates Individual Links Pack with independent per-slot CSPRNG keys preventing cross-slot derivation', async () => {
    const assertLive = jest.fn();
    const res = await buildCreateRedPacketRequest({
      client: fakeClient,
      senderAccountId: SENDER,
      faucetId: FAUCET,
      totalAmount: 900n,
      slotCount: 3,
      distribution: 'equal',
      mode: 'individual',
      network: 'testnet',
      createdAtBlock: 100,
      reclaimHeight: 200,
      feeDustFaucetId: DUST_FAUCET,
      feeDustPerSlot: 300n,
      memo: 'VIP',
      displaySymbol: 'USDCx',
      displayDecimals: 6,
      assertLive
    });

    expect(assertLive).toHaveBeenCalledWith('before fee-aware create request builder');
    expect(assertLive).toHaveBeenLastCalledWith('after fee-aware create request builder');
    expect(buildShareUrlsForSecretBundle(res.secretBundle)).toEqual(res.shareUrls);
    expect(parseClaimLinkUrl(res.shareUrls[0]!)?.feeDustPerSlot).toBe(300n);
    expect(res.approvedOutputNoteIds).toHaveLength(3);
    expect(res.secretBundle.slotKeysHex).toHaveLength(3);
    expect(new Set(res.secretBundle.slotKeysHex).size).toBe(3);
    expect(res.shareUrls).toHaveLength(3);

    const p0 = parseClaimLinkUrl(res.shareUrls[0]!)!;
    const p1 = parseClaimLinkUrl(res.shareUrls[1]!)!;
    expect(p0.mode).toBe('individual');
    expect(p0.slotCount).toBe(1);
    expect(p0.slotIndex).toBe(0);
    expect(p0.amounts).toEqual([300n]);
    expect(p0.keyBytes).not.toEqual(p1.keyBytes);

    // Crucial cryptographic isolation invariant: Holder of Link 0 cannot derive Slot 1's material!
    const forgedFromLink0Slot1 = await deriveSlotMaterial(p0.keyBytes, 1);
    const actualSlot1 = await deriveSlotMaterial(p1.keyBytes, 0);
    expect(forgedFromLink0Slot1.secretLimbs).not.toEqual(actualSlot1.secretLimbs);
    expect(forgedFromLink0Slot1.serialLimbs).not.toEqual(actualSlot1.serialLimbs);

    expect(JSON.stringify(res.packetRecord)).not.toContain(res.secretBundle.slotKeysHex[0]!);
    const header = toClaimPacketBackupHeader(res.packetRecord);
    expect(JSON.stringify(header).length).toBeLessThan(260);
    expect(JSON.stringify(header)).not.toContain(res.secretBundle.slotKeysHex[0]!);
  });

  it('deduplicates fee dust when sending native MIDEN asset in Group mode', async () => {
    const res = await buildCreateRedPacketRequest({
      client: fakeClient,
      senderAccountId: SENDER,
      faucetId: FAUCET,
      totalAmount: 1_000n,
      slotCount: 4,
      distribution: 'random',
      mode: 'group',
      network: 'mainnet',
      createdAtBlock: 10,
      reclaimHeight: 50,
      feeDustFaucetId: FAUCET,
      feeDustPerSlot: 300n,
      rng: () => 0.5
    });

    expect(res.packetRecord.feeDustFaucetId).toBeUndefined();
    expect(res.packetRecord.feeDustPerSlot).toBeUndefined();
    expect(res.secretBundle.slotKeysHex).toHaveLength(1);
    expect(res.shareUrls).toHaveLength(1);
    expect(buildShareUrlsForSecretBundle(res.secretBundle)).toEqual(res.shareUrls);
    expect(
      (buildShareUrlsForSecretBundle as (...args: unknown[]) => string[])(res.secretBundle, 'https://override.test')[0]
    ).toMatch(/^https:\/\/bread\.miden\.xyz\/claim#v=1&p=/);
  });

  it('handles candidate ordering and builds consume request from link', async () => {
    const created = await buildCreateRedPacketRequest({
      client: fakeClient,
      senderAccountId: SENDER,
      faucetId: FAUCET,
      totalAmount: 600n,
      slotCount: 3,
      distribution: 'equal',
      mode: 'group',
      network: 'testnet',
      createdAtBlock: 10,
      reclaimHeight: 50
    });
    const payload = parseClaimLinkUrl(created.shareUrls[0]!)!;

    const order = selectCandidateSlotOrder(payload, [0, 1, 2], () => 0);
    expect(order).toHaveLength(3);
    expect([...order].sort()).toEqual([0, 1, 2]);

    const slot0 = created.packetRecord.slots[0]!;
    const assertLive = jest.fn();
    mockFeeAwareRequestBuilder.mockClear();
    const inMemBytes = await buildConsumeClaimRequestFromLink({
      client: fakeClient,
      accountId: SENDER,
      slots: [
        {
          packId: created.packetRecord.packId,
          slotIndex: slot0.index,
          noteId: slot0.noteId,
          faucetId: FAUCET,
          amount: slot0.amount,
          senderAccountId: SENDER,
          serialHex: slot0.serialHex,
          digestHex: slot0.digestHex,
          tag: slot0.tag,
          createdAtBlock: 10,
          reclaimHeight: 50
        }
      ],
      secretWordBytes32: new Uint8Array(32).fill(7),
      assertLive
    });
    expect(assertLive).toHaveBeenCalledWith('before constructing claim packet input');
    expect(assertLive).toHaveBeenCalledWith('after reconstructing claim packet input');
    expect(assertLive).toHaveBeenLastCalledWith('after fee-aware consume request builder');
    expect(mockFeeAwareRequestBuilder).toHaveBeenCalledWith(fakeClient, SENDER, { fakeSalt: true });
    expect(mockBuilderChain.withExpirationDelta).toHaveBeenCalledWith(180);
    expect(mockBuilderChain.ignoreInvalidInputNotes).not.toHaveBeenCalled();
    expect(inMemBytes).toEqual(Uint8Array.of(9, 8, 7, 6));
  });

  it('checks slot statuses via RPC nullifiers and imports private notes with proof or hint', async () => {
    const created = await buildCreateRedPacketRequest({
      client: fakeClient,
      senderAccountId: SENDER,
      faucetId: FAUCET,
      totalAmount: 200n,
      slotCount: 2,
      distribution: 'equal',
      mode: 'group',
      network: 'testnet',
      createdAtBlock: 10,
      reclaimHeight: 50
    });
    const slot0 = created.packetRecord.slots[0]!;
    const slot1 = created.packetRecord.slots[1]!;

    // No RPC client fallback
    const offline = await checkPacketSlotStatuses({
      slots: [{ noteId: slot0.noteId, nullifierHex: slot0.nullifier }],
      createdAtBlock: 10
    });
    expect(offline.size).toBe(0);

    const mockRpc = {
      getNullifierCommitHeights: jest.fn(async () => [
        { nullifier: () => ({ toHex: () => slot0.nullifier }), blockNum: () => 25 }
      ]),
      getNotesById: jest.fn(async () => [{ noteId: { toString: () => slot1.noteId }, inclusionProof: { ok: true } }])
    } as unknown as RpcClient;

    const online = await checkPacketSlotStatuses({
      slots: [
        { noteId: slot0.noteId, nullifierHex: slot0.nullifier },
        { noteId: slot1.noteId, nullifierHex: slot1.nullifier }
      ],
      createdAtBlock: 10,
      rpcClient: mockRpc
    });
    expect(online.get(slot0.noteId.toLowerCase())?.isSpent).toBe(true);
    expect(online.get(slot0.noteId.toLowerCase())?.spentAtBlock).toBe(25);
    expect(online.get(slot1.noteId.toLowerCase())?.isCommitted).toBe(true);
    expect(online.get(slot1.noteId.toLowerCase())?.isSpent).toBe(false);

    const payload = parseClaimLinkUrl(created.shareUrls[0]!)!;
    const { reconstructPacketSlotFromPayload } = await import('./transport');
    const rec = await reconstructPacketSlotFromPayload(payload, 0);
    expect(rec.serialHex).toBe(created.packetRecord.slots[0]!.serialHex);
    expect((transportModule as Record<string, unknown>).limbsToHex32).toBeUndefined();
    expect((transportModule as Record<string, unknown>).hex32ToWord).toBeUndefined();

    mockRetainIncomingNotes.mockClear();
    await importReconstructedPacketNote({
      client: fakeClient,
      reconstructed: rec,
      createdAtBlock: 10,
      rpcClient: mockRpc,
      opId: 'op-claim-1'
    });
    expect(mockRetainIncomingNotes).toHaveBeenCalledWith(
      { notes: [Uint8Array.of(4, 5, 6)] },
      expect.any(String),
      'op-claim-1'
    );
    await importReconstructedPacketNote({ client: fakeClient, reconstructed: rec, createdAtBlock: 10 });
    expect((fakeClient.notes.import as jest.Mock).mock.calls).toHaveLength(2);

    // Additional branch coverage for transport & lifecycle edge paths
    expect(await checkPacketSlotStatuses({ slots: [], createdAtBlock: 10 })).toEqual(new Map());

    const plainRpc = {
      getNullifierCommitHeights: jest.fn(async () => [
        { nullifier: { toHex: () => slot0.nullifier }, block_num: 33 },
        { nullifier: undefined, blockNum: 12 }
      ]),
      getNotesById: jest.fn(async () => [{ noteId: { toString: () => slot1.noteId } }])
    } as unknown as RpcClient;
    const plainStatuses = await checkPacketSlotStatuses({
      slots: [
        { noteId: slot0.noteId, nullifierHex: slot0.nullifier },
        { noteId: slot1.noteId, nullifierHex: slot1.nullifier }
      ],
      createdAtBlock: 0,
      rpcClient: plainRpc
    });
    expect(plainStatuses.get(slot0.noteId.toLowerCase())?.spentAtBlock).toBe(33);
    expect(plainStatuses.get(slot1.noteId.toLowerCase())?.isSpent).toBe(false);

    const failingRpc = {
      getNullifierCommitHeights: jest.fn(async () => {
        throw new Error('rpc down');
      }),
      getNotesById: jest.fn(async () => {
        throw new Error('rpc down');
      })
    } as unknown as RpcClient;
    const errStatuses = await checkPacketSlotStatuses({
      slots: [{ noteId: slot0.noteId, nullifierHex: slot0.nullifier }],
      createdAtBlock: 5,
      rpcClient: failingRpc
    });
    expect(errStatuses.size).toBe(0);

    const rejectNullifierRpc = {
      getNullifierCommitHeights: jest.fn(async () => {
        throw new Error('nullifier query failed');
      }),
      getNotesById: jest.fn(async () => [])
    } as unknown as RpcClient;
    const rejectedStatuses = await checkPacketSlotStatuses({
      slots: [{ noteId: slot0.noteId, nullifierHex: slot0.nullifier }],
      createdAtBlock: 5,
      rpcClient: rejectNullifierRpc
    });
    expect(rejectedStatuses.size).toBe(0);
    expect(rejectNullifierRpc.getNotesById).not.toHaveBeenCalled();
    await importReconstructedPacketNote({
      client: fakeClient,
      reconstructed: rec,
      createdAtBlock: 10,
      rpcClient: failingRpc
    });

    // Canonical Word.fromHex round-trip for little-endian SDK Word hex
    const word0 = new Word(BigUint64Array.from([1n, 2n, 3n, 4n]));
    expect(word0.toHex()).toBe('0x0100000000000000020000000000000003000000000000000400000000000000');
    expect(Word.fromHex(word0.toHex()).toU64s()).toEqual(word0.toU64s());

    const secretLimbs = [0x1122334455667788n, 2n, 3n, 4n] as const;
    await buildConsumeClaimRequestFromLink({
      client: fakeClient,
      accountId: SENDER,
      slots: [
        {
          packId: created.packetRecord.packId,
          slotIndex: 0,
          noteId: slot0.noteId,
          serialHex: slot0.serialHex,
          digestHex: slot0.digestHex,
          tag: slot0.tag,
          createdAtBlock: 1,
          reclaimHeight: 50,
          senderAccountId: SENDER,
          faucetId: FAUCET,
          amount: slot0.amount,
          isReclaim: false
        }
      ],
      secretWordBytes32: limbsToBytes32(secretLimbs)
    });
    const lastInputArgs = mockBuilderChain.withInputNotes.mock.calls.at(-1)?.[0] as {
      items: Array<{
        note: { recipient(): { serialNum(): { toU64s(): BigUint64Array } } };
        args?: { toU64s(): BigUint64Array };
      }>;
    };
    expect(lastInputArgs.items[0]!.note.recipient().serialNum().toU64s()).toEqual(
      rec.note.recipient().serialNum().toU64s()
    );
    expect(lastInputArgs.items[0]!.args?.toU64s()).toEqual(BigUint64Array.from([...secretLimbs]));

    // reconstructPacketSlotFromPayload missing slot & same-faucet dust dedup
    await expect(reconstructPacketSlotFromPayload(payload, 5)).rejects.toThrow('Missing amount for slot 5');
    const sameDustRec = await reconstructPacketSlotFromPayload(
      { ...payload, feeDustFaucetIdHex: payload.faucetIdHex, feeDustPerSlot: 50n },
      0
    );
    expect(sameDustRec.noteId).toBeTruthy();

    // Invalid validation branches in lifecycle
    await expect(
      buildCreateRedPacketRequest({
        client: fakeClient,
        senderAccountId: SENDER,
        faucetId: FAUCET,
        totalAmount: 100n,
        slotCount: 0,
        distribution: 'equal',
        mode: 'group',
        network: 'testnet',
        createdAtBlock: 1,
        reclaimHeight: 10
      })
    ).rejects.toThrow(ClaimPacketPayloadError);
    await expect(
      buildCreateRedPacketRequest({
        client: fakeClient,
        senderAccountId: SENDER,
        faucetId: FAUCET,
        totalAmount: 100n,
        slotCount: 1,
        distribution: 'equal',
        mode: 'group',
        network: 'testnet',
        createdAtBlock: 1,
        reclaimHeight: -1
      })
    ).rejects.toThrow(ClaimPacketPayloadError);
    expect(() =>
      buildShareUrlsForSecretBundle({ ...created.secretBundle, mode: 'individual', slotKeysHex: [] })
    ).toThrow(ClaimPacketPayloadError);
    expect(() => buildShareUrlsForSecretBundle({ ...created.secretBundle, slotKeysHex: [] })).toThrow(
      ClaimPacketPayloadError
    );
    await expect(buildConsumeClaimRequestFromLink({ slots: [] })).rejects.toThrow(ClaimPacketPayloadError);
    await expect(
      buildConsumeClaimRequestFromLink({
        slots: [
          {
            packId: created.packetRecord.packId,
            slotIndex: 0,
            noteId: slot0.noteId,
            serialHex: slot0.serialHex,
            digestHex: slot0.digestHex,
            tag: slot0.tag,
            createdAtBlock: 1,
            reclaimHeight: 50,
            senderAccountId: SENDER,
            faucetId: FAUCET,
            amount: '100',
            isReclaim: false
          }
        ]
      })
    ).rejects.toThrow(ClaimPacketPayloadError);

    // Non-hex bech32 refs, null senderAccount, feeAware builders, feeDust bundle/reclaim, isReclaim consume, and backup header
    (fakeClient.accounts.get as jest.Mock).mockResolvedValueOnce(null);
    const bechCreated = await buildCreateRedPacketRequest({
      client: fakeClient,
      senderAccountId: SENDER.slice(2), // exercises !startsWith('0x') -> walletAccountIdToSdk
      faucetId: FAUCET.slice(2),
      feeDustFaucetId: DUST_FAUCET.slice(2),
      feeDustPerSlot: 25n,
      totalAmount: 100n,
      slotCount: 1,
      distribution: 'equal',
      mode: 'individual',
      network: 'testnet',
      createdAtBlock: 10,
      reclaimHeight: 50,
      memo: 'Gift Note Memo'
    });
    expect(bechCreated.shareUrls).toHaveLength(1);
    const dustGroupUrls = buildShareUrlsForSecretBundle({
      ...created.secretBundle,
      feeDustFaucetIdHex: DUST_FAUCET,
      feeDustPerSlot: '50'
    });
    expect(dustGroupUrls).toHaveLength(1);
    const dustIndivUrls = buildShareUrlsForSecretBundle({
      ...bechCreated.secretBundle,
      feeDustFaucetIdHex: DUST_FAUCET,
      feeDustPerSlot: '25'
    });
    expect(dustIndivUrls).toHaveLength(1);

    const backupHeader = toClaimPacketBackupHeader({
      ...bechCreated.packetRecord,
      feeDustFaucetId: DUST_FAUCET,
      feeDustPerSlot: '25',
      memo: 'Memo '.repeat(12)
    });
    expect(backupHeader.feeDustFaucetId).toBe(DUST_FAUCET);
    expect(backupHeader.memo).toHaveLength(40);

    const individualPayload = parseClaimLinkUrl(dustIndivUrls[0]!)!;
    expect(selectCandidateSlotOrder(individualPayload, [0])).toEqual([0]);
    expect(selectCandidateSlotOrder(individualPayload, [])).toEqual([]);

    const reclaimConsumeBytes = await buildConsumeClaimRequestFromLink({
      client: fakeClient,
      accountId: SENDER,
      slots: [
        {
          packId: bechCreated.packetRecord.packId,
          slotIndex: 0,
          noteId: bechCreated.packetRecord.slots[0]!.noteId,
          serialHex: bechCreated.packetRecord.slots[0]!.serialHex,
          digestHex: bechCreated.packetRecord.slots[0]!.digestHex,
          tag: bechCreated.packetRecord.slots[0]!.tag,
          createdAtBlock: 10,
          reclaimHeight: 50,
          senderAccountId: SENDER,
          faucetId: FAUCET,
          feeDustFaucetId: DUST_FAUCET,
          feeDustAmount: '25',
          amount: '100',
          isReclaim: true
        }
      ]
    });
    expect(reclaimConsumeBytes.length).toBeGreaterThan(0);

    // Minimal backup header, omitted optional feeDust/memo/symbol paths, and out-of-range/spent candidate slots
    const minimalHeader = toClaimPacketBackupHeader({
      ...created.packetRecord,
      feeDustFaucetId: undefined,
      feeDustPerSlot: undefined,
      memo: undefined,
      displaySymbol: undefined
    });
    expect(minimalHeader.memo).toBeUndefined();

    expect(() =>
      buildShareUrlsForSecretBundle({
        ...created.secretBundle,
        amounts: [],
        slotKeysHex: []
      })
    ).toThrow(ClaimPacketPayloadError);

    const noMetaUrls = buildShareUrlsForSecretBundle({
      ...created.secretBundle,
      memo: undefined,
      displaySymbol: undefined,
      displayDecimals: undefined,
      feeDustFaucetIdHex: undefined,
      feeDustPerSlot: undefined
    });
    expect(noMetaUrls).toHaveLength(1);

    // Reclaim link path uses ignoreInvalidInputNotes() and expiration delta 180
    mockBuilderChain.withExpirationDelta.mockClear();
    mockBuilderChain.ignoreInvalidInputNotes.mockClear();
    const linkReclaimBytes = await buildConsumeClaimRequestFromLink({
      client: fakeClient,
      accountId: SENDER,
      slots: [
        {
          packId: bechCreated.packetRecord.packId,
          slotIndex: 0,
          noteId: slot0.noteId,
          faucetId: bechCreated.packetRecord.faucetId,
          amount: slot0.amount,
          feeDustFaucetId: bechCreated.packetRecord.feeDustFaucetId,
          feeDustAmount: slot0.feeDustAmount,
          senderAccountId: SENDER,
          serialHex: slot0.serialHex,
          digestHex: slot0.digestHex,
          tag: slot0.tag,
          createdAtBlock: bechCreated.packetRecord.createdAtBlock,
          reclaimHeight: bechCreated.packetRecord.reclaimHeight,
          isReclaim: true
        }
      ]
    });
    expect(mockBuilderChain.withExpirationDelta).toHaveBeenCalledWith(180);
    expect(mockBuilderChain.ignoreInvalidInputNotes).toHaveBeenCalledTimes(1);
    expect(linkReclaimBytes.length).toBeGreaterThan(0);
  });

  it('lists only committed unspent gifts for sharing and waits for in-flight RPC reads to settle', async () => {
    const previousMockMode = process.env.MIDEN_USE_MOCK_CLIENT;
    delete process.env.MIDEN_USE_MOCK_CLIENT;
    const currentNetwork = getEffectiveNetworkName();
    const network = currentNetwork === 'localnet' ? 'local' : currentNetwork;
    const { packetRecord } = await buildCreateRedPacketRequest({
      client: fakeClient,
      senderAccountId: SENDER,
      faucetId: FAUCET,
      totalAmount: 200n,
      slotCount: 2,
      distribution: 'equal',
      mode: 'individual',
      network,
      createdAtBlock: 10,
      reclaimHeight: 50
    });
    const [spent, claimable] = packetRecord.slots;
    if (!spent || !claimable) throw new Error('The fixture must have two gifts');

    const spentUpdates = [{ nullifier: () => ({ toHex: () => spent.nullifier }), blockNum: () => 40 }];
    let finishRead = (_updates: typeof spentUpdates) => {};
    const pendingRead = new Promise<typeof spentUpdates>(resolve => {
      finishRead = resolve;
    });
    const rpc = {
      free: jest.fn(),
      getNullifierCommitHeights: jest.fn(() => pendingRead),
      getNotesById: jest.fn(async () => [{ noteId: { toString: () => claimable.noteId } }])
    };
    mockRpcClientCtor.mockReturnValueOnce(rpc);

    try {
      await expect(listClaimablePacketSlotIndices({ ...packetRecord, slots: [] })).resolves.toEqual([]);
      const otherNetwork = network === 'mainnet' ? 'testnet' : 'mainnet';
      await expect(listClaimablePacketSlotIndices({ ...packetRecord, network: otherNetwork })).resolves.toBeUndefined();

      const first = listClaimablePacketSlotIndices(packetRecord);
      await expect(listClaimablePacketSlotIndices(packetRecord)).resolves.toBeUndefined();
      finishRead(spentUpdates);
      await expect(first).resolves.toEqual([claimable.index]);
      expect(rpc.free).toHaveBeenCalledTimes(1);

      const unavailableRpc = {
        ...rpc,
        getNullifierCommitHeights: jest.fn(async () => {
          throw new Error('Nullifier status unavailable');
        })
      };
      mockRpcClientCtor.mockReturnValueOnce(unavailableRpc);
      await expect(listClaimablePacketSlotIndices(packetRecord)).resolves.toBeUndefined();

      process.env.MIDEN_USE_MOCK_CLIENT = 'true';
      await expect(listClaimablePacketSlotIndices(packetRecord)).resolves.toEqual([spent.index, claimable.index]);
    } finally {
      finishRead(spentUpdates);
      mockRpcClientCtor.mockReset().mockReturnValue({ free: mockRpcFree });
      if (previousMockMode === undefined) delete process.env.MIDEN_USE_MOCK_CLIENT;
      else process.env.MIDEN_USE_MOCK_CLIENT = previousMockMode;
    }
  });

  it('retries a history nullifier read with fresh SDK handles', async () => {
    const priorMockMode = process.env.MIDEN_USE_MOCK_CLIENT;
    delete process.env.MIDEN_USE_MOCK_CLIENT;
    const consumed = new WeakSet<object>();
    let attempts = 0;
    const rpc = {
      free: jest.fn(),
      getNullifierCommitHeights: jest.fn(async (words: readonly object[]) => {
        for (const word of words) {
          if (consumed.has(word)) throw new Error('SDK handle was already consumed');
          consumed.add(word);
        }
        attempts += 1;
        if (attempts === 1) throw new Error('RPC unavailable');
        return [{ nullifier: () => ({ toHex: () => '0x02' }), blockNum: () => 25 }];
      }),
      getNotesById: jest.fn(async () => [])
    };
    mockRpcClientCtor.mockReturnValueOnce(rpc).mockReturnValueOnce(rpc);

    try {
      const name = getEffectiveNetworkName();
      const lookup = createClaimHistorySpentLookup(name === 'localnet' ? 'local' : name);
      const heights = await lookup?.(['0x02'], 10);

      expect(heights?.get('0x02')).toBe(25);
      expect(attempts).toBe(2);
      const calls = rpc.getNullifierCommitHeights.mock.calls;
      expect(calls[1]?.[0][0]).not.toBe(calls[0]?.[0][0]);
      expect(rpc.getNotesById).not.toHaveBeenCalled();
    } finally {
      mockRpcClientCtor.mockReset().mockReturnValue({ free: mockRpcFree });
      if (priorMockMode === undefined) delete process.env.MIDEN_USE_MOCK_CLIENT;
      else process.env.MIDEN_USE_MOCK_CLIENT = priorMockMode;
    }
  });

  it('caps unsettled history reads per endpoint across batches and refreshes until each read settles', async () => {
    const priorMockMode = process.env.MIDEN_USE_MOCK_CLIENT;
    delete process.env.MIDEN_USE_MOCK_CLIENT;
    jest.useFakeTimers();
    const newAttempt = () => {
      let finish = () => {};
      const pending = new Promise<[]>(resolve => {
        finish = () => resolve([]);
      });
      const rpc = {
        free: jest.fn(),
        getNullifierCommitHeights: jest.fn(() => pending),
        getNotesById: jest.fn(async () => [])
      };
      return { finish, rpc };
    };
    const reads: ReturnType<typeof newAttempt>[] = [];
    mockRpcClientCtor.mockImplementation(() => {
      const attempt = newAttempt();
      reads.push(attempt);
      return attempt.rpc;
    });

    try {
      const name = getEffectiveNetworkName();
      const network = name === 'localnet' ? 'local' : name;
      const lookup = createClaimHistorySpentLookup(network);
      const check = (nullifier: string, read = lookup) => read?.([nullifier], 10);
      const statuses = check('0x01');
      await jest.advanceTimersByTimeAsync(30_001);
      await expect(statuses).resolves.toEqual(new Map());
      expect(reads).toHaveLength(2);
      const [first, retry] = reads;
      if (!first || !retry) throw new Error('both lookup attempts must exist');
      expect(first.rpc.getNullifierCommitHeights).toHaveBeenCalledTimes(1);
      expect(retry.rpc.getNullifierCommitHeights).toHaveBeenCalledTimes(1);
      expect(retry.rpc.getNotesById).not.toHaveBeenCalled();
      expect(first.rpc.free).not.toHaveBeenCalled();
      expect(retry.rpc.free).not.toHaveBeenCalled();

      const nextBatch = check('0x03');
      const nextRefresh = check('0x04', createClaimHistorySpentLookup(network));
      await jest.advanceTimersByTimeAsync(30_001);
      await expect(nextBatch).resolves.toEqual(new Map());
      await expect(nextRefresh).resolves.toEqual(new Map());
      expect(reads).toHaveLength(2);

      first.finish();
      retry.finish();
      await jest.advanceTimersByTimeAsync(0);
      expect(first.rpc.free).toHaveBeenCalledTimes(1);
      expect(retry.rpc.free).toHaveBeenCalledTimes(1);

      const resumed = check('0x05', createClaimHistorySpentLookup(network));
      await jest.advanceTimersByTimeAsync(0);
      expect(reads).toHaveLength(3);
      reads[2]?.finish();
      await expect(resumed).resolves.toBeInstanceOf(Map);
    } finally {
      reads.forEach(attempt => attempt.finish());
      mockRpcClientCtor.mockReset().mockReturnValue({ free: mockRpcFree });
      jest.useRealTimers();
      if (priorMockMode === undefined) delete process.env.MIDEN_USE_MOCK_CLIENT;
      else process.env.MIDEN_USE_MOCK_CLIENT = priorMockMode;
    }
  });

  it('sequentializes RPC calls in checkPacketSlotStatuses and manages RpcClient lifetime in withClaimRpcClient', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const callOrder: string[] = [];
    const sequentialRpc = {
      getNullifierCommitHeights: jest.fn(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        callOrder.push('nullifiers:start');
        await new Promise(resolve => setTimeout(resolve, 15));
        callOrder.push('nullifiers:end');
        inFlight -= 1;
        return [];
      }),
      getNotesById: jest.fn(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        callOrder.push('notes:start');
        await new Promise(resolve => setTimeout(resolve, 5));
        callOrder.push('notes:end');
        inFlight -= 1;
        return [];
      })
    } as unknown as RpcClient;

    await checkPacketSlotStatuses({
      slots: [{ noteId: '0x01', nullifierHex: '0x02' }],
      createdAtBlock: 10,
      rpcClient: sequentialRpc
    });
    expect(maxInFlight).toBe(1);
    expect(callOrder).toEqual(['nullifiers:start', 'nullifiers:end', 'notes:start', 'notes:end']);

    const helper = (
      transportModule as {
        withClaimRpcClient?: <T>(fn: (rpcClient: RpcClient | undefined) => Promise<T>) => Promise<T>;
      }
    ).withClaimRpcClient;
    expect(typeof helper).toBe('function');

    const { ensureSdkWasmReady } = jest.requireMock('lib/miden-chain/constants') as {
      ensureSdkWasmReady: jest.Mock;
    };
    ensureSdkWasmReady.mockClear();
    const origMockEnv = process.env.MIDEN_USE_MOCK_CLIENT;
    delete process.env.MIDEN_USE_MOCK_CLIENT;
    try {
      const value = await helper!(async rpc => {
        expect(rpc).toBeDefined();
        expect(ensureSdkWasmReady).toHaveBeenCalledTimes(1);
        expect(mockRpcClientCtor).toHaveBeenCalledWith('https://rpc.testnet.miden.io');
        return 'ok';
      });
      expect(value).toBe('ok');
      expect(mockRpcFree).toHaveBeenCalledTimes(1);

      await expect(
        helper!(async () => {
          throw new Error('read failed');
        })
      ).rejects.toThrow('read failed');
      expect(mockRpcFree).toHaveBeenCalledTimes(2);

      ensureSdkWasmReady.mockClear();
      mockRpcClientCtor.mockClear();
      process.env.MIDEN_USE_MOCK_CLIENT = 'true';
      const mockModeValue = await helper!(async rpc => {
        expect(rpc).toBeUndefined();
        return 'mock-ok';
      });
      expect(mockModeValue).toBe('mock-ok');
      expect(ensureSdkWasmReady).not.toHaveBeenCalled();
      expect(mockRpcClientCtor).not.toHaveBeenCalled();
    } finally {
      if (origMockEnv === undefined) delete process.env.MIDEN_USE_MOCK_CLIENT;
      else process.env.MIDEN_USE_MOCK_CLIENT = origMockEnv;
    }
  });

  it.each([true, false])('stops a note import if the WASM hold expires during RPC (proof: %s)', async hasProof => {
    const reconstructed = await transportModule.reconstructPacketSlotFromPayload(
      {
        version: 1,
        mode: 'individual',
        network: 'testnet',
        createdAtBlock: 10,
        reclaimHeight: 50,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        slotCount: 1,
        slotIndex: 0,
        equalSplit: true,
        amounts: [100n],
        keyBytes: new Uint8Array(16)
      },
      0
    );
    let live = true;
    const params = {
      client: fakeClient,
      reconstructed,
      createdAtBlock: 10,
      rpcClient: {
        getNotesById: jest.fn(async () => {
          live = false;
          return hasProof ? [{ inclusionProof: { proof: true } }] : [];
        })
      } as unknown as RpcClient,
      assertLive: () => {
        if (!live) throw new WasmClientPoisonedError('watchdog');
      }
    };

    await expect(importReconstructedPacketNote(params)).rejects.toThrow(WasmClientPoisonedError);
    expect(fakeClient.notes.import).not.toHaveBeenCalled();
  });

  it.each(['create', 'consume'])('stops the %s fee-aware request builder after the WASM hold expires', async mode => {
    let live = true;
    jest
      .mocked(ensureSdkWasmReady)
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        live = false;
      });
    const assertLive = () => {
      if (!live) throw new WasmClientPoisonedError('watchdog');
    };

    const request =
      mode === 'create'
        ? buildCreateRedPacketRequest({
            client: fakeClient,
            senderAccountId: SENDER,
            faucetId: FAUCET,
            totalAmount: 100n,
            slotCount: 1,
            distribution: 'equal',
            mode: 'individual',
            network: 'testnet',
            createdAtBlock: 10,
            reclaimHeight: 50,
            assertLive
          })
        : buildConsumeClaimRequestFromLink({
            client: fakeClient,
            accountId: SENDER,
            slots: [
              {
                packId: 'fixture-pack',
                slotIndex: 0,
                noteId: '0x01',
                senderAccountId: SENDER,
                faucetId: FAUCET,
                amount: '100',
                serialHex: '0x01',
                digestHex: '0x02',
                tag: 1,
                createdAtBlock: 10,
                reclaimHeight: 50,
                isReclaim: true
              }
            ],
            assertLive
          });

    await expect(request).rejects.toThrow(WasmClientPoisonedError);
    expect(mockFeeAwareRequestBuilder).not.toHaveBeenCalled();
  });

  it('keeps importReconstructedPacketNote trap-safe, uses retries: 0 RPC lookup, and never double-imports', async () => {
    const payload = parseClaimLinkUrl(
      encodeClaimLinkUrl({
        mode: 'group',
        network: 'testnet',
        createdAtBlock: 10,
        reclaimHeight: 50,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        slotCount: 1,
        slotIndex: 0,
        amounts: [100n],
        keyBytes: new Uint8Array(16).fill(7)
      })
    )!;
    const { reconstructPacketSlotFromPayload } = await import('./transport');
    const makeRec = async () => reconstructPacketSlotFromPayload(payload, 0);

    // 1. WebAssembly.RuntimeError from rpcClient.getNotesById propagates immediately without fallback
    const trapNote = await makeRec();
    const assetsSpy1 = jest.spyOn(trapNote.note, 'assets');
    const importSpy1 = jest.fn(async () => undefined);
    const rpcTrap = {
      getNotesById: jest.fn(async () => {
        throw new WebAssembly.RuntimeError('unreachable');
      })
    } as unknown as RpcClient;
    await expect(
      importReconstructedPacketNote({
        client: { notes: { import: importSpy1 } } as unknown as MidenClient,
        reconstructed: trapNote,
        createdAtBlock: 10,
        rpcClient: rpcTrap
      })
    ).rejects.toThrow(WebAssembly.RuntimeError);
    expect(importSpy1).not.toHaveBeenCalled();
    expect(assetsSpy1).not.toHaveBeenCalled();

    // 2. WasmClientPoisonedError from rpcClient.getNotesById propagates immediately without fallback
    const killNote = await makeRec();
    const importSpy2 = jest.fn(async () => undefined);
    const rpcKill = {
      getNotesById: jest.fn(async () => {
        throw new WasmClientPoisonedError('watchdog');
      })
    } as unknown as RpcClient;
    await expect(
      importReconstructedPacketNote({
        client: { notes: { import: importSpy2 } } as unknown as MidenClient,
        reconstructed: killNote,
        createdAtBlock: 10,
        rpcClient: rpcKill
      })
    ).rejects.toThrow(WasmClientPoisonedError);
    expect(importSpy2).not.toHaveBeenCalled();

    // 3. Ordinary RPC error calls getNotesById once (retries: 0) and falls back cleanly once
    const rpcErrNote = await makeRec();
    const importSpy3 = jest.fn(async () => undefined);
    const getNotesByIdErr = jest.fn(async () => {
      throw new Error('transient rpc failure');
    });
    await expect(
      importReconstructedPacketNote({
        client: { notes: { import: importSpy3 } } as unknown as MidenClient,
        reconstructed: rpcErrNote,
        createdAtBlock: 10,
        rpcClient: { getNotesById: getNotesByIdErr } as unknown as RpcClient
      })
    ).resolves.toBe(true);
    expect(getNotesByIdErr).toHaveBeenCalledTimes(1);
    expect(importSpy3).toHaveBeenCalledTimes(1);

    // 4. Failure inside client.notes.import after inclusionProof propagates directly without calling import twice
    const postAuthNote = await makeRec();
    const assetsSpy4 = jest.spyOn(postAuthNote.note, 'assets');
    const importFail = jest.fn(async () => {
      throw new Error('import failed after InputNote.authenticated moved note');
    });
    const rpcWithProof = {
      getNotesById: jest.fn(async () => [{ inclusionProof: { proof: true } }])
    } as unknown as RpcClient;
    await expect(
      importReconstructedPacketNote({
        client: { notes: { import: importFail } } as unknown as MidenClient,
        reconstructed: postAuthNote,
        createdAtBlock: 10,
        rpcClient: rpcWithProof
      })
    ).rejects.toThrow('import failed after InputNote.authenticated moved note');
    expect(importFail).toHaveBeenCalledTimes(1);
    expect(assetsSpy4).not.toHaveBeenCalled();

    // 5. Synchronous WASM trap from noteFile.free() propagates when no primary error occurred
    const freeTrapNote = await makeRec();
    const freeTrap = new WebAssembly.RuntimeError('trap in free');
    const { NoteFile } = jest.requireMock('@miden-sdk/miden-sdk/lazy');
    NoteFile.fromInputNote.mockImplementationOnce((inputNote: unknown) => ({
      kind: 'input',
      inputNote,
      noteType: () => 'NoteWithProof',
      serialize: () => Uint8Array.of(4, 5, 6),
      free: () => {
        throw freeTrap;
      }
    }));
    await expect(
      importReconstructedPacketNote({
        client: { notes: { import: jest.fn(async () => undefined) } } as unknown as MidenClient,
        reconstructed: freeTrapNote,
        createdAtBlock: 10,
        rpcClient: rpcWithProof
      })
    ).rejects.toBe(freeTrap);
  });
});
