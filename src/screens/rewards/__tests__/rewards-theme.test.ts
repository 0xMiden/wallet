import fs from 'fs';
import path from 'path';

import type { RewardsTierId } from 'lib/rewards/types';

import { TIER_VISUAL_STYLES } from '../tier-styles';

const css = fs.readFileSync(path.join(__dirname, '../../../main.css'), 'utf8');
const tailwindConfig = fs.readFileSync(path.join(__dirname, '../../../../tailwind.config.ts'), 'utf8');

function themeVars(selector: ':root' | '.dark'): Record<string, string> {
  const layer = css.slice(css.indexOf('@layer base {'));
  const start = layer.indexOf(`  ${selector} {`);
  const end = layer.indexOf('\n  }', start);
  const vars: Record<string, string> = {};
  for (const m of layer.slice(start, end).matchAll(/--([\w-]+):\s*([^;]+);/g)) {
    if (m[1] && m[2]) vars[m[1]] = m[2].trim();
  }
  return vars;
}

function luminance(hex: string): number {
  const match = hex.replace('#', '').match(/../g);
  if (!match || match.length < 3) throw new Error(`not a hex color: ${hex}`);
  const channels = match
    .slice(0, 3)
    .map(c => parseInt(c, 16) / 255)
    .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const TIERS: readonly RewardsTierId[] = ['starter', 'bronze', 'silver', 'gold', 'obsidian'];

describe('Seasonal Rewards semantic tokens & contrast', () => {
  it('defines and maps all tier and streak CSS variables in main.css and tailwind.config.ts', () => {
    const root = themeVars(':root');
    const dark = themeVars('.dark');

    for (const tier of TIERS) {
      for (const part of ['tint', 'ink', 'accent'] as const) {
        const varName = `tier-${tier}-${part}`;
        expect(root[varName]).toMatch(/^#[0-9a-f]{6}$/i);
        expect(dark[varName]).toMatch(/^#[0-9a-f]{6}$/i);
        expect(tailwindConfig).toContain(`'${varName}': 'var(--${varName})'`);
      }
      expect(TIER_VISUAL_STYLES[tier]).toBeDefined();
    }

    for (const streakVar of ['rewards-streak-tint', 'rewards-streak-ink'] as const) {
      expect(root[streakVar]).toMatch(/^#[0-9a-f]{6}$/i);
      expect(dark[streakVar]).toMatch(/^#[0-9a-f]{6}$/i);
      expect(tailwindConfig).toContain(`'${streakVar}': 'var(--${streakVar})'`);
    }
  });

  it.each([':root', '.dark'] as const)(
    'satisfies WCAG AA >= 4.5:1 contrast for all tier and streak ink pairings in %s',
    selector => {
      const vars = themeVars(selector);
      const page = vars['ds-page']!;
      const fill = vars['ds-fill']!;

      for (const tier of TIERS) {
        const ink = vars[`tier-${tier}-ink`]!;
        const tint = vars[`tier-${tier}-tint`]!;
        const accent = vars[`tier-${tier}-accent`]!;

        expect(contrast(ink, tint)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(ink, page)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(ink, fill)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(accent, page)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(accent, fill)).toBeGreaterThanOrEqual(4.5);
      }

      const streakInk = vars['rewards-streak-ink']!;
      const streakTint = vars['rewards-streak-tint']!;
      expect(contrast(streakInk, streakTint)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(streakInk, page)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(streakInk, fill)).toBeGreaterThanOrEqual(4.5);
    }
  );
});
