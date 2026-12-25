import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import YAML from 'yaml';

import { getEnvironmentConfig } from './environments';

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
  const parsed = YAML.parse(text) as {
    concurrency: { group: string; 'cancel-in-progress': boolean };
    on: {
      schedule: Array<{ cron: string }>;
      workflow_dispatch: { inputs: Record<string, { default?: unknown; options?: string[]; type?: string }> };
    };
    jobs: Record<
      string,
      {
        needs?: string;
        if?: string;
        'runs-on': string;
        'timeout-minutes': string | number;
        env?: Record<string, string>;
        'continue-on-error'?: boolean;
        steps: Array<{
          id?: string;
          name?: string;
          if?: string;
          run?: string;
          env?: Record<string, string>;
          'continue-on-error'?: boolean;
        }>;
      }
    >;
  };

  it('runs nightly at 05:30 UTC and by dispatch on the dispatched ref without cancelling in-flight runs', () => {
    expect(parsed.on.schedule).toEqual([{ cron: '30 5 * * *' }]);
    expect(text).toContain('ref: ${{ github.sha }}');
    expect(parsed.concurrency).toEqual({ group: 'e2e-mainnet-nightly', 'cancel-in-progress': false });
  });

  it('defaults to the larger runner, single Arbitrum USDCx pairing, all lanes, and markets disabled', () => {
    const inputs = parsed.on.workflow_dispatch.inputs;
    expect(inputs.runner).toMatchObject({
      type: 'choice',
      default: 'warp-ubuntu-latest-x64-8x',
      options: ['ubuntu-latest', 'warp-ubuntu-latest-x64-8x']
    });
    expect(inputs.lane).toMatchObject({
      type: 'choice',
      default: 'all',
      options: ['all', 'native', 'swap', 'epoch', 'near', 'usdcx', 'agglayer']
    });
    expect(inputs.usdcx_chains).toMatchObject({ type: 'string', default: 'arbitrum' });
    expect(inputs.run_markets).toMatchObject({ type: 'boolean', default: false });
    expect(parsed.jobs['mainnet-nightly']?.['runs-on']).toBe(
      "${{ github.event_name == 'workflow_dispatch' && inputs.runner || 'warp-ubuntu-latest-x64-8x' }}"
    );
  });

  it('runs all five fast lanes sequentially with --retries=0 --workers=1, continue-on-error, and a final gate', () => {
    const main = parsed.jobs['mainnet-nightly']!;
    expect(main['continue-on-error']).toBeUndefined();
    const lanes = [
      ['native-roundtrip', 'mainnet-round-trip.spec.ts'],
      ['swap-nightly', 'mainnet-nightly-swap.spec.ts'],
      ['epoch-nightly', 'mainnet-nightly-epoch.spec.ts'],
      ['near-nightly', 'mainnet-nightly-near.spec.ts'],
      ['usdcx-round-trip', 'mainnet-bridge-loop.spec.ts']
    ] as const;
    let previousIndex = -1;
    for (const [id, spec] of lanes) {
      const idx = main.steps.findIndex(step => step.id === id);
      expect(idx).toBeGreaterThan(previousIndex);
      previousIndex = idx;
      const step = main.steps[idx]!;
      expect(step['continue-on-error']).toBe(true);
      expect(step.if).toContain("steps.wallet-build.outcome == 'success'");
      expect(step.run).toContain(
        `yarn playwright test ${spec} --config playwright.mainnet.config.ts --retries=0 --workers=1`
      );
    }
    const usdcx = main.steps.find(step => step.id === 'usdcx-round-trip')!;
    expect(usdcx.env?.E2E_MAINNET_USDCX_CHAINS).toBe(
      "${{ github.event_name == 'schedule' && 'arbitrum' || inputs.usdcx_chains }}"
    );

    const gateIdx = main.steps.findIndex(step => step.name === 'Enforce lane results');
    expect(gateIdx).toBeGreaterThan(previousIndex);
    const gate = main.steps[gateIdx]!;
    expect(gate['continue-on-error']).toBeUndefined();
    expect(gate.if).toContain('always() && !cancelled()');
    expect(gate.run).toContain('exit "$failed"');
  });

  it('runs Markets even when lane is agglayer, fails fast without EVM key, and keeps step timeouts above spec timeouts', () => {
    const main = parsed.jobs['mainnet-nightly']!;
    expect(main.if).toContain('|| inputs.run_markets');
    expect(main['timeout-minutes']).toBe("${{ github.event_name == 'workflow_dispatch' && 355 || 255 }}");
    expect(main.env?.WALLETCONNECT_PROJECT_ID).toBe('${{ secrets.WALLETCONNECT_ONE_CLICK_E2E_PROJECT_ID }}');
    const evmGuardIdx = main.steps.findIndex(step => step.name === 'Require the Ethereum key');
    const initIdx = main.steps.findIndex(step => step.id === 'wallet-report-init');
    expect(evmGuardIdx).toBe(0);
    expect(evmGuardIdx).toBeLessThan(initIdx);
    const evmGuard = main.steps[evmGuardIdx]!;
    for (const lane of ['epoch', 'near', 'usdcx', 'all']) {
      expect(evmGuard.if).toContain(`inputs.lane == '${lane}'`);
    }
    const stepTimeout = (id: string) => {
      const step = main.steps.find(item => item.id === id) as { 'timeout-minutes'?: number | string } | undefined;
      if (typeof step?.['timeout-minutes'] !== 'number') throw new Error(`Missing numeric timeout-minutes on ${id}`);
      return step['timeout-minutes'];
    };
    const usdcxStep = main.steps.find(item => item.id === 'usdcx-round-trip') as
      | { 'timeout-minutes'?: number | string }
      | undefined;
    expect(usdcxStep?.['timeout-minutes']).toBe("${{ github.event_name == 'workflow_dispatch' && 85 || 50 }}");
    expect((usdcxStep as { env?: Record<string, string> } | undefined)?.env?.E2E_MAINNET_USDCX_CHAINS).toBe(
      "${{ github.event_name == 'schedule' && 'arbitrum' || inputs.usdcx_chains }}"
    );
    expect(stepTimeout('native-roundtrip')).toBeGreaterThan(30);
    expect(stepTimeout('swap-nightly')).toBeGreaterThan(30);
    expect(stepTimeout('epoch-nightly')).toBeGreaterThan(30);
    expect(stepTimeout('near-nightly')).toBeGreaterThan(35);
    expect(stepTimeout('markets-build')).toBeGreaterThanOrEqual(10);
    expect(stepTimeout('markets-preview')).toBeGreaterThan(4);
    expect(stepTimeout('perps-round-trip')).toBeGreaterThan(20);
    expect(stepTimeout('predictions-round-trip')).toBeGreaterThan(20);

    const commonBounded = main.steps
      .filter(
        step =>
          step.id !== 'usdcx-round-trip' &&
          !['markets-build', 'markets-preview', 'perps-round-trip', 'predictions-round-trip'].includes(
            String(step.id ?? '')
          )
      )
      .reduce((sum, step) => {
        const value = (step as { 'timeout-minutes'?: unknown })['timeout-minutes'];
        if (value === undefined) return sum;
        if (typeof value !== 'number') {
          throw new Error(`Unexpected non-numeric timeout-minutes on ${String(step.id ?? step.name ?? 'step')}`);
        }
        return sum + value;
      }, 0);
    const marketsBounded = ['markets-build', 'markets-preview', 'perps-round-trip', 'predictions-round-trip'].reduce(
      (sum, id) => sum + stepTimeout(id),
      0
    );
    expect(255).toBeGreaterThanOrEqual(commonBounded + 50);
    expect(355).toBeGreaterThanOrEqual(commonBounded + 85 + marketsBounded);

    const summaryStep = main.steps.find(step => step.name === 'Publish lane summaries');
    expect(summaryStep?.run).not.toContain('xargs');
    const enforceStep = main.steps.find(step => step.name === 'Enforce lane results');
    const enforcedOutcomes = Object.keys(enforceStep?.env ?? {}).filter(key => key.endsWith('_OUTCOME'));
    expect(enforcedOutcomes.length).toBeGreaterThanOrEqual(9);
    for (const key of enforcedOutcomes) {
      expect(summaryStep?.env?.[key]).toBe(enforceStep?.env?.[key]);
      expect(summaryStep?.run).toContain(`label_for "$${key}"`);
    }

    const jobCjs = readFileSync(resolve(__dirname, '../../../scripts/wallet-e2e/job.cjs'), 'utf8');
    expect(jobCjs).toContain("['mainnet', { scheduled: 255, manual: 355 }]");
  });

  it('builds both the read-only and counterparty Epoch SDK bundles', () => {
    const buildSdks = parsed.jobs['mainnet-nightly']!.steps.find(step => step.id === 'setup-build-epoch-sdks')!;
    expect(buildSdks.run).toContain('scripts/helpers/mainnet-epoch-readonly-sdk.ts');
    expect(buildSdks.run).toContain('scripts/helpers/mainnet-epoch-counterparty-sdk.ts');
    expect(buildSdks.run).toContain('nightly-epoch-readonly-sdk.cjs');
    expect(buildSdks.run).toContain('nightly-epoch-counterparty-sdk.cjs');
  });

  it('keeps zero cross-run artifact recovery latches in the simplified workflow', () => {
    for (const removed of [
      'mainnet-swap-artifacts',
      'mainnet-loop-upload',
      'mainnet-loop-process',
      'verify-mainnet-near-replacement',
      'recovery-barrier',
      'legacy-barrier',
      'Verify original AggLayer failure is settled'
    ]) {
      expect(text).not.toContain(removed);
    }
  });

  it('runs AggLayer independently after mainnet-nightly even when a fast lane fails', () => {
    const agglayer = parsed.jobs['mainnet-agglayer']!;
    expect(agglayer.needs).toBe('mainnet-nightly');
    expect(agglayer.if).toContain('always() && !cancelled()');
    expect(agglayer.if).toContain(
      "github.event_name == 'schedule' || inputs.lane == 'all' || inputs.lane == 'agglayer'"
    );
    expect(agglayer['runs-on']).toBe('ubuntu-latest');
    expect(agglayer['timeout-minutes']).toBe("${{ github.event_name == 'workflow_dispatch' && 230 || 185 }}");
    const guardIdx = agglayer.steps.findIndex(step => step.name === 'Require the Ethereum key');
    const checkoutIdx = agglayer.steps.findIndex(
      step => String(step.name ?? '').includes('Check') || Boolean(step.id === 'wallet-report-init')
    );
    expect(guardIdx).toBe(0);
    expect(guardIdx).toBeLessThan(checkoutIdx);
    const run = agglayer.steps.find(step => step.id === 'agglayer-run')!;
    expect(run.run).toContain(
      'yarn playwright test mainnet-agglayer-loop.spec.ts --config playwright.mainnet.config.ts --retries=0 --workers=1'
    );
    expect(agglayer.steps.find(step => step.name === 'Publish the AggLayer summary')?.if).toBe('always()');
  });

  it('forwards every pre-build step outcome to the report without changing step gating', () => {
    for (const job of ['mainnet-nightly', 'mainnet-agglayer']) {
      const steps = parsed.jobs[job]?.steps ?? [];
      const init = steps.findIndex(step => step.id === 'wallet-report-init');
      const build = steps.findIndex(step => step.id === 'wallet-build');
      const assemble = steps.find(step => step.id === 'wallet-report-assemble')!;
      const pre = steps.slice(init + 1, build);
      expect(pre.length).toBeGreaterThan(8);
      const ids = pre.map(step => step.id);
      expect(ids.every(id => typeof id === 'string' && id !== '')).toBe(true);
      expect(new Set(ids).size).toBe(ids.length);
      const forwarded = assemble.env?.REPORT_SETUP_OUTCOMES ?? '';
      expect(Array.from(forwarded.matchAll(/steps\.([\w-]+)\.outcome/g), match => match[1])).toEqual(ids);
      expect(forwarded.replace(/\$\{\{ steps\.[\w-]+\.outcome \}\}/g, '').trim()).toBe('');
      for (const step of pre) {
        expect(step['continue-on-error']).toBeUndefined();
        expect(String(step.if ?? '')).not.toMatch(/always\(\)|cancelled\(\)|failure\(\)/);
      }
    }
  });
});
