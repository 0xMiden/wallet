import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '../../../..');
const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/_locales/en/en.json'), 'utf8')) as Record<string, string>;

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
});
