import { InputNoteState } from '@miden-sdk/miden-sdk/lazy';

import * as Repo from 'lib/miden/repo';
import { CONSUME_ENTRY_POINTS, type ConsumeEntryPoint } from 'lib/telemetry/transaction-failure';

import {
  claimNoteIdsOf,
  classifyClaimElsewhereNoteState,
  isClaimRowEligibleForElsewhere,
  isRemovableClaim,
  notesConsumedOutsideClient,
  removeClaimMadeElsewhere
} from './claim-made-elsewhere';
import { type ISubmitEvidence, type ITransaction, ITransactionStatus } from '../db/types';

const mockGetInputNoteDetails = jest.fn();
jest.mock('../back/miden-client-proxy', () => ({
  midenClientProxy: {
    getInputNoteDetails: (...args: unknown[]) => mockGetInputNoteDetails(...args)
  }
}));

const mockLockOptions = jest.fn();
jest.mock('../sdk/miden-client', () => ({
  assertWasmHoldCurrent: jest.fn(),
  withWasmClientLock: async (run: (hold: object) => Promise<unknown>, options: unknown) => {
    mockLockOptions(options);
    return run({});
  }
}));

const evidence = (attemptId: string, extra: Partial<ISubmitEvidence> = {}): ISubmitEvidence => ({
  attemptId,
  capturedAt: 100,
  source: 'stage',
  ...extra
});

const claim = (overrides: Partial<ITransaction> = {}): ITransaction => ({
  id: 'claim-1',
  type: 'consume',
  accountId: 'account-1',
  status: ITransactionStatus.GeneratingTransaction,
  initiatedAt: 100,
  displayIcon: 'RECEIVE',
  noteId: 'note-1',
  noteIds: ['note-1'],
  attemptId: 'attempt-1',
  consumeEntryPoint: 'auto_consume',
  ...overrides
});

beforeEach(async () => {
  jest.clearAllMocks();
  await Repo.transactions.clear();
});

const REMOVABLE: ConsumeEntryPoint[] = ['auto_consume', 'claim', 'claim_all', 'swap_settlement'];
const KEPT: ConsumeEntryPoint[] = ['dapp', 'bridge_reclaim', 'rotation_funding', 'arcade_gc_purchase'];

describe('isRemovableClaim', () => {
  it.each(REMOVABLE)('allows a %s claim', entryPoint => {
    expect(isRemovableClaim(claim({ consumeEntryPoint: entryPoint }))).toBe(true);
  });

  it.each(KEPT)('refuses a %s claim, whose caller reads the row after it ends', entryPoint => {
    expect(isRemovableClaim(claim({ consumeEntryPoint: entryPoint }))).toBe(false);
  });

  it('decides every entry point', () => {
    expect([...REMOVABLE, ...KEPT].sort()).toEqual([...CONSUME_ENTRY_POINTS].sort());
  });

  it('treats a row with no entry point as a claim', () => {
    expect(isRemovableClaim(claim({ consumeEntryPoint: undefined }))).toBe(true);
  });

  it('refuses another type, a rotation funding claim and a restored row', () => {
    expect(isRemovableClaim(claim({ type: 'send' }))).toBe(false);
    expect(isRemovableClaim(claim({ rotationFunding: true }))).toBe(false);
    expect(isRemovableClaim(claim({ restoredFromBackup: true }))).toBe(false);
  });

  it('refuses Red Packet, Miden Name, Arcade GC purchase, PSWAP reclaim and dApp-origin rows', () => {
    const packetLink = {
      packId: 'pack-1',
      slotIndex: 0,
      noteId: 'note-1',
      nullifierHex: '0xnull',
      serialHex: '0xserial',
      digestHex: '0xdigest',
      amount: '5',
      faucetId: 'native-faucet',
      senderAccountId: 'sender',
      secretWordHex: '0xsecret'
    };
    const nameLink = { label: 'alice', registerTxId: 'reg-1' };
    const gcPurchase = {
      saleNoteId: 'sale-1',
      sellerAccountId: 'seller',
      payFaucetId: 'pay',
      fillAmount: '1',
      gcFaucetId: 'gc',
      expectedAmount: '1'
    };

    expect(
      isRemovableClaim(claim({ consumeEntryPoint: undefined, extraInputs: { claimPacketClaim: packetLink } }))
    ).toBe(false);
    expect(
      isRemovableClaim(claim({ consumeEntryPoint: undefined, extraInputs: { claimPacketReclaimSlots: [packetLink] } }))
    ).toBe(false);
    expect(isRemovableClaim(claim({ consumeEntryPoint: undefined, extraInputs: { midenNameClaim: nameLink } }))).toBe(
      false
    );
    expect(
      isRemovableClaim(
        claim({ consumeEntryPoint: undefined, extraInputs: { midenNameClaims: { 'note-1': nameLink } } })
      )
    ).toBe(false);
    expect(isRemovableClaim(claim({ consumeEntryPoint: undefined, extraInputs: { gcPurchase } }))).toBe(false);
    expect(
      isRemovableClaim(
        claim({
          consumeEntryPoint: 'swap_settlement',
          extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }
        })
      )
    ).toBe(false);
    expect(isRemovableClaim(claim({ consumeEntryPoint: 'auto_consume', dappOrigins: ['https://dapp.example'] }))).toBe(
      false
    );
    expect(
      isRemovableClaim(claim({ consumeEntryPoint: undefined, initiatingDappOrigin: 'https://dapp.example' }))
    ).toBe(false);

    // Empty / absent discriminants and swap settlement paybacks remain removable.
    expect(
      isRemovableClaim(claim({ consumeEntryPoint: undefined, extraInputs: { claimPacketReclaimSlots: [] } }))
    ).toBe(true);
    expect(isRemovableClaim(claim({ consumeEntryPoint: undefined, extraInputs: { midenNameClaims: {} } }))).toBe(true);
    expect(isRemovableClaim(claim({ consumeEntryPoint: 'auto_consume', dappOrigins: [] }))).toBe(true);
    expect(
      isRemovableClaim(
        claim({
          consumeEntryPoint: 'swap_settlement',
          extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'settle' }
        })
      )
    ).toBe(true);
  });
});

describe('claimNoteIdsOf', () => {
  it('reads the batch list, else the single note, else nothing', () => {
    expect(claimNoteIdsOf({ noteId: 'a', noteIds: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(claimNoteIdsOf({ noteId: 'a', noteIds: [] })).toEqual(['a']);
    expect(claimNoteIdsOf({ noteId: undefined, noteIds: undefined })).toEqual([]);
  });
});

describe('notesConsumedOutsideClient', () => {
  it('returns only the notes that a transaction outside this client consumed, in a bounded labelled hold', async () => {
    mockGetInputNoteDetails.mockResolvedValue([
      { noteId: 'external', state: InputNoteState.ConsumedExternal },
      { noteId: 'open', state: InputNoteState.Committed },
      { noteId: 'local', state: InputNoteState.ConsumedAuthenticatedLocal }
    ]);

    await expect(notesConsumedOutsideClient(['external', 'open', 'local'])).resolves.toEqual(['external']);
    expect(mockGetInputNoteDetails).toHaveBeenCalledWith({ ids: ['external', 'open', 'local'] }, expect.any(Function));
    expect(mockLockOptions).toHaveBeenCalledWith({ label: 'claim-made-elsewhere-notes', watchdogMs: 120_000 });
  });

  it('takes no hold for a row that names no note', async () => {
    const onNoteState = jest.fn();
    await expect(notesConsumedOutsideClient([], onNoteState)).resolves.toEqual([]);
    expect(mockLockOptions).not.toHaveBeenCalled();
    expect(onNoteState).not.toHaveBeenCalled();
  });

  it('reports closed note state from the already-fetched details array when no note is ConsumedExternal', async () => {
    const onNoteState = jest.fn();
    mockGetInputNoteDetails.mockResolvedValue([{ noteId: 'local', state: InputNoteState.ConsumedAuthenticatedLocal }]);
    await expect(notesConsumedOutsideClient(['local'], onNoteState)).resolves.toEqual([]);
    expect(mockGetInputNoteDetails).toHaveBeenCalledTimes(1);
    expect(onNoteState).toHaveBeenCalledWith('consumed_local');
  });

  it('buckets every InputNoteState value, missing arrays, mixed sets, and unreadable entries safely', () => {
    expect(classifyClaimElsewhereNoteState(undefined)).toBe('unavailable');
    expect(classifyClaimElsewhereNoteState([])).toBe('missing');
    expect(classifyClaimElsewhereNoteState([{ state: InputNoteState.ConsumedAuthenticatedLocal }])).toBe(
      'consumed_local'
    );
    expect(
      classifyClaimElsewhereNoteState([
        { state: InputNoteState.ConsumedAuthenticatedLocal },
        { state: InputNoteState.ConsumedUnauthenticatedLocal }
      ])
    ).toBe('consumed_local');
    expect(
      classifyClaimElsewhereNoteState([
        { state: InputNoteState.ProcessingAuthenticated },
        { state: InputNoteState.ProcessingUnauthenticated }
      ])
    ).toBe('processing');
    expect(classifyClaimElsewhereNoteState([{ state: InputNoteState.Committed }])).toBe('committed');
    expect(
      classifyClaimElsewhereNoteState([{ state: InputNoteState.Expected }, { state: InputNoteState.Unverified }])
    ).toBe('expected_or_unverified');
    expect(classifyClaimElsewhereNoteState([{ state: InputNoteState.Invalid }])).toBe('invalid');
    expect(
      classifyClaimElsewhereNoteState([
        { state: InputNoteState.Committed },
        { state: InputNoteState.ConsumedAuthenticatedLocal }
      ])
    ).toBe('mixed');
    expect(classifyClaimElsewhereNoteState([{ state: InputNoteState.ConsumedExternal }])).toBe('unavailable');
    expect(classifyClaimElsewhereNoteState([{ state: 999 }])).toBe('unavailable');
    const getter = jest.fn(() => InputNoteState.Committed);
    expect(classifyClaimElsewhereNoteState([Object.defineProperty({}, 'state', { get: getter })])).toBe('unavailable');
    expect(getter).not.toHaveBeenCalled();
    expect(classifyClaimElsewhereNoteState([{ state: undefined }])).toBe('unavailable');
    expect(classifyClaimElsewhereNoteState([{ state: InputNoteState.Committed }], 2)).toBe('mixed');
    expect(classifyClaimElsewhereNoteState([{ state: InputNoteState.Committed }], 1)).toBe('committed');
    expect(classifyClaimElsewhereNoteState([], 2)).toBe('missing');
    expect(classifyClaimElsewhereNoteState([{ state: 999 }], 2)).toBe('unavailable');
    expect(classifyClaimElsewhereNoteState([{ state: InputNoteState.ConsumedExternal }], 2)).toBe('unavailable');
    expect(
      classifyClaimElsewhereNoteState([
        { state: InputNoteState.Committed },
        { state: InputNoteState.Invalid },
        { state: 999 }
      ])
    ).toBe('unavailable');
    expect(
      classifyClaimElsewhereNoteState([
        { state: InputNoteState.Committed },
        { state: InputNoteState.Invalid },
        Object.defineProperty({}, 'state', { get: getter })
      ])
    ).toBe('unavailable');
    expect(getter).not.toHaveBeenCalled();
  });

  it('merges missing notes when getInputNoteDetails returns a partial subset of distinct ids', async () => {
    const onNoteState = jest.fn();
    mockGetInputNoteDetails.mockResolvedValue([{ noteId: 'open', state: InputNoteState.Committed }]);
    await expect(notesConsumedOutsideClient(['missing', 'open'], onNoteState)).resolves.toEqual([]);
    expect(onNoteState).toHaveBeenCalledWith('mixed');

    onNoteState.mockClear();
    mockGetInputNoteDetails.mockResolvedValue([{ noteId: 'open', state: InputNoteState.Committed }]);
    await expect(notesConsumedOutsideClient(['open', 'open'], onNoteState)).resolves.toEqual([]);
    expect(onNoteState).toHaveBeenCalledWith('committed');
  });
});

describe('removeClaimMadeElsewhere', () => {
  it('removes the row of the attempt that runs it', async () => {
    await Repo.transactions.add(claim());

    await expect(removeClaimMadeElsewhere('claim-1', 'attempt-1')).resolves.toBe(true);
    expect(await Repo.transactions.get('claim-1')).toBeUndefined();
  });

  it.each<[string, Partial<ITransaction>]>([
    ['another attempt runs the row now', { attemptId: 'attempt-2' }],
    ['the row went back to the queue', { status: ITransactionStatus.Queued }],
    ['the row already ended', { status: ITransactionStatus.Completed }],
    ['the row may have submitted', { mayHaveSubmitted: true }],
    ['an earlier attempt of the row is not proven dead', { submitEvidence: [evidence('attempt-0')] }],
    ['a dApp waits for the row', { consumeEntryPoint: 'dapp' }],
    ['a dApp origin was granted on an auto_consume row', { dappOrigins: ['https://dapp.example'] }],
    ['a dApp initiated the row', { consumeEntryPoint: undefined, initiatingDappOrigin: 'https://dapp.example' }],
    [
      'the row is a Red Packet claim',
      {
        consumeEntryPoint: undefined,
        extraInputs: {
          claimPacketClaim: {
            packId: 'pack-1',
            slotIndex: 0,
            noteId: 'note-1',
            nullifierHex: '0xnull',
            serialHex: '0xserial',
            digestHex: '0xdigest',
            amount: '5',
            faucetId: 'native-faucet',
            senderAccountId: 'sender',
            secretWordHex: '0xsecret'
          }
        }
      }
    ],
    [
      'the row is a Red Packet reclaim batch',
      {
        consumeEntryPoint: undefined,
        extraInputs: {
          claimPacketReclaimSlots: [
            {
              packId: 'pack-1',
              slotIndex: 0,
              noteId: 'note-1',
              nullifierHex: '0xnull',
              serialHex: '0xserial',
              digestHex: '0xdigest',
              amount: '5',
              faucetId: 'native-faucet',
              senderAccountId: 'sender',
              secretWordHex: '0xsecret',
              isReclaim: true
            }
          ]
        }
      }
    ],
    [
      'the row is a Miden Name delivery claim',
      { consumeEntryPoint: undefined, extraInputs: { midenNameClaim: { label: 'alice', registerTxId: 'reg-1' } } }
    ],
    [
      'the row is a PSWAP tip reclaim',
      {
        consumeEntryPoint: 'swap_settlement',
        extraInputs: { swapOrderTxId: 'swap-1', swapSettleKind: 'reclaim' }
      }
    ]
  ])('keeps the row when %s', async (_name, overrides) => {
    const row = claim(overrides);
    await Repo.transactions.add(row);

    await expect(removeClaimMadeElsewhere('claim-1', 'attempt-1')).resolves.toBe(false);
    expect(await Repo.transactions.get('claim-1')).toEqual(row);
  });

  it('removes a row whose earlier attempts are all proven dead', async () => {
    await Repo.transactions.add(
      claim({
        submitEvidence: [
          evidence('attempt-0', { verdict: 'never-committed' }),
          evidence('attempt-00', { preSubmitEnd: true })
        ]
      })
    );

    await expect(removeClaimMadeElsewhere('claim-1', 'attempt-1')).resolves.toBe(true);
  });

  it('answers false for a row that is not there', async () => {
    await expect(removeClaimMadeElsewhere('missing', 'attempt-1')).resolves.toBe(false);
  });
});

describe('isClaimRowEligibleForElsewhere', () => {
  it('requires a live removable row with a defined matching attemptId and no unresolved submit evidence', () => {
    expect(isClaimRowEligibleForElsewhere(claim(), 'attempt-1')).toBe(true);
    expect(isClaimRowEligibleForElsewhere(undefined, 'attempt-1')).toBe(false);
    expect(isClaimRowEligibleForElsewhere(claim({ attemptId: undefined }), undefined)).toBe(false);
    expect(isClaimRowEligibleForElsewhere(claim({ attemptId: 'attempt-2' }), 'attempt-1')).toBe(false);
    expect(isClaimRowEligibleForElsewhere(claim({ status: ITransactionStatus.Queued }), 'attempt-1')).toBe(false);
    expect(isClaimRowEligibleForElsewhere(claim({ mayHaveSubmitted: true }), 'attempt-1')).toBe(false);
    expect(isClaimRowEligibleForElsewhere(claim({ submitEvidence: [evidence('attempt-0')] }), 'attempt-1')).toBe(false);
    expect(isClaimRowEligibleForElsewhere(claim({ dappOrigins: ['https://dapp.example'] }), 'attempt-1')).toBe(false);
  });
});
