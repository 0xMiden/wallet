import fs from 'fs';
import path from 'path';

import i18n from '../../../i18n';

const ROOT = path.join(__dirname, '../../../..');
const LOCALES_DIR = path.join(ROOT, 'public/_locales');
const en = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'en/en.json'), 'utf8')) as Record<string, string>;

const EXPECTED_PARAMETERIZED_TOKENS: Record<string, readonly string[]> = {
  rewardsActiveDaysFraction: ['count'],
  rewardsActiveFeeTierSummary: ['tier'],
  rewardsCarryoverGraceActive: ['tier'],
  rewardsCountdownDaysHours: ['days', 'hours'],
  rewardsCountdownHoursMins: ['hours', 'minutes'],
  rewardsHomeStripClaimable: ['count'],
  rewardsHomeStripClaimablePlural: ['count'],
  rewardsHomeStripStreak: ['weeks'],
  rewardsNextTierHint: ['points', 'tier'],
  rewardsPercent: ['pct'],
  rewardsQuestClaimAnnouncement: ['pts'],
  rewardsQuestProgressFraction: ['current', 'target'],
  rewardsQuestRewardPts: ['pts'],
  rewardsQuestSeasonalPillarsDesc: ['count'],
  rewardsQuestSeasonalPillarsTitle: ['count'],
  rewardsQuestWkMultiPillarDesc: ['count'],
  rewardsQuestWkMultiPillarTitle: ['count'],
  rewardsRecapTitle: ['number'],
  rewardsReceiptPlusPts: ['pts'],
  rewardsReceiptPtsCount: ['pts'],
  rewardsReceiptToday: ['day'],
  rewardsRulesFeePerpsLine: ['bps'],
  rewardsRulesFeePredictionsLine: ['bps'],
  rewardsSeasonNumber: ['number'],
  rewardsShareSeasonSubtitle: ['days', 'number'],
  rewardsShareSummaryMasked: ['mask', 'season', 'tier'],
  rewardsShareSummaryText: ['points', 'season', 'tier', 'weeks'],
  rewardsShieldProtectionActive: ['count'],
  rewardsShieldProtectionActivePlural: ['count'],
  rewardsStreakWeeksSummary: ['current', 'longest'],
  rewardsTierPerkMultiplier: ['bonus'],
  rewardsTierPerkShield: ['count'],
  rewardsTierPerpsBase: ['bps'],
  rewardsTierPerpsDiscount: ['bps', 'pct'],
  rewardsTierPredictionsBase: ['bps'],
  rewardsTierPredictionsDiscount: ['bps', 'pct'],
  rewardsTierThresholdPts: ['pts'],
  rewardsTierTotalPts: ['pts'],
  rewardsTierTotalPtsMasked: ['mask'],
  rewardsTierUpAnnouncement: ['pts', 'tier'],
  rewardsTierUpAnnouncementMasked: ['tier'],
  rewardsTierUpFeeDiscount: ['pct'],
  rewardsTierUpMultiplier: ['addon'],
  rewardsTierUpShieldPlural: ['count'],
  rewardsTierUpTitle: ['tier'],
  rewardsWeekResetIn: ['time'],
  rewardsWeeksShort: ['count']
};

function placeholdersOf(template: string): string[] {
  return [...new Set([...template.matchAll(/\$([a-zA-Z0-9_]+)\$/g)].map(m => m[1]!))].sort();
}

function parameterizedTranslationCalls(source: string): Array<{ key: string; options: string[] }> {
  const calls: Array<{ key: string; options: string[] }> = [];
  const head = /\bt\(\s*['"](rewards[A-Za-z0-9]+)['"]\s*,\s*\{/g;
  for (const match of source.matchAll(head)) {
    const key = match[1]!;
    const startIdx = (match.index ?? 0) + match[0].length;
    let depth = 1;
    let endIdx = startIdx;
    while (endIdx < source.length && depth > 0) {
      const ch = source[endIdx]!;
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      endIdx += 1;
    }
    const body = source.slice(startIdx, Math.max(startIdx, endIdx - 1));
    const options: string[] = [];
    let nesting = 0;
    for (const part of body.split(',')) {
      const before = nesting;
      nesting += (part.match(/[{([]/g)?.length ?? 0) - (part.match(/[})\]]/g)?.length ?? 0);
      if (before !== 0) continue;
      const name = part.trim().match(/^([a-zA-Z0-9_]+)\s*(:|$)/);
      if (name) options.push(name[1]!);
    }
    calls.push({ key, options: [...new Set(options)].sort() });
  }
  return calls;
}

const SOURCE_FILES = [
  'src/lib/rewards/evidence.ts',
  'src/lib/rewards/quests.ts',
  'src/lib/rewards/tiers.ts',
  'src/lib/rewards/notifications.ts',
  'src/lib/mobile/native-notifications.ts',
  'src/screens/rewards/tier-styles.ts',
  'src/screens/rewards/RewardsRoot.tsx',
  'src/screens/rewards/RewardsOverviewTab.tsx',
  'src/screens/rewards/RewardsQuestsTab.tsx',
  'src/screens/rewards/RewardsTiersTab.tsx',
  'src/screens/rewards/RewardsRulesDrawer.tsx',
  'src/screens/rewards/PointsReceiptDrawer.tsx',
  'src/screens/rewards/SeasonShareCard.tsx',
  'src/screens/rewards/SeasonRecapDrawer.tsx',
  'src/screens/rewards/RewardsHomeStrip.tsx',
  'src/screens/rewards/ArcadeQuestStrip.tsx',
  'src/app/pages/Me.tsx',
  'src/screens/command/CommandHeader.tsx'
];

describe('Seasonal Rewards i18n keys & label fit', () => {
  it('defines every referenced rewards* key in public/_locales/en/en.json with valid placeholders', () => {
    const referenced = new Set<string>();
    for (const rel of SOURCE_FILES) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const m of content.matchAll(/['"](rewards[A-Za-z0-9]+)['"]/g)) {
        if (m[1]) referenced.add(m[1]);
      }
    }

    expect(referenced.size).toBeGreaterThan(100);
    for (const key of referenced) {
      const val = en[key];
      expect(typeof val).toBe('string');
      expect(val!.trim().length).toBeGreaterThan(0);
      expect(val).not.toMatch(/\{\{[^}]+\}\}/);
      expect(val!.toLowerCase()).not.toContain('seed phrase');
    }
  });

  it('keeps Seasonal Rewards tab labels concise and single-word friendly', () => {
    for (const tabKey of ['rewardsTabOverview', 'rewardsTabQuests', 'rewardsTabTiers', 'rewardsTabBadges'] as const) {
      expect(en[tabKey]).toBeDefined();
      expect(en[tabKey]!.length).toBeLessThanOrEqual(14);
      expect(en[tabKey]!.includes(' ')).toBe(false);
    }
  });

  it('keeps lockscreen & upgrade notifications free of trading fee boasts', () => {
    expect(en.rewardsNotifTierUpBody!.toLowerCase()).not.toContain('fee');
    expect(en.rewardsNotifTierUpBody!.toLowerCase()).not.toContain('bps');
    expect(en.rewardsNotifStreakAtRiskBody!).not.toMatch(/\d/);
  });

  it('preserves named $placeholder$ tokens across all 14 locales and interpolates caller values via i18n', async () => {
    const locales = fs.readdirSync(LOCALES_DIR);
    expect(locales.length).toBeGreaterThanOrEqual(14);
    const flatLocales = locales.filter(locale => fs.existsSync(path.join(LOCALES_DIR, locale, `${locale}.json`)));
    expect(flatLocales.length).toBeGreaterThanOrEqual(13);

    // Every parameterized rewards* key in en.json must declare its expected token set.
    const actualParamKeys = Object.entries(en)
      .filter(([key, value]) => key.startsWith('rewards') && placeholdersOf(value).length > 0)
      .map(([key]) => key)
      .sort();
    expect(actualParamKeys).toEqual(Object.keys(EXPECTED_PARAMETERIZED_TOKENS).sort());

    for (const [key, expectedTokens] of Object.entries(EXPECTED_PARAMETERIZED_TOKENS)) {
      const expectedSorted = [...expectedTokens].sort();
      expect(placeholdersOf(en[key] ?? '')).toEqual(expectedSorted);

      for (const locale of locales) {
        const messagesPath = path.join(LOCALES_DIR, locale, 'messages.json');
        const messagesJson = JSON.parse(fs.readFileSync(messagesPath, 'utf8')) as Record<string, { message?: string }>;
        expect(placeholdersOf(messagesJson[key]?.message ?? '')).toEqual(expectedSorted);
      }

      for (const locale of flatLocales) {
        const flatPath = path.join(LOCALES_DIR, locale, `${locale}.json`);
        const flatJson = JSON.parse(fs.readFileSync(flatPath, 'utf8')) as Record<string, string>;
        expect(placeholdersOf(flatJson[key] ?? '')).toEqual(expectedSorted);
      }
    }

    // Every parameterized t('rewards...', {...}) call must pass the exact token names declared by en.json.
    for (const rel of SOURCE_FILES) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const call of parameterizedTranslationCalls(content)) {
        const expected = [...(EXPECTED_PARAMETERIZED_TOKENS[call.key] ?? [])].sort();
        expect(call.options).toEqual(expected);
      }
    }

    // Exercise real i18next interpolation with caller-supplied values across bundled locales.
    const sampleValues: Record<string, string> = {
      addon: '+0.15x',
      bonus: '+0.10x',
      bps: '3.2',
      count: '2',
      current: '4',
      day: 'Oct 15',
      days: '12',
      hours: '6',
      longest: '8',
      mask: '••••',
      minutes: '15',
      number: '1',
      pct: '40',
      points: '1,250',
      pts: '2,450',
      season: '1',
      target: '5',
      tier: 'Gold',
      time: '2d 6h',
      weeks: '4'
    };

    const prevLng = i18n.language;
    try {
      for (const lng of ['en', 'de', 'ja']) {
        await i18n.changeLanguage(lng);
        for (const [key, tokens] of Object.entries(EXPECTED_PARAMETERIZED_TOKENS)) {
          const vars = Object.fromEntries(tokens.map(token => [token, sampleValues[token]!]));
          const rendered = i18n.t(key, vars);
          expect(rendered).not.toBe(key);
          expect(rendered).not.toMatch(/\$[a-zA-Z0-9_]+\$/);
          for (const token of tokens) {
            expect(rendered).toContain(sampleValues[token]!);
          }
        }
      }
    } finally {
      if (prevLng) await i18n.changeLanguage(prevLng);
    }
  });
});
