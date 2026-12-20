import { act, renderHook } from '@testing-library/react';

import type { FailedNoteClaim } from 'lib/miden/transaction/failed-claims';

import {
  autoConsumedNoteIds,
  excludeAutoManagedNotes,
  selectAutoConsumeBatch,
  useFailedClaimNoteIds,
  useManuallyClaimableNotes,
  usePeerSwapPaybackNowSec
} from './auto-managed-notes';
import { PEER_SWAP_PAYBACK_HOLD_SECONDS } from '../swap/classification';
import type { ConsumableNote, SwapOrderNoteMetadata } from '../types';

type NoteFixture = Pick<
  ConsumableNote,
  | 'id'
  | 'faucetId'
  | 'amount'
  | 'isBeingClaimed'
  | 'swapOrder'
  | 'fromCache'
  | 'standardPayment'
  | 'peerSwapPayback'
  | 'receivedAt'
>;

let mockFaucetId: string | null = 'faucet-native';
let mockAutoConsume = true;
let mockBaseFee: number | null = null;
let mockFloorFee: number | null | undefined;
let mockClaimableNotes: NoteFixture[] | undefined;
let mockIsFallback = false;

let mockLegacyFeeIdentity: string | undefined;
jest.mock('app/hooks/useMidenFaucetId', () => ({
  __esModule: true,
  default: () => mockLegacyFeeIdentity ?? mockFaucetId
}));
jest.mock('app/hooks/useNativeFeeFaucetId', () => ({ __esModule: true, default: () => mockFaucetId }));

jest.mock('app/hooks/useVerificationBaseFee', () => ({
  __esModule: true,
  default: () => mockBaseFee,
  // An unset floor passes the raw fee through, so a null raw fee stays null.
  useClaimFloorBaseFee: () => (mockFloorFee === undefined ? mockBaseFee : mockFloorFee)
}));

jest.mock('lib/settings/helpers', () => ({
  isAutoConsumeEnabled: () => mockAutoConsume
}));

jest.mock('./claimable-notes', () => ({
  useClaimableNotes: (publicAddress: string, enabled: boolean) => {
    mockUseClaimableNotes(publicAddress, enabled);
    return { data: mockClaimableNotes, isFallback: mockIsFallback };
  }
}));
const mockUseClaimableNotes = jest.fn();

let mockFailedClaims: ReadonlyMap<string, FailedNoteClaim> = new Map();
const mockUseFailedNoteClaims = jest.fn();
jest.mock('./useFailedNoteClaims', () => ({
  useFailedNoteClaims: (accountId: string | undefined, noteIds: readonly string[]) => {
    mockUseFailedNoteClaims(accountId, noteIds);
    return mockFailedClaims;
  }
}));

const failedClaim = (noteId: string): FailedNoteClaim => ({
  noteId,
  claimId: `claim-${noteId}`,
  failedAt: 100,
  failureCount: 1,
  nextAttemptAt: 1000
});
const NONE: ReadonlySet<string> = new Set();

// With a base fee of 10 a claim has to be worth more than 300 (CLAIM_COST_FEE_MULTIPLE).
const FEE = 10;
const note = (id: string, faucetId: string, amount: string, extra: Partial<NoteFixture> = {}): NoteFixture => ({
  id,
  faucetId,
  amount,
  isBeingClaimed: false,
  standardPayment: true,
  ...extra
});
const manualSwapOrder: SwapOrderNoteMetadata = {
  orderId: 'order-1',
  depth: 0,
  role: 'payback',
  lineageState: 'filled',
  expiresAt: 0,
  autoConsume: false
};
const native = note('native', 'faucet-native', '1000000');
const other = note('other', 'faucet-other', '1000000');
const nativeManualSwap = note('swap', 'faucet-native', '1000000', { swapOrder: manualSwapOrder });
const nativeDust = note('dust', 'faucet-native', '1');
const nativeInFlight = note('in-flight', 'faucet-native', '1000000', { isBeingClaimed: true });
const nativeCached = note('cached', 'faucet-native', '1000000', { fromCache: true });
const otherCached = note('other-cached', 'faucet-other', '1000000', { fromCache: true });
// Another trader's public PSWAP order on a pair tag the account still tracks (#2118).
const nativeForeignOrder = note('foreign-order', 'faucet-native', '1000000', { standardPayment: false });
const nativeUnflagged = note('unflagged', 'faucet-native', '1000000', { standardPayment: undefined });

beforeEach(() => {
  jest.clearAllMocks();
  mockFaucetId = 'faucet-native';
  mockAutoConsume = true;
  mockBaseFee = null;
  mockFloorFee = undefined;
  mockClaimableNotes = [native, other, nativeManualSwap];
  mockIsFallback = false;
  mockFailedClaims = new Map();
});

describe('selectAutoConsumeBatch', () => {
  it('takes the native notes that are neither swap-managed nor already being claimed', () => {
    expect(selectAutoConsumeBatch([native, other, nativeManualSwap, nativeInFlight], 'faucet-native', FEE)).toEqual([
      native
    ]);
  });

  it("takes only standard payments, never another trader's PSWAP order or an unflagged note (#2118)", () => {
    expect(selectAutoConsumeBatch([native, nativeForeignOrder, nativeUnflagged], 'faucet-native', FEE)).toEqual([
      native
    ]);
  });

  it('never takes the payback of a swap order that another device of the account placed', () => {
    // The payback is a native standard payment with the attachment of an order this device did not place.
    const peerPayback = note('peer-payback', 'faucet-native', '1000000', { peerSwapPayback: true });
    expect(selectAutoConsumeBatch([native, peerPayback], 'faucet-native', FEE)).toEqual([native]);
    expect(selectAutoConsumeBatch([peerPayback], 'faucet-native', FEE)).toEqual([]);
    // It stays in the list the user accepts by hand.
    expect(excludeAutoManagedNotes([native, peerPayback], 'faucet-native', true, FEE, NONE)).toEqual([peerPayback]);
  });

  it('judges the batch total, so notes worth too little alone still go together', () => {
    const halves = [note('a', 'faucet-native', '200'), note('b', 'faucet-native', '200')];
    expect(selectAutoConsumeBatch(halves, 'faucet-native', FEE)).toEqual(halves);
  });

  it('claims nothing when the batch is worth no more than its fee', () => {
    expect(selectAutoConsumeBatch([nativeDust], 'faucet-native', FEE)).toEqual([]);
  });

  it('does not count an in-flight note toward the batch total', () => {
    expect(selectAutoConsumeBatch([nativeInFlight, nativeDust], 'faucet-native', FEE)).toEqual([]);
  });

  it('never takes an entry only the cached list has shown, nor counts its value', () => {
    expect(selectAutoConsumeBatch([nativeCached, native], 'faucet-native', FEE)).toEqual([native]);
    expect(selectAutoConsumeBatch([nativeCached, nativeDust], 'faucet-native', FEE)).toEqual([]);
  });

  it('claims nothing while the fee is unknown, and says so once', () => {
    const debug = jest.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      // A known fee first, so the shared latch starts clear whatever ran before.
      selectAutoConsumeBatch([native], 'faucet-native', FEE);
      expect(selectAutoConsumeBatch([native], 'faucet-native', null)).toEqual([]);
      expect(debug).toHaveBeenCalledWith('[claim-floor] claim skipped, fee unknown', 'auto-consume');
    } finally {
      debug.mockRestore();
    }
  });

  it('claims nothing while the native faucet is unknown', () => {
    expect(selectAutoConsumeBatch([native], null, null)).toEqual([]);
  });
});

describe('excludeAutoManagedNotes', () => {
  it('keeps undefined so callers retain their not-loaded branch', () => {
    expect(excludeAutoManagedNotes(undefined, 'faucet-native', true, FEE, NONE)).toBeUndefined();
  });

  it('drops only the batch the auto-consumers claim', () => {
    expect(excludeAutoManagedNotes([native, other, nativeManualSwap], 'faucet-native', true, FEE, NONE)).toEqual([
      other,
      nativeManualSwap
    ]);
  });

  it('keeps a native note that is not a standard payment, since no auto-consumer claims it', () => {
    expect(excludeAutoManagedNotes([native, nativeForeignOrder], 'faucet-native', true, FEE, NONE)).toEqual([
      nativeForeignOrder
    ]);
  });

  it('keeps a native note worth too little to auto-claim', () => {
    expect(excludeAutoManagedNotes([nativeDust, other], 'faucet-native', true, FEE, NONE)).toEqual([nativeDust, other]);
  });

  it('drops a native note a consume already covers, even beside a batch too small to claim', () => {
    expect(excludeAutoManagedNotes([nativeInFlight, nativeDust], 'faucet-native', true, FEE, NONE)).toEqual([
      nativeDust
    ]);
  });

  it('judges a cache-first list as if a live read had confirmed it', () => {
    expect(excludeAutoManagedNotes([nativeCached, otherCached], 'faucet-native', true, FEE, NONE)).toEqual([
      otherCached
    ]);
  });

  it('judges a list with any live entry as the auto-consumers do, leaving cached entries out of the total', () => {
    expect(excludeAutoManagedNotes([nativeCached, nativeDust], 'faucet-native', true, FEE, NONE)).toEqual([
      nativeCached,
      nativeDust
    ]);
  });

  it('lists every native note to claim by hand while the fee is unknown', () => {
    expect(excludeAutoManagedNotes([native, nativeDust], 'faucet-native', true, null, NONE)).toEqual([
      native,
      nativeDust
    ]);
  });

  it('with auto-consume off keeps every note except a native note a consume already covers', () => {
    const otherInFlight = note('other-in-flight', 'faucet-other', '1000000', { isBeingClaimed: true });
    expect(
      excludeAutoManagedNotes([native, other, nativeInFlight, otherInFlight], 'faucet-native', false, FEE, NONE)
    ).toEqual([native, other, otherInFlight]);
  });

  it('keeps an auto-consumed note whose last claim failed, so the attention surfaces show it', () => {
    const second = note('second', 'faucet-native', '1000000');
    expect(excludeAutoManagedNotes([native, second, other], 'faucet-native', true, FEE, new Set(['native']))).toEqual([
      native,
      other
    ]);
  });

  it('keeps a failed note out while a live claim covers it', () => {
    expect(
      excludeAutoManagedNotes([nativeInFlight, other], 'faucet-native', true, FEE, new Set(['in-flight']))
    ).toEqual([other]);
  });

  it('does not change the batch that the auto-consumers claim', () => {
    // The background retries continue: the failure only changes what the user sees.
    // The dust note rides in the batch on the failed note's value, so it stays out of the list.
    const notes = [native, nativeDust];
    expect(excludeAutoManagedNotes(notes, 'faucet-native', true, FEE, new Set(['native']))).toEqual([native]);
    expect(selectAutoConsumeBatch(notes, 'faucet-native', FEE)).toEqual([native, nativeDust]);
  });
});

describe('autoConsumedNoteIds', () => {
  it('names the batch that the auto-consumers claim', () => {
    expect([...autoConsumedNoteIds([native, other, nativeManualSwap, nativeDust], 'faucet-native', true, FEE)]).toEqual(
      ['native', 'dust']
    );
  });

  it('names nothing while auto-consume is off or the fee is unknown', () => {
    expect(autoConsumedNoteIds([native], 'faucet-native', false, FEE).size).toBe(0);
    expect(autoConsumedNoteIds([native], 'faucet-native', true, null).size).toBe(0);
  });
});

describe('useFailedClaimNoteIds', () => {
  it('reads the failed claims of the listed notes', () => {
    mockFailedClaims = new Map([['native', failedClaim('native')]]);
    const { result } = renderHook(() => useFailedClaimNoteIds('pk-1', [native, other]));

    expect([...result.current]).toEqual(['native']);
    expect(mockUseFailedNoteClaims).toHaveBeenCalledWith('pk-1', ['native', 'other']);
  });

  it('keeps its identity while the failures stay the same', () => {
    mockFailedClaims = new Map([['native', failedClaim('native')]]);
    const { result, rerender } = renderHook(() => useFailedClaimNoteIds('pk-1', [native]));
    const first = result.current;

    rerender();

    expect(result.current).toBe(first);
  });
});

describe('useManuallyClaimableNotes', () => {
  it('forwards the address and enabled flag to useClaimableNotes', () => {
    renderHook(() => useManuallyClaimableNotes('pk-1', false));
    expect(mockUseClaimableNotes).toHaveBeenCalledWith('pk-1', false);
  });

  it('filters auto-managed notes out of the data', () => {
    mockFloorFee = FEE;
    const { result } = renderHook(() => useManuallyClaimableNotes('pk-1'));
    expect(result.current.data).toEqual([other, nativeManualSwap]);
    expect(result.current.isFallback).toBe(false);
  });

  it('reports whether the list is still the persisted fallback', () => {
    mockIsFallback = true;
    mockFloorFee = FEE;
    mockClaimableNotes = [nativeCached, otherCached];
    const { result } = renderHook(() => useManuallyClaimableNotes('pk-1'));
    expect(result.current.isFallback).toBe(true);
    expect(result.current.data).toEqual([otherCached]);
  });

  it('judges the native batch against the chain fee', () => {
    mockBaseFee = FEE;
    mockClaimableNotes = [nativeDust, other];
    const { result } = renderHook(() => useManuallyClaimableNotes('pk-1'));
    expect(result.current.data).toEqual([nativeDust, other]);
  });

  it('keeps a worthwhile native note while the claim floor is unknown', () => {
    mockBaseFee = null;
    mockFloorFee = undefined;
    mockClaimableNotes = [native, other];
    const { result } = renderHook(() => useManuallyClaimableNotes('pk-1'));
    expect(result.current.data).toEqual([native, other]);
  });

  it('useManuallyClaimableNotes judges with the claim floor fee', () => {
    // A chain proven fee-free: the floor reads 0 and the auto-consumers take the dust, which the raw fee would list.
    mockBaseFee = 10000;
    mockFloorFee = 0;
    mockClaimableNotes = [nativeDust, other];
    const { result } = renderHook(() => useManuallyClaimableNotes('pk-1'));
    expect(result.current.data).toEqual([other]);
  });

  it('returns the full list when auto-consume is off', () => {
    mockAutoConsume = false;
    const { result } = renderHook(() => useManuallyClaimableNotes('pk-1'));
    expect(result.current.data).toEqual([native, other, nativeManualSwap]);
  });

  it('returns undefined while notes are not loaded', () => {
    mockClaimableNotes = undefined;
    const { result } = renderHook(() => useManuallyClaimableNotes('pk-1'));
    expect(result.current.data).toBeUndefined();
  });

  it('keeps an auto-consumed note whose last claim failed', () => {
    mockFloorFee = FEE;
    mockFailedClaims = new Map([['native', failedClaim('native')]]);
    const { result } = renderHook(() => useManuallyClaimableNotes('pk-1'));
    expect(result.current.data).toEqual([native, other, nativeManualSwap]);
    expect(mockUseFailedNoteClaims).toHaveBeenCalledWith('pk-1', ['native', 'other', 'swap']);
  });

  it('reads no failed claims while it is disabled', () => {
    renderHook(() => useManuallyClaimableNotes('pk-1', false));
    expect(mockUseFailedNoteClaims).toHaveBeenCalledWith(undefined, expect.any(Array));
  });
});

beforeEach(() => {
  mockLegacyFeeIdentity = undefined;
});

it('fee identity: leaves legacy display notes manual while hiding actual native auto-managed notes', () => {
  mockLegacyFeeIdentity = 'faucet-other';
  mockBaseFee = 7;
  const { result } = renderHook(() => useManuallyClaimableNotes('account'));
  expect(result.current.data).toEqual([other, nativeManualSwap]);
});

describe('peer swap payback hold gating on attention surfaces (#2665)', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('excludes held peer swap paybacks from manual notes while keeping expired and undated ones', () => {
    const nowSec = 1_800_000_000;
    const heldPeer = note('held-peer', 'faucet-other', '1000', {
      peerSwapPayback: true,
      receivedAt: nowSec - 30
    });
    const expiredPeer = note('expired-peer', 'faucet-other', '1000', {
      peerSwapPayback: true,
      receivedAt: nowSec - PEER_SWAP_PAYBACK_HOLD_SECONDS
    });
    const undatedPeer = note('undated-peer', 'faucet-other', '1000', { peerSwapPayback: true });

    expect(
      excludeAutoManagedNotes([heldPeer, expiredPeer, undatedPeer], 'faucet-native', true, FEE, NONE, nowSec)
    ).toEqual([expiredPeer, undatedPeer]);
  });

  it('withholds held peer paybacks from both data and allNotes until the hold expires automatically', () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_800_000_000_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const heldPeer = note('held-peer', 'faucet-native', '1000000', {
      peerSwapPayback: true,
      receivedAt: nowSec - (PEER_SWAP_PAYBACK_HOLD_SECONDS - 10)
    });
    mockFloorFee = FEE;
    mockClaimableNotes = [heldPeer];

    const { result } = renderHook(() => useManuallyClaimableNotes('pk-1'));
    expect(result.current.data).toEqual([]);
    expect(result.current.allNotes).toEqual([]);

    act(() => {
      jest.advanceTimersByTime(10_000);
    });

    expect(result.current.data).toEqual([heldPeer]);
    expect(result.current.allNotes).toEqual([heldPeer]);
  });

  it('still unlocks when an unrelated re-render occurs after expiry before the 1s timer wakes', () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_800_000_000_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const heldPeer = note('held-peer', 'faucet-native', '1000000', {
      peerSwapPayback: true,
      receivedAt: nowSec - (PEER_SWAP_PAYBACK_HOLD_SECONDS - 10)
    });
    mockFloorFee = FEE;
    mockClaimableNotes = [heldPeer];

    const { result, rerender } = renderHook(() => useManuallyClaimableNotes('pk-1'));
    expect(result.current.data).toEqual([]);

    // Clock jumps past expiry without firing the 1s timer yet, then an unrelated re-render happens.
    jest.setSystemTime(1_800_000_000_000 + 10_500);
    rerender();

    act(() => {
      jest.advanceTimersByTime(1_000);
    });

    expect(result.current.data).toEqual([heldPeer]);
    expect(result.current.allNotes).toEqual([heldPeer]);
  });

  it('usePeerSwapPaybackNowSec keeps its sampled second across unrelated renders until expiry or notes change', () => {
    jest.useFakeTimers();
    const startMs = 1_800_000_000_000;
    jest.setSystemTime(startMs);
    const startSec = Math.floor(startMs / 1000);
    const heldPeer = note('held-peer', 'faucet-native', '1000000', {
      peerSwapPayback: true,
      receivedAt: startSec - (PEER_SWAP_PAYBACK_HOLD_SECONDS - 10)
    });
    const firstNotes = [heldPeer];

    const { result, rerender } = renderHook(({ notes }) => usePeerSwapPaybackNowSec(notes), {
      initialProps: { notes: firstNotes }
    });
    expect(result.current).toBe(startSec);

    jest.setSystemTime(startMs + 10_500);
    rerender({ notes: firstNotes });
    expect(result.current).toBe(startSec);

    act(() => {
      jest.advanceTimersByTime(1_000);
    });
    expect(result.current).toBe(startSec + 11);

    const nextNotes = [heldPeer];
    jest.setSystemTime(startMs + 20_000);
    rerender({ notes: nextNotes });
    expect(result.current).toBe(startSec + 11);

    // A new held peer swap payback refreshes the sampled second immediately.
    const freshHeld = note('fresh-held', 'faucet-native', '1000000', {
      peerSwapPayback: true,
      receivedAt: startSec + 20
    });
    rerender({ notes: [freshHeld] });
    expect(result.current).toBe(startSec + 20);
  });
});
