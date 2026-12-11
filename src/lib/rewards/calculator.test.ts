import {
  AT_RISK_WINDOW_MS,
  computeSeasonalRewards,
  DAILY_BASE_CAPS,
  FLAT_REWARDS,
  MAX_MULTIPLIER_BPS,
  streakBonusBpsForWeeks
} from './calculator';
import { computeEffectiveBuilderFee } from './fee-tier';
import { DAY_MS, SEASON_1_START_MS, SEASON_DURATION_MS } from './seasons';

jest.mock('./fee-tier', () => {
  const actual = jest.requireActual('./fee-tier');
  return {
    ...actual,
    computeEffectiveBuilderFee: jest.fn(actual.computeEffectiveBuilderFee)
  };
});

const S1 = SEASON_1_START_MS;
const ONE_HOUR = 3_600_000;

describe('rewards/calculator (economics & anti-Sybil proofs)', () => {
  it('enforces per-order minimums, piecewise brackets, daily caps, and additive 1.70x ceiling', () => {
    const t0 = S1 + 12 * ONE_HOUR;
    const res = computeSeasonalRewards({
      events: [
        // Dust perps order (< $10) rejected even with multiple tiny parts
        {
          kind: 'perps-fill',
          id: 'p-dust',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 1,
          coin: 'ETH',
          side: 'B',
          dir: 'Open Long',
          notionalUsd: 9.99,
          feeUsd: 0.05,
          settledAt: t0
        },
        // Split partial fill ($6 + $6 = $12 >= $10) both accepted
        {
          kind: 'perps-fill',
          id: 'p-split-1',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 2,
          coin: 'BTC',
          side: 'B',
          dir: 'Open Long',
          notionalUsd: 6,
          feeUsd: 0.01,
          settledAt: t0 + 10_000
        },
        {
          kind: 'perps-fill',
          id: 'p-split-2',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 2,
          coin: 'BTC',
          side: 'B',
          dir: 'Open Long',
          notionalUsd: 6,
          feeUsd: 0.01,
          settledAt: t0 + 11_000
        },
        // Massive trade exceeding daily Perps base cap (2,000 raw pts)
        {
          kind: 'perps-fill',
          id: 'p-whale',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 3,
          coin: 'SOL',
          side: 'B',
          dir: 'Open Long',
          notionalUsd: 500_000,
          feeUsd: 200,
          settledAt: t0 + 5 * 60_000
        },
        // ReduceOnly close / liquidation earns points when >=$10 but zero builder fee savings
        {
          kind: 'perps-fill',
          id: 'p-close',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 4,
          coin: 'ETH',
          side: 'A',
          dir: 'Close Long',
          notionalUsd: 1000,
          feeUsd: 0.5,
          settledAt: t0 + 15 * 60_000
        }
      ],
      nowMs: t0 + 20 * 60_000,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0,
      perpsMaxBuilderFeeBps: 5
    });

    const dust = res.receipts.find(r => r.id === 'p-dust');
    expect(dust?.statusReason).toBe('below-floor');
    expect(dust?.creditedPoints).toBe(0);
    expect(dust?.meta).toEqual({
      coin: 'ETH',
      oid: 1,
      burnerLower: '0xb0',
      side: 'B',
      dir: 'Open Long',
      feeUsd: 0.05
    });

    const whale = res.receipts.find(r => r.id === 'p-whale');
    expect(whale?.rawPoints).toBeLessThanOrEqual(DAILY_BASE_CAPS.perps);

    const closed = res.receipts.find(r => r.id === 'p-close');
    expect(closed?.statusReason).toBe('daily-cap');

    // Multiplier cap never exceeds 1.70x (10_000 + 5_000 + 2_000 = 17_000 bps)
    expect(streakBonusBpsForWeeks(0)).toBe(0);
    expect(streakBonusBpsForWeeks(1)).toBe(0);
    expect(streakBonusBpsForWeeks(2)).toBe(1_000);
    expect(streakBonusBpsForWeeks(6)).toBe(5_000);
    expect(streakBonusBpsForWeeks(20)).toBe(5_000);
    expect(res.state.streak.multiplierBps).toBeLessThanOrEqual(MAX_MULTIPLIER_BPS);
  });

  it('penalizes cross-burner Perps churn, 0-fee trades, Predictions <6h hedge/flip, and PSWAP same-day cycles', () => {
    const t0 = S1 + DAY_MS + 10 * ONE_HOUR;
    const res = computeSeasonalRewards({
      events: [
        // Perps: Burner 0 buys ETH, 90s later Burner 1 sells ETH + zero maker fee => 0.25 * 0.5 = 0.125 penalty
        {
          kind: 'perps-fill',
          id: 'perp-open',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 10,
          coin: 'ETH',
          side: 'B',
          dir: 'Open Long',
          notionalUsd: 1_000,
          feeUsd: 0.4,
          settledAt: t0
        },
        {
          kind: 'perps-fill',
          id: 'perp-churn',
          accountId: 'acc1',
          burnerLower: '0xb1',
          oid: 11,
          coin: 'ETH',
          side: 'A',
          dir: 'Open Short',
          notionalUsd: 1_000,
          feeUsd: 0,
          settledAt: t0 + 90_000
        },
        // Predictions: Buy Yes on outcome 7, then Buy No on outcome 7 within 6h => 0.25x penalty, and respects min $5 floor
        {
          kind: 'pred-fill',
          id: 'pred-1',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 20,
          outcomeId: 7,
          outcomeSide: 0,
          action: 'buy',
          notionalUsd: 100,
          settledAt: t0,
          minOrderNotionalUsd: 1 // Must still enforce $5 global floor
        },
        {
          kind: 'pred-fill',
          id: 'pred-dust-override',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 21,
          outcomeId: 7,
          outcomeSide: 0,
          action: 'buy',
          notionalUsd: 3,
          settledAt: t0 + 1_000,
          minOrderNotionalUsd: 1
        },
        {
          kind: 'pred-fill',
          id: 'pred-hedge',
          accountId: 'acc1',
          burnerLower: '0xb1',
          oid: 22,
          outcomeId: 7,
          outcomeSide: 1,
          action: 'buy',
          notionalUsd: 100,
          settledAt: t0 + 2 * ONE_HOUR
        },
        // PSWAP swap cycle: swap A->B then B->A same UTC day => 0.25x penalty
        {
          kind: 'swap',
          id: 'sw-ab',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xB',
          notionalUsd: 100,
          settledAt: t0
        },
        {
          kind: 'swap',
          id: 'sw-ba',
          accountId: 'acc1',
          offeredFaucetId: '0xB',
          requestedFaucetId: '0xA',
          notionalUsd: 100,
          settledAt: t0 + 1_000
        }
      ],
      nowMs: t0 + 3 * ONE_HOUR,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0
    });

    const churn = res.receipts.find(r => r.id === 'perp-churn');
    expect(churn?.penaltyFactor).toBe(0.125);
    expect(churn?.statusReason).toBe('wash-penalty');

    const predDust = res.receipts.find(r => r.id === 'pred-dust-override');
    expect(predDust?.statusReason).toBe('below-floor');
    expect(predDust?.meta).toEqual({
      outcomeId: 7,
      action: 'buy',
      burnerLower: '0xb0',
      oid: 21,
      outcomeSide: 0,
      minOrderNotionalUsd: 1
    });

    const hedge = res.receipts.find(r => r.id === 'pred-hedge');
    expect(hedge?.penaltyFactor).toBe(0.25);
    expect(hedge?.statusReason).toBe('wash-penalty');

    const swBa = res.receipts.find(r => r.id === 'sw-ba');
    expect(swBa?.penaltyFactor).toBe(0.25);
    expect(swBa?.rawPoints).toBe(6); // floor(25 * 0.25)
  });

  it('dedupes multi-burner pred-outcome wins wallet-wide & enforces net-profit + ROI gates', () => {
    const t0 = S1 + 2 * DAY_MS;
    const res = computeSeasonalRewards({
      events: [
        {
          kind: 'pred-outcome',
          id: 'po-b0',
          accountId: 'acc1',
          burnerLower: '0xb0',
          outcomeId: 42,
          totalCostUsd: 10,
          netProfitUsd: 5,
          settledAt: t0
        },
        {
          kind: 'pred-outcome',
          id: 'po-b1',
          accountId: 'acc1',
          burnerLower: '0xb1',
          outcomeId: 42,
          totalCostUsd: 10,
          netProfitUsd: -1, // Combined = $4 on $20 cost = 20% ROI >= 15%, 1 single payout
          settledAt: t0 + 1_000
        },
        {
          kind: 'pred-outcome',
          id: 'po-low-roi',
          accountId: 'acc1',
          burnerLower: '0xb0',
          outcomeId: 43,
          totalCostUsd: 100,
          netProfitUsd: 5, // 5% ROI < 15% rejected
          settledAt: t0 + 2_000
        }
      ],
      nowMs: t0 + ONE_HOUR,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0
    });

    const win42 = res.receipts.filter(r => r.id === 'pred-win:42');
    expect(win42).toHaveLength(1);
    expect(win42[0]?.rawPoints).toBe(FLAT_REWARDS.predWin);

    const lowRoi = res.receipts.find(r => r.id === 'pred-win:43');
    expect(lowRoi?.statusReason).toBe('roi-below-threshold');
    expect(lowRoi?.creditedPoints).toBe(0);
  });

  it('enforces Earn Net-Deposit HWM (scoped to active season) & FIFO-aged Earn Hold surviving later full withdrawal', () => {
    // Deposit $100 on S1 Day 1 (2026-10-01 Thu -> week W40), add $1000 on Oct 11 (Day 7 of W41),
    // hold cleanly through W42 (zero new deposits in W42 -> Earn Hold W42 credited WITHOUT granting W42 streak!),
    // then withdraw EVERYTHING on Oct 22 (W43). Both W41 and W42 Earn Hold receipts MUST survive!
    const oct1 = S1 + 1_000;
    const oct11 = Date.UTC(2026, 9, 11, 12, 0); // Sunday of 2026-W41
    const oct22 = Date.UTC(2026, 9, 22, 12, 0); // Thursday of 2026-W43
    const oct28 = Date.UTC(2026, 9, 28, 12, 0);

    const res = computeSeasonalRewards({
      events: [
        // Pre-season Earn balance must NOT give inflated HWM bonus in S1
        { kind: 'earn-deposit', id: 'ed-pre', accountId: 'acc1', notionalUsd: 1000, settledAt: S1 - 5 * DAY_MS },
        { kind: 'earn-deposit', id: 'ed-1', accountId: 'acc1', notionalUsd: 100, settledAt: oct1 },
        { kind: 'earn-withdraw', id: 'ew-1', accountId: 'acc1', notionalUsd: 100, settledAt: oct1 + ONE_HOUR },
        // Redepositing $100 must yield 0 net-new HWM points
        { kind: 'earn-deposit', id: 'ed-re', accountId: 'acc1', notionalUsd: 100, settledAt: oct1 + 2 * ONE_HOUR },
        // Deposit $1000 right before W41 closes (cannot earn W41 hold bonus for the fresh $1000, WILL count for W42 hold)
        { kind: 'earn-deposit', id: 'ed-late', accountId: 'acc1', notionalUsd: 1000, settledAt: oct11 },
        // Full withdrawal later in W43 must NOT erase earned W41/W42 Earn Hold receipts!
        { kind: 'earn-withdraw', id: 'ew-all', accountId: 'acc1', notionalUsd: 5000, settledAt: oct22 }
      ],
      nowMs: oct28,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0
    });

    expect(res.receipts.find(r => r.id === 'ed-1')?.rawPoints).toBe(10); // $100 -> 10 pts (pre-season excluded!)
    expect(res.receipts.find(r => r.id === 'ed-re')?.statusReason).toBe('net-flow-zero');

    const holdW41 = res.receipts.find(r => r.id === 'earn-hold:season-1:2026-W41');
    expect(holdW41).toBeDefined();
    // Only pre-season $1000 + oct1 $100 were aged before W41 Monday (ed-late $1000 added Oct 11 was NOT held 7d!)
    expect(holdW41?.notionalUsd).toBe(1100);

    const holdW42 = res.receipts.find(r => r.id === 'earn-hold:season-1:2026-W42');
    expect(holdW42).toBeDefined();
    expect(holdW41).toMatchObject({ rawPoints: 180, creditedPoints: 216 });
    expect(holdW42).toMatchObject({ notionalUsd: 2100, rawPoints: 230, creditedPoints: 241 });
    // Earn Hold in W42 does NOT grant a W42 streak week when zero user-initiated moves occurred in W42!
    expect(res.state.streak.lastActiveWeek).toBe('2026-W41');
  });

  it('enforces Bridge 7d net-inflow guard, external Send recipient dedupe, and clock-backdating defense', () => {
    const t0 = S1 + 3 * DAY_MS;
    const res = computeSeasonalRewards({
      events: [
        { kind: 'bridge-out', id: 'bo-1', accountId: 'acc1', notionalUsd: 500, settledAt: t0 },
        { kind: 'bridge-in', id: 'bi-1', accountId: 'acc1', notionalUsd: 500, settledAt: t0 + DAY_MS },
        { kind: 'bridge-in', id: 'bi-2', accountId: 'acc1', notionalUsd: 200, settledAt: t0 + 8 * DAY_MS },
        { kind: 'send', id: 'snd-1', accountId: 'acc1', recipientKey: 'miden1bob', notionalUsd: 10, settledAt: t0 },
        {
          kind: 'send',
          id: 'snd-2',
          accountId: 'acc1',
          recipientKey: 'MIDEN1BOB',
          notionalUsd: 10,
          settledAt: t0 + ONE_HOUR
        }
      ],
      // OS clock spoofed backwards BEFORE highWaterNowMs
      nowMs: S1 - DAY_MS,
      highWaterNowMs: t0 + 10 * DAY_MS,
      claimedQuestKeys: {},
      questPointsInSeason: 0
    });

    expect(res.receipts.find(r => r.id === 'bo-1')?.creditedPoints).toBe(0);
    expect(res.receipts.find(r => r.id === 'bi-1')?.statusReason).toBe('net-flow-zero');
    expect(res.receipts.find(r => r.id === 'bi-2')?.rawPoints).toBe(40); // $200 outside 7d window
    expect(res.receipts.find(r => r.id === 'snd-1')?.rawPoints).toBe(FLAT_REWARDS.send);
    expect(res.receipts.find(r => r.id === 'snd-2')?.statusReason).toBe('weekly-cap');
    expect(res.allTimeTrustedHighWaterMs).toBe(t0 + 10 * DAY_MS);
  });

  it('maintains temporal causality for quest claims, freezes Streaks via Shields, and enforces Season 2 carryover', () => {
    // Week 40: Earn 450 pts -> starter. Week 41: swap 100 pts (reaches 500 -> Bronze +1 shield).
    // Later quest claimed ONLY at Week 43 -> cannot retroactively boost Week 41 swap multiplier!
    const w40 = Date.UTC(2026, 9, 2, 12, 0);
    const w41 = Date.UTC(2026, 9, 7, 12, 0);
    // Skip W42 (gap = 2 from W41 -> uses Bronze Shield, freezes streak at 2 without incrementing!)
    const w43 = Date.UTC(2026, 9, 21, 12, 0);
    const w43Claim = w43 + ONE_HOUR;
    // Also test atRisk within 48h of Sunday end
    const w43Sun = Date.UTC(2026, 9, 25, 12, 0);

    const res = computeSeasonalRewards({
      events: [
        {
          kind: 'swap',
          id: 'sw1',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xB',
          notionalUsd: 2_000,
          settledAt: w40
        },
        {
          kind: 'swap',
          id: 'sw2',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xC',
          notionalUsd: 200,
          settledAt: w41
        },
        { kind: 'send', id: 'sn3', accountId: 'acc1', recipientKey: '0xrec', notionalUsd: 10, settledAt: w43 }
      ],
      nowMs: w43Sun + 7 * DAY_MS, // Next week W44 Sunday evening (<48h to end) with no W44 trade yet -> atRisk!
      highWaterNowMs: 0,
      claimedQuestKeys: { 'season-1:late-quest': w43Claim },
      claimedQuestPointsByKey: { 'season-1:late-quest': 10_000 },
      questPointsInSeason: 0
    });

    // At w40: sw1 scored at Starter 1.00x (late-quest was NOT claimed yet!) -> floor(250 + 100 = 350) -> no premature Gold boost!
    const sw1 = res.receipts.find(r => r.id === 'sw1');
    expect(sw1?.creditedPoints).toBe(350);
    // Shield granted at w41/w43, used at W43 gap=2? Wait: at W40 sw1=350 (Starter, 0 shields), W41 sw2=+50=400 (Starter, 0 shields!) -> no shield yet, so gap=2 resets streak to 1!
    // Check streak was 1 at w43, then at W44 Sunday evening (gap=1, <48h left), atRisk === true!
    expect(AT_RISK_WINDOW_MS).toBe(48 * ONE_HOUR);
    expect(res.state.streak.atRisk).toBe(true);
    expect(res.state.tierId).toBe('gold'); // 350 + 50 + 20 + 10_000 = 10,420 -> Gold!

    // Now test Season 2 carryover grace (14d after S1 end) with Gold prev archive -> carries Silver fee tier + 1 carryover shield
    const s2Start = SEASON_1_START_MS + SEASON_DURATION_MS + DAY_MS;
    const s2Res = computeSeasonalRewards({
      events: [
        {
          kind: 'perps-fill',
          id: 's2-p1',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 1,
          coin: 'ETH',
          side: 'B',
          dir: 'Open Long',
          notionalUsd: 10_000,
          feeUsd: 3,
          settledAt: s2Start
        }
      ],
      nowMs: s2Start + ONE_HOUR,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0,
      perpsMaxBuilderFeeBps: 5,
      prevSeasonArchive: {
        seasonId: 'season-1',
        seasonNumber: 1,
        startsAt: SEASON_1_START_MS,
        endsAt: SEASON_1_START_MS + SEASON_DURATION_MS,
        totalPoints: 12_000,
        volumePoints: 10_000,
        questPoints: 2_000,
        bonusPoints: 0,
        peakTierId: 'gold',
        longestStreakWeeks: 5,
        estimatedFeesSavedUsd: 40,
        archivedAt: SEASON_1_START_MS + SEASON_DURATION_MS
      }
    });

    expect(s2Res.state.tierId).toBe('bronze'); // only s2-p1 volume
    expect(s2Res.state.carryoverTierId).toBe('silver');
    expect(s2Res.state.feeTierId).toBe('silver'); // carries Silver fee tier!
    expect(s2Res.state.streak.shieldsHeld).toBe(2); // 1 carryover shield + 1 Bronze tier shield
    expect(s2Res.state.estimatedFeesSavedUsd).toBeGreaterThan(0);
  });

  it('blocks dead streak multiplier on passive earn-hold, blocks prior-season longestStreak leak, blocks midnight swap wrap & expired-streak shield resurrection, and normalizes canonical pillars', () => {
    // Prior 4 consecutive weeks before S1 must NOT leak into S1 state.streak.longestWeeks before an S1 move
    const preWeeks = [S1 - 24 * DAY_MS, S1 - 17 * DAY_MS, S1 - 10 * DAY_MS, S1 - 3 * DAY_MS];
    const day1 = computeSeasonalRewards({
      events: preWeeks.map((t, i) => ({
        kind: 'swap' as const,
        id: `pre-${i}`,
        accountId: 'acc1',
        offeredFaucetId: '0xA',
        requestedFaucetId: '0xB',
        notionalUsd: 20,
        settledAt: t
      })),
      nowMs: S1 + ONE_HOUR,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0
    });
    expect(day1.state.streak.longestWeeks).toBe(0);

    // Late quest claim after missing a week (gap === 2, 0 shields) must NOT resurrect expired streak
    const w40 = Date.UTC(2026, 9, 2, 12, 0);
    const w42Claim = Date.UTC(2026, 9, 14, 12, 0); // Gap=2 from W40 with 0 shields at claim time
    const w42Trade = Date.UTC(2026, 9, 15, 12, 0);
    const lateClaimRes = computeSeasonalRewards({
      events: [
        {
          kind: 'swap',
          id: 'sw-w40',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xB',
          notionalUsd: 50,
          settledAt: w40
        },
        {
          kind: 'swap',
          id: 'sw-w42',
          accountId: 'acc1',
          offeredFaucetId: '0xC',
          requestedFaucetId: '0xD',
          notionalUsd: 50,
          settledAt: w42Trade
        }
      ],
      nowMs: w42Trade + ONE_HOUR,
      highWaterNowMs: 0,
      claimedQuestKeys: { 'season-1:q-late': w42Claim },
      claimedQuestPointsByKey: { 'season-1:q-late': 600 }, // Unlocks Bronze (+1 shield) IN W42 AFTER W41 was missed!
      questPointsInSeason: 0
    });
    expect(lateClaimRes.state.streak).toMatchObject({ currentWeeks: 1, shieldsHeld: 1 });

    // UTC-midnight 23:59 -> 00:01 swap wrap + 3-hop cycle penalized at 0.25x, and canonical pillars merge pred+pred-win
    const wrapEndOfDay = Date.UTC(2026, 9, 2, 23, 59, 0);
    const wrapNextDay = Date.UTC(2026, 9, 3, 0, 1, 0);
    const antiWashRes = computeSeasonalRewards({
      events: [
        {
          kind: 'swap',
          id: 'w1',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xB',
          notionalUsd: 100,
          settledAt: wrapEndOfDay
        },
        {
          kind: 'swap',
          id: 'w2',
          accountId: 'acc1',
          offeredFaucetId: '0xB',
          requestedFaucetId: '0xA',
          notionalUsd: 100,
          settledAt: wrapNextDay
        },
        {
          kind: 'pred-fill',
          id: 'pf1',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 1,
          outcomeId: 3,
          outcomeSide: 0,
          action: 'buy',
          notionalUsd: 10,
          settledAt: wrapNextDay
        },
        {
          kind: 'pred-outcome',
          id: 'po1',
          accountId: 'acc1',
          burnerLower: '0xb0',
          outcomeId: 3,
          totalCostUsd: 10,
          netProfitUsd: 5,
          settledAt: wrapNextDay + 1_000
        },
        // Dust & 0-net bridge must NOT pollute quest volume metrics
        {
          kind: 'swap',
          id: 'dust',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xC',
          notionalUsd: 1,
          settledAt: wrapNextDay + 2_000
        },
        { kind: 'bridge-out', id: 'bo', accountId: 'acc1', notionalUsd: 500, settledAt: wrapNextDay },
        { kind: 'bridge-in', id: 'bi-gross', accountId: 'acc1', notionalUsd: 510, settledAt: wrapNextDay + 3_000 }
      ],
      nowMs: wrapNextDay + ONE_HOUR,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0
    });
    expect(antiWashRes.receipts.find(r => r.id === 'w2')?.penaltyFactor).toBe(0.25);
    expect(antiWashRes.metrics.swapVolumeUsd).toBe(200); // $1 dust excluded
    expect(antiWashRes.metrics.bridgeInVolumeUsd).toBe(10); // Net inflow $10, not $510 gross!
    expect(antiWashRes.metrics.activePillarsInSeason.filter(p => p === 'predictions')).toHaveLength(1);
    expect(antiWashRes.metrics.activePillarsInSeason).toHaveLength(3); // swap, predictions, bridge-in
  });

  it('spends an earned shield to preserve a two-week streak after a missed week', () => {
    const firstWeek = S1 + DAY_MS;
    const nextWeek = firstWeek + 7 * DAY_MS;
    const returnWeek = nextWeek + 14 * DAY_MS;
    const events = [firstWeek, nextWeek, returnWeek].map((settledAt, index) => ({
      kind: 'swap' as const,
      id: `shield-trade-${index}`,
      accountId: 'acc1',
      offeredFaucetId: '0xA',
      requestedFaucetId: '0xB',
      notionalUsd: 50,
      settledAt
    }));
    const result = computeSeasonalRewards({
      events,
      nowMs: returnWeek + ONE_HOUR,
      highWaterNowMs: 0,
      claimedQuestKeys: { 'season-1:q-early': firstWeek - 1_000 },
      claimedQuestPointsByKey: { 'season-1:q-early': 600 },
      questPointsInSeason: 0
    });

    expect(result.state.streak).toMatchObject({
      currentWeeks: 2,
      lastActiveWeek: '2026-W43',
      shieldsHeld: 0,
      shieldsGrantedTiers: ['season-1:bronze']
    });
  });

  it('covers remaining vertical caps, unpriced fail-closed guards, FIFO earn tranches, carryover starter, questPointsInSeason fallback, and streak decay paths', () => {
    expect(streakBonusBpsForWeeks(0)).toBe(0);
    expect(streakBonusBpsForWeeks(Number.NaN)).toBe(0);

    const w1 = S1 + 12 * ONE_HOUR;
    const w2 = w1 + 7 * DAY_MS;

    // Prior-season qualifying events of every kind + gap >= 2 + season-2 carryover with starter prevArchive (0 shields)
    const s2Time = S1 + SEASON_DURATION_MS + DAY_MS;
    const allPriorRes = computeSeasonalRewards({
      events: [
        { kind: 'legacy-badge', id: 'lb-ignored-s2', accountId: 'acc1', badgeId: 'first-swap', settledAt: s2Time },
        { kind: 'bridge-out', id: 'prior-bo', accountId: 'acc1', notionalUsd: 500, settledAt: s2Time - 3 * DAY_MS },
        { kind: 'earn-deposit', id: 'prior-ed', accountId: 'acc1', notionalUsd: 200, settledAt: s2Time - 10 * DAY_MS },
        { kind: 'earn-withdraw', id: 'prior-ew', accountId: 'acc1', notionalUsd: 50, settledAt: s2Time - 9 * DAY_MS },
        {
          kind: 'perps-fill',
          id: 'pr-p',
          accountId: 'acc1',
          burnerLower: '0xb',
          oid: 1,
          coin: 'BTC',
          side: 'B',
          dir: 'Open Long',
          notionalUsd: 20,
          feeUsd: 0.1,
          settledAt: s2Time - 25 * DAY_MS
        },
        {
          kind: 'pred-fill',
          id: 'pr-pr',
          accountId: 'acc1',
          burnerLower: '0xb',
          oid: 2,
          outcomeId: 1,
          outcomeSide: 0,
          action: 'buy',
          notionalUsd: 10,
          settledAt: s2Time - 25 * DAY_MS
        },
        { kind: 'bridge-in', id: 'pr-bi', accountId: 'acc1', notionalUsd: 50, settledAt: s2Time - 18 * DAY_MS },
        {
          kind: 'send',
          id: 'pr-sn',
          accountId: 'acc1',
          recipientKey: '0xr',
          notionalUsd: 10,
          settledAt: s2Time - 18 * DAY_MS
        },
        { kind: 'miden-name', id: 'pr-mn', accountId: 'acc1', settledAt: s2Time - 3 * DAY_MS },
        { kind: 'arcade-gc', id: 'pr-gc', accountId: 'acc1', notionalUsd: 10, settledAt: s2Time - 3 * DAY_MS },
        // In Season 2: unpriced/below-floor/net-zero/caps/sell & obsidianOmitsBuilder
        {
          kind: 'pred-fill',
          id: 's2-pr-sell',
          accountId: 'acc1',
          burnerLower: '0xb',
          oid: 3,
          outcomeId: 2,
          outcomeSide: 1,
          action: 'sell',
          notionalUsd: 100,
          settledAt: s2Time
        },
        {
          kind: 'pred-fill',
          id: 's2-pr-whale',
          accountId: 'acc1',
          burnerLower: '0xb',
          oid: 4,
          outcomeId: 2,
          outcomeSide: 0,
          action: 'buy',
          notionalUsd: 1_000_000,
          settledAt: s2Time + 1000
        },
        {
          kind: 'pred-fill',
          id: 's2-pr-cap',
          accountId: 'acc1',
          burnerLower: '0xb',
          oid: 5,
          outcomeId: 2,
          outcomeSide: 0,
          action: 'buy',
          notionalUsd: 100,
          settledAt: s2Time + 2000
        },
        {
          kind: 'pred-outcome',
          id: 's2-pw-zero-cost',
          accountId: 'acc1',
          burnerLower: '0xb',
          outcomeId: 9,
          totalCostUsd: 0,
          netProfitUsd: 5,
          settledAt: s2Time + 3000
        },
        {
          kind: 'pred-outcome',
          id: 's2-pw-1',
          accountId: 'acc1',
          burnerLower: '0xb',
          outcomeId: 10,
          totalCostUsd: 10,
          netProfitUsd: 5,
          settledAt: s2Time + 3100
        },
        {
          kind: 'pred-outcome',
          id: 's2-pw-2',
          accountId: 'acc1',
          burnerLower: '0xb',
          outcomeId: 11,
          totalCostUsd: 10,
          netProfitUsd: 5,
          settledAt: s2Time + 3200
        },
        {
          kind: 'pred-outcome',
          id: 's2-pw-daycap',
          accountId: 'acc1',
          burnerLower: '0xb',
          outcomeId: 12,
          totalCostUsd: 10,
          netProfitUsd: 5,
          settledAt: s2Time + 3300
        },
        {
          kind: 'pred-outcome',
          id: 's2-pw-3',
          accountId: 'acc1',
          burnerLower: '0xb',
          outcomeId: 13,
          totalCostUsd: 10,
          netProfitUsd: 5,
          settledAt: s2Time + DAY_MS
        },
        {
          kind: 'pred-outcome',
          id: 's2-pw-4',
          accountId: 'acc1',
          burnerLower: '0xb',
          outcomeId: 14,
          totalCostUsd: 10,
          netProfitUsd: 5,
          settledAt: s2Time + DAY_MS + 100
        },
        {
          kind: 'pred-outcome',
          id: 's2-pw-5',
          accountId: 'acc1',
          burnerLower: '0xb',
          outcomeId: 15,
          totalCostUsd: 10,
          netProfitUsd: 5,
          settledAt: s2Time + 2 * DAY_MS
        },
        {
          kind: 'pred-outcome',
          id: 's2-pw-6',
          accountId: 'acc1',
          burnerLower: '0xb',
          outcomeId: 16,
          totalCostUsd: 10,
          netProfitUsd: 5,
          settledAt: s2Time + 2 * DAY_MS + 100
        },
        {
          kind: 'pred-outcome',
          id: 's2-pw-7',
          accountId: 'acc1',
          burnerLower: '0xb',
          outcomeId: 17,
          totalCostUsd: 10,
          netProfitUsd: 5,
          settledAt: s2Time + 3 * DAY_MS
        },
        {
          kind: 'pred-outcome',
          id: 's2-pw-weekcap',
          accountId: 'acc1',
          burnerLower: '0xb',
          outcomeId: 18,
          totalCostUsd: 10,
          netProfitUsd: 5,
          settledAt: s2Time + 3 * DAY_MS + 100
        },
        {
          kind: 'swap',
          id: 's2-sw-unpriced',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xB',
          notionalUsd: 0,
          settledAt: s2Time + 4000
        },
        {
          kind: 'swap',
          id: 's2-sw-whale',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xC',
          notionalUsd: 1_000_000,
          settledAt: s2Time + 5000
        },
        {
          kind: 'swap',
          id: 's2-sw-cap',
          accountId: 'acc1',
          offeredFaucetId: '0xD',
          requestedFaucetId: '0xE',
          notionalUsd: 500,
          settledAt: s2Time + 6000
        },
        { kind: 'earn-deposit', id: 's2-ed-zero', accountId: 'acc1', notionalUsd: 0, settledAt: s2Time + 7000 },
        {
          kind: 'earn-deposit',
          id: 's2-ed-whale',
          accountId: 'acc1',
          notionalUsd: 1_000_000,
          settledAt: s2Time + 8000
        },
        { kind: 'earn-deposit', id: 's2-ed-cap', accountId: 'acc1', notionalUsd: 500, settledAt: s2Time + 9000 },
        {
          kind: 'earn-withdraw',
          id: 's2-ew-big',
          accountId: 'acc1',
          notionalUsd: 2_000_000,
          settledAt: s2Time + 10_000
        },
        { kind: 'bridge-in', id: 's2-bi-zero', accountId: 'acc1', notionalUsd: 0, settledAt: s2Time + 11_000 },
        { kind: 'bridge-in', id: 's2-bi-floor', accountId: 'acc1', notionalUsd: 1, settledAt: s2Time + 11_500 },
        { kind: 'bridge-in', id: 's2-bi-netzero', accountId: 'acc1', notionalUsd: 200, settledAt: s2Time + 12_000 },
        { kind: 'bridge-in', id: 's2-bi-whale', accountId: 'acc1', notionalUsd: 1_000_000, settledAt: s2Time + 13_000 },
        { kind: 'bridge-in', id: 's2-bi-cap', accountId: 'acc1', notionalUsd: 500, settledAt: s2Time + 14_000 },
        {
          kind: 'send',
          id: 's2-sn-zero',
          accountId: 'acc1',
          recipientKey: '0xr1',
          notionalUsd: 0,
          settledAt: s2Time + 15_000
        },
        {
          kind: 'send',
          id: 's2-sn-floor',
          accountId: 'acc1',
          recipientKey: '0xr2',
          notionalUsd: 1,
          settledAt: s2Time + 15_500
        },
        { kind: 'miden-name', id: 's2-mn-1', accountId: 'acc1', settledAt: s2Time + 16_000 },
        { kind: 'miden-name', id: 's2-mn-dup', accountId: 'acc1', settledAt: s2Time + 17_000 },
        { kind: 'arcade-gc', id: 's2-gc-1', accountId: 'acc1', notionalUsd: 20, settledAt: s2Time + 18_000 },
        { kind: 'arcade-gc', id: 's2-gc-2', accountId: 'acc1', notionalUsd: 20, settledAt: s2Time + 19_000 },
        { kind: 'arcade-gc', id: 's2-gc-cap', accountId: 'acc1', notionalUsd: 20, settledAt: s2Time + 20_000 },
        {
          kind: 'perps-fill',
          id: 's2-obs-fee',
          accountId: 'acc1',
          burnerLower: '0xb',
          oid: 9,
          coin: 'BTC',
          side: 'B',
          dir: 'Open Long',
          notionalUsd: 1_000,
          feeUsd: 0.5,
          settledAt: s2Time + 26_000
        }
      ],
      nowMs: s2Time + 14 * DAY_MS,
      highWaterNowMs: 0,
      claimedQuestKeys: { 'season-2:q1': s2Time + 500, 'season-2:q2': s2Time + 25_000 },
      claimedQuestPointsByKey: { 'season-2:q1': 200_000, 'season-2:q2': 100 },
      questPointsInSeason: 200_100,
      perpsMaxBuilderFeeBps: 5,
      predictionsMaxBuilderFeeBps: 5,
      obsidianOmitsBuilder: true,
      prevSeasonArchive: {
        seasonId: 'season-1',
        seasonNumber: 1,
        startsAt: S1,
        endsAt: S1 + SEASON_DURATION_MS,
        totalPoints: 100,
        volumePoints: 100,
        questPoints: 0,
        bonusPoints: 0,
        peakTierId: 'starter',
        longestStreakWeeks: 1,
        estimatedFeesSavedUsd: 0,
        archivedAt: S1 + SEASON_DURATION_MS
      }
    });

    expect(allPriorRes.state.carryoverTierId).toBeNull();
    expect(allPriorRes.receipts.some(r => r.id === 'lb-ignored-s2')).toBe(false);
    expect(allPriorRes.receipts.find(r => r.id === 's2-pr-cap')?.statusReason).toBe('daily-cap');
    expect(allPriorRes.receipts.find(r => r.id === 'pred-win:12')?.statusReason).toBe('daily-cap');
    expect(allPriorRes.receipts.find(r => r.id === 'pred-win:18')?.statusReason).toBe('weekly-cap');
    expect(allPriorRes.receipts.find(r => r.id === 's2-sw-cap')?.statusReason).toBe('daily-cap');
    expect(allPriorRes.receipts.find(r => r.id === 's2-ed-cap')?.statusReason).toBe('daily-cap');
    expect(allPriorRes.receipts.find(r => r.id === 's2-bi-netzero')?.statusReason).toBe('net-flow-zero');
    expect(allPriorRes.receipts.find(r => r.id === 's2-bi-cap')?.statusReason).toBe('daily-cap');
    expect(allPriorRes.receipts.find(r => r.id === 's2-mn-dup')?.statusReason).toBe('weekly-cap');
    expect(allPriorRes.receipts.find(r => r.id === 's2-gc-cap')?.statusReason).toBe('weekly-cap');

    // FIFO earn tranche partial + multi-tranche consume across weeks, shield freeze (gap=2 w/ shield), dist>=3 reset, & quest claim decay
    const w3 = w1 + 14 * DAY_MS;
    const w7 = w3 + 21 * DAY_MS;
    const shieldRes = computeSeasonalRewards({
      events: [
        { kind: 'earn-deposit', id: 'e-t2', accountId: 'acc1', notionalUsd: 300, settledAt: w1 + 200 },
        { kind: 'earn-deposit', id: 'e-t1', accountId: 'acc1', notionalUsd: 200, settledAt: w1 + 100 },
        { kind: 'earn-withdraw', id: 'e-w1', accountId: 'acc1', notionalUsd: 50, settledAt: w1 + 300 },
        { kind: 'earn-withdraw', id: 'e-w2', accountId: 'acc1', notionalUsd: 250, settledAt: w2 + 100 },
        {
          kind: 'perps-fill',
          id: 'split-p-1',
          accountId: 'acc1',
          burnerLower: '0xb',
          oid: 50,
          coin: 'ETH',
          side: 'B',
          dir: 'Open Long',
          notionalUsd: 6,
          feeUsd: 0.1,
          settledAt: w1 - 21 * DAY_MS
        },
        {
          kind: 'perps-fill',
          id: 'split-p-2',
          accountId: 'acc1',
          burnerLower: '0xb',
          oid: 50,
          coin: 'ETH',
          side: 'B',
          dir: 'Open Long',
          notionalUsd: 6,
          feeUsd: 0.1,
          settledAt: w1 - 21 * DAY_MS + 100
        },
        {
          kind: 'pred-fill',
          id: 'split-pr-1',
          accountId: 'acc1',
          burnerLower: '0xb',
          oid: 51,
          outcomeId: 5,
          outcomeSide: 0,
          action: 'buy',
          notionalUsd: 4,
          settledAt: w1 - 14 * DAY_MS
        },
        {
          kind: 'pred-fill',
          id: 'split-pr-2',
          accountId: 'acc1',
          burnerLower: '0xb',
          oid: 51,
          outcomeId: 5,
          outcomeSide: 0,
          action: 'buy',
          notionalUsd: 4,
          settledAt: w1 - 14 * DAY_MS + 100
        },
        {
          kind: 'swap',
          id: 'sw-streak-a',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xB',
          notionalUsd: 500,
          settledAt: w1
        },
        {
          kind: 'swap',
          id: 'sw-streak-freeze',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xD',
          notionalUsd: 500,
          settledAt: w3
        },
        {
          kind: 'swap',
          id: 'sw-streak-b',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xC',
          notionalUsd: 500,
          settledAt: w7
        }
      ],
      nowMs: w7 + 14 * DAY_MS,
      highWaterNowMs: 0,
      claimedQuestKeys: { 'season-1:q-early': w1 + 50, 'season-1:q-late': w7 + 14 * DAY_MS - 1_000 },
      questPointsInSeason: 510
    });
    expect(shieldRes.state.streak.longestWeeks).toBe(1);
    expect(shieldRes.state.streak.currentWeeks).toBe(1);

    // Without claimedQuestPointsByKey when claimedQuestKeys exists: quests claimed after trade do not boost earlier trade
    const afterClaimNoMap = computeSeasonalRewards({
      events: [
        {
          kind: 'swap',
          id: 'sw-pre-claim',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xB',
          notionalUsd: 1_000,
          settledAt: w1
        }
      ],
      nowMs: w1 + DAY_MS,
      highWaterNowMs: 0,
      claimedQuestKeys: { 'season-1:late': w1 + ONE_HOUR },
      questPointsInSeason: 5_000
    });
    expect(afterClaimNoMap.receipts.find(r => r.id === 'sw-pre-claim')?.creditedPoints).toBe(250);
  });

  it('treats Earn Hold weeks as half-open [weekStart, weekEnd) at Monday 00:00 UTC boundaries', () => {
    const w41Start = Date.UTC(2026, 9, 5, 0, 0, 0, 0);
    const w41End = Date.UTC(2026, 9, 12, 0, 0, 0, 0);
    const w42End = Date.UTC(2026, 9, 19, 0, 0, 0, 0);

    // Deposit at exact weekStart, withdraw at exact weekEnd -> W41 held cleanly, W42 sees withdrawal
    const resAtBoundary = computeSeasonalRewards({
      events: [
        { kind: 'earn-deposit', id: 'ed-w41-start', accountId: 'acc1', notionalUsd: 500, settledAt: w41Start },
        { kind: 'earn-withdraw', id: 'ew-w41-end', accountId: 'acc1', notionalUsd: 500, settledAt: w41End }
      ],
      nowMs: w42End,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0
    });

    const holdW41 = resAtBoundary.receipts.find(r => r.id === 'earn-hold:season-1:2026-W41');
    expect(holdW41).toBeDefined();
    expect(holdW41?.notionalUsd).toBe(500);
    expect(holdW41?.creditedPoints).toBeGreaterThan(0);
    expect(resAtBoundary.receipts.find(r => r.id === 'earn-hold:season-1:2026-W42')).toBeUndefined();

    // Withdrawal 1ms before Monday 00:00 UTC (inside [weekStart, weekEnd)) DOES disqualify W41 hold
    const resOneMsBefore = computeSeasonalRewards({
      events: [
        { kind: 'earn-deposit', id: 'ed-w41-start-2', accountId: 'acc1', notionalUsd: 500, settledAt: w41Start },
        { kind: 'earn-withdraw', id: 'ew-w41-before', accountId: 'acc1', notionalUsd: 500, settledAt: w41End - 1 }
      ],
      nowMs: w42End,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0
    });
    expect(resOneMsBefore.receipts.find(r => r.id === 'earn-hold:season-1:2026-W41')).toBeUndefined();
  });

  it('delegates estimatedFeesSavedUsd calculation to computeEffectiveBuilderFee across venues and Obsidian omission', () => {
    const spy = jest.mocked(computeEffectiveBuilderFee);
    spy.mockClear();
    const t0 = S1 + 12 * ONE_HOUR;
    const resObsidianOmit = computeSeasonalRewards({
      events: [
        {
          kind: 'perps-fill',
          id: 'p-fee-1',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 101,
          coin: 'ETH',
          side: 'B',
          dir: 'Open Long',
          notionalUsd: 1_000,
          feeUsd: 0.5,
          settledAt: t0
        },
        {
          kind: 'pred-fill',
          id: 'pr-fee-1',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 102,
          outcomeId: 1,
          action: 'buy',
          outcomeSide: 1,
          notionalUsd: 1_000,
          minOrderNotionalUsd: 5,
          settledAt: t0 + 1_000
        }
      ],
      nowMs: t0 + ONE_HOUR,
      highWaterNowMs: 0,
      claimedQuestKeys: { 'fee-tier': t0 - 1 },
      questPointsInSeason: 250_000,
      perpsMaxBuilderFeeBps: 5,
      predictionsMaxBuilderFeeBps: 10,
      obsidianOmitsBuilder: true
    });
    expect(spy).toHaveBeenCalled();
    expect(spy).toHaveBeenCalledWith('perps', 'obsidian', 5, { obsidianOmitsBuilder: true });
    expect(spy).toHaveBeenCalledWith('predictions', 'obsidian', 10, { obsidianOmitsBuilder: true });
    expect(resObsidianOmit.state.estimatedFeesSavedUsd).toBeCloseTo(1.5, 6);

    const resZeroCap = computeSeasonalRewards({
      events: [
        {
          kind: 'perps-fill',
          id: 'p-fee-zero',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 103,
          coin: 'ETH',
          side: 'B',
          dir: 'Open Long',
          notionalUsd: 1_000,
          feeUsd: 0.5,
          settledAt: t0
        }
      ],
      nowMs: t0 + ONE_HOUR,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 25_000,
      perpsMaxBuilderFeeBps: 0
    });
    expect(resZeroCap.state.estimatedFeesSavedUsd).toBe(0);
  });

  it('persists resolved seasonNumber, seasonStartsAt, and seasonEndsAt on RewardsPersistedState for custom overrides', () => {
    const customStart = S1 - 2 * DAY_MS;
    const customEnd = Date.UTC(2027, 4, 1, 0, 0, 0);
    const customRes = computeSeasonalRewards({
      events: [
        {
          kind: 'swap',
          id: 'sw-custom-9',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xB',
          notionalUsd: 1_000,
          settledAt: customStart + ONE_HOUR
        }
      ],
      nowMs: customStart + 2 * ONE_HOUR,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0,
      remoteSeasonOverride: { id: 'season-custom-9', number: 9, startsAt: customStart, endsAt: customEnd }
    });

    expect(customRes.state.seasonId).toBe('season-custom-9');
    expect(customRes.state.seasonNumber).toBe(9);
    expect(customRes.state.seasonStartsAt).toBe(customStart);
    expect(customRes.state.seasonEndsAt).toBe(customEnd);
    expect(customRes.receipts).toContainEqual(
      expect.objectContaining({ id: 'sw-custom-9', seasonId: 'season-custom-9', statusReason: 'credited' })
    );
  });
});
