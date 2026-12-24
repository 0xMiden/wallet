/** @jest-environment node */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(__dirname, '..');

const HELPER_AND_SPEC_FILES = [
  'playwright/e2e/helpers/mainnet-swap-ui.ts',
  'playwright/e2e/helpers/mainnet-one-click-ui.ts',
  'playwright/e2e/helpers/mainnet-bridge-send.ts',
  'playwright/e2e/helpers/command-send.ts',
  'playwright/e2e/helpers/contact-network.ts',
  'playwright/e2e/tests/mainnet/mainnet-nightly-epoch.spec.ts',
  'playwright/e2e/tests/mainnet/mainnet-nightly-near.spec.ts'
];

// Selectors constructed dynamically via shared components or template literals in src/.
const DYNAMIC_SRC_PATTERNS: Record<string, { file: string; snippet: string }[]> = {
  'swap-advanced-options-toggle': [
    { file: 'src/components/ui/DetailCard.tsx', snippet: '`${dataTestId}-toggle`' },
    { file: 'src/screens/swap-flow/ReviewSwap.tsx', snippet: 'data-testid="swap-advanced-options"' }
  ],
  'transfer-type-public': [
    { file: 'src/screens/send-flow/TransferTypeDrawer.tsx', snippet: '`transfer-type-${type}`' }
  ],
  'send-network-options': [
    { file: 'src/screens/send-flow/NetworkField.tsx', snippet: 'data-testid={`${testIdPrefix}-network-options`}' },
    { file: 'src/screens/send-flow/SelectRecipient.tsx', snippet: 'testIdPrefix="send"' }
  ]
};

const DYNAMIC_TEMPLATE_PREFIXES = ['swap-token-', 'swap-expiry-preset-', 'deposit-token-'];

const DYNAMIC_NETWORK_FIELD_CHECKS = [
  { file: 'src/screens/send-flow/NetworkField.tsx', snippet: '`${testIdPrefix}-network-picker`' },
  { file: 'src/screens/send-flow/NetworkField.tsx', snippet: '`${testIdPrefix}-network-' },
  { file: 'src/screens/send-flow/SelectRecipient.tsx', snippet: 'testIdPrefix="send"' },
  { file: 'src/screens/send-flow/AddContactDrawer.tsx', snippet: 'testIdPrefix="add-contact"' }
];

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

describe('mainnet UI helper data-testid selectors', () => {
  const srcFiles = collectSourceFiles(resolve(ROOT, 'src'));
  const srcCorpus = srcFiles.map(file => readFileSync(file, 'utf8')).join('\n');

  it('finds every static getByTestId selector used by the mainnet helpers and specs in src/', () => {
    const testIds = new Set<string>();
    for (const relPath of HELPER_AND_SPEC_FILES) {
      const content = readFileSync(resolve(ROOT, relPath), 'utf8');
      for (const match of content.matchAll(/getByTestId\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        if (match[1]) testIds.add(match[1]);
      }
    }
    expect(testIds.size).toBeGreaterThan(20);

    const missing: string[] = [];
    for (const id of [...testIds].sort()) {
      const dynamic = DYNAMIC_SRC_PATTERNS[id];
      if (dynamic) {
        const ok = dynamic.every(({ file, snippet }) => readFileSync(resolve(ROOT, file), 'utf8').includes(snippet));
        if (!ok) missing.push(`${id} (dynamic contract broken)`);
        continue;
      }
      if (!srcCorpus.includes(id)) {
        missing.push(id);
      }
    }
    expect(missing).toEqual([]);
  });

  it('keeps dynamic testid prefixes used by mainnet helpers present in src/', () => {
    const missing = DYNAMIC_TEMPLATE_PREFIXES.filter(prefix => !srcCorpus.includes(prefix));
    for (const { file, snippet } of DYNAMIC_NETWORK_FIELD_CHECKS) {
      if (!readFileSync(resolve(ROOT, file), 'utf8').includes(snippet)) {
        missing.push(`${file}:${snippet}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
