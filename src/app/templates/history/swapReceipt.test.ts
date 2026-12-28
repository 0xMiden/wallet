import type { SwapOrderTracking, SwapSettlementNotes, SwapSettlementTransaction } from 'lib/miden/transaction/get';

import {
  countsOnlyRecordedPaybacks,
  deliveredRequestedToken,
  deriveSwapReceipt,
  filledRequestedAmount,
  locallySettledRequestedAmount,
  SwapReceiptInputs
} from './swapReceipt';

const REQUESTED_FAUCET = '0xfaucetrequested';
const OFFERED_FAUCET = '0xfaucetoffered';

const consume = (over: Partial<SwapSettlementTransaction> = {}): SwapSettlementTransaction => ({
  id: 'local-row-1',
  transactionId: '0xchain1',
  noteIds: ['0xnote1'],
  amount: 400n,
  faucetId: REQUESTED_FAUCET,
  completedAt: 1_700_000_100,
  ...over
});

const settlement = (over: Partial<SwapSettlementNotes> = {}): SwapSettlementNotes => ({
  settled: [],
  reclaimed: [],
  settledTransactions: [],
  reclaimedTransactions: [],
  ...over
});

const tracking = (over: Partial<SwapOrderTracking> = {}): SwapOrderTracking => ({
  orderId: '42',
  state: 'active',
  currentDepth: 0,
  remainingOffered: 1000n,
  remainingRequested: 1000n,
  ...over
});

const derive = (over: Partial<SwapReceiptInputs> = {}) =>
  deriveSwapReceipt({
    requestedAmount: 1000n,
    requestedFaucetId: REQUESTED_FAUCET,
    tracking: null,
    settlement: null,
    autoConsume: true,
    expiresAt: 1_700_000_120,
    // Pinned, so the cancel/reclaim boundary is a fact about the inputs rather
    // than about when the suite happened to run.
    nowSeconds: 1_700_000_000,
    ...over
  });

describe('deliveredRequestedToken', () => {
  it('answers "unrecorded", not "another token", for a half-written row', () => {
    // `settleSwapOrders` queues its consume rows with faucetId: '', and the
    // stuck-transaction reaper can complete one without ever stamping the real
    // faucet. Reading the blank as a present value made a settlement that DID
    // deliver funds subtract itself from the reported fill.
    expect(deliveredRequestedToken({ faucetId: '' }, REQUESTED_FAUCET)).toBeUndefined();
    expect(deliveredRequestedToken({ faucetId: undefined }, REQUESTED_FAUCET)).toBeUndefined();
    expect(deliveredRequestedToken({ faucetId: REQUESTED_FAUCET }, undefined)).toBeUndefined();
  });

  it('separates the two sides of the swap once both faucets are known', () => {
    expect(deliveredRequestedToken({ faucetId: REQUESTED_FAUCET }, REQUESTED_FAUCET)).toBe(true);
    expect(deliveredRequestedToken({ faucetId: OFFERED_FAUCET }, REQUESTED_FAUCET)).toBe(false);
  });
});

describe('locallySettledRequestedAmount', () => {
  it('sums only the consumes that delivered the requested token', () => {
    const total = locallySettledRequestedAmount(
      [consume({ amount: 300n }), consume({ amount: 900n, faucetId: OFFERED_FAUCET }), consume({ amount: 100n })],
      REQUESTED_FAUCET
    );

    expect(total).toBe(400n);
  });

  it('reports unknown, not a smaller sum, when one row cannot be attributed', () => {
    // Understating what arrived is as wrong as overstating it, so a single
    // unattributable row makes the whole total unknown rather than dropping it.
    expect(
      locallySettledRequestedAmount([consume({ amount: 300n }), consume({ faucetId: '' })], REQUESTED_FAUCET)
    ).toBe(undefined);
    // `amount` is an aggregate over the row's whole note list, so it stops
    // describing the row once part of that list belongs to an earlier consume.
    expect(
      locallySettledRequestedAmount([consume({ amount: 300n }), consume({ amount: undefined })], REQUESTED_FAUCET)
    ).toBeUndefined();
  });

  it('cannot attribute anything without a requested faucet to compare', () => {
    expect(locallySettledRequestedAmount([consume()], undefined)).toBeUndefined();
  });

  it('distinguishes no consumes at all from a fill of zero', () => {
    // 0n here means "nothing tagged", which callers must not read as evidence.
    expect(locallySettledRequestedAmount([], REQUESTED_FAUCET)).toBe(0n);
  });

  it('counts the recorded payback amounts before the row amount', () => {
    // A row that shares a note with an earlier claim has no row amount, but its recorded amounts are exact.
    expect(
      locallySettledRequestedAmount(
        [consume({ amount: 300n, paybackAmount: 300n }), consume({ amount: undefined, paybackAmount: 250n })],
        REQUESTED_FAUCET
      )
    ).toBe(550n);
  });
});

describe('countsOnlyRecordedPaybacks', () => {
  it('is true only when each claim of the requested token has a recorded payback amount', () => {
    expect(countsOnlyRecordedPaybacks([consume({ paybackAmount: 400n })], REQUESTED_FAUCET)).toBe(true);
    expect(countsOnlyRecordedPaybacks([consume({ paybackAmount: 400n }), consume()], REQUESTED_FAUCET)).toBe(false);
    expect(countsOnlyRecordedPaybacks([], REQUESTED_FAUCET)).toBe(false);
  });

  it('ignores a claim of another token', () => {
    expect(
      countsOnlyRecordedPaybacks(
        [consume({ paybackAmount: 400n }), consume({ faucetId: OFFERED_FAUCET })],
        REQUESTED_FAUCET
      )
    ).toBe(true);
  });
});

describe('filledRequestedAmount', () => {
  it('keeps the larger of two lower bounds', () => {
    // Both inputs are lower bounds and either can be the stale one: the lineage
    // reads the order's tip (so it lags a fresh fill) and the local sum counts
    // only consumes this wallet tagged (so it misses fills claimed elsewhere).
    expect(filledRequestedAmount(600n, 400n, 1000n)).toBe(600n);
    expect(filledRequestedAmount(400n, 600n, 1000n)).toBe(600n);
  });

  it('does not let a lagging lineage assert zero over money already counted', () => {
    expect(filledRequestedAmount(0n, 400n, 1000n)).toBe(400n);
  });

  it('treats an empty local sum as no evidence rather than a zero fill', () => {
    expect(filledRequestedAmount(undefined, 0n, 1000n)).toBeUndefined();
    expect(filledRequestedAmount(0n, 0n, 1000n)).toBe(0n);
  });

  it('falls back to whichever side answered', () => {
    expect(filledRequestedAmount(undefined, 400n, 1000n)).toBe(400n);
    expect(filledRequestedAmount(600n, undefined, 1000n)).toBe(600n);
    expect(filledRequestedAmount(undefined, undefined, 1000n)).toBeUndefined();
  });

  it('discards a local sum that exceeds the whole request', () => {
    // Over the request is proof the sum swept in notes from outside this order,
    // so it is not a lower bound on anything. The lineage figure stands alone.
    expect(filledRequestedAmount(200n, 1800n, 1000n)).toBe(200n);
    // Clamping instead would report the full request as delivered here.
    expect(filledRequestedAmount(undefined, 1800n, 1000n)).toBeUndefined();
    // Exactly the request is a legitimate full fill.
    expect(filledRequestedAmount(undefined, 1000n, 1000n)).toBe(1000n);
    // With no request to compare against there is nothing to disprove.
    expect(filledRequestedAmount(undefined, 1800n, undefined)).toBe(1800n);
  });

  it('keeps a sum above the request when it counts only recorded paybacks of the order', () => {
    // A solver can pay more than the request. With no lineage, this sum is the only record of the fill.
    expect(filledRequestedAmount(undefined, 1_000_925n, 1_000_425n, true)).toBe(1_000_925n);
    expect(filledRequestedAmount(1_000_425n, 1_000_925n, 1_000_425n, true)).toBe(1_000_925n);
  });
});

describe('deriveSwapReceipt', () => {
  it.each([null, tracking({ state: 'reclaimed', currentDepth: 1, remainingOffered: 0n, remainingRequested: 0n })])(
    'keeps original-note reclaims at zero after restart or a cleared lineage',
    lineage => {
      const view = derive({
        originalOutputNoteIds: ['original-pswap'],
        tracking: lineage,
        settlement: settlement({
          reclaimed: ['original-pswap'],
          reclaimedTransactions: [consume({ noteIds: ['original-pswap'], faucetId: OFFERED_FAUCET, amount: 1000n })]
        })
      });
      expect(view.filledAmount).toBe(0n);
      expect(view.orderState).toBe('reclaimed');
    }
  );

  it('does not confuse a partial-fill remainder with the original order output', () => {
    const view = derive({
      originalOutputNoteIds: ['original-pswap'],
      tracking: tracking({ state: 'reclaimed', currentDepth: 2, remainingRequested: 0n }),
      settlement: settlement({
        settledTransactions: [consume({ amount: 400n })],
        reclaimed: ['new-remainder'],
        reclaimedTransactions: [consume({ noteIds: ['new-remainder'], faucetId: OFFERED_FAUCET })]
      })
    });
    expect(view.filledAmount).toBe(400n);
    expect(view.isPartialFill).toBe(true);
  });

  it('keeps a zero-fill reclaim at zero when the terminal lineage clears its remainder', () => {
    const view = derive({
      tracking: tracking({ state: 'reclaimed', currentDepth: 0, remainingOffered: 0n, remainingRequested: 0n }),
      settlement: settlement({
        reclaimed: ['original-output'],
        reclaimedTransactions: [consume({ faucetId: OFFERED_FAUCET, amount: 1000n })]
      })
    });
    expect(view.orderState).toBe('reclaimed');
    expect(view.filledAmount).toBe(0n);
    expect(view.isPartialFill).toBe(false);
  });

  it('uses real paybacks, not the terminal zero, after reclaiming a partial fill', () => {
    const view = derive({
      tracking: tracking({ state: 'reclaimed', currentDepth: 2, remainingOffered: 0n, remainingRequested: 0n }),
      settlement: settlement({
        settledTransactions: [consume({ amount: 400n })],
        reclaimedTransactions: [consume({ faucetId: OFFERED_FAUCET, amount: 600n })]
      })
    });
    expect(view.filledAmount).toBe(400n);
    expect(view.isPartialFill).toBe(true);
    expect(view.orderState).toBe('reclaimed');
  });

  it('does not invent a fill amount for a cleared partial lineage without payback evidence', () => {
    expect(
      derive({
        tracking: tracking({ state: 'reclaimed', currentDepth: 1, remainingOffered: 0n, remainingRequested: 0n })
      }).filledAmount
    ).toBeUndefined();
  });

  it('says nothing it cannot support when neither signal has answered', () => {
    expect(derive()).toEqual({
      orderState: null,
      filledAmount: undefined,
      isPartialFill: false,
      settlementFound: false,
      offerClaimRoute: false,
      offerCancel: false,
      reclaimPending: false
    });
  });

  it('lets a terminal lineage outrank a settle-tagged consume', () => {
    // An expiry batch carrying any payback is tagged 'settle', so the local
    // stamp alone announced a 40%-filled expired order as "Filled".
    const view = derive({
      tracking: tracking({ state: 'reclaimed', remainingRequested: 600n }),
      settlement: settlement({ settled: ['0xnote1'], settledTransactions: [consume({ amount: 400n })] })
    });

    expect(view.orderState).toBe('reclaimed');
    expect(view.filledAmount).toBe(400n);
    expect(view.isPartialFill).toBe(true);
  });

  describe('fill target', () => {
    // 1000 requested at 100 bps: the order is filled once ceil(1000 × 0.99) = 990 arrives.
    it('calls an open order that received requested × (1 − slippage) filled, not partial, and offers no cancel', () => {
      const view = derive({ slippageBps: 100, tracking: tracking({ remainingRequested: 10n }) });

      expect(view.orderState).toBe('filled');
      expect(view.filledAmount).toBe(990n);
      expect(view.isPartialFill).toBe(false);
      expect(view.offerCancel).toBe(false);
      expect(view.reclaimPending).toBe(false);
    });

    it('keeps an order one unit short of the target open and partial', () => {
      const view = derive({ slippageBps: 100, tracking: tracking({ remainingRequested: 11n }) });

      expect(view.orderState).toBe('active');
      expect(view.isPartialFill).toBe(true);
      expect(view.offerCancel).toBe(true);
    });

    it('needs the full amount when the order stored no slippage', () => {
      const view = derive({ tracking: tracking({ remainingRequested: 1n }) });

      expect(view.orderState).toBe('active');
      expect(view.isPartialFill).toBe(true);
    });

    it('still calls an expired order that reached the target filled once its remainder came back', () => {
      const tip = consume({
        id: 'local-row-2',
        transactionId: '0xchain2',
        noteIds: ['0xtip'],
        amount: 4n,
        faucetId: OFFERED_FAUCET
      });
      const view = derive({
        slippageBps: 100,
        tracking: tracking({ state: 'reclaimed', remainingRequested: 10n, remainingOffered: 4n }),
        settlement: settlement({
          settled: ['0xnote1'],
          settledTransactions: [consume({ amount: 990n })],
          reclaimed: ['0xtip'],
          reclaimedTransactions: [tip]
        }),
        nowSeconds: 1_700_000_200
      });

      expect(view.orderState).toBe('filled');
      expect(view.filledAmount).toBe(990n);
      expect(view.isPartialFill).toBe(false);
      // The reclaim is on the receipt's own rows, and nothing is left owed or claimable.
      expect(view.settlementFound).toBe(true);
      expect(view.reclaimPending).toBe(false);
      expect(view.offerCancel).toBe(false);
      expect(view.offerClaimRoute).toBe(false);
    });

    it('never calls an order filled with nothing received', () => {
      const view = derive({ requestedAmount: 1n, slippageBps: 100, tracking: tracking({ remainingRequested: 1n }) });

      expect(view.orderState).toBe('active');
    });
  });

  it('covers the lineage lag with the local stamp while the order reads active', () => {
    const view = derive({
      tracking: tracking({ remainingRequested: 1000n }),
      settlement: settlement({ settled: ['0xnote1'], settledTransactions: [consume({ amount: 1000n })] })
    });

    expect(view.orderState).toBe('filled');
    expect(view.filledAmount).toBe(1000n);
    expect(view.isPartialFill).toBe(false);
  });

  it('prefers a settle consume over a reclaim one for an order carrying both', () => {
    // Matches `repairSettlementStamp`: paybacks settled on one tick, the tip
    // reclaimed on another.
    const view = derive({
      settlement: settlement({
        settled: ['0xnote1'],
        reclaimed: ['0xnote2'],
        settledTransactions: [consume()],
        reclaimedTransactions: [consume({ faucetId: OFFERED_FAUCET })]
      })
    });

    expect(view.orderState).toBe('filled');
  });

  it('counts a consume row with no note ids as the settlement it is', () => {
    // The two are built together, but a consume recorded with no note ids yields
    // a row and no id — and a receipt that renders a fill row while reporting no
    // settlement found, which also defeated the bound on the lineage poll.
    const view = derive({ settlement: settlement({ settledTransactions: [consume({ noteIds: [] })] }) });

    expect(view.settlementFound).toBe(true);
    // A SETTLE row, so a fill. Reading the ids alone called this a reclaim, so
    // the receipt reported 400 arriving and the remainder going back at once.
    expect(view.orderState).toBe('filled');
    expect(view.filledAmount).toBe(400n);
  });

  it('reads a reclaim row as a reclaim', () => {
    const view = derive({
      settlement: settlement({ reclaimed: ['0xnote1'], reclaimedTransactions: [consume()] })
    });

    expect(view.orderState).toBe('reclaimed');
  });

  it('will not report more arriving than was ever requested', () => {
    // A "Claim All" tap can batch an unclassified payback in with unrelated
    // notes of the same token; settlement then tags that whole row, and the
    // row's aggregate amount covers all of them. Reported as-is, the receipt
    // announced "1800 of 1000" at 100%, labelled Filled, on an open order.
    const view = derive({
      tracking: tracking({ remainingRequested: 800n }),
      settlement: settlement({ settled: ['0xnote1'], settledTransactions: [consume({ amount: 1800n })] })
    });

    // The authoritative lineage figure stands, and the partial qualifier keeps
    // the label honest — the local settle stamp still covers the lineage's lag,
    // and 'active' and 'filled' both read "partially filled" once it does.
    expect(view.filledAmount).toBe(200n);
    expect(view.isPartialFill).toBe(true);
  });

  it('shows a fill above the request on a device that has no lineage for the order (multi-device)', () => {
    // The device that did not place the order has only the claim rows from the backup. The solver paid 1_000_925 for
    // a request of 1_000_425, and the receipt showed no fill at all.
    const paid = consume({ amount: 1_000_925n, paybackAmount: 1_000_925n });
    const view = derive({
      requestedAmount: 1_000_425n,
      settlement: settlement({ settled: ['0xnote1'], settledTransactions: [paid] })
    });

    expect(view.filledAmount).toBe(1_000_925n);
    expect(view.orderState).toBe('filled');
    expect(view.isPartialFill).toBe(false);
  });

  it('still shows no fill above the request when the claim has no recorded payback amounts', () => {
    const view = derive({
      requestedAmount: 1_000_425n,
      settlement: settlement({ settled: ['0xnote1'], settledTransactions: [consume({ amount: 1_000_925n })] })
    });

    expect(view.filledAmount).toBeUndefined();
  });

  it('reports nothing filled, not a negative fill, when more is owed than was asked', () => {
    const view = derive({ tracking: tracking({ remainingRequested: 1500n }) });

    expect(view.filledAmount).toBe(0n);
    expect(view.isPartialFill).toBe(false);
  });

  it('will not call an unknown fill partial', () => {
    const view = derive({ requestedAmount: undefined, tracking: tracking({ remainingRequested: 600n }) });

    expect(view.filledAmount).toBeUndefined();
    expect(view.isPartialFill).toBe(false);
  });

  describe('claim route', () => {
    it('is withheld while the wallet will collect the notes itself', () => {
      expect(derive({ tracking: tracking() }).offerClaimRoute).toBe(false);
    });

    it('is offered when the user chose to claim manually', () => {
      expect(derive({ autoConsume: false, tracking: tracking() }).offerClaimRoute).toBe(true);
    });

    it('is offered for an order the wallet will never expire on its own', () => {
      // `reconcileSwapOrderNotes` declines an order that is still active and not
      // yet expired; without an `expiresAt` it is never deemed expired, so those
      // notes wait forever unless the user is pointed at them.
      expect(derive({ expiresAt: null, tracking: tracking() }).offerClaimRoute).toBe(true);
      // A terminal order needs no expiry — its paybacks are claimed either way.
      expect(derive({ expiresAt: null, tracking: tracking({ state: 'filled' }) }).offerClaimRoute).toBe(false);
    });

    it('survives the order reaching filled with its paybacks unconsumed', () => {
      expect(
        derive({ autoConsume: false, tracking: tracking({ state: 'filled', remainingRequested: 0n }) }).offerClaimRoute
      ).toBe(true);
    });

    it('is withdrawn once a settlement has actually been observed', () => {
      const view = derive({
        autoConsume: false,
        settlement: settlement({ settled: ['0xnote1'], settledTransactions: [consume()] })
      });

      expect(view.offerClaimRoute).toBe(false);
    });

    it('survives a reclaim that still matched something', () => {
      // A reclaim is a statement about the offered TIP; the paybacks carrying
      // whatever was matched are an independent P2ID chain, and Pending Notes
      // claims per group — so the tip can come back with paybacks left sitting.
      const view = derive({
        autoConsume: false,
        tracking: tracking({ state: 'reclaimed', remainingRequested: 600n })
      });

      expect(view.filledAmount).toBe(400n);
      expect(view.offerClaimRoute).toBe(true);
    });

    it('survives the wallet returning the remainder of a partly filled order with Auto accept off (#2635)', () => {
      const view = derive({
        autoConsume: false,
        tracking: tracking({ state: 'reclaimed', remainingRequested: 600n }),
        settlement: settlement({ reclaimed: ['0xtip'] })
      });

      expect(view.settlementFound).toBe(true);
      expect(view.offerClaimRoute).toBe(true);
    });

    it('is withheld from a reclaim that is known to have matched nothing', () => {
      const view = derive({
        autoConsume: false,
        tracking: tracking({ state: 'reclaimed', remainingRequested: 1000n })
      });

      expect(view.filledAmount).toBe(0n);
      expect(view.offerClaimRoute).toBe(false);
    });

    it('is offered for an unresolvable lineage, because stranding funds is worse', () => {
      expect(derive({ autoConsume: false, tracking: null }).offerClaimRoute).toBe(true);
    });
  });

  describe('cancelling a live order', () => {
    it('is offered while the order is open and the wallet is the one that will reclaim it', () => {
      const view = derive({ tracking: tracking({ state: 'active' }) });

      expect(view.offerCancel).toBe(true);
      expect(view.reclaimPending).toBe(false);
    });

    it('is withheld from an order that is no longer open', () => {
      // Nothing is left on offer, so bringing the expiry forward would reclaim
      // nothing while reading as though it had undone the swap.
      expect(derive({ tracking: tracking({ state: 'filled', remainingRequested: 0n }) }).offerCancel).toBe(false);
      expect(derive({ tracking: tracking({ state: 'reclaimed' }) }).offerCancel).toBe(false);
    });

    it('is withheld while the lineage cannot say whether the order is still open', () => {
      // An unresolvable lineage cannot tell an open order from one that settled
      // while the wallet was away.
      expect(derive({ tracking: null }).offerCancel).toBe(false);
    });

    it('does not depend on Auto accept, which decides only who claims the paybacks (#2635)', () => {
      const open = derive({ autoConsume: false, tracking: tracking({ state: 'active' }) });
      expect(open.offerCancel).toBe(true);
      expect(open.reclaimPending).toBe(false);

      const lapsed = derive({
        autoConsume: false,
        tracking: tracking({ state: 'active' }),
        nowSeconds: 1_700_000_120
      });
      expect(lapsed.offerCancel).toBe(false);
      expect(lapsed.reclaimPending).toBe(true);
    });

    it('becomes the reclaim notice once the expiry has lapsed', () => {
      // The state a successful Cancel lands in, and the state a natural expiry
      // lands in: one fact about the row, so one rendering.
      const view = derive({ tracking: tracking({ state: 'active' }), nowSeconds: 1_700_000_120 });

      expect(view.offerCancel).toBe(false);
      expect(view.reclaimPending).toBe(true);
    });

    it('is offered for an order carrying no expiry at all', () => {
      // Nothing will ever deem it expired, so it waits forever; the stamp the
      // Cancel writes is the only thing that can end it.
      const view = derive({ tracking: tracking({ state: 'active' }), expiresAt: null });

      expect(view.offerCancel).toBe(true);
      expect(view.reclaimPending).toBe(false);
    });
  });
  describe('cancelling a recovered order', () => {
    // Recovery records Auto accept off, and the one thing the wallet does for such an order is return it on this
    // wallet's Cancel (#1487). Its lineage is the node's answer about the order note.
    it('is offered while the node says the order note is open', () => {
      const view = derive({ recovered: true, autoConsume: false, expiresAt: null, tracking: tracking() });

      expect(view.offerCancel).toBe(true);
      expect(view.reclaimPending).toBe(false);
      expect(view.filledAmount).toBe(0n);
    });

    it('becomes the reclaim notice once the Cancel brought its expiry forward', () => {
      const view = derive({ recovered: true, autoConsume: false, expiresAt: 1_700_000_000, tracking: tracking() });

      expect(view.offerCancel).toBe(false);
      expect(view.reclaimPending).toBe(true);
    });

    it('is withheld while the node has not answered', () => {
      expect(derive({ recovered: true, autoConsume: false, expiresAt: null, tracking: null }).offerCancel).toBe(false);
    });
  });

  // A recovered order's linked payout may be a partial fill's while its remainder is still on offer, so whether it is
  // open is its lineage's alone to say (#1487).
  describe("a recovered order's state", () => {
    const partial = tracking({ currentDepth: 1, remainingOffered: 600n, remainingRequested: 600n });
    const linkedPayout = settlement({ settled: ['0xnote1'], settledTransactions: [consume()] });
    const recovered = { recovered: true, autoConsume: false, expiresAt: null, settlement: linkedPayout };

    it('stays active, with Cancel, over a linked settled payout while its lineage is open', () => {
      const view = derive({ ...recovered, tracking: partial });

      expect(view.orderState).toBe('active');
      expect(view.offerCancel).toBe(true);
      expect(view.filledAmount).toBe(400n);
      expect(view.isPartialFill).toBe(true);
      expect(view.settlementFound).toBe(true);
    });

    it('is unresolved, with no Cancel, while the node has not answered', () => {
      const view = derive({ ...recovered, tracking: null });

      expect(view.orderState).toBeNull();
      expect(view.offerCancel).toBe(false);
      expect(view.filledAmount).toBe(400n);
    });

    it('leaves a live order reading filled over the same payout, which covers its lineage lag', () => {
      const view = derive({ tracking: partial, settlement: linkedPayout });

      expect(view.orderState).toBe('filled');
      expect(view.offerCancel).toBe(false);
    });
  });
});
