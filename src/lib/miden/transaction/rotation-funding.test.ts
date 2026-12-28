import { TRANSACTION_VAULT_SHORTFALL_ERROR } from './constants';
import {
  findAdoptableShortfallRow,
  isLiveRotationFundingRow,
  isLiveRotationRow,
  selectRotationFundingNotes
} from './rotation-funding';
import { type ITransaction, ITransactionStatus, ReplaceHotKeyTransaction } from '../db/types';
import { PEER_SWAP_PAYBACK_HOLD_SECONDS } from '../swap/classification';
import { ConsumableNote, SwapOrderNoteMetadata } from '../types';

let mockTransactionRows: ITransaction[] = [];
jest.mock('lib/miden/repo', () => ({
  transactions: {
    filter: (matches: (row: ITransaction) => boolean) => ({
      toArray: async () => mockTransactionRows.filter(matches)
    })
  }
}));

const NATIVE = 'native-faucet';
const ACCOUNT = 'acc-1';

const note = (id: string, extra: Partial<ConsumableNote> = {}): ConsumableNote => ({
  id,
  faucetId: NATIVE,
  amount: '1000000',
  senderAddress: 'sender',
  isBeingClaimed: false,
  type: 'unknown',
  standardPayment: true,
  ...extra
});

const live = (data: ConsumableNote[]) => ({ data, isFallback: false });

describe('selectRotationFundingNotes', () => {
  it('keeps only native, non-swap, not-cached notes, and leaves notes being claimed out of the batch', () => {
    const swapOrder: SwapOrderNoteMetadata = {
      orderId: '1',
      depth: 0,
      role: 'payback',
      lineageState: 'active',
      expiresAt: 0,
      autoConsume: false
    };
    const notes = [
      note('a'),
      note('other', { faucetId: 'other-faucet' }),
      note('swap', { swapOrder }),
      note('cached', { fromCache: true }),
      note('claiming', { isBeingClaimed: true })
    ];

    const selection = selectRotationFundingNotes(live(notes), NATIVE, 10000);

    expect(selection.native.map(n => n.id)).toEqual(['a', 'claiming']);
    expect(selection.batch.map(n => n.id)).toEqual(['a']);
    expect(selection.tooSmall).toBe(false);
  });

  it('takes the whole batch when the notes are worth one fee together', () => {
    const selection = selectRotationFundingNotes(
      live([note('a', { amount: '200000' }), note('b', { amount: '200000' })]),
      NATIVE,
      10000
    );

    expect(selection.batch.map(n => n.id)).toEqual(['a', 'b']);
  });

  it('returns nothing to claim below the floor, and says so', () => {
    const selection = selectRotationFundingNotes(live([note('dust', { amount: '300000' })]), NATIVE, 10000);

    expect(selection.batch).toEqual([]);
    expect(selection.native.map(n => n.id)).toEqual(['dust']);
    expect(selection.tooSmall).toBe(true);
  });

  it('waits without claiming while the fee is unknown', () => {
    const debug = jest.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      // A known fee first, so the shared latch starts clear whatever ran before.
      selectRotationFundingNotes(live([note('a', { amount: '1' })]), NATIVE, 10000);
      const selection = selectRotationFundingNotes(live([note('a', { amount: '1' })]), NATIVE, null);

      expect(selection.batch).toEqual([]);
      expect(selection.tooSmall).toBe(false);
      expect(selection.native.map(n => n.id)).toEqual(['a']);
      expect(debug).toHaveBeenCalledWith('[claim-floor] claim skipped, fee unknown', 'rotation-funding');
    } finally {
      debug.mockRestore();
    }
  });

  it('returns nothing from a fallback list, or while the native asset is unknown', () => {
    expect(selectRotationFundingNotes({ data: [note('a')], isFallback: true }, NATIVE, 10000)).toEqual({
      native: [],
      batch: [],
      tooSmall: false
    });
    expect(selectRotationFundingNotes(live([note('a')]), null, 10000).native).toEqual([]);
    expect(selectRotationFundingNotes({ data: undefined, isFallback: false }, NATIVE, 10000).native).toEqual([]);
  });

  // Generation refuses a whole claim over one non-standard note, and a note worth less than
  // its own fee is never split out of a batch, so one such note would lock the gate (#805).
  it('claims only standard payment notes, leaving out a custom-script note worth less than a fee', () => {
    const selection = selectRotationFundingNotes(
      live([note('standard'), note('custom', { standardPayment: false, amount: '1' })]),
      NATIVE,
      10000
    );

    expect(selection.batch.map(n => n.id)).toEqual(['standard']);
    expect(selection.native.map(n => n.id)).toEqual(['standard']);
  });

  it('never claims a note that does not say it is a standard payment', () => {
    const selection = selectRotationFundingNotes(
      live([note('unknown', { standardPayment: undefined })]),
      NATIVE,
      10000
    );

    expect(selection).toEqual({ native: [], batch: [], tooSmall: false });
  });

  it('is not too small when every listed note is already being claimed', () => {
    const selection = selectRotationFundingNotes(
      live([note('a', { isBeingClaimed: true, amount: '1' })]),
      NATIVE,
      10000
    );

    expect(selection.tooSmall).toBe(false);
  });

  it('excludes held peer swap paybacks during their hold, then includes them once expired', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const held = note('held-peer', { peerSwapPayback: true, receivedAt: nowSec - 30 });
    const expired = note('expired-peer', {
      peerSwapPayback: true,
      receivedAt: nowSec - PEER_SWAP_PAYBACK_HOLD_SECONDS
    });

    const selection = selectRotationFundingNotes(live([held, expired]), NATIVE, 10000);

    expect(selection.native.map(n => n.id)).toEqual(['expired-peer']);
  });

  it('uses an explicit nowSeconds when deciding peer swap payback holds', () => {
    const receivedAt = 1_800_000_000;
    const held = note('peer', { peerSwapPayback: true, receivedAt });
    const beforeExpiry = selectRotationFundingNotes(
      live([held]),
      NATIVE,
      10000,
      receivedAt + PEER_SWAP_PAYBACK_HOLD_SECONDS - 1
    );
    const atExpiry = selectRotationFundingNotes(
      live([held]),
      NATIVE,
      10000,
      receivedAt + PEER_SWAP_PAYBACK_HOLD_SECONDS
    );

    expect(beforeExpiry.native).toEqual([]);
    expect(atExpiry.native.map(n => n.id)).toEqual(['peer']);
  });
});

describe('the gate row predicates', () => {
  it('reads a Queued or Generating row of the account as live, and nothing else', () => {
    const rotation = new ReplaceHotKeyTransaction(ACCOUNT, false);
    expect(isLiveRotationRow(rotation, ACCOUNT)).toBe(true);
    expect(isLiveRotationRow({ ...rotation, status: ITransactionStatus.GeneratingTransaction }, ACCOUNT)).toBe(true);
    expect(isLiveRotationRow({ ...rotation, status: ITransactionStatus.Failed }, ACCOUNT)).toBe(false);
    expect(isLiveRotationRow(rotation, 'acc-2')).toBe(false);
    expect(isLiveRotationFundingRow({ ...rotation, type: 'consume', rotationFunding: true }, ACCOUNT)).toBe(true);
    expect(isLiveRotationFundingRow({ ...rotation, type: 'consume' }, ACCOUNT)).toBe(false);
  });
});

describe('findAdoptableShortfallRow', () => {
  const localShortfall = {
    ...new ReplaceHotKeyTransaction(ACCOUNT, false),
    status: ITransactionStatus.Failed,
    error: TRANSACTION_VAULT_SHORTFALL_ERROR,
    initiatedAt: 1
  };

  it.each([
    ['a device revocation', { extraInputs: { revokedSignerCommitment: '0xrevoked' } }],
    ['a row restored from backup', { restoredFromBackup: true }]
  ] as const)('keeps the local activation shortfall when %s is newer', async (_label, extra) => {
    mockTransactionRows = [localShortfall, { ...localShortfall, ...extra, id: 'newer-row', initiatedAt: 2 }];

    await expect(findAdoptableShortfallRow(ACCOUNT)).resolves.toBe(localShortfall);
  });
});
