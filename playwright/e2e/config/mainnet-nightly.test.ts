import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import YAML from 'yaml';

import { getEnvironmentConfig } from './environments';
import { depositAddressArtifactKind } from '../../../scripts/mainnet-deposit-address-artifacts.mjs';

describe('mainnet environment', () => {
  const previous = process.env.E2E_NETWORK;

  afterEach(() => {
    if (previous === undefined) delete process.env.E2E_NETWORK;
    else process.env.E2E_NETWORK = previous;
  });

  it('points at the mainnet node and the bundled LambdaClass operator', () => {
    process.env.E2E_NETWORK = 'mainnet';
    expect(getEnvironmentConfig()).toMatchObject({
      name: 'mainnet',
      rpcUrl: 'https://rpc.mainnet.miden.io',
      provingUrl: 'https://tx-prover.mainnet.miden.io',
      transportUrl: 'https://transport.mainnet.miden.io',
      networkFlag: 'mainnet',
      guardianUrl: 'https://guardian.cedar.internal.lambdaclass.com',
      chargesFees: true,
      delegateProving: true,
      mintAmount: 1
    });
  });
});

describe('mainnet nightly workflow', () => {
  const text = readFileSync(resolve(__dirname, '../../../.github/workflows/e2e-mainnet-nightly.yml'), 'utf8');

  it('runs nightly at 05:30 UTC, after e2e-resilience.yml, and by dispatch on the dispatched ref', () => {
    const live = text.split('\n').filter(line => !line.trim().startsWith('#') && line.includes('cron:'));
    expect(live).toEqual(["    - cron: '30 5 * * *'"]);
    expect(text).toContain('workflow_dispatch:');
    // Each run checks out its dispatched commit, even if its branch moves while queued.
    expect(text).toContain('ref: ${{ github.sha }}');
    expect(text).toContain('cancel-in-progress: false');
  });

  /** Every job of the workflow, in file order. */
  const JOBS = ['mainnet-nightly', 'mainnet-agglayer', 'mainnet-deposit-address'];

  /** The lines of one job, from its id to the next job's. */
  const jobText = (id: string): string => {
    const lines = text.split('\n');
    const at = lines.indexOf(`  ${id}:`);
    if (at === -1) throw new Error(`no job ${id}`);
    const end = lines.findIndex((line, index) => index > at && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(line));
    return lines.slice(at, end === -1 ? undefined : end).join('\n');
  };

  it('runs the main job on the dispatched runner, and defaults to the larger runner for both triggers', () => {
    expect(text).toMatch(
      /workflow_dispatch:\n {4}inputs:\n {6}runner:\n(?: {8}.*\n)*? {8}default: warp-ubuntu-latest-x64-8x\n {8}options:\n {10}- ubuntu-latest\n {10}- warp-ubuntu-latest-x64-8x\n/
    );
    expect(jobText('mainnet-nightly')).toContain(
      "    runs-on: ${{ github.event_name == 'workflow_dispatch' && inputs.runner || 'warp-ubuntu-latest-x64-8x' }}"
    );
  });

  it('loops the USDCx routes in the main job and AggLayer in a job of its own after it', () => {
    const main = jobText('mainnet-nightly');
    expect(main).toContain('yarn playwright test mainnet-bridge-loop.spec.ts');
    expect(main).not.toContain('mainnet-agglayer-loop.spec.ts');
    // The first step marks the job started, so a failed main job still hands over to the AggLayer job.
    expect(main).toMatch(/ {4}steps:\n(?: {6}#.*\n)* {6}- name: Mark the main job started\n {8}id: started\n/);
    expect(main).toContain('      started: ${{ steps.started.outputs.started }}');

    const agglayer = jobText('mainnet-agglayer');
    expect(agglayer).toContain('    needs: mainnet-nightly');
    expect(agglayer).toContain("!cancelled() && !inputs.swaps_only && needs.mainnet-nightly.outputs.started == 'true'");
    expect(agglayer).toContain("needs.mainnet-nightly.outputs.recovery_only != 'true'");
    expect(agglayer).toContain('    runs-on: ubuntu-latest');
    expect(agglayer).toContain("    timeout-minutes: ${{ github.event_name == 'workflow_dispatch' && 230 || 185 }}");
    expect(agglayer).toContain(
      'yarn playwright test mainnet-agglayer-loop.spec.ts --config playwright.mainnet.config.ts'
    );
    expect(agglayer).toContain('E2E_MAINNET_EVM_KEY: ${{ secrets.E2E_MAINNET_EVM_KEY }}');
    expect(agglayer).toContain('E2E_MAINNET_PLAIN_SEED: ${{ secrets.E2E_MAINNET_PLAIN_SEED }}');
    expect(agglayer).toMatch(/- name: Publish the AggLayer summary\n {8}if: always\(\)\n/);
    expect(agglayer).toContain('agglayer-night.md >> "$GITHUB_STEP_SUMMARY"');
  });

  it('publishes the USDCx payout summary', () => {
    const main = jobText('mainnet-nightly');
    const loops = main.indexOf('yarn playwright test mainnet-bridge-loop.spec.ts');
    const step = main.indexOf('      - name: Publish the USDCx payout summary\n');
    expect(loops).toBeGreaterThanOrEqual(0);
    expect(step).toBeGreaterThan(loops);
    const body = main.slice(step, main.indexOf('\n      - name:', step + 1));
    // always(): a night whose payout wait fails still reports the fees of the burns Circle paid.
    expect(body).toMatch(/\n {8}if: always\(\)\n/);
    expect(body).toContain('if [ -f test-results/mainnet-usdcx-payouts.md ]; then');
    expect(body).toContain('cat test-results/mainnet-usdcx-payouts.md >> "$GITHUB_STEP_SUMMARY"');
  });

  it('runs the deposit-address job only behind the relay variable, after the AggLayer job and the recovery barrier', () => {
    const job = jobText('mainnet-deposit-address');
    expect(job).toContain('    needs: [mainnet-nightly, mainnet-agglayer]');
    const gate = job.split('\n').find(line => line.startsWith('    if: ')) ?? '';
    expect(gate).toContain("!cancelled() && vars.E2E_MAINNET_RELAY_BASE_URL != ''");
    expect(gate).toContain('!inputs.swaps_only && !inputs.loops_only');
    expect(gate).toContain("needs.mainnet-nightly.outputs.recovery_only != 'true'");
    expect(gate).toContain(
      "(needs.mainnet-nightly.outputs.legacy_cleared == 'true' || (inputs.deposit_address_only && needs.mainnet-nightly.outputs.deposit_address_cleared == 'true'))"
    );
    expect(job).toContain("    timeout-minutes: ${{ github.event_name == 'workflow_dispatch' && 195 || 150 }}");
    expect(job).toContain('E2E_MAINNET_RELAY_BASE_URL: ${{ vars.E2E_MAINNET_RELAY_BASE_URL }}');
    expect(job).toContain('E2E_MAINNET_RELAY_EXECUTOR: ${{ vars.E2E_MAINNET_RELAY_EXECUTOR }}');
    expect(job).toContain(
      "MAINNET_DEPOSIT_ADDRESS_LOSS_BUDGET_USD_MICROS: ${{ github.event_name == 'schedule' && '1500000' || inputs.deposit_address_loss_budget_usd_micros }}"
    );
    expect(job).toContain(
      'bash scripts/wallet-e2e/run.sh deposit-address-loop xvfb-run -a yarn playwright test mainnet-deposit-address-loop.spec.ts --config playwright.mainnet.config.ts --retries=0'
    );
    // The key guard, the original-run guard and the allowance check come before anything else.
    const guard = job.indexOf('E2E_MAINNET_EVM_KEY is empty');
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(guard).toBeLessThan(job.indexOf('uses: actions/checkout@'));
    expect(job.slice(0, guard)).toContain('[ "$GITHUB_RUN_ATTEMPT" = 1 ]');
    // Each funding transfer is released only by its own uploaded record; the other routes and the end are the
    // alternatives of a leg that did not run.
    for (const route of ['usdcx', 'epoch', 'agglayer']) {
      expect(job).toContain(`gate: test-results/mainnet-deposit-address-state/roundtrip.json.fund-${route}\n`);
      expect(job).toContain(`artifact-name: mainnet-deposit-address-fund-${route}-\${{ github.run_id }}`);
    }
    expect(job).toMatch(/- name: Retain the deposit-address checkpoint\n {8}if: always\(\) && hashFiles\(/);
    expect(job).toContain('name: mainnet-deposit-address-final-${{ github.run_id }}');
    expect(job.indexOf('- name: Stop the deposit-address loop')).toBeLessThan(
      job.indexOf('- name: Retain the deposit-address checkpoint')
    );
    expect(job).toContain('deposit-address-night.md >> "$GITHUB_STEP_SUMMARY"');
    // The other jobs never run the deposit-address spec.
    expect(jobText('mainnet-nightly')).not.toContain('mainnet-deposit-address-loop.spec.ts');
    expect(jobText('mainnet-agglayer')).not.toContain('mainnet-deposit-address-loop.spec.ts');
  });

  it('uploads under the checkpoint prefix only records that the checkpoint finder reads', () => {
    // The finder refuses a run with an unknown `mainnet-deposit-address-` artifact, so any other artifact of the job
    // (the public summary) must be named outside that prefix, or every later night stops at the find step.
    const names = [...jobText('mainnet-deposit-address').matchAll(/^ +(?:artifact-)?name: (.+)$/gm)]
      .map(match => (match[1] ?? '').replaceAll('${{ github.run_id }}', '20'))
      .filter(name => /^[\w.-]+$/.test(name));
    expect(names.length).toBeGreaterThanOrEqual(5);
    const prefixed = names.filter(name => name.startsWith('mainnet-deposit-address-'));
    expect(prefixed.map(name => [name, depositAddressArtifactKind(name, 20) ?? 'unknown'])).toEqual(
      prefixed.map(name => [name, name.includes('-final-') ? 'final' : 'funding'])
    );
  });

  it('lets deposit_address_only clear the deposit-address job and no fresh loop of the main job', () => {
    expect(text).toMatch(/ {6}deposit_address_only:\n {8}description: .*\n {8}type: boolean\n {8}default: false\n/);
    expect(text).toMatch(/ {6}deposit_address_loss_budget_usd_micros:\n(?: {8}.*\n)*? {8}default: '1500000'\n/);
    const main = jobText('mainnet-nightly');
    expect(main).toContain(
      '      deposit_address_cleared: ${{ steps.recovery-barrier.outputs.deposit_address_cleared }}'
    );
    expect(main).toContain('recovery_cleared=${!recovered && !depositOnly}\\ndeposit_address_cleared=${!recovered}');
    expect(main).toContain('deposit_address_only needs E2E_MAINNET_RELAY_BASE_URL and no other selection or approval.');
  });

  it('runs the live Perps mainnet loop after USDCx bridges and publishes its sanitized summary', () => {
    const main = jobText('mainnet-nightly');
    const usdcx = main.indexOf('yarn playwright test mainnet-bridge-loop.spec.ts');
    const perpsRun = main.indexOf('yarn playwright test mainnet-perps-loop.spec.ts');
    const summaryStep = main.indexOf('      - name: Publish the perps summary\n');
    expect(perpsRun).toBeGreaterThan(usdcx);
    expect(summaryStep).toBeGreaterThan(perpsRun);
    expect(main).toContain(
      'E2E_PLAYWRIGHT_OUTPUT_DIR=test-results/mainnet-perps-loop bash scripts/wallet-e2e/run.sh perps-round-trip xvfb-run -a yarn playwright test mainnet-perps-loop.spec.ts --config playwright.mainnet.config.ts --retries=0'
    );
    const runStep = main.slice(
      main.indexOf('      - name: Run perps mainnet round trip\n'),
      main.indexOf('\n      - name:', main.indexOf('      - name: Run perps mainnet round trip\n') + 1)
    );
    for (const guard of [
      '!inputs.swaps_only',
      '!inputs.bridges_only',
      '!inputs.loops_only',
      "recovery_only != 'true'",
      "recovery_cleared == 'true'",
      "legacy_cleared == 'true'",
      "native-roundtrip.outcome == 'success'"
    ]) {
      expect(runStep).toContain(guard);
    }
    const publishBody = main.slice(summaryStep, main.indexOf('\n      - name:', summaryStep + 1));
    expect(publishBody).toMatch(/\n {8}if: always\(\)\n/);
    expect(publishBody).toContain('test-results/mainnet-perps-summary.md');
    expect(main).toContain('test-results/mainnet-perps-summary.json');
    expect(main).toContain('REPORT_INVOCATION_PERPS_ROUND_TRIP: ${{ steps.wallet-observe-perps-round-trip.outcome }}');
  });

  it('runs the live Predictions mainnet loop after Perps and publishes its sanitized summary', () => {
    const main = jobText('mainnet-nightly');
    const perpsRun = main.indexOf('yarn playwright test mainnet-perps-loop.spec.ts');
    const predictionsRun = main.indexOf('yarn playwright test mainnet-predictions-loop.spec.ts');
    const summaryStep = main.indexOf('      - name: Publish the predictions summary\n');
    expect(predictionsRun).toBeGreaterThan(perpsRun);
    expect(summaryStep).toBeGreaterThan(predictionsRun);
    expect(main).toContain(
      'E2E_PLAYWRIGHT_OUTPUT_DIR=test-results/mainnet-predictions-loop bash scripts/wallet-e2e/run.sh predictions-round-trip xvfb-run -a yarn playwright test mainnet-predictions-loop.spec.ts --config playwright.mainnet.config.ts --retries=0'
    );
    const runStep = main.slice(
      main.indexOf('      - name: Run predictions mainnet round trip\n'),
      main.indexOf('\n      - name:', main.indexOf('      - name: Run predictions mainnet round trip\n') + 1)
    );
    for (const guard of [
      '!inputs.swaps_only',
      '!inputs.bridges_only',
      '!inputs.loops_only',
      "recovery_only != 'true'",
      "recovery_cleared == 'true'",
      "legacy_cleared == 'true'",
      "native-roundtrip.outcome == 'success'"
    ]) {
      expect(runStep).toContain(guard);
    }
    const publishBody = main.slice(summaryStep, main.indexOf('\n      - name:', summaryStep + 1));
    expect(publishBody).toMatch(/\n {8}if: always\(\)\n/);
    expect(publishBody).toContain('test-results/mainnet-predictions-summary.md');
    expect(main).toContain('test-results/mainnet-predictions-summary.json');
    expect(main).toContain(
      'REPORT_INVOCATION_PREDICTIONS_ROUND_TRIP: ${{ steps.wallet-observe-predictions-round-trip.outcome }}'
    );
  });

  it('fails the AggLayer job when the Ethereum key is empty', () => {
    const agglayer = jobText('mainnet-agglayer');
    const guard = agglayer.indexOf('E2E_MAINNET_EVM_KEY is empty');
    const playwright = agglayer.indexOf('yarn playwright test mainnet-agglayer-loop.spec.ts');
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(guard).toBeLessThan(playwright);
    expect(guard).toBeLessThan(agglayer.indexOf('uses: actions/checkout@'));
    expect(agglayer.slice(guard, playwright)).toContain('exit 1');
    expect(jobText('mainnet-nightly')).not.toContain('E2E_MAINNET_EVM_KEY is empty');
  });

  it('keeps the run one verdict: a failure in either job fails the run', () => {
    // Only the four dedicated reporting steps are best effort. Job-level and all existing step failures retain their verdict.
    for (const job of JOBS) {
      const [jobSettings, ...steps] = jobText(job).split(/^ {6}- name: /m);
      expect(jobSettings).not.toContain('continue-on-error');
      expect(steps.filter(step => step.includes('continue-on-error')).map(step => step.split('\n')[0])).toEqual([
        'Initialize Wallet E2E report',
        'Capture Wallet E2E build identity',
        'Assemble Wallet E2E report',
        'Upload Wallet E2E report'
      ]);
      for (const step of steps.filter(step => step.includes('continue-on-error'))) {
        expect(step).toMatch(/^ {8}continue-on-error: true$/m);
      }
    }
  });

  it('forwards every pre-build step outcome to the report without changing step gating', () => {
    const parsed = YAML.parse(text) as { jobs: Record<string, { steps: Record<string, unknown>[] }> };
    for (const job of JOBS) {
      const steps = parsed.jobs[job]?.steps ?? [];
      const init = steps.findIndex(step => step.id === 'wallet-report-init');
      const build = steps.findIndex(step => step.id === 'wallet-build');
      const assemble = steps.find(step => step.id === 'wallet-report-assemble') as { env: Record<string, string> };
      const pre = steps.slice(init + 1, build);
      expect(pre.length).toBeGreaterThan(8);
      const ids = pre.map(step => step.id);
      expect(ids.every(id => typeof id === 'string' && id !== '')).toBe(true);
      expect(new Set(ids).size).toBe(ids.length);
      const forwarded = assemble.env.REPORT_SETUP_OUTCOMES ?? '';
      expect(Array.from(forwarded.matchAll(/steps\.([\w-]+)\.outcome/g), match => match[1])).toEqual(ids);
      expect(forwarded.replace(/\$\{\{ steps\.[\w-]+\.outcome \}\}/g, '').trim()).toBe('');
      // Unchanged semantics: a failed setup step still stops the job and is never tolerated.
      for (const step of pre) {
        expect(step['continue-on-error']).toBeUndefined();
        expect(String(step.if ?? '')).not.toMatch(/always\(\)|cancelled\(\)|failure\(\)/);
      }
    }
  });
});
