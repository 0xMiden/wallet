import { ARCADE_COINS_PATH } from 'lib/arcade';

import { computeSeasonalRewards } from './calculator';
import { REWARDS_ARCADE_COINS_PATH, claimableQuestPointsMap, evaluateQuests, questClaimKey } from './quests';
import { DAY_MS, SEASON_1_START_MS } from './seasons';
import type { RewardsEligibility } from './types';

const FULL_ELIG: RewardsEligibility = {
  isMainnet: true,
  hasCustomOverride: false,
  swapAvailable: true,
  nearIntentsAvailable: true,
  earnAvailable: true,
  midenNameAvailable: true,
  arcadeGcAvailable: true,
  perpsTradeAvailable: true,
  perpsCloseOnly: false,
  predictionsTradeAvailable: true,
  predictionsCloseOnly: false,
  hasEvmKey: true,
  canBridgeIn: true,
  canSendExternal: true
};

const MINIMAL_IOS_GEO_ELIG: RewardsEligibility = {
  isMainnet: true,
  hasCustomOverride: false,
  swapAvailable: false,
  nearIntentsAvailable: false,
  earnAvailable: false,
  midenNameAvailable: false,
  arcadeGcAvailable: false,
  perpsTradeAvailable: false,
  perpsCloseOnly: false,
  predictionsTradeAvailable: false,
  predictionsCloseOnly: false,
  hasEvmKey: false,
  canBridgeIn: true,
  canSendExternal: true
};

describe('rewards/quests (capability filtering & arithmetically guaranteed winnability)', () => {
  it('keeps claimed quest slots and verifies the sweep across distinct slots when capabilities change', () => {
    const settledAt = Date.UTC(2026, 9, 2, 12);
    const nowMs = settledAt + 1_000;
    const result = computeSeasonalRewards({
      events: [
        {
          kind: 'swap',
          id: 'swap',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xB',
          notionalUsd: 30,
          settledAt
        },
        { kind: 'bridge-in', id: 'bridge', accountId: 'acc1', notionalUsd: 30, settledAt },
        { kind: 'send', id: 'send', accountId: 'acc1', recipientKey: 'bob', notionalUsd: 10, settledAt }
      ],
      nowMs,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0
    });
    const initial = evaluateQuests({ result, eligibility: FULL_ELIG, nowMs, claimedQuestKeys: {} });
    const firstSlot = initial.weeklySlots[0]!;
    expect(firstSlot.id).toBe('wk-swap-25');
    expect(firstSlot.completed).toBe(true);

    const pioneerKey = 'season-1:pioneer-first-swap';
    const sweepKey = `${firstSlot.periodKey}:wk-sweep`;
    const afterSwitch = evaluateQuests({
      result,
      eligibility: MINIMAL_IOS_GEO_ELIG,
      nowMs,
      claimedQuestKeys: {
        [pioneerKey]: nowMs,
        [questClaimKey(firstSlot)]: nowMs,
        [`${firstSlot.periodKey}:wk-send-1`]: nowMs + 1,
        [sweepKey]: nowMs
      }
    });
    expect({
      pioneer: afterSwitch.quests.filter(q => q.category === 'pioneer').length,
      firstWeeklySlot: afterSwitch.weeklySlots[0]?.id,
      claimed: afterSwitch.claimableQuestPointsByKey
    }).toEqual({
      pioneer: 2,
      firstWeeklySlot: firstSlot.id,
      claimed: { [pioneerKey]: 100, [questClaimKey(firstSlot)]: 50 }
    });
  });

  it('keeps a legacy pillar milestone when enabling new capabilities raises its live target', () => {
    const settledAt = Date.UTC(2026, 9, 2, 12);
    const nowMs = settledAt + 1_000;
    const sendOnlyResult = computeSeasonalRewards({
      events: [{ kind: 'send', id: 'send', accountId: 'acc1', recipientKey: 'bob', notionalUsd: 10, settledAt }],
      nowMs,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0
    });
    const pillarsKey = 'season-1:seasonal-pillars';
    const claimedQuestKeys = { [pillarsKey]: nowMs };
    const firstMilestone = evaluateQuests({
      result: sendOnlyResult,
      eligibility: { ...MINIMAL_IOS_GEO_ELIG, canBridgeIn: false },
      nowMs,
      claimedQuestKeys
    });
    expect(firstMilestone.claimableQuestPointsByKey[pillarsKey]).toBe(300);
    const afterUnlock = evaluateQuests({ result: sendOnlyResult, eligibility: FULL_ELIG, nowMs, claimedQuestKeys });
    expect(afterUnlock.claimableQuestPointsByKey[pillarsKey]).toBe(300);

    const lostEvidence = evaluateQuests({
      result: sendOnlyResult,
      eligibility: { ...MINIMAL_IOS_GEO_ELIG, canBridgeIn: false },
      nowMs,
      claimedQuestKeys,
      claimedSeasonalPillarTarget: 2
    });
    expect(lostEvidence.claimableQuestPointsByKey[pillarsKey]).toBeUndefined();
  });

  it('guarantees 3/3 winnable Pioneer quests and 250/wk Weekly quests even on iOS + geo-blocked + single-key', () => {
    const nowMs = SEASON_1_START_MS + 3 * DAY_MS;
    const baseResult = computeSeasonalRewards({
      events: [],
      nowMs,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0
    });

    const qMin = evaluateQuests({
      result: baseResult,
      eligibility: MINIMAL_IOS_GEO_ELIG,
      nowMs,
      claimedQuestKeys: {}
    });

    const pioneer = qMin.quests.filter(q => q.category === 'pioneer');
    expect(pioneer).toHaveLength(3);
    expect(pioneer.reduce((s, q) => s + q.points, 0)).toBe(300);
    // No disabled routes emitted
    for (const q of qMin.quests) {
      expect(['/receive', '/send', '/rewards']).toContain(q.actionRoute);
    }

    expect(qMin.weeklySlots).toHaveLength(3);
    expect(qMin.weeklySweep).not.toBeNull();
    const weeklyTotal = qMin.weeklySlots.reduce((s, q) => s + q.points, 0) + (qMin.weeklySweep?.points ?? 0);
    expect(weeklyTotal).toBe(250);
    // Ecosystem quests omitted when unavailable
    expect(qMin.quests.filter(q => q.category === 'ecosystem')).toHaveLength(0);
  });

  it('preserves historical claimed weekly quest points across Monday UTC rollover & converges claim points', () => {
    const w40Time = Date.UTC(2026, 9, 2, 12, 0); // Week 2026-W40
    const w41Time = Date.UTC(2026, 9, 6, 12, 0); // Week 2026-W41
    const baseW40 = computeSeasonalRewards({
      events: [
        { kind: 'send', id: 's1', accountId: 'acc1', recipientKey: 'bob1', notionalUsd: 10, settledAt: w40Time },
        {
          kind: 'send',
          id: 's2',
          accountId: 'acc1',
          recipientKey: 'bob2',
          notionalUsd: 10,
          settledAt: w40Time + 1_000
        },
        { kind: 'bridge-in', id: 'b1', accountId: 'acc1', notionalUsd: 60, settledAt: w40Time + 2_000 },
        {
          kind: 'swap',
          id: 'sw1',
          accountId: 'acc1',
          offeredFaucetId: '0xA',
          requestedFaucetId: '0xB',
          notionalUsd: 60,
          settledAt: w40Time + 3_000
        },
        {
          kind: 'perps-fill',
          id: 'p1',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 1,
          coin: 'ETH',
          side: 'B',
          dir: 'Open Long',
          notionalUsd: 60,
          feeUsd: 0.2,
          settledAt: w40Time + 4_000
        },
        {
          kind: 'pred-fill',
          id: 'pr1',
          accountId: 'acc1',
          burnerLower: '0xb0',
          oid: 2,
          outcomeId: 5,
          outcomeSide: 0,
          action: 'buy',
          notionalUsd: 60,
          settledAt: w40Time + 5_000
        }
      ],
      nowMs: w40Time + 10_000,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0
    });

    const evalW40 = evaluateQuests({
      result: baseW40,
      eligibility: FULL_ELIG,
      nowMs: w40Time + 10_000,
      claimedQuestKeys: {}
    });
    const completedWeeklyW40 = evalW40.weeklySlots[0]!;
    expect(completedWeeklyW40.completed).toBe(true);
    const w40ClaimKey = questClaimKey(completedWeeklyW40);

    // Move to Week 41 with the W40 claim persisted
    const claimedKeys = { [w40ClaimKey]: w40Time + 20_000 };
    const evalW41 = evaluateQuests({
      result: baseW40,
      eligibility: FULL_ELIG,
      nowMs: w41Time,
      claimedQuestKeys: claimedKeys
    });
    expect(evalW41.claimableQuestPointsByKey[w40ClaimKey]).toBe(completedWeeklyW40.points);

    // Claim for incomplete quest must NOT credit any points
    const forgedClaim = claimableQuestPointsMap(evalW41.quests, {
      ...claimedKeys,
      [questClaimKey(evalW41.weeklySlots[0]!)]: w41Time
    });
    expect(forgedClaim[questClaimKey(evalW41.weeklySlots[0]!)]).toBeUndefined();

    // Switching from FULL_ELIG (Desktop) -> MINIMAL_IOS_GEO_ELIG preserves validly claimed Desktop quests
    const iosAfterDesktop = evaluateQuests({
      result: baseW40,
      eligibility: MINIMAL_IOS_GEO_ELIG,
      nowMs: w41Time,
      claimedQuestKeys: {
        ...claimedKeys,
        'season-1:pioneer-first-swap': w40Time + 15_000
      }
    });
    // UI hides swap quest on iOS (zero dead-end CTAs), while verification preserves earned points
    expect(iosAfterDesktop.quests.some(q => q.id === 'pioneer-first-swap')).toBe(false);
    expect(iosAfterDesktop.claimableQuestPointsByKey['season-1:pioneer-first-swap']).toBe(100);
    expect(iosAfterDesktop.claimableQuestPointsByKey[w40ClaimKey]).toBe(completedWeeklyW40.points);

    // Even with zero bridge & zero swap/perps/pred/earn, Send-only still yields 3/3 Pioneer & 250/wk Weekly without wk-earn-hold
    const sendOnly = evaluateQuests({
      result: baseW40,
      eligibility: { ...MINIMAL_IOS_GEO_ELIG, canBridgeIn: false },
      nowMs: w41Time,
      claimedQuestKeys: {}
    });
    expect(sendOnly.quests.filter(q => q.category === 'pioneer')).toHaveLength(3);
    expect(sendOnly.weeklySlots.reduce((s, q) => s + q.points, 0) + (sendOnly.weeklySweep?.points ?? 0)).toBe(250);
    expect(sendOnly.weeklySlots.some(q => q.id === 'wk-earn-hold')).toBe(false);
    expect(REWARDS_ARCADE_COINS_PATH).toBe(ARCADE_COINS_PATH);

    const w41EarnAt = w40Time + 8 * DAY_MS;
    const earnRes = computeSeasonalRewards({
      events: [
        { kind: 'earn-deposit', id: 'ed-1', accountId: 'acc1', notionalUsd: 600, settledAt: w40Time - 8 * 86_400_000 },
        {
          kind: 'earn-deposit',
          id: 'ed-hold',
          accountId: 'acc1',
          notionalUsd: 600,
          settledAt: w41EarnAt
        }
      ],
      nowMs: w41Time + 8 * 86_400_000,
      highWaterNowMs: 0,
      claimedQuestKeys: {},
      questPointsInSeason: 0
    });
    expect(earnRes.receipts.some(r => r.vertical === 'earn-hold')).toBe(true);
    const earnEval = evaluateQuests({
      result: earnRes,
      eligibility: { ...FULL_ELIG, swapAvailable: false, predictionsTradeAvailable: false, perpsTradeAvailable: false },
      nowMs: w41Time + 8 * 86_400_000,
      claimedQuestKeys: {
        'season-1:2026-W41:wk-earn-25': w41EarnAt + 1000,
        'other-season:2026-W41:wk-earn-25': w41EarnAt + 1000,
        'season-1:2026-W40:wk-earn-25': w40Time,
        'season-1:2026-W41:wk-send-1': w41EarnAt + 1000
      }
    });
    expect(earnEval.claimableQuestPointsByKey).toEqual({ 'season-1:2026-W41:wk-earn-25': 75 });
    expect(earnEval.quests.find(q => q.id === 'pioneer-first-earn')?.completed).toBe(true);
    expect(earnEval.quests.some(q => q.id === 'wk-earn-50' || q.id === 'wk-earn-25')).toBe(true);
  });
});
