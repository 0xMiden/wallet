import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import ts from 'typescript';

const source = readFileSync(resolve(__dirname, '../tests/mainnet/mainnet-predictions-loop.spec.ts'), 'utf8');

describe('funded Predictions nightly production path', () => {
  it('uses published Predictions funding without rewriting the configured market', () => {
    expect(source).not.toMatch(/MAINNET_NIGHTLY_ONE_CLICK_URL|setEligibilityFixtureConfig|forgetFixtureConfig/);
    expect(source).toContain('loadMainnetDocument()');
    expect(source).toContain('parseBridgeConfig');
  });

  it('leaves eligibility to the production Wallet', () => {
    expect(source.match(/helpers\/feature-eligibility|\/_fixture\//g) ?? []).toEqual([]);
  });

  it('places orders only after a fresh deposit reconciles automatically', () => {
    const spec = ts.createSourceFile('mainnet-predictions-loop.spec.ts', source, ts.ScriptTarget.Latest);
    const orderGuards: boolean[] = [];
    function visit(node: ts.Node, nominalFunding = false): void {
      if (ts.isIfStatement(node) && node.expression.getText(spec) === 'nominalFunding') {
        visit(node.thenStatement, true);
        if (node.elseStatement) visit(node.elseStatement, nominalFunding);
        return;
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(spec) === 'confirmSwipe' &&
        node.arguments[0]?.getText(spec) === "page.getByTestId('predictions-order-submit')"
      ) {
        orderGuards.push(nominalFunding);
      }
      node.forEachChild(child => visit(child, nominalFunding));
    }
    visit(spec);

    expect(orderGuards).toEqual([true, true]);
    expect(source).toContain('const nominalFunding = summary.depositExecuted && summary.reconcilerSweptAutomatically;');
  });

  it('observes the normal consumer after withdrawal', () => {
    const receipt = source.slice(source.indexOf("key: 'usable_receipt'"), source.indexOf('const postHl ='));
    expect(receipt).toContain('pendingNoteTotal');
    expect(receipt).toContain("message: 'Activity list did not render the Received +USDCX row'");
    expect(receipt).not.toMatch(/__TEST_INTERCOM__|PROCESS_TRANSACTIONS_REQUEST|triggerSync\(/);
  });
});

describe('funded Markets account entry', () => {
  it.each(['perps', 'predictions'])('opens %s after normal wallet import and sidebar entry', venue => {
    const spec = readFileSync(resolve(__dirname, `../tests/mainnet/mainnet-${venue}-loop.spec.ts`), 'utf8');
    expect(spec).not.toContain('openPlainAccount');
    expect(spec).toContain('openMainnetMarketsSidebar');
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
