/**
 * @jest-environment node
 */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  NIGHTLY_SUITE,
  RELEASE_SUITES,
  runReleaseE2eGate,
  selectSuitesForEvent
} from '../../../scripts/ci/release-e2e-gate.mjs';

// The release E2E jobs run nightly and on demand instead of on every push (#1714). These pin the dispatch lists to
// the suites, and keep a push trigger from coming back on any E2E workflow.
const DIR = resolve(__dirname, '../../../.github/workflows');
const read = (file: string): string => readFileSync(resolve(DIR, file), 'utf8');
const GATE_SCRIPT = readFileSync(resolve(__dirname, '../../../scripts/ci/release-e2e-gate.mjs'), 'utf8');
const README = readFileSync(resolve(__dirname, '../../../README.md'), 'utf8');

/** The top-level `on:` block, as its lines. */
const onBlock = (text: string): string[] => {
  const lines = text.split('\n');
  const at = lines.indexOf('on:');
  if (at === -1) throw new Error('no top-level on:');
  const end = lines.findIndex((line, i) => i > at && line !== '' && !line.startsWith(' '));
  return lines.slice(at + 1, end).filter(line => !line.trim().startsWith('#'));
};

/** The `workflow_dispatch` input names of a workflow, read from its `on:` block. */
const dispatchInputs = (text: string): string[] => {
  const block = onBlock(text);
  const at = block.findIndex(line => /^ {2}workflow_dispatch:/.test(line));
  if (at === -1) return [];
  const inputs: string[] = [];
  for (const line of block.slice(at + 1)) {
    if (/^ {2}\S/.test(line)) break;
    const name = /^ {6}(\w+):\s*$/.exec(line)?.[1];
    if (name !== undefined) inputs.push(name);
  }
  return inputs;
};

const RELEASE = read('release-e2e.yml');

it('qualifies red packets when packaged share registrations or their tests change', () => {
  const block = onBlock(read('e2e-red-packets.yml'));
  const paths = block.slice(block.indexOf('  pull_request:'), block.indexOf('  workflow_dispatch:'));
  expect(paths).toEqual(
    expect.arrayContaining([
      "      - 'ios/App/App/Info.plist'",
      "      - 'ios/App/App/App.entitlements'",
      "      - 'ios/App/App.xcodeproj/project.pbxproj'",
      "      - 'ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme'",
      "      - 'ios/App/AppTests/RedPacketExtensionTests.swift'",
      "      - 'android/app/src/main/AndroidManifest.xml'"
    ])
  );
});

const EXPECTED_RELEASE_SUITES = [
  'bread-connect-sdks.yml',
  'e2e-android.yml',
  'e2e-blockchain.yml',
  'e2e-bridge.yml',
  'e2e-bridge-in.yml',
  'e2e-dapp.yml',
  'e2e-dapp-browser.yml',
  'e2e-deposit-address.yml',
  'e2e-live-push.yml',
  'e2e-multi-device.yml',
  'e2e-red-packets.yml',
  'e2e-resilience.yml',
  'e2e-stress.yml',
  'e2e-telemetry.yml',
  'e2e-upgrade.yml',
  'e2e-usdcx.yml',
  'e2e-usdcx-live.yml',
  'pr-compile-surfaces.yml',
  'pr-e2e-bridge-guardian.yml',
  'pr-e2e-earn.yml',
  'pr-e2e-force-update.yml',
  'pr-e2e-guardian-lifecycle.yml',
  'pr-e2e-swap.yml'
];

describe('Release E2E', () => {
  it('serializes Release E2E parents in one fixed group', () => {
    expect(RELEASE).toMatch(/^concurrency: release-e2e$/m);
    expect(RELEASE).not.toMatch(/^ +concurrency:|^ +(?:queue|cancel-in-progress):/m);
  });

  it('runs nightly, by dispatch on a ref that defaults to main, and when a release is published', () => {
    const on = onBlock(RELEASE).join('\n');
    expect(on).toMatch(/^ {2}schedule:\n {4}- cron: '13 2 \* \* \*'$/m);
    expect(on).toMatch(/^ {2}workflow_dispatch:\n {4}inputs:\n {6}ref:\n[\s\S]*?^ {8}default: main$/m);
    expect(on).toMatch(/^ {2}release:\n {4}types: \[published\]$/m);
    expect(on).not.toMatch(/^ {2}(push|pull_request\w*):/m);
    expect(RELEASE).toContain("REF: ${{ github.event.release.tag_name || inputs.ref || 'main' }}");
  });

  it('dispatches and gates on every release suite via release-e2e-gate.mjs', () => {
    expect(RELEASE_SUITES.map(suite => suite.file)).toEqual(EXPECTED_RELEASE_SUITES);
    expect(RELEASE).toContain('run: node scripts/ci/release-e2e-gate.mjs');
    expect(RELEASE).toContain('REQUEST: release-e2e ${{ github.run_id }}-${{ github.run_attempt }}');
    expect(RELEASE).toMatch(/^ {4}timeout-minutes: 360$/m);
    expect(GATE_SCRIPT).toContain('`repos/${repo}/actions/workflows/${entry.file}/dispatches`');
    expect(GATE_SCRIPT).toContain('X-GitHub-Api-Version: 2026-03-10');
    expect(GATE_SCRIPT).not.toContain('return_run_details');
    expect(GATE_SCRIPT).toContain('const DEFAULT_WAIT_TIMEOUT_MS = 345 * 60_000;');
    expect(GATE_SCRIPT).toContain('::error title=Release E2E::could not dispatch ${entry.file} on ${ref}');
  });

  it('passes testnet to every suite that takes a network, and only inputs the suite declares', () => {
    for (const suite of RELEASE_SUITES) {
      const inputs = suite.inputs ?? {};
      const declared = dispatchInputs(read(suite.file));
      expect(onBlock(read(suite.file)).some(l => /^ {2}workflow_dispatch:/.test(l))).toBe(true);
      for (const key of Object.keys(inputs)) expect(declared).toContain(key);
      const networkInputs = Object.entries(inputs).filter(([key]) => key === 'network');
      const expectedNetworkInputs = declared.includes('network') ? [['network', 'testnet']] : [];
      expect(networkInputs).toEqual(expectedNetworkInputs);
    }
  });

  // The release runs the multi-device suite with its 10-minute hold tests; a dispatch by hand runs them only on request.
  it('runs the multi-device suite with its long hold tests, which its own dispatch leaves off', () => {
    const multiDeviceEntry = RELEASE_SUITES.find(suite => suite.file === 'e2e-multi-device.yml');
    expect(multiDeviceEntry?.inputs).toEqual({ long_holds: 'true' });
    const multiDevice = read('e2e-multi-device.yml');
    expect(dispatchInputs(multiDevice)).toEqual(['suite', 'long_holds']);
    expect(multiDevice).toMatch(
      /^ {6}long_holds:\n(?: {8}.*\n)*? {8}default: false\n(?: {8}.*\n)*? {8}type: boolean$/m
    );
    expect(multiDevice).toContain("E2E_MULTI_DEVICE_LONG_HOLDS: ${{ inputs.long_holds && 'true' || 'false' }}");
    // A release run (long_holds=true) must not cancel a hand run (long_holds=false) on the same ref and suite.
    expect(multiDevice).toContain(
      'group: ${{ github.workflow }}-${{ github.ref }}-${{ inputs.suite }}-${{ inputs.long_holds }}'
    );
  });

  it('starts automatically for a full release only, and says a release candidate is tested by hand', () => {
    expect(RELEASE).toContain("if: github.event_name != 'release' || github.event.release.prerelease == false");
    expect(README).toMatch(/release candidate[^.]*by hand/);
  });

  it('names a commit as the one tested only for a tag; for a branch, the head at dispatch', () => {
    expect(GATE_SCRIPT).toContain('`repos/${repo}/git/ref/tags/${ref}`');
    expect(GATE_SCRIPT).toMatch(/Release E2E on tag \\`\$\{ref\}\\` \(\$\{shortSha\}\)/);
    expect(GATE_SCRIPT).toMatch(/Release E2E on branch \\`\$\{ref\}\\`, head \$\{shortSha\} at dispatch/);
    expect(GATE_SCRIPT).toContain("Each suite's own run records the commit it tested.");
    expect(README).not.toContain('records that commit');
  });

  it('leaves to their own nightly crons, on schedule only, the suites that have one', () => {
    const crons = EXPECTED_RELEASE_SUITES.filter(file => onBlock(read(file)).some(line => /^ {2}schedule:/.test(line)));
    expect(crons).toEqual(['e2e-resilience.yml', 'e2e-stress.yml', 'e2e-usdcx-live.yml']);
    const scheduled = selectSuitesForEvent('schedule', 'req-1').filter(item => !item.run);
    expect(scheduled.map(item => item.file)).toEqual([...crons, NIGHTLY_SUITE.file]);
    expect(scheduled.every(item => 'skippedReason' in item && item.skippedReason === 'its own nightly cron')).toBe(
      true
    );
    const dispatched = selectSuitesForEvent('workflow_dispatch', 'req-1');
    expect(dispatched.every(item => item.run)).toBe(true);
  });
});

describe('Next E2E (devnet)', () => {
  const NEXT = read('next-e2e-devnet.yml');

  it('runs nightly and by dispatch, and dispatches the e2e-blockchain.yml on next, on devnet', () => {
    const on = onBlock(NEXT).join('\n');
    expect(on).toMatch(/^ {2}schedule:\n {4}- cron: '31 1 \* \* \*'$/m);
    expect(on).toMatch(/^ {2}workflow_dispatch:$/m);
    expect(on).not.toMatch(/^ {2}(push|pull_request\w*|release):/m);
    expect(NEXT).toContain(
      'gh workflow run e2e-blockchain.yml --repo "$GITHUB_REPOSITORY" --ref next -f network=devnet'
    );
    expect(NEXT).toMatch(/started on \\`next\\`, head \$\{sha:0:9\} at dispatch/);
    expect(NEXT).toContain('echo "The suite\'s own run records the commit it tested."');
  });
});

describe('Release E2E gate on nightly-e2e and all active suites', () => {
  const headSha = '1234567890abcdef1234567890abcdef12345678';
  const repo = '0xMiden/wallet';
  const runView = ['run', 'view', '1001', '--repo', repo, '--json', 'status,conclusion,headSha'];
  const unavailable = new Error('::error:: ${{ secrets.GH_TOKEN }} ghp_dummycredential **bold** HTTP 999 HTTP 503');

  async function pollReleaseChild(
    views: Array<Error | { status: string; conclusion: string | null; headSha: string }>
  ) {
    const calls: string[][] = [];
    const warnings: string[] = [];
    let clock = 0;
    let viewIndex = 0;
    const result = await runReleaseE2eGate({
      repo,
      ref: 'main',
      event: 'schedule',
      request: '',
      suites: [{ file: 'e2e-blockchain.yml', inputs: { network: 'testnet' } }],
      gh: async (args: string[]) => {
        calls.push(args);
        if (args[1] === `repos/${repo}/commits/main`) return { stdout: headSha };
        if (args[1] === `repos/${repo}/git/ref/tags/main`) throw new Error('not a tag');
        if (args[1] === `repos/${repo}/actions/workflows/e2e-blockchain.yml/dispatches`) {
          return { stdout: JSON.stringify({ workflow_run_id: 1001 }) };
        }
        if (args[0] === 'run' && args[1] === 'view') {
          const response = views[Math.min(viewIndex++, views.length - 1)];
          if (response instanceof Error) throw response;
          return { stdout: JSON.stringify(response) };
        }
        throw new Error('unexpected gate command');
      },
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      log: () => {},
      warn: (warning: string) => warnings.push(warning),
      dispatchDelayMs: 0,
      pollIntervalMs: 100,
      waitTimeoutMs: 250
    });
    const runCalls = calls.filter(([command]) => command === 'run');
    const diagnostics = [result.summary, ...warnings, JSON.stringify(result.failures)].join('\n');
    return { result, runCalls, warnings, diagnostics };
  }

  it('records a fixed run lookup category and validated HTTP code without CLI text', async () => {
    const { result, runCalls, warnings, diagnostics } = await pollReleaseChild([unavailable]);
    expect(result.failures[0]?.detail).toBe('run lookup failed (HTTP 503)');
    expect(result.failures[0]?.status).toBe('timed out (unknown); run lookup failed (HTTP 503)');
    expect(result.summary).toContain('**timed out (unknown); run lookup failed (HTTP 503)**');
    expect(warnings).toContainEqual(
      expect.stringContaining('e2e-blockchain.yml timed out (unknown); run lookup failed (HTTP 503)')
    );
    expect(runCalls).toEqual([runView, runView, runView]);
    expect(diagnostics).not.toMatch(/ghp_|\$\{\{|\*\*bold\*\*|::error::|999/);

    const noCode = await pollReleaseChild([new Error('ghp_dummycredential HTTP 099 HTTP 600 HTTP 5031')]);
    expect(noCode.result.failures[0]?.detail).toBe('run lookup failed');
    expect(noCode.diagnostics).not.toMatch(/ghp_|099|600|5031/);

    const stderr = await pollReleaseChild([
      Object.assign(new Error('command failed'), { stderr: 'gh: Not Found (HTTP 404) ghp_dummycredential' })
    ]);
    expect(stderr.result.failures[0]?.detail).toBe('run lookup failed (HTTP 404)');
    expect(stderr.diagnostics).not.toMatch(/ghp_|Not Found|command failed/);

    const stdout = await pollReleaseChild([
      Object.assign(new Error('command failed'), { stderr: 'ghp_dummycredential', stdout: Buffer.from('HTTP 500') })
    ]);
    expect(stdout.result.failures[0]?.detail).toBe('run lookup failed (HTTP 500)');
    expect(stdout.diagnostics).not.toMatch(/ghp_|command failed/);
  });

  it('clears a lookup error on a valid poll', async () => {
    const pending = await pollReleaseChild([
      unavailable,
      { status: 'in_progress', conclusion: null, headSha },
      new Error('::error:: ghp_dummycredential HTTP 404')
    ]);
    expect(pending.result.failures[0]?.detail).toBe('run lookup failed (HTTP 404)');
    expect(pending.result.summary).toContain('**timed out (in_progress); run lookup failed (HTTP 404)**');
    expect(pending.runCalls).toEqual([runView, runView, runView]);
    expect(pending.diagnostics).not.toMatch(/503|ghp_|::error::/);

    const completed = await pollReleaseChild([unavailable, { status: 'completed', conclusion: 'success', headSha }]);
    expect(completed.result.passed).toBe(true);
    expect(completed.result.entries[0]).toHaveProperty('lookupError', null);
    expect(completed.warnings).toEqual([]);
    expect(completed.runCalls).toEqual([runView, runView]);
    expect(completed.diagnostics).not.toMatch(/run lookup failed|503|ghp_|::error::/);
  });

  it('dispatches nightly-e2e on the ref for a dispatch or a full release, leaving the nightly to its own cron', () => {
    expect(RELEASE_SUITES.map(suite => suite.file)).not.toContain('nightly-e2e.yml');
    const selected = selectSuitesForEvent('workflow_dispatch', 'release-e2e 1-1');
    const nightly = selected.find(item => item.file === 'nightly-e2e.yml');
    expect(nightly?.run).toBe(true);
    expect(nightly?.inputs).toEqual({ request: 'release-e2e 1-1' });
    expect(dispatchInputs(read('nightly-e2e.yml'))).toEqual(['request']);
    expect(read('nightly-e2e.yml')).toContain(
      "run-name: ${{ inputs.request && format('nightly-e2e {0}', inputs.request) || 'nightly-e2e' }}"
    );
  });

  it('polls dispatched run IDs, checks their SHAs, and fails unless all active suites succeed', () => {
    expect(GATE_SCRIPT).toContain('?.workflow_run_id');
    expect(GATE_SCRIPT).toContain('String(entry.run.databaseId)');
    expect(GATE_SCRIPT).toContain('entry.shaMismatch = testedSha !== targetSha;');
    expect(GATE_SCRIPT).toContain("entry.run.status !== 'completed'");
    expect(GATE_SCRIPT).toContain("entry.run.conclusion !== 'success'");
    expect(GATE_SCRIPT).toContain('if (!result.passed) {');
    expect(GATE_SCRIPT).toContain('process.exitCode = 1;');
  });
});

describe('nightly-e2e', () => {
  const NIGHTLY = read('nightly-e2e.yml');

  it('runs nightly at 02:00 UTC and by dispatch, never on push or a pull request', () => {
    const on = onBlock(NIGHTLY).join('\n');
    expect(NIGHTLY).toMatch(/^name: nightly-e2e$/m);
    expect(on).toMatch(/^ {2}schedule:\n {4}- cron: '0 2 \* \* \*'$/m);
    expect(on).toMatch(/^ {2}workflow_dispatch:$/m);
    expect(on).not.toMatch(/^ {2}(push|pull_request\w*|release):/m);
  });

  it('runs one nightly at a time and never cancels a running one', () => {
    expect(NIGHTLY).toMatch(/^concurrency:\n {2}group: nightly-e2e\n {2}cancel-in-progress: false$/m);
  });

  it('calls PR Tests and Local E2E, which run only on a pull request (skipped), a dispatch or a call', () => {
    expect(NIGHTLY).toMatch(/^ {4}uses: \.\/\.github\/workflows\/pr\.yml\n[\s\S]*?^ {4}secrets: inherit$/m);
    expect(NIGHTLY).toMatch(/^ {4}uses: \.\/\.github\/workflows\/pr-e2e-local\.yml$/m);
    for (const file of ['pr.yml', 'pr-e2e-local.yml']) {
      const events = onBlock(read(file))
        .filter(line => /^ {2}\w/.test(line))
        .map(line => line.trim().split(':')[0]);
      expect([file, events]).toEqual([file, ['pull_request', 'workflow_dispatch', 'workflow_call']]);
    }
  });

  it('feeds the badges from its runs on main', () => {
    const badges = read('coverage-badge.yml');
    expect(badges).toMatch(/^ {4}workflows: \[nightly-e2e\]$/m);
    expect(badges).toContain(
      'if: contains(fromJSON(\'["schedule","workflow_dispatch"]\'), github.event.workflow_run.event) && github.event.workflow_run.head_repository.full_name == github.repository'
    );
  });
});

describe('E2E workflows', () => {
  it('starts no E2E workflow on push: the heaviest run in nightly-e2e instead', () => {
    const pushed = readdirSync(DIR)
      .filter(file => /^(pr-|nightly-)?e2e[-.].*yml$/.test(file))
      .filter(file => onBlock(read(file)).some(line => /^ {2}push:/.test(line)));
    expect(pushed).toEqual([]);
    expect(onBlock(read('pr.yml')).some(line => /^ {2}push:/.test(line))).toBe(false);
  });

  it('exposes force_rerun on release-e2e workflow_dispatch and forwards FORCE_RERUN to the gate', () => {
    const releaseE2e = read('release-e2e.yml');
    expect(releaseE2e).toMatch(
      /^ {6}force_rerun:\n {8}description: .*\n {8}required: false\n {8}default: false\n {8}type: boolean$/m
    );
    expect(releaseE2e).toMatch(/FORCE_RERUN: \$\{\{ inputs\.force_rerun \}\}/);
  });
});
