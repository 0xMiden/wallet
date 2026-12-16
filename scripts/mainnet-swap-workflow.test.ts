/** @jest-environment node */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import YAML from 'yaml';

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
function object(value: unknown): Record<string, unknown> {
  if (!record(value)) throw new Error('Expected workflow mapping');
  return value;
}
const document = object(
  YAML.parse(readFileSync(resolve(__dirname, '../.github/workflows/e2e-mainnet-nightly.yml'), 'utf8'))
);
const jobs = object(document.jobs);
const main = object(jobs['mainnet-nightly']);
const steps = Array.isArray(main.steps) ? main.steps.filter(record) : [];
const index = (name: string) => steps.findIndex(step => step.name === name);
function step(name: string): Record<string, unknown> {
  const found = steps.find(entry => entry.name === name);
  if (!found) throw new Error(`Missing workflow step ${name}`);
  return found;
}

function runAgglayerPreflight(env: NodeJS.ProcessEnv) {
  const agglayer = object(jobs['mainnet-agglayer']);
  const preflight = Array.isArray(agglayer.steps)
    ? agglayer.steps.filter(record).find(entry => entry.id === 'agglayer-indexer-preflight')
    : undefined;
  if (typeof preflight?.run !== 'string') throw new Error('Missing AggLayer indexer preflight command');
  return spawnSync('bash', ['-e', '-c', preflight.run], {
    cwd: resolve(__dirname, '..'),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
    timeout: 15_000
  });
}

const freshSwapSteps = [
  'Prepare mainnet solver swap',
  'Upload mainnet swap forward authorization',
  'Run mainnet swap forward',
  'Upload swap SDK forward authority',
  'Upload swap SDK forward claim authority',
  'Wait for mainnet swap forward',
  'Upload mainnet swap reverse authorization',
  'Run mainnet swap reverse',
  'Upload swap SDK reverse authority',
  'Upload swap SDK reverse claim authority',
  'Wait for mainnet swap return'
];
function freshSwapStep(name: string): Record<string, unknown> {
  const found = steps
    .slice(index('Prepare mainnet solver swap'), index('Prepare mainnet Epoch loop'))
    .find(entry => entry.name === name);
  if (!found) throw new Error(`Missing fresh swap step ${name}`);
  return found;
}
function enabled(
  entry: Record<string, unknown>,
  inputs: {
    swaps_only: boolean;
    bridges_only: boolean;
    loops_only: boolean;
    run_epoch?: boolean;
    record_private_markets?: boolean;
    recover_predictions?: boolean;
  },
  recovered = 'true',
  swapAuthorized = 'true',
  swapForwardSkipped = '',
  nearAuthorized = 'true'
): boolean {
  const forwardSdk = freshSwapStep('Upload swap SDK forward authority');
  const skippedGate = swapForwardSkipped === 'true' ? object(forwardSdk.with)['alternative-gates'] : '';
  const condition = String(entry.if ?? 'true')
    .replace(/^\$\{\{\s*|\s*\}\}$/g, '')
    .replaceAll('steps.recovery-barrier.outputs.recovery_cleared', JSON.stringify(recovered))
    .replaceAll('steps.wallet-observe-swap-prepare.outputs.authorized', JSON.stringify(swapAuthorized))
    .replaceAll('steps.wallet-observe-near-prepare.outputs.authorized', JSON.stringify(nearAuthorized))
    .replaceAll(`steps.${forwardSdk.id}.outputs.skipped`, JSON.stringify(swapForwardSkipped))
    .replaceAll(`steps.${forwardSdk.id}.outputs.alternative-gate`, JSON.stringify(skippedGate))
    .replaceAll('steps.wallet-wait-swap-forward.outputs.skipped', JSON.stringify(swapForwardSkipped))
    .replaceAll('always()', 'true')
    .replace(/hashFiles\('[^']+'\)/g, "'checkpoint-present'");
  return runInNewContext(condition, { inputs }) === true;
}

describe('funded nightly swap workflow', () => {
  it('exposes independent bridge selection while making Epoch opt-in via run_epoch', () => {
    const inputs = object(object(object(document.on).workflow_dispatch).inputs);
    expect(inputs).toHaveProperty('bridges_only');
    expect(inputs).toHaveProperty('run_epoch');
    expect(object(inputs.bridges_only)).toMatchObject({ type: 'boolean', default: false });
    expect(object(inputs.swaps_only)).toMatchObject({ type: 'boolean', default: false });
    expect(object(inputs.run_epoch)).toMatchObject({ type: 'boolean', default: false });
    expect(object(object(jobs['mainnet-nightly']).env).MAINNET_LOOP_BRIDGES_ONLY).toBe(
      `\${{ inputs.bridges_only && 'true' || 'false' }}`
    );
    expect(object(object(jobs['mainnet-nightly']).env).MAINNET_EPOCH_ENABLED).toBe(
      `\${{ inputs.run_epoch && 'true' || 'false' }}`
    );
  });
  it.each([
    {
      mode: 'nightly',
      swaps_only: false,
      bridges_only: false,
      loops_only: false,
      swaps: true,
      bridges: true,
      epoch: false
    },
    {
      mode: 'nightly with Epoch',
      swaps_only: false,
      bridges_only: false,
      loops_only: false,
      run_epoch: true,
      swaps: true,
      bridges: true,
      epoch: true
    },
    {
      mode: 'swaps',
      swaps_only: true,
      bridges_only: false,
      loops_only: false,
      swaps: true,
      bridges: false,
      epoch: false
    },
    {
      mode: 'swaps with run_epoch',
      swaps_only: true,
      bridges_only: false,
      loops_only: false,
      run_epoch: true,
      swaps: true,
      bridges: false,
      epoch: false
    },
    {
      mode: 'bridges',
      swaps_only: false,
      bridges_only: true,
      loops_only: false,
      swaps: false,
      bridges: true,
      epoch: false
    },
    {
      mode: 'bridges with Epoch',
      swaps_only: false,
      bridges_only: true,
      loops_only: false,
      run_epoch: true,
      swaps: false,
      bridges: true,
      epoch: true
    },
    {
      mode: 'bridge loops',
      swaps_only: false,
      bridges_only: true,
      loops_only: true,
      swaps: false,
      bridges: true,
      epoch: false
    },
    {
      mode: 'private Markets recording',
      swaps_only: false,
      bridges_only: false,
      loops_only: false,
      run_epoch: true,
      record_private_markets: true,
      swaps: false,
      bridges: false,
      epoch: false
    },
    {
      mode: 'Predictions recovery',
      swaps_only: false,
      bridges_only: false,
      loops_only: false,
      run_epoch: true,
      recover_predictions: true,
      swaps: false,
      bridges: false,
      epoch: false
    }
  ])('selects only the requested fresh groups for $mode', inputs => {
    for (const name of freshSwapSteps)
      expect({ name, enabled: enabled(freshSwapStep(name), inputs) }).toEqual({ name, enabled: inputs.swaps });
    expect({ name: 'Prepare mainnet NEAR loop', enabled: enabled(step('Prepare mainnet NEAR loop'), inputs) }).toEqual({
      name: 'Prepare mainnet NEAR loop',
      enabled: inputs.bridges
    });
    expect({
      name: 'Prepare mainnet Epoch loop',
      enabled: enabled(step('Prepare mainnet Epoch loop'), inputs)
    }).toEqual({
      name: 'Prepare mainnet Epoch loop',
      enabled: inputs.epoch
    });
  });
  it('keeps market-unavailable preparation from uploading old authority or launching a fresh swap', () => {
    const inputs = { swaps_only: false, bridges_only: false, loops_only: false };
    expect(enabled(freshSwapStep(freshSwapSteps[0]), inputs, 'true', '')).toBe(true);
    for (const name of freshSwapSteps.slice(1)) expect(enabled(freshSwapStep(name), inputs, 'true', '')).toBe(false);
    expect(enabled(step('Prepare mainnet NEAR loop'), inputs, 'true', '')).toBe(true);
    expect(enabled(step('Prepare mainnet Epoch loop'), inputs, 'true', '')).toBe(false);
    expect(enabled(step('Prepare mainnet Epoch loop'), { ...inputs, run_epoch: true }, 'true', '')).toBe(true);
  });
  it('keeps downstream NEAR funding skipped when Prepare mainnet NEAR loop is not authorized', () => {
    const inputs = { swaps_only: false, bridges_only: false, loops_only: false };
    expect(enabled(step('Prepare mainnet NEAR loop'), inputs, 'true', 'true', '', '')).toBe(true);
    const downstream = steps.slice(
      index('Upload native NEAR read-only preflight'),
      index('Verify no new provider principal remains unresolved')
    );
    expect(downstream).toHaveLength(9);
    for (const entry of downstream) {
      expect({
        name: entry.name,
        enabled: enabled(entry, inputs, 'true', 'true', '', '')
      }).toEqual({ name: entry.name, enabled: false });
    }
  });
  it('starts the actual AggLayer preflight bundle without opening a wallet', () => {
    const result = runAgglayerPreflight({ E2E_NETWORK: 'testnet' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AggLayer indexer preflight failed before opening the wallet.');
  }, 20_000);
  it.each([
    { fixture: 'empty history', probeStatus: 200, total: 0, malformed: false, exit: 0 },
    { fixture: '21-page history', probeStatus: 200, total: 201, malformed: false, exit: 0 },
    { fixture: 'malformed deposit', probeStatus: 200, total: 1, malformed: true, exit: 1 },
    { fixture: 'incomplete page', probeStatus: 200, total: 1, malformed: false, empty: true, exit: 1 },
    { fixture: 'HTTP 404', probeStatus: 404, total: 0, malformed: false, exit: 1 }
  ])(
    'marks the AggLayer indexer ready only after a successful single-page probe ($fixture)',
    ({ probeStatus, total, malformed, empty = false, exit }) => {
      const directory = mkdtempSync(resolve(tmpdir(), 'nightly-agglayer-preflight-'));
      try {
        const output = resolve(directory, 'outputs');
        const calls = resolve(directory, 'calls');
        const preload = resolve(directory, 'fetch.cjs');
        const configUrl = 'https://raw.githubusercontent.com/0xMiden/wallet-config/main/mainnet.json';
        const address = '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf';
        const indexerUrls = Array.from(
          { length: Math.max(1, Math.ceil(total / 10)) },
          (_, page) =>
            `https://bridge-cedar-miden.eu-north-3.gateway.fm/api/bridges/${address}?limit=10&offset=${page * 10}`
        );
        const config = {
          supportedEvmChains: {
            ethereum: { chainId: 1, bridges: { agglayer: { contractAddress: `0x${'1'.repeat(40)}` } } }
          }
        };
        writeFileSync(output, '');
        writeFileSync(calls, '');
        writeFileSync(
          preload,
          `const { appendFileSync } = require('node:fs');
globalThis.fetch = async url => {
  appendFileSync(${JSON.stringify(calls)}, url + '\\n');
  if (url === ${JSON.stringify(configUrl)}) return Response.json(${JSON.stringify(config)});
  const page = ${JSON.stringify(indexerUrls)}.indexOf(url);
  if (page === -1) throw new Error('Unexpected preflight request');
  const offset = page * 10;
  const deposits = Array.from({ length: ${empty} ? 0 : Math.min(10, ${total} - offset) }, (_, index) => ({
    network_id: 1,
    dest_net: 0,
    dest_addr: ${JSON.stringify(address)},
    deposit_cnt: ${malformed} ? 'unreadable' : offset + index,
    amount: '1',
    global_index: String(offset + index),
    ready_for_claim: false
  }));
  return Response.json({ deposits, total_cnt: ${total} }, { status: ${probeStatus} });
};`
        );
        const result = runAgglayerPreflight({
          E2E_NETWORK: 'mainnet',
          E2E_MAINNET_EVM_KEY: '0x' + '1'.padStart(64, '0'),
          GITHUB_OUTPUT: output,
          NODE_OPTIONS: `--require ${JSON.stringify(preload)}`
        });
        expect(result.status).toBe(exit);
        expect(readFileSync(output, 'utf8')).toBe(exit === 0 ? 'indexed=true\n' : '');
        expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual([configUrl, indexerUrls[0]]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    20_000
  );
  it('requires the complete AggLayer history before opening the wallet or depositing ETH', () => {
    const source = readFileSync(
      resolve(__dirname, '../playwright/e2e/tests/mainnet/mainnet-agglayer-loop.spec.ts'),
      'utf8'
    );
    const loop = source.indexOf("test('loops ETH from Ethereum to Miden and back over AggLayer'");
    const openWallet = source.indexOf('await openPlainAccount(walletA)');
    const deposit = source.indexOf('bridgeEthToMiden({');
    expect(loop).toBeGreaterThanOrEqual(0);
    expect(openWallet).toBeGreaterThan(loop);
    expect(deposit).toBeGreaterThan(openWallet);
    expect(source.slice(loop, openWallet)).toMatch(
      /^  await fetchIndexedDeposits\(\s*AGGLAYER_INDEXER,\s*evm\.address(?:,|\))/m
    );
  });
  it('reserves landing, bridge-out, exit and verification time before an AggLayer deposit', () => {
    const source = readFileSync(
      resolve(__dirname, '../playwright/e2e/tests/mainnet/mainnet-agglayer-loop.spec.ts'),
      'utf8'
    );
    const deposit = source.match(/bridgeEthToMiden\(\{[\s\S]*?\n  \);/)?.[0];
    expect(deposit?.replace(/\s+/g, ' ')).toContain(
      'latestDepositAtMs: started + TEST_MS - LANDING_MS - BRIDGE_OUT_MS - EXIT_WAIT_MS - VERIFY_MS'
    );
  });
  it('requires a separate checkpoint verification before skipping fresh swap claim and reverse', () => {
    const sdk = freshSwapStep('Upload swap SDK forward authority');
    const withArgs = object(sdk.with);
    const alternative = `${withArgs.gate}.unspent`;
    expect(withArgs['alternative-gates']).toBe(alternative);

    const wait = freshSwapStep('Wait for mainnet swap forward');
    const waitScript = String(wait.run);
    const fromSdk = '${{ steps.' + sdk.id + '.outputs.';
    const waitEnv = object(wait.env);
    expect(Object.values(waitEnv)).toContain(`${fromSdk}alternative-gate }}`);
    expect(waitScript).toContain('skipped=true');
    expect(waitScript).toContain('MAINNET_SWAP_FORWARD_UNSPENT_RUN_ID');
    const inputs = { swaps_only: false, bridges_only: false, loops_only: false };
    for (const name of ['Upload swap SDK forward claim authority', ...freshSwapSteps.slice(6)]) {
      expect({ name, enabled: enabled(freshSwapStep(name), inputs, 'true', 'true', 'true') }).toEqual({
        name,
        enabled: false
      });
    }
    expect(enabled(wait, inputs, 'true', 'true', 'true')).toBe(true);
    expect(enabled(step('Prepare mainnet NEAR loop'), inputs, 'true', 'true', 'true')).toBe(true);
    expect(enabled(step('Prepare mainnet Epoch loop'), inputs, 'true', 'true', 'true')).toBe(false);
    expect(enabled(step('Prepare mainnet Epoch loop'), { ...inputs, run_epoch: true }, 'true', 'true', 'true')).toBe(
      true
    );

    const directory = mkdtempSync(resolve(tmpdir(), 'nightly-swap-unspent-'));
    try {
      const marker = resolve(directory, `${alternative}.ready`);
      const checkpoint = resolve(directory, String(withArgs.checkpoint));
      const output = resolve(directory, 'outputs');
      const workflowEnv = resolve(directory, 'workflow-env');
      mkdirSync(dirname(marker), { recursive: true });
      symlinkSync(__dirname, resolve(directory, 'scripts'), 'dir');
      writeFileSync(marker, `${'a'.repeat(64)}\n`);
      writeFileSync(resolve(directory, 'swap-forward.exit'), '0\n');
      writeFileSync(output, '');
      writeFileSync(workflowEnv, '');
      const sdkOutputs: Record<string, string> = {
        [`${fromSdk}alternative-gate }}`]: alternative,
        [`${fromSdk}skipped }}`]: 'true'
      };
      const stepEnv = Object.fromEntries(
        Object.entries(waitEnv).map(([key, value]) => [key, sdkOutputs[String(value)] ?? String(value)])
      );
      const runWait = () =>
        execFileSync('bash', ['-e', '-c', waitScript], {
          cwd: directory,
          env: {
            ...process.env,
            ...stepEnv,
            GITHUB_RUN_ID: '200',
            GITHUB_RUN_ATTEMPT: '1',
            GITHUB_OUTPUT: output,
            GITHUB_ENV: workflowEnv,
            GITHUB_STEP_SUMMARY: resolve(directory, 'summary'),
            MAINNET_LOOP_RECOVERY_CLEARED: 'true',
            RUNNER_TEMP: directory
          },
          stdio: 'pipe',
          timeout: 5_000
        });
      expect(runWait).toThrow();
      expect(readFileSync(output, 'utf8')).toBe('');
      expect(readFileSync(workflowEnv, 'utf8')).toBe('');

      const unspent = {
        version: 1,
        network: 'mainnet',
        account: 'guardian',
        phase: 'unspent',
        sourceRunId: '200',
        authorizationRunId: '200',
        knownOrderIds: [],
        paidFees: '0'
      };
      function publishFixture(state: object) {
        const bytes = JSON.stringify(state);
        writeFileSync(checkpoint, bytes);
        writeFileSync(marker, `${createHash('sha256').update(bytes).digest('hex')}\n`);
      }
      publishFixture({ ...unspent, forwardOrderId: 'unexpected-order' });
      expect(runWait).toThrow();
      expect(readFileSync(workflowEnv, 'utf8')).toBe('');
      publishFixture(unspent);
      expect(runWait).not.toThrow();
      expect(readFileSync(output, 'utf8')).toBe('skipped=true\n');
      expect(readFileSync(workflowEnv, 'utf8')).toBe('MAINNET_SWAP_FORWARD_UNSPENT_RUN_ID=200\n');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('blocks fresh groups until original all-provider recovery has cleared in bridge-only mode', () => {
    const inputs = { swaps_only: false, bridges_only: true, loops_only: false };
    for (const name of freshSwapSteps) expect(enabled(freshSwapStep(name), inputs, 'false')).toBe(false);
    for (const name of ['Prepare mainnet Epoch loop', 'Prepare mainnet NEAR loop'])
      expect(enabled(step(name), { ...inputs, run_epoch: true }, 'false')).toBe(false);
  });
  it.each([
    'Recover prior mainnet swap',
    'Recover prior mainnet NEAR',
    'Clear all-provider recovery barrier',
    'Retain mainnet swap checkpoint',
    'Retain mainnet Epoch checkpoint',
    'Retain mainnet NEAR checkpoint'
  ])('keeps original recovery or final financial evidence eligible in bridge-only mode: %s', name => {
    expect(enabled(step(name), { swaps_only: false, bridges_only: true, loops_only: false })).toBe(true);
  });
  it('gates prior Epoch recovery unless run_epoch is selected', () => {
    const recover = step('Recover prior mainnet Epoch');
    const base = { swaps_only: false, bridges_only: true, loops_only: false };
    expect(enabled(recover, base)).toBe(false);
    expect(enabled(recover, { ...base, run_epoch: true })).toBe(true);
  });
  it('rejects conflicting swap-only and bridge-only selection before wallet restoration', () => {
    expect(() =>
      execFileSync('bash', ['-c', String(step('Require an original, unambiguous run').run)], {
        env: {
          ...process.env,
          GITHUB_RUN_ATTEMPT: '1',
          SWAPS_ONLY: 'true',
          BRIDGES_ONLY: 'true',
          LOOPS_ONLY: 'false',
          MAINNET_SWAP_RECOVERY_RETURN_APPROVED: 'false',
          MAINNET_SWAP_RETURN_REPLACEMENT_APPROVED: 'false',
          MAINNET_LOOP_LOSS_BUDGET_USD_MICROS: '1953919'
        },
        stdio: 'pipe'
      })
    ).toThrow();
  });
  it('rejects conflicting swap-only and run_epoch selection before wallet restoration', () => {
    expect(() =>
      execFileSync('bash', ['-c', String(step('Require an original, unambiguous run').run)], {
        env: {
          ...process.env,
          GITHUB_RUN_ATTEMPT: '1',
          SWAPS_ONLY: 'true',
          BRIDGES_ONLY: 'false',
          LOOPS_ONLY: 'false',
          RUN_EPOCH: 'true',
          MAINNET_SWAP_RECOVERY_RETURN_APPROVED: 'false',
          MAINNET_SWAP_RETURN_REPLACEMENT_APPROVED: 'false',
          MAINNET_LOOP_LOSS_BUDGET_USD_MICROS: '1953919'
        },
        stdio: 'pipe'
      })
    ).toThrow();
  });
  it.each([
    { swaps: 'false', bridges: 'false', loops: 'false', runEpoch: 'false' },
    { swaps: 'false', bridges: 'false', loops: 'false', runEpoch: 'true' },
    { swaps: 'true', bridges: 'false', loops: 'false', runEpoch: 'false' },
    { swaps: 'false', bridges: 'true', loops: 'false', runEpoch: 'false' },
    { swaps: 'false', bridges: 'true', loops: 'true', runEpoch: 'false' }
  ])('accepts a bounded, unambiguous group selection %#', ({ swaps, bridges, loops, runEpoch }) => {
    expect(() =>
      execFileSync('bash', ['-c', String(step('Require an original, unambiguous run').run)], {
        env: {
          ...process.env,
          GITHUB_RUN_ATTEMPT: '1',
          SWAPS_ONLY: swaps,
          BRIDGES_ONLY: bridges,
          LOOPS_ONLY: loops,
          RUN_EPOCH: runEpoch,
          MAINNET_SWAP_RECOVERY_RETURN_APPROVED: 'false',
          MAINNET_SWAP_RETURN_REPLACEMENT_APPROVED: 'false',
          MAINNET_LOOP_LOSS_BUDGET_USD_MICROS: '1953919'
        },
        stdio: 'pipe'
      })
    ).not.toThrow();
  });
  it('accepts unambiguous predictions recovery selection before wallet restoration', () => {
    expect(() =>
      execFileSync('bash', ['-c', String(step('Require an original, unambiguous run').run)], {
        env: {
          ...process.env,
          GITHUB_RUN_ATTEMPT: '1',
          RECOVER_PREDICTIONS: 'true',
          RECORD_PRIVATE_MARKETS: 'false',
          SWAPS_ONLY: 'false',
          BRIDGES_ONLY: 'false',
          LOOPS_ONLY: 'false',
          RUN_EPOCH: 'false',
          MAINNET_SWAP_RECOVERY_RETURN_APPROVED: 'false',
          MAINNET_SWAP_RETURN_REPLACEMENT_APPROVED: 'false',
          MAINNET_NEAR_REPLACEMENT_APPROVED: 'false',
          MAINNET_LOOP_LOSS_BUDGET_USD_MICROS: '1953919'
        },
        stdio: 'pipe'
      })
    ).not.toThrow();
  });
  it.each([
    { RECORD_PRIVATE_MARKETS: 'true' },
    { SWAPS_ONLY: 'true' },
    { BRIDGES_ONLY: 'true' },
    { LOOPS_ONLY: 'true' },
    { RUN_EPOCH: 'true' },
    { MAINNET_SWAP_RECOVERY_RETURN_APPROVED: 'true' },
    { MAINNET_SWAP_RETURN_REPLACEMENT_APPROVED: 'true' },
    { MAINNET_NEAR_REPLACEMENT_APPROVED: 'true' }
  ])('rejects predictions recovery combined with %j', conflictingEnv => {
    expect(() =>
      execFileSync('bash', ['-c', String(step('Require an original, unambiguous run').run)], {
        env: {
          ...process.env,
          GITHUB_RUN_ATTEMPT: '1',
          RECOVER_PREDICTIONS: 'true',
          RECORD_PRIVATE_MARKETS: 'false',
          SWAPS_ONLY: 'false',
          BRIDGES_ONLY: 'false',
          LOOPS_ONLY: 'false',
          RUN_EPOCH: 'false',
          MAINNET_SWAP_RECOVERY_RETURN_APPROVED: 'false',
          MAINNET_SWAP_RETURN_REPLACEMENT_APPROVED: 'false',
          MAINNET_NEAR_REPLACEMENT_APPROVED: 'false',
          MAINNET_LOOP_LOSS_BUDGET_USD_MICROS: '1953919',
          ...conflictingEnv
        },
        stdio: 'pipe'
      })
    ).toThrow();
  });
  it('retains the fixed sanitized Epoch readiness sidecar without uploading private worker logs', () => {
    const summaries = step('Upload public summaries');
    expect(summaries.if).toBe('always()');
    const paths = String(object(summaries.with).path);
    expect(paths.split('\n')).toContain(
      'test-results/mainnet-epoch-state/roundtrip.json.return-readiness-failure.json'
    );
    expect(paths.split('\n')).toContain('test-results/mainnet-epoch-state/roundtrip.json.return-solve-failure.json');
    expect(paths.split('\n')).toContain('test-results/mainnet-near-return-failure.json');
    expect(paths.split('\n')).toContain('test-results/mainnet-near-forward-stage.json');
    expect(paths.split('\n')).toContain('test-results/mainnet-near-diagnostics.md');
    expect(paths).not.toMatch(
      /epoch-reverse\.log|near-(?:forward|recover|reverse)\.log|RUNNER_TEMP|epoch-reverse-results|mainnet-epoch-state\/\*/
    );
  });
  it('sanitizes NEAR process log tails only for a failed or cancelled run, never failing a funded run itself', () => {
    const sanitize = step('Sanitize NEAR process log tails');
    expect(sanitize.if).toBe('failure() || cancelled()');
    expect(String(sanitize.run)).toMatch(
      /mainnet-log-tail\.mjs[^\n]*> test-results\/mainnet-near-diagnostics\.md \|\| true/
    );
    expect(index('Sanitize NEAR process log tails')).toBeGreaterThan(index('Wait for mainnet NEAR return'));
    expect(index('Sanitize NEAR process log tails')).toBeLessThan(index('Upload public summaries'));
  });
  it('reports a NEAR leg whose forward closed unspent below its minimum as skipped, not failed', () => {
    const marker = 'test-results/mainnet-1click-state/roundtrip.json.forward.unspent';
    expect(object(step('Upload NEAR native forward authority').with)['alternative-gates']).toBe(marker);
    const wait = String(step('Wait for mainnet NEAR forward').run);
    expect(wait).toContain(`${marker}.ready`);
    expect(wait).toContain("phase !== 'unspent'");
    expect(wait).toContain('skipped=true');
    expect(wait).toContain('GITHUB_STEP_SUMMARY');
    expect(wait).toContain('::notice');
    for (const name of [
      'Run mainnet near reverse',
      'Upload NEAR reverse authority',
      'Upload mainnet near signed EVM 1',
      'Upload mainnet near native return claim',
      'Wait for mainnet NEAR return'
    ]) {
      // Recovery reuses two of these names, so only the fresh NEAR section is read.
      const fresh = steps
        .slice(index('Prepare mainnet NEAR loop'), index('Verify no new provider principal remains unresolved'))
        .find(entry => entry.name === name);
      expect(fresh?.if).toContain("steps.wallet-wait-near-forward.outputs.skipped != 'true'");
    }
  });
  it('selects plain P2ID on the NEAR forward review before arming the exact-byte gate', () => {
    const source = readFileSync(resolve(__dirname, '../playwright/e2e/helpers/mainnet-near-runtime.ts'), 'utf8');
    const forward = source.split('export async function runMainnetNearForward(')[1]!;
    expect(forward).toMatch(/await armRecallBlocks\(wallet\.page, null\);\s*await wallet\.prepareSendReview\(/);
    expect(forward).toMatch(
      /getByTestId\('review-recall-note'\)\)\.toHaveCount\(0\);\s*recordNearForwardStage\('arm'\)/
    );
  });
  it('binds known unsigned NEAR reconciliation only to official artifact provenance without relabelling attempted funding', () => {
    expect(object(step('Recover prior mainnet NEAR').env)).toMatchObject({
      MAINNET_NEAR_FORWARD_ATTEMPTED: '${{ steps.near-attempts.outputs.forward_attempted }}',
      MAINNET_NEAR_PREAUTH_UNSPENT: '${{ steps.near-attempts.outputs.forward_pre_authority_unspent }}'
    });
    expect(index('Check prior NEAR submission attempts')).toBeLessThan(index('Recover prior mainnet NEAR'));
    expect(object(object(object(document.on).workflow_dispatch).inputs).MAINNET_NEAR_PREAUTH_UNSPENT).toBeUndefined();
  });
  it.each(['mainnet-nightly', 'mainnet-agglayer'])(
    'uses the existing dedicated Reown project and scoped origin for both build and counterparty in %s',
    name => {
      const environment = object(object(jobs[name]).env);
      expect(environment).toMatchObject({
        WALLETCONNECT_PROJECT_ID: '${{ secrets.WALLETCONNECT_ONE_CLICK_E2E_PROJECT_ID }}',
        MIDEN_E2E_MAINNET_NIGHTLY: 'true'
      });
      expect(environment.MIDEN_E2E_ONE_CLICK_TESTNET).toBeUndefined();
    }
  );
  it('builds and loads the actual read-only Epoch SDK before any provider recovery or funding', () => {
    const name = 'Build read-only Epoch SDK';
    const build = step(name);
    expect(build.run).toContain('scripts/helpers/mainnet-epoch-readonly-sdk.ts');
    expect(build.run).toContain('--bundle --platform=node --format=cjs');
    expect(build.run).toContain('--outfile=node_modules/.cache/nightly-epoch-readonly-sdk.cjs');
    expect(build.run).toContain("require('./node_modules/.cache/nightly-epoch-readonly-sdk.cjs')");
    expect(index(name)).toBeGreaterThan(index('Install dependencies'));
    for (const stage of [
      'Recover prior mainnet swap',
      'Recover prior mainnet Epoch',
      'Prepare mainnet solver swap',
      'Prepare mainnet Epoch loop'
    ]) {
      expect(index(name)).toBeLessThan(index(stage));
    }
  });
  it('adds loops_only without redefining swaps_only or enabling public NEAR configuration', () => {
    const inputs = object(object(object(document.on).workflow_dispatch).inputs);
    expect(object(inputs.loops_only)).toMatchObject({ type: 'boolean', default: false });
    expect(object(inputs.swaps_only)).toMatchObject({ type: 'boolean', default: false });
    expect(step('Start owned provider loop config').run).toContain('scripts/mainnet-loop-config-server.mjs');
    expect(step('Start owned provider loop config').run).toContain('MIDEN_REMOTE_CONFIG_URL');
    expect(object(main.env).MAINNET_ONE_CLICK_ENABLED).toBeUndefined();
  });
  it('accepts only a bounded explicit remaining loss allowance without changing the default', () => {
    const inputs = object(object(object(document.on).workflow_dispatch).inputs);
    expect(inputs.loss_budget_usd_micros).toMatchObject({ type: 'string', default: '2000000' });
    expect(object(main.env).MAINNET_LOOP_LOSS_BUDGET_USD_MICROS).toContain('inputs.loss_budget_usd_micros');
  });
  it.each(['', '0', '-1', '2000001', '02000000', '1e6', '1.5', 'unknown'])(
    'rejects unsafe remaining budget before wallet restoration: %s',
    value => {
      expect(() =>
        execFileSync('bash', ['-c', String(step('Require an original, unambiguous run').run)], {
          env: {
            ...process.env,
            GITHUB_RUN_ATTEMPT: '1',
            SWAPS_ONLY: 'false',
            LOOPS_ONLY: 'true',
            MAINNET_SWAP_RECOVERY_RETURN_APPROVED: 'false',
            MAINNET_LOOP_LOSS_BUDGET_USD_MICROS: value
          },
          stdio: 'pipe'
        })
      ).toThrow();
    }
  );
  it('requires a distinct manual replacement permission and forbids combining it with a first grant', () => {
    const inputs = object(object(object(document.on).workflow_dispatch).inputs);
    expect(inputs.replace_unsubmitted_swap_return).toMatchObject({ type: 'boolean', default: false });
    expect(object(main.env).MAINNET_SWAP_RETURN_REPLACEMENT_APPROVED).toContain(
      'inputs.replace_unsubmitted_swap_return'
    );
    expect(step('Prepare explicitly approved first swap recovery return').if).toContain(
      'inputs.replace_unsubmitted_swap_return'
    );
  });
  it.each([
    { first: 'true', swaps: 'true', loops: 'false' },
    { first: 'false', swaps: 'false', loops: 'false' },
    { first: 'false', swaps: 'false', loops: 'true' }
  ])('rejects an ambiguous or non-recovery-only replacement %#', ({ first, swaps, loops }) => {
    expect(() =>
      execFileSync('bash', ['-c', String(step('Require an original, unambiguous run').run)], {
        env: {
          ...process.env,
          GITHUB_RUN_ATTEMPT: '1',
          SWAPS_ONLY: swaps,
          LOOPS_ONLY: loops,
          MAINNET_SWAP_RECOVERY_RETURN_APPROVED: first,
          MAINNET_SWAP_RETURN_REPLACEMENT_APPROVED: 'true',
          MAINNET_LOOP_LOSS_BUDGET_USD_MICROS: '2000000'
        },
        stdio: 'pipe'
      })
    ).toThrow();
  });
  it('holds actual recovery consume bytes before accepting an already-funded swap payout', () => {
    const upload = step('Upload original swap recovery claim authority');
    expect(upload.uses).toBe('./.github/actions/mainnet-loop-upload');
    expect(upload.if).toContain("needs_claim == 'true'");
    expect(object(upload.with).gate).toContain('.recover.sdk.claim');
    expect(object(upload.with)['alternative-gates']).toContain('.recover.done');
    expect(String(step('Recover prior mainnet swap').run)).toContain('MAINNET_SWAP_SDK_GATE=');
    expect(index('Wait for prior mainnet swap recovery')).toBeGreaterThan(
      index('Upload original swap recovery claim authority')
    );
    expect(index('Wait for prior mainnet swap recovery')).toBeLessThan(index('Check original swap return disposition'));
  });
  it('requires all three provider recoveries to finish before any new native or EVM spending', () => {
    const barrier = index('Clear all-provider recovery barrier');
    expect(barrier).toBeGreaterThan(index('Wait for original NEAR recovery'));
    for (const name of [
      'Recover prior mainnet swap',
      'Wait for original Epoch recovery',
      'Wait for original NEAR recovery'
    ]) {
      expect(index(name)).toBeGreaterThan(-1);
      expect(index(name)).toBeLessThan(barrier);
    }
    for (const name of ['Prepare mainnet solver swap', 'Run native mainnet round trip', 'Run USDCx bridge loops']) {
      expect(index(name)).toBeGreaterThan(barrier);
      expect(step(name).if).toContain("recovery_cleared == 'true'");
    }
    expect(step('Clear all-provider recovery barrier').run).toContain('mainnet-epoch-recovery.json');
    expect(step('Clear all-provider recovery barrier').run).toContain('mainnet-near-recovery.json');
    expect(object(main.outputs).recovery_cleared).toBe('${{ steps.recovery-barrier.outputs.recovery_cleared }}');
    expect(object(jobs['mainnet-agglayer']).if).toContain("recovery_cleared == 'true'");
    expect(object(jobs['mainnet-agglayer']).if).toContain('!inputs.loops_only');
  });
  it.each([
    { epochEnabled: 'false', hasEpochFile: false, succeeds: true },
    { epochEnabled: 'true', hasEpochFile: false, succeeds: false },
    { epochEnabled: 'true', hasEpochFile: true, succeeds: true }
  ])(
    'checks Epoch recovery report only when MAINNET_EPOCH_ENABLED is true (enabled=$epochEnabled, present=$hasEpochFile)',
    ({ epochEnabled, hasEpochFile, succeeds }) => {
      const directory = mkdtempSync(resolve(tmpdir(), 'nightly-recovery-barrier-'));
      try {
        mkdirSync(resolve(directory, 'test-results'), { recursive: true });
        writeFileSync(
          resolve(directory, 'test-results/mainnet-near-recovery.json'),
          JSON.stringify({ recoveryOnly: false })
        );
        if (hasEpochFile) {
          writeFileSync(
            resolve(directory, 'test-results/mainnet-epoch-recovery.json'),
            JSON.stringify({ recoveryOnly: false })
          );
        }
        const output = resolve(directory, 'outputs');
        const workflowEnv = resolve(directory, 'workflow-env');
        writeFileSync(output, '');
        writeFileSync(workflowEnv, '');
        const result = spawnSync('bash', ['-e', '-c', String(step('Clear all-provider recovery barrier').run)], {
          cwd: directory,
          encoding: 'utf8',
          env: {
            ...process.env,
            MAINNET_EPOCH_ENABLED: epochEnabled,
            MAINNET_NEAR_REPLACEMENT_APPROVED: 'false',
            SWAP_RECOVERY_ONLY: 'false',
            GITHUB_OUTPUT: output,
            GITHUB_ENV: workflowEnv
          }
        });
        expect(result.status).toBe(succeeds ? 0 : 1);
        expect(readFileSync(output, 'utf8')).toBe(succeeds ? 'recovery_only=false\nrecovery_cleared=true\n' : '');
        expect(readFileSync(workflowEnv, 'utf8')).toBe(succeeds ? 'MAINNET_LOOP_RECOVERY_CLEARED=true\n' : '');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );
  it.each([
    { epochEnabled: 'false', unresolvedProvider: 'epoch', succeeds: true },
    { epochEnabled: 'false', unresolvedProvider: 'swap', succeeds: false },
    { epochEnabled: 'false', unresolvedProvider: '1click', succeeds: false },
    { epochEnabled: 'true', unresolvedProvider: 'epoch', succeeds: false }
  ])(
    'checks unresolved Epoch principal in legacy barrier only when enabled (enabled=$epochEnabled, provider=$unresolvedProvider)',
    ({ epochEnabled, unresolvedProvider, succeeds }) => {
      const directory = mkdtempSync(resolve(tmpdir(), 'nightly-legacy-barrier-'));
      try {
        mkdirSync(resolve(directory, `test-results/mainnet-${unresolvedProvider}-state`), { recursive: true });
        writeFileSync(
          resolve(directory, `test-results/mainnet-${unresolvedProvider}-state/roundtrip.json`),
          JSON.stringify({ phase: 'forward-submitted' })
        );
        const output = resolve(directory, 'outputs');
        writeFileSync(output, '');
        const result = spawnSync(
          'bash',
          ['-e', '-c', String(step('Verify no new provider principal remains unresolved').run)],
          {
            cwd: directory,
            encoding: 'utf8',
            env: {
              ...process.env,
              MAINNET_EPOCH_ENABLED: epochEnabled,
              GITHUB_OUTPUT: output
            }
          }
        );
        expect(result.status).toBe(succeeds ? 0 : 1);
        expect(readFileSync(output, 'utf8')).toBe(succeeds ? 'legacy_cleared=true\n' : '');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );
  it('serializes same-run swap, Epoch, then NEAR before legacy activity changes their portfolio', () => {
    const order = [
      'Run mainnet swap reverse',
      'Prepare mainnet Epoch loop',
      'Wait for mainnet Epoch return',
      'Prepare mainnet NEAR loop',
      'Wait for mainnet NEAR return',
      'Run native mainnet round trip'
    ];
    for (const name of order) expect(index(name)).toBeGreaterThan(-1);
    for (let i = 1; i < order.length; i++) expect(index(order[i]!)).toBeGreaterThan(index(order[i - 1]!));
    for (const name of ['Prepare mainnet Epoch loop', 'Prepare mainnet NEAR loop'])
      expect(step(name).if).toContain('!inputs.swaps_only');
  });
  it('uses the actual immutable uploader for every SDK, signed EVM and native claim hold', () => {
    for (const name of [
      'Upload Epoch native forward authority',
      'Upload Epoch reverse authority',
      'Upload mainnet epoch signed EVM 1',
      'Upload mainnet epoch signed EVM 2',
      'Upload mainnet epoch signed EVM 3',
      'Upload mainnet epoch native return claim',
      'Upload NEAR native forward authority',
      'Upload NEAR reverse authority',
      'Upload mainnet near signed EVM 1',
      'Upload mainnet near native return claim'
    ]) {
      const entry = step(name);
      expect(entry.uses).toBe('./.github/actions/mainnet-loop-upload');
      const withInputs = object(entry.with);
      for (const input of ['checkpoint', 'gate', 'artifact-name', 'process-id', 'snapshot-directory'])
        expect(withInputs[input]).toEqual(expect.any(String));
      expect(withInputs['artifact-name']).toContain('${{ github.run_id }}');
    }
    expect(step('Upload mainnet epoch signed EVM 3').if).toContain("envelope-kind != 'deposit'");
    expect(object(step('Upload mainnet epoch signed EVM 3').with)['skip-after-deposit']).toBeUndefined();
    expect(object(step('Upload mainnet near signed EVM 1').with).gate).toContain('.evm-1');
    expect(object(step('Upload mainnet near native return claim').with).gate).toContain('.claim');
  });
  it('uploads the actual final Epoch SDK snapshot after queued inspection and before collateral execution completes', () => {
    const upload = step('Upload Epoch SDK forward authority');
    expect(upload.uses).toBe('./.github/actions/mainnet-loop-upload');
    expect(upload.if).toContain("recovery_cleared == 'true'");
    expect(upload.if).toContain('!inputs.swaps_only');
    expect(object(upload.with)).toMatchObject({
      checkpoint: 'test-results/mainnet-epoch-state/roundtrip.json',
      gate: 'test-results/mainnet-epoch-state/roundtrip.json.forward.sdk',
      'artifact-name': 'mainnet-epoch-forward-sdk-authorized-${{ github.run_id }}',
      'process-id': '${{ runner.temp }}/epoch-forward.pid'
    });
    expect(index('Upload Epoch SDK forward authority')).toBeGreaterThan(index('Upload Epoch native forward authority'));
    expect(index('Wait for mainnet Epoch forward')).toBeGreaterThan(index('Upload Epoch SDK forward authority'));
  });
  it.each([
    ['Upload swap SDK forward authority', 'Wait for mainnet swap forward', 'forward-sdk-authorized'],
    ['Upload swap SDK reverse authority', 'Wait for mainnet swap return', 'reverse-sdk-authorized'],
    ['Upload recovered swap SDK return authority', 'Wait for recovered swap return', 'reverse-sdk-authorized'],
    ['Upload swap SDK forward claim authority', 'Wait for mainnet swap forward', 'forward-claim-sdk-authorized'],
    ['Upload swap SDK reverse claim authority', 'Wait for mainnet swap return', 'reverse-claim-sdk-authorized'],
    [
      'Upload recovered swap SDK return claim authority',
      'Wait for recovered swap return',
      'reverse-claim-sdk-authorized'
    ]
  ])(
    'uploads and verifies the actual held PSWAP snapshot through %s before waiting for execution',
    (upload, wait, artifact) => {
      const entry = step(upload);
      expect(entry.uses).toBe('./.github/actions/mainnet-loop-upload');
      const inputs = object(entry.with);
      expect(inputs.checkpoint).toBe('test-results/mainnet-swap-state/roundtrip.json');
      expect(inputs['artifact-name']).toBe(`mainnet-swap-${artifact}-${'${{ github.run_id }}'}`);
      for (const name of ['gate', 'process-id', 'snapshot-directory']) expect(inputs[name]).toEqual(expect.any(String));
      expect(index(wait)).toBeGreaterThan(index(upload));
      if (upload.includes('recovered')) expect(index(wait)).toBeLessThan(index('Clear all-provider recovery barrier'));
      else expect(index(wait)).toBeLessThan(index('Prepare mainnet Epoch loop'));
      expect(String(step(wait).run)).not.toMatch(/playwright test/);
    }
  );
  it('keeps a first recovery-return grant explicit, manual and recovery-only', () => {
    const inputs = object(object(object(document.on).workflow_dispatch).inputs);
    expect(object(inputs.authorize_swap_recovery_return)).toMatchObject({ type: 'boolean', default: false });
    const prepare = step('Prepare explicitly approved first swap recovery return');
    expect(prepare.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(prepare.if).toContain('inputs.authorize_swap_recovery_return');
    expect(prepare.run).toContain('MAINNET_SWAP_MODE=authorize-recovery-return');
    expect(prepare.run).toContain('$RUNNER_TEMP/swap-operator-prepare.log');
    expect(index('Prepare explicitly approved first swap recovery return')).toBeLessThan(
      index('Recover prior mainnet swap')
    );
    expect(object(main.env).MAINNET_SWAP_RECOVERY_RETURN_APPROVED).toContain('workflow_dispatch');
    const guard = String(step('Require an original, unambiguous run').run);
    for (const { swaps, loops, accepted } of [
      { swaps: 'true', loops: 'false', accepted: true },
      { swaps: 'false', loops: 'false', accepted: false },
      { swaps: 'true', loops: 'true', accepted: false }
    ]) {
      const execute = () =>
        execFileSync('bash', ['-c', guard], {
          env: {
            ...process.env,
            GITHUB_RUN_ATTEMPT: '1',
            SWAPS_ONLY: swaps,
            LOOPS_ONLY: loops,
            MAINNET_SWAP_RECOVERY_RETURN_APPROVED: 'true'
          },
          stdio: 'pipe'
        });
      if (accepted) expect(execute).not.toThrow();
      else expect(execute).toThrow();
    }
  });
  it.each([
    ['Upload swap SDK forward authority', 'Upload swap SDK forward claim authority'],
    ['Upload swap SDK reverse authority', 'Upload swap SDK reverse claim authority'],
    ['Upload recovered swap SDK return authority', 'Upload recovered swap SDK return claim authority']
  ])('requires claim fingerprints after %s, not merely the create ACK', (create, claim) => {
    expect(index(claim)).toBeGreaterThan(index(create));
    expect(object(step(claim).with).gate).toContain('.sdk.claim');
    const runner = readFileSync(
      resolve(__dirname, '../playwright/e2e/tests/mainnet/mainnet-swap-loop.spec.ts'),
      'utf8'
    );
    for (const value of [
      'readMainnetSwapPayback',
      'armMainnetConsumeAuthorization',
      'releaseMainnetConsumeAuthorization',
      'forwardClaimAuthority',
      'reverseClaimAuthority',
      'mainnetSwapRequestExpiresAt'
    ])
      expect(runner).toContain(value);
    const ui = readFileSync(resolve(__dirname, '../playwright/e2e/helpers/mainnet-swap-ui.ts'), 'utf8');
    expect(ui).toContain('swap-auto-consume');
  });
  it('connects the reviewed UI minimum to the actual SDK hold and durable exact order identity', () => {
    const runner = readFileSync(
      resolve(__dirname, '../playwright/e2e/tests/mainnet/mainnet-swap-loop.spec.ts'),
      'utf8'
    );
    for (const value of [
      'armMainnetSendAuthorization',
      'releaseMainnetSendAuthorization',
      'forwardRequestAuthority',
      'reverseRequestAuthority',
      'MAINNET_SWAP_SDK_GATE'
    ])
      expect(runner).toContain(value);
    const ui = readFileSync(resolve(__dirname, '../playwright/e2e/helpers/mainnet-swap-ui.ts'), 'utf8');
    expect(ui).toContain('minimumReceive: actualMinimum.toString()');
  });
  it('reports the actual snapshot envelope and recovery gate, rather than guessing from a newer live file', () => {
    const action = object(
      YAML.parse(readFileSync(resolve(__dirname, '../.github/actions/mainnet-loop-upload/action.yml'), 'utf8'))
    );
    const outputs = object(action.outputs);
    expect(object(outputs['envelope-kind']).value).toBe('${{ steps.snapshot.outputs.envelope_kind }}');
    expect(object(outputs['alternative-gate']).value).toBe('${{ steps.snapshot.outputs.alternative_gate }}');
  });
  it('waits for the existing provider settlement window without extending the SDK request hold', () => {
    const action = readFileSync(resolve(__dirname, '../.github/actions/mainnet-loop-upload/action.yml'), 'utf8');
    expect(action).toContain('deadline=$((SECONDS + 1100))');
    const hold = readFileSync(resolve(__dirname, '../playwright/e2e/helpers/mainnet-loop-authorization.ts'), 'utf8');
    expect(hold).toContain('240_000');
  });
  it('never uploads browser folders, private process logs, profiles or raw note files', () => {
    let uploads = 0;
    for (const job of Object.values(jobs).map(object)) {
      if (!Array.isArray(job.steps)) throw new Error('Missing job steps');
      for (const entry of job.steps
        .filter(record)
        .filter(value => typeof value.uses === 'string' && value.uses.startsWith('actions/upload-artifact@'))) {
        uploads++;
        const paths = object(entry.with).path;
        expect(typeof paths).toBe('string');
        if (paths === '${{ steps.private-markets.outputs.directory }}/bread-markets-sidebar-mainnet-funded.mp4.cms') {
          expect(entry.name).toBe('Upload private Markets recording');
          continue;
        }
        for (const path of String(paths).trim().split(/\s+/)) {
          expect(path).toMatch(/\.(json|md)$/);
          expect(path).not.toMatch(/profile|trace|note[-.]file|process[-.]log|results\.json/);
        }
      }
    }
    expect(uploads).toBeGreaterThan(0);
  });
  it.each([true, false])('installs xvfb only when missing (installed: %s)', installed => {
    const bin = mkdtempSync(resolve(tmpdir(), 'nightly-xvfb-'));
    try {
      writeFileSync(resolve(bin, 'sudo'), '#!/bin/sh\nprintf \'%s\\n\' "$*"\n', { mode: 0o700 });
      if (installed) {
        writeFileSync(resolve(bin, 'xvfb-run'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      }
      for (const name of ['mainnet-nightly', 'mainnet-agglayer']) {
        const jobSteps = object(jobs[name]).steps;
        if (!Array.isArray(jobSteps)) throw new Error(`Missing steps in ${name}`);
        const install = jobSteps.filter(record).find(entry => entry.name === 'Install xvfb');
        if (typeof install?.run !== 'string') throw new Error(`Missing xvfb script in ${name}`);
        const output = execFileSync('/bin/bash', ['-e', '-c', install.run], {
          encoding: 'utf8',
          env: { ...process.env, PATH: bin }
        });
        if (installed) expect(output).toBe('');
        else expect(output).toContain('apt-get install -y xvfb');
      }
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
  it('restores and reconciles prior swaps before any shared Guardian send', () => {
    expect(index('Recover prior mainnet swap')).toBeGreaterThan(-1);
    expect(index('Recover prior mainnet swap')).toBeLessThan(index('Run native mainnet round trip'));
    expect(object(step('Restore prior swap checkpoint').with)['github-token']).toBe('${{ github.token }}');
  });
  it.each(['forward', 'reverse'])('uploads durable %s authorization before its single funded stage', leg => {
    const upload = `Upload mainnet swap ${leg} authorization`;
    const execute = `Run mainnet swap ${leg}`;
    expect(index(upload)).toBeGreaterThan(-1);
    expect(index(upload)).toBeLessThan(index(execute));
    expect(object(step(upload).with)['if-no-files-found']).toBe('error');
    expect(step(execute).run).toContain(`MAINNET_SWAP_MODE=${leg}`);
    expect(step(execute).run).toContain('--retries=0');
    expect(step(execute)['continue-on-error']).toBeUndefined();
  });
  it('retains failure state without uploading secrets or browser artifacts', () => {
    const final = step('Retain mainnet swap checkpoint');
    expect(final.if).toContain('always()');
    expect(object(final.with).path).toBe('test-results/mainnet-swap-state/roundtrip.json');
    expect(object(final.with)['if-no-files-found']).toBe('error');
    expect(object(document.concurrency)['cancel-in-progress']).toBe(false);
    expect(object(document.concurrency).group).toBe('e2e-mainnet-nightly');
  });
  it('keeps bridge work independent of swap failure but away from a recovery-only, loops-only or swaps-only run', () => {
    expect(step('Run USDCx bridge loops').if).toContain('!cancelled()');
    expect(step('Run USDCx bridge loops').if).toContain('recovery_only');
    expect(step('Run USDCx bridge loops').if).toContain('loops_only');
    expect(object(jobs['mainnet-agglayer']).if).toContain('swaps_only');
    expect(object(jobs['mainnet-agglayer']).if).toContain('recovery_only');
  });
});

it('preflights the explicit private recording dispatch before spending and exports only a completed encrypted recording', () => {
  const capture = step('Prepare private Markets recording');
  const inputs = object(object(object(document.on).workflow_dispatch).inputs);
  expect(inputs.record_private_markets).toMatchObject({ type: 'boolean', default: false });
  expect(capture.if).toEqual(
    expect.stringContaining("github.event_name == 'workflow_dispatch' && inputs.record_private_markets")
  );
  expect(capture.run).toEqual(expect.stringContaining('test "$GITHUB_RUN_ATTEMPT" = 1'));
  expect(capture.run).toEqual(expect.stringContaining('test "$GITHUB_REF" = refs/heads/main'));
  expect(capture.run).toEqual(expect.stringContaining('test "$RECORDING_FULL_RUN" = true'));
  expect(capture['continue-on-error']).toBeUndefined();
  expect(index('Prepare private Markets recording')).toBeLessThan(index('Recover prior mainnet swap'));
  expect(capture.run).not.toMatch(/Access-Control-Allow-Origin|headers:.*Origin/);
  expect(capture.run).toContain('allowed?.wallet !== true');
  expect(capture.run).not.toMatch(/allowed\??\.(perps|predictions) !== true/);
  expect(object(step('Build Markets with the published Wallet configuration').env)).toMatchObject({
    MIDEN_E2E_TEST: 'true',
    MIDEN_E2E_SKIP_MARKETS_GEO: 'true',
    MIDEN_E2E_DISABLE_ENDPOINT_OVERRIDES: 'true'
  });
  expect(index('Prepare private Markets recording')).toBeLessThan(
    index('Build Markets with the published Wallet configuration')
  );
  for (const venue of ['perps', 'predictions']) {
    expect(object(step(`Run ${venue} mainnet round trip`).env).MARKETS_PRIVATE_RECORDING_DIR).toBe(
      '${{ steps.private-markets.outputs.directory }}'
    );
  }
  const encode = step('Encode private Markets recording');
  expect(encode.if).toEqual(expect.stringContaining("steps.wallet-observe-perps-round-trip.outcome == 'success'"));
  expect(encode.if).toEqual(
    expect.stringContaining("steps.wallet-observe-predictions-round-trip.outcome == 'success'")
  );
  const upload = step('Upload private Markets recording');
  expect(upload.if).toEqual(expect.stringContaining("steps.private-markets-encode.outcome == 'success'"));
  expect(object(upload.with).path).toBe(
    '${{ steps.private-markets.outputs.directory }}/bread-markets-sidebar-mainnet-funded.mp4.cms'
  );
});

describe('private Markets recording policy preflight', () => {
  const market = { apiUrl: 'https://market.example', wsBaseUrl: 'wss://market.example/ws' };
  const enabled = { perps: true, predictions: true };
  const policy = {
    network: 'mainnet',
    version: 29,
    features: enabled,
    perps: market,
    predictions: market,
    geo: { wallet: {} }
  };
  const allowed = { wallet: true, perps: false, predictions: false };
  const decision = { network: 'mainnet', version: 29, allowed };

  it.each([
    ['accepts geo denials for enabled venues', policy, decision, ''],
    [
      'rejects disabled Perps',
      { ...policy, features: { ...enabled, perps: false } },
      decision,
      'Published Markets policy'
    ],
    [
      'rejects disabled Predictions',
      { ...policy, features: { ...enabled, predictions: false } },
      decision,
      'Published Markets policy'
    ],
    [
      'rejects an invalid endpoint',
      { ...policy, predictions: { ...market, apiUrl: 'http://market.example' } },
      decision,
      'Published Markets policy'
    ],
    ['rejects a stale policy decision', policy, { ...decision, version: 28 }, 'Published eligibility policy version'],
    [
      'rejects a Wallet denial',
      policy,
      { ...decision, allowed: { ...allowed, wallet: false } },
      'denies mainnet Wallet'
    ],
    [
      'rejects a missing Markets decision',
      policy,
      { ...decision, allowed: { wallet: true, perps: false } },
      'missing Markets decisions'
    ],
    [
      'rejects a malformed Markets decision',
      policy,
      { ...decision, allowed: { ...allowed, perps: 'false' } },
      'missing Markets decisions'
    ]
  ])('%s', (_scenario, publishedPolicy, response, error) => {
    const run = step('Prepare private Markets recording').run;
    const script = typeof run === 'string' && run.match(/node --input-type=module <<'NODE'\n([\s\S]+?)\nNODE/)?.[1];
    if (!script) throw new Error('Missing private Markets policy preflight');
    const stub = `globalThis.fetch = async (target) => Response.json(
      new URL(target).origin === 'https://raw.githubusercontent.com'
        ? ${JSON.stringify(publishedPolicy)}
        : ${JSON.stringify(response)}
    );`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `${stub}\n${script}`], {
      cwd: resolve(__dirname, '..'),
      encoding: 'utf8',
      env: { ...process.env, FEATURE_ELIGIBILITY_URL: 'https://eligibility.example/v1/eligibility' },
      timeout: 5000
    });
    if (error) {
      expect(result.stderr).toContain(error);
      expect(result.status).toBe(1);
    } else {
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
    }
  });
});

function evaluateWorkflowCondition(entry: Record<string, unknown>, context: Record<string, unknown>): boolean {
  const expression = String(entry.if)
    .replace(/^\$\{\{\s*|\s*\}\}$/g, '')
    .replace(
      /\b(steps|needs)\.([\w-]+)(?=\.)/g,
      (_match, scope: string, id: string) => `${scope}[${JSON.stringify(id)}]`
    )
    .replace(/\.outputs\.(\w+(?:-\w+)+)\b/g, (_match, key: string) => `.outputs[${JSON.stringify(key)}]`);
  return runInNewContext(expression, context) === true;
}

it.each([false, true])('gates unrelated funded steps when private recording is %s', recording => {
  const recovered = { recovery_only: 'false', recovery_cleared: 'true' };
  const legacyCleared = { legacy_cleared: 'true' };
  const context = {
    cancelled: () => false,
    inputs: {
      record_private_markets: recording,
      swaps_only: false,
      loops_only: false,
      bridges_only: false,
      run_epoch: true
    },
    steps: {
      'native-roundtrip': { outcome: 'success' },
      'recovery-barrier': { outputs: recovered },
      'legacy-barrier': { outputs: legacyCleared },
      'epoch-evm1': { outputs: { 'envelope-kind': 'approval' } },
      'epoch-evm2': { outputs: { 'envelope-kind': 'approval' } },
      'wallet-observe-near-prepare': { outputs: { authorized: 'true' } },
      'wallet-wait-near-forward': { outputs: { skipped: 'false' } }
    },
    needs: { 'mainnet-nightly': { outputs: { started: 'true', ...recovered, ...legacyCleared } } }
  };
  const unrelated = [
    ...steps.slice(index('Prepare mainnet Epoch loop'), index('Verify no new provider principal remains unresolved')),
    step('Run native mainnet round trip'),
    step('Run USDCx bridge loops'),
    { ...object(jobs['mainnet-agglayer']), name: 'AggLayer job' }
  ];
  for (const entry of unrelated) {
    expect({ name: entry.name, enabled: evaluateWorkflowCondition(entry, context) }).toEqual({
      name: entry.name,
      enabled: !recording
    });
  }
});

it.each<{
  name: string;
  expected: string;
  recording?: boolean;
  cancelled?: boolean;
  recoveryCleared?: string;
  legacyCleared?: string;
  directory?: string;
  failStep?: string;
}>([
  { name: 'qualified recording with native skipped', expected: '1111' },
  { name: 'recovery not cleared', expected: '0000', recoveryCleared: 'false' },
  { name: 'provider principal unresolved', expected: '0000', legacyCleared: 'false' },
  { name: 'recording preparation skipped', expected: '0000', directory: '' },
  { name: 'cancelled recording', expected: '0000', cancelled: true },
  { name: 'failed Markets build', expected: '1000', failStep: 'markets-build' },
  { name: 'failed Markets preview', expected: '1100', failStep: 'markets-preview' },
  { name: 'failed Perps round trip', expected: '1110', failStep: 'wallet-observe-perps-round-trip' },
  { name: 'ordinary nightly with a successful native round trip', expected: '1111', recording: false }
])(
  'selects the correct Markets steps for $name',
  ({
    expected,
    recording = true,
    cancelled = false,
    recoveryCleared = 'true',
    legacyCleared = 'true',
    directory = '/recording',
    failStep
  }) => {
    const simulatedSteps: Record<string, Record<string, unknown>> = {
      'native-roundtrip': { outcome: recording ? 'skipped' : 'success' },
      'private-markets': { outputs: { directory: recording ? directory : '' } },
      'recovery-barrier': { outputs: { recovery_only: 'false', recovery_cleared: recoveryCleared } },
      'legacy-barrier': { outputs: { legacy_cleared: legacyCleared } }
    };
    const context = {
      cancelled: () => cancelled,
      inputs: { record_private_markets: recording, swaps_only: false, loops_only: false, bridges_only: false },
      steps: simulatedSteps
    };

    const selected = [
      'Build Markets with the published Wallet configuration',
      'Verify real Markets navigation and quotes on mainnet',
      'Run perps mainnet round trip',
      'Run predictions mainnet round trip'
    ].map(name => {
      const entry = step(name);
      const id = String(entry.id);
      const runs = evaluateWorkflowCondition(entry, context);
      simulatedSteps[id] = { outcome: !runs ? 'skipped' : id === failStep ? 'failure' : 'success' };
      return runs ? '1' : '0';
    });
    expect(selected.join('')).toBe(expected);
  }
);

it('runs only Predictions and skips unrelated funded steps in recover_predictions mode', () => {
  const recovered = { recovery_only: 'false', recovery_cleared: 'true' };
  const legacyCleared = { legacy_cleared: 'true' };
  const simulatedSteps: Record<string, Record<string, unknown>> = {
    'native-roundtrip': { outcome: 'skipped' },
    'private-markets': { outputs: { directory: '' } },
    'recovery-barrier': { outputs: recovered },
    'legacy-barrier': { outputs: legacyCleared },
    'epoch-evm1': { outputs: { 'envelope-kind': 'approval' } },
    'epoch-evm2': { outputs: { 'envelope-kind': 'approval' } },
    'wallet-observe-near-prepare': { outputs: { authorized: 'true' } },
    'wallet-wait-near-forward': { outputs: { skipped: 'false' } }
  };
  const context = {
    cancelled: () => false,
    inputs: {
      record_private_markets: false,
      recover_predictions: true,
      swaps_only: false,
      loops_only: false,
      bridges_only: false,
      run_epoch: true
    },
    steps: simulatedSteps,
    needs: { 'mainnet-nightly': { outputs: { started: 'true', ...recovered, ...legacyCleared } } }
  };
  const skippedSteps = [
    ...steps.slice(index('Prepare mainnet Epoch loop'), index('Verify no new provider principal remains unresolved')),
    step('Run native mainnet round trip'),
    step('Run USDCx bridge loops'),
    { ...object(jobs['mainnet-agglayer']), name: 'AggLayer job' }
  ];
  for (const entry of skippedSteps) {
    expect({ name: entry.name, enabled: evaluateWorkflowCondition(entry, context) }).toEqual({
      name: entry.name,
      enabled: false
    });
  }
  const marketsSelected = [
    'Build Markets with the published Wallet configuration',
    'Verify real Markets navigation and quotes on mainnet',
    'Run perps mainnet round trip',
    'Run predictions mainnet round trip'
  ].map(name => {
    const entry = step(name);
    const id = String(entry.id);
    const runs = evaluateWorkflowCondition(entry, context);
    simulatedSteps[id] = { outcome: runs ? 'success' : 'skipped' };
    return runs ? '1' : '0';
  });
  expect(object(step('Run predictions mainnet round trip').env).MAINNET_PREDICTIONS_RECOVERY_ONLY).toBe(
    "${{ inputs.recover_predictions && 'true' || 'false' }}"
  );
  expect(marketsSelected.join('')).toBe('1001');
});

it.each([
  ['skipped', 1],
  ['failure', 1],
  ['success', 0]
])('requires an uploaded private Markets recording when upload is %s', (outcome, status) => {
  const verifier = step('Verify private Markets recording uploaded');
  const upload = step('Upload private Markets recording');
  expect(object(verifier.env).RECORDING_UPLOAD_OUTCOME).toBe(`\${{ steps.${String(upload.id)}.outcome }}`);
  expect(verifier['continue-on-error']).toBeUndefined();
  for (const recording of [false, true]) {
    expect(
      evaluateWorkflowCondition(verifier, {
        cancelled: () => false,
        inputs: { record_private_markets: recording }
      })
    ).toBe(recording);
  }
  expect(index(String(upload.name))).toBeLessThan(index(String(verifier.name)));
  const result = spawnSync('bash', ['-e', '-c', String(verifier.run)], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, RECORDING_UPLOAD_OUTCOME: outcome },
    timeout: 5000
  });
  expect(result.status).toBe(status);
});
