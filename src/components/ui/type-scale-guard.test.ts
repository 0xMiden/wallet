import fs from 'fs';
import path from 'path';

/**
 * Text in the shared components takes its family, size and line-height from one role utility
 * (`text-title-page`, `text-value`, `text-body`...; see `lib/ui/type-styles.ts`), never from a
 * hand-assembled `font-heading text-[15px] leading-6`. Weight classes stay allowed on their own:
 * they are modifiers (a semibold `xs` pill) that the utilities are built to accept.
 */
const AD_HOC = [
  /\bfont-(heading|sans|inter|serif|mono)\b/,
  /\btext-\[[\d.]+(px|rem|em)\]/,
  /\btext-(xs|sm|base|lg|[2-9]?xl)\b/,
  /\bleading-\[[^\]]+\]/,
  /\btracking-\[[^\]]+\]/
];

/** Files whose text is sized to something other than a text role. */
const ALLOWED: Record<string, string> = {
  // Initials scale with the avatar (10px on 24px up to 30px on 88px), not with a text role.
  'components/ui/Avatar.tsx': 'initials'
};

/** Exact design-matched classes permitted in an otherwise-guarded file. */
const ALLOWED_TOKENS: Record<string, readonly string[]> = {
  'screens/onboarding/common/OnboardingStepLayout.tsx': ['tracking-[-0.5px]', 'leading-[21px]']
};

const SRC = path.join(__dirname, '../..');
const FILES = [
  ...fs
    .readdirSync(__dirname, { recursive: true, encoding: 'utf8' })
    .filter(f => f.endsWith('.tsx') && !f.endsWith('.test.tsx'))
    .map(f => path.join('components/ui', f)),
  ...fs
    .readdirSync(path.join(SRC, 'screens/markets'), { recursive: true, encoding: 'utf8' })
    .filter(f => f.endsWith('.tsx') && !f.endsWith('.test.tsx'))
    .map(f => path.join('screens/markets', f)),
  ...fs
    .readdirSync(path.join(SRC, 'screens/red-packets'), { recursive: true, encoding: 'utf8' })
    .filter(f => f.endsWith('.tsx') && !f.endsWith('.test.tsx'))
    .map(f => path.join('screens/red-packets', f)),
  'components/PageHeader.tsx',
  'lib/ui/drawer.tsx',
  // The rule is about text, not about a directory, so the files this change rewrote onto the scale
  // are listed by name. A glob over `components/` or `screens/` would sweep in a dozen files this
  // change never touched and turn a green suite red, and it would still miss the one that lives
  // under `app/pages/`.
  'screens/onboarding/common/OnboardingStepLayout.tsx',
  'screens/onboarding/common/ChooseGuardian.tsx',
  'app/pages/RotateGuardianReview.tsx',
  'app/pages/Rewards.tsx',
  'screens/rewards/RewardsRoot.tsx',
  'screens/rewards/RewardsOverviewTab.tsx',
  'screens/rewards/RewardsQuestsTab.tsx',
  'screens/rewards/RewardsTiersTab.tsx',
  'screens/rewards/RewardsRulesDrawer.tsx',
  'screens/rewards/PointsReceiptDrawer.tsx',
  'screens/rewards/SeasonShareCard.tsx',
  'screens/rewards/SeasonRecapDrawer.tsx',
  'screens/rewards/RewardsHomeStrip.tsx',
  'screens/rewards/ArcadeQuestStrip.tsx',
  'screens/rewards/QuestCelebration.tsx'
];

describe('type scale guard', () => {
  it.each(FILES.filter(f => !(f in ALLOWED)))('%s uses the role utilities, not ad-hoc typography', file => {
    const source = fs.readFileSync(path.join(SRC, file), 'utf8');
    const allowedTokens = ALLOWED_TOKENS[file] ?? [];
    const offenders = source
      .split('\n')
      .map((line, i) => {
        let stripped = line.trim();
        for (const token of allowedTokens) stripped = stripped.split(token).join('');
        return { line: i + 1, text: stripped };
      })
      // Comments may name the classes they replaced.
      .filter(({ text }) => !text.startsWith('//') && !text.startsWith('*') && !text.startsWith('/*'))
      .filter(({ text }) => AD_HOC.some(pattern => pattern.test(text)));
    expect(offenders).toEqual([]);
  });

  it('flags the combinations it exists to catch', () => {
    const flagged = (className: string) => AD_HOC.some(pattern => pattern.test(className));
    expect(flagged('font-heading text-[15px] font-bold')).toBe(true);
    expect(flagged('font-sans text-sm leading-6')).toBe(true);
    expect(flagged('text-[13px] leading-[17px]')).toBe(true);
    expect(flagged('text-value text-ink')).toBe(false);
    expect(flagged('text-badge font-semibold')).toBe(false);
    expect(flagged('text-accent-tint-ink text-positive-tint-ink')).toBe(false);
  });

  // A subtree that swaps its face uses the one `face-heading` utility. An arbitrary-property remap is
  // invisible to the role guard above wherever FILES does not reach, so this case covers all of src.
  it('no source file remaps --font-sans with an arbitrary property', () => {
    const offenders = fs
      .readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter(f => /\.(ts|tsx|js|mjs|mts|css)$/.test(f) && !/\.test\.tsx?$/.test(f))
      .filter(f => fs.readFileSync(path.join(SRC, f), 'utf8').includes('[--font-sans:'))
      .sort();
    expect(offenders).toEqual([]);
  });

  it('keeps the allow-list honest: every entry still exists', () => {
    for (const file of Object.keys(ALLOWED)) expect(fs.existsSync(path.join(SRC, file))).toBe(true);
    for (const [file, tokens] of Object.entries(ALLOWED_TOKENS)) {
      const fullPath = path.join(SRC, file);
      expect(fs.existsSync(fullPath)).toBe(true);
      expect(FILES).toContain(file);
      const source = fs.readFileSync(fullPath, 'utf8');
      for (const token of tokens) expect(source).toContain(token);
    }
  });
});
