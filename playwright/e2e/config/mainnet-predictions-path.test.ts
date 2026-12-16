import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const source = readFileSync(resolve(__dirname, '../tests/mainnet/mainnet-predictions-loop.spec.ts'), 'utf8');

type FundingArm = 'then' | 'else' | 'outside';

function locatorTestId(spec: ts.SourceFile, node?: ts.Expression): string | undefined {
  if (!node || !ts.isCallExpression(node) || node.expression.getText(spec) !== 'page.getByTestId') return undefined;
  const id = node.arguments[0];
  return id && ts.isStringLiteral(id) ? id.text : undefined;
}

describe('funded Predictions nightly production path', () => {
  it('uses published Predictions funding without rewriting the configured market', () => {
    expect(source).not.toMatch(/MAINNET_NIGHTLY_ONE_CLICK_URL|setEligibilityFixtureConfig|forgetFixtureConfig/);
    expect(source).toContain('loadMainnetDocument()');
    expect(source).toContain('parseBridgeConfig');
  });

  it('leaves eligibility to the production Wallet', () => {
    expect(source.match(/helpers\/feature-eligibility|\/_fixture\//g) ?? []).toEqual([]);
  });

  it('guards orders with fresh reconciliation and leaves withdrawal available for recovery', () => {
    const spec = ts.createSourceFile('mainnet-predictions-loop.spec.ts', source, ts.ScriptTarget.Latest);
    const aliases = new Map<string, string>();
    const submits: [string, string, FundingArm][] = [];

    function visit(node: ts.Node, fundingArm: FundingArm = 'outside'): void {
      if (ts.isIfStatement(node) && node.expression.getText(spec) === 'nominalFunding') {
        visit(node.thenStatement, fundingArm === 'else' ? 'else' : 'then');
        if (node.elseStatement) visit(node.elseStatement, 'else');
        return;
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        const id = locatorTestId(spec, node.initializer);
        if (id) aliases.set(node.name.text, id);
      }
      if (ts.isCallExpression(node)) {
        if (node.expression.getText(spec) === 'confirmSubmit') {
          const target = node.arguments[0];
          const id = target && ts.isIdentifier(target) ? aliases.get(target.text) : locatorTestId(spec, target);
          if (id === 'predictions-order-submit' || id === 'predictions-withdraw-submit') {
            submits.push([id, 'confirmSubmit', fundingArm]);
          }
        } else if (ts.isPropertyAccessExpression(node.expression)) {
          const id = locatorTestId(spec, node.expression.expression);
          const method = node.expression.name.text;
          if (
            (id === 'predictions-withdraw-password' && method === 'fill') ||
            (id === 'predictions-withdraw-auth-confirm' && method === 'click')
          ) {
            const operation = `${method}(${node.arguments.map(argument => argument.getText(spec)).join(', ')})`;
            submits.push([id, operation, fundingArm]);
          }
        }
      }
      node.forEachChild(child => visit(child, fundingArm));
    }
    visit(spec);

    expect(submits).toEqual([
      ['predictions-order-submit', 'confirmSubmit', 'then'],
      ['predictions-order-submit', 'confirmSubmit', 'then'],
      ['predictions-order-submit', 'confirmSubmit', 'else'],
      ['predictions-withdraw-submit', 'confirmSubmit', 'outside'],
      ['predictions-withdraw-password', 'fill(MARKETS_WALLET_PASSWORD)', 'outside'],
      ['predictions-withdraw-auth-confirm', 'click()', 'outside']
    ]);
    expect(source).toContain('const nominalFunding = summary.depositExecuted && summary.reconcilerSweptAutomatically;');
  });

  it('observes the normal consumer after withdrawal', () => {
    const receipt = source.slice(source.indexOf("key: 'usable_receipt'"), source.indexOf('const postHl ='));
    expect(receipt).toContain('pendingNoteTotal');
    expect(receipt).toContain("message: 'Activity list did not render the Received +USDCX row'");
    expect(receipt).not.toMatch(/__TEST_INTERCOM__|PROCESS_TRANSACTIONS_REQUEST|triggerSync\(/);
  });
  it('reveals Predictions position rows on both compact and desktop viewports', () => {
    expect(source).toContain('revealPredictionsPositionRow');
    expect(source).not.toMatch(/getByTestId\('predictions-positions-compact-toggle'\)\s*\.or\(/);
  });
});

describe('funded Markets account entry', () => {
  it.each(['perps', 'predictions'])('opens %s after normal wallet import and sidebar entry', venue => {
    const spec = readFileSync(resolve(__dirname, `../tests/mainnet/mainnet-${venue}-loop.spec.ts`), 'utf8');
    expect(spec).not.toContain('openPlainAccount');
    expect(spec).toContain('openMainnetMarketsSidebar');
  });

  it('uses the Guardian key pair instead of the Plain seed', () => {
    const helper = readFileSync(resolve(__dirname, '../helpers/mainnet-markets-sidebar.ts'), 'utf8');
    expect(helper).toContain('E2E_MAINNET_GUARDIAN_KEY_PAIR');
    expect(helper).toContain('recoverGuardianFromHotKey');
    expect(helper).not.toContain('E2E_MAINNET_PLAIN_SEED');
  });
});

describe('funded Markets startup safeguards', () => {
  it.each(['perps', 'predictions'])('requires a published wallet sync before %s funding', venue => {
    const spec = readFileSync(resolve(__dirname, `../tests/mainnet/mainnet-${venue}-loop.spec.ts`), 'utf8');
    expect(spec).toContain('await waitForMarketsFundingAccount(page, restoredAfter)');
  });

  it('keeps recovery words out of automation input logs', () => {
    const entry = readFileSync(resolve(__dirname, '../helpers/import-wallet.ts'), 'utf8');
    expect(entry).not.toMatch(/\.fill\(seed\[/);
  });
});

describe('funded Perps account safety', () => {
  it('requires fresh reconciled funding for trades and keeps recovery withdrawals available', () => {
    const filename = 'mainnet-perps-loop.spec.ts';
    const perps = readFileSync(resolve(__dirname, '../tests/mainnet', filename), 'utf8');
    const spec = ts.createSourceFile(filename, perps, ts.ScriptTarget.Latest);
    const targets = new Set([
      'perps-order-swipe',
      'perps-tpsl-drawer-submit',
      'perps-close-drawer-submit',
      'perps-withdraw-submit',
      'perps-withdraw-password',
      'perps-withdraw-auth-confirm'
    ]);
    const aliases = new Map<string, string>();
    const fundingCalculations: (string | undefined)[] = [];
    const submits: [string, string, FundingArm][] = [];

    function visit(node: ts.Node, fundingArm: FundingArm = 'outside'): void {
      if (ts.isIfStatement(node) && node.expression.getText(spec) === 'nominalFunding') {
        visit(node.thenStatement, fundingArm === 'else' ? 'else' : 'then');
        if (node.elseStatement) visit(node.elseStatement, 'else');
        return;
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        if (node.name.text === 'nominalFunding') fundingCalculations.push(node.initializer?.getText(spec));
        const id = locatorTestId(spec, node.initializer);
        if (id) aliases.set(node.name.text, id);
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const { expression: receiver, name } = node.expression;
        const id = ts.isIdentifier(receiver) ? aliases.get(receiver.text) : locatorTestId(spec, receiver);
        if (id && targets.has(id) && (name.text === 'click' || name.text === 'press' || name.text === 'fill')) {
          const operation = `${name.text}(${node.arguments.map(argument => argument.getText(spec)).join(', ')})`;
          submits.push([id, operation, fundingArm]);
        }
      }
      node.forEachChild(child => visit(child, fundingArm));
    }
    visit(spec);

    expect(fundingCalculations).toEqual(['summary.depositExecuted && summary.reconcilerSweptAutomatically']);
    expect(submits).toEqual([
      ['perps-order-swipe', 'click()', 'then'],
      ['perps-tpsl-drawer-submit', 'click()', 'then'],
      ['perps-close-drawer-submit', 'click()', 'then'],
      ['perps-close-drawer-submit', 'click()', 'else'],
      ['perps-withdraw-submit', 'click()', 'outside'],
      ['perps-withdraw-password', 'fill(MARKETS_WALLET_PASSWORD)', 'outside'],
      ['perps-withdraw-auth-confirm', 'click()', 'outside']
    ]);
  });
});

describe('published Markets feature kill-switches', () => {
  it('skips Markets preview and round-trip specs cleanly when disabled while keeping Predictions recovery enabled', () => {
    const preview = readFileSync(resolve(__dirname, '../tests/mainnet/mainnet-markets-preview.spec.ts'), 'utf8');
    const perps = readFileSync(resolve(__dirname, '../tests/mainnet/mainnet-perps-loop.spec.ts'), 'utf8');

    expect(preview).toContain('if (!perpsEnabled && !predictionsEnabled) {\n    test.skip(');
    expect(perps).toContain('if (published.features.perps !== true) {\n    test.skip(');
    expect(perps.indexOf('test.skip(')).toBeLessThan(perps.indexOf('try {'));
    expect(source).toContain('if (!recoveryOnly && published.features.predictions !== true) {\n    test.skip(');
    expect(source).toContain("process.env.MAINNET_PREDICTIONS_RECOVERY_ONLY === 'true'");
    expect(source.indexOf('test.skip(')).toBeLessThan(source.indexOf('try {'));
  });
});
