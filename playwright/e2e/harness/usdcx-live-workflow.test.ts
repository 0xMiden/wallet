/**
 * @jest-environment node
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { L2_BRIDGE_IN_SOURCES } from '../helpers/usdcx-constants';

const workflow = readFileSync(resolve(__dirname, '../../../.github/workflows/e2e-usdcx-live.yml'), 'utf8');
const ARC_JOB = 'mobile-usdcx-live';
const EXECUTOR_JOB = 'mobile-usdcx-live-executor';
/** The executor spec's sources, by the slug USDCX_LIVE_SOURCE and the `legs` input name them. */
const SOURCES = L2_BRIDGE_IN_SOURCES.map(l2 => l2.payout.reviewNetwork);

/** A job's lines, from its `  <id>:` line to the next line at that indent (a job or a comment above one). */
function jobBlock(id: string): string {
  const lines = workflow.split('\n');
  const at = lines.indexOf(`  ${id}:`);
  if (at === -1) throw new Error(`no job ${id}`);
  const next = lines.findIndex((line, index) => index > at && /^ {2}\S/.test(line));
  return lines.slice(at, next === -1 ? lines.length : next).join('\n');
}
const stepsOf = (id: string): string => jobBlock(id).split('\n    steps:\n')[1] ?? '';

describe('E2E USDCx Bridge-IN (live) workflow', () => {
  // The specs skip themselves without the key, and a skipped spec passes the job, so a run that tested nothing read green.
  it.each([
    [ARC_JOB, 'Require the live Arc Testnet key'],
    [EXECUTOR_JOB, 'Require the live deposit key']
  ])('fails %s before anything else when the live key is not set', (job, name) => {
    const steps = stepsOf(job);
    const guard = steps.indexOf(`- name: ${name}`);
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(steps.indexOf('- uses: actions/checkout@'));
    const body = steps.slice(guard, steps.indexOf('\n      - ', guard + 1));
    expect(body).toMatch(/if \[ -z "\$USDCX_LIVE_EVM_PRIVATE_KEY" \]; then[\s\S]*::error[\s\S]*exit 1/);
  });

  // The nightly and a dispatch run it, never a push, and runs queue: a cancelled run can leave a deposit that no
  // relayer mints.
  it('runs nightly and by dispatch, one run at a time', () => {
    expect(workflow).toMatch(/\non:\n {2}schedule:\n {4}- cron: '17 3 \* \* \*'\n {2}workflow_dispatch:\n/);
    expect(workflow).toMatch(
      /\nconcurrency:\n {2}group: \$\{\{ github\.workflow \}\}\n(?: {2}#.*\n)* {2}cancel-in-progress: false\n/
    );
  });

  // Every step sees a job variable, the dependency install and the app build among them.
  it('sets the live key only on the key checks and the test steps', () => {
    const code = workflow
      .split('\n')
      .filter(line => !line.trimStart().startsWith('#'))
      .join('\n');
    const reading = code.split(/\n(?= {6}- )/).filter(chunk => chunk.includes('secrets.USDCX_LIVE_EVM_PRIVATE_KEY'));
    expect(reading.map(chunk => /^ {6}- name: (.+)$/m.exec(chunk)?.[1])).toEqual([
      'Require the live Arc Testnet key',
      'Run USDCx bridge-IN E2E (mobile, live testnets)',
      'Require the live deposit key',
      'Run USDCx bridge-IN E2E from a source chain (mobile, live testnets)'
    ]);
    for (const chunk of reading)
      expect(chunk).toContain(
        `\n        env:\n          USDCX_LIVE_EVM_PRIVATE_KEY: \${{ secrets.USDCX_LIVE_EVM_PRIVATE_KEY }}\n`
      );
  });

  // A forwarded burn names the key as the executor's recovery address on Arc, so no source chain's deposit runs inside
  // the Arc leg's payout window; a dispatch can still run the Arc leg or one source chain alone.
  it('runs the executor legs after the Arc leg, red or green, never in a cancelled run', () => {
    expect(jobBlock(EXECUTOR_JOB)).toMatch(/^ {4}needs: mobile-usdcx-live$/m);
    expect(jobBlock(EXECUTOR_JOB)).toMatch(/^ {4}if: \$\{\{ !cancelled\(\) && inputs\.legs != 'arc' \}\}$/m);
    expect(jobBlock(ARC_JOB)).toMatch(
      /^ {4}if: \$\{\{ !inputs\.legs \|\| inputs\.legs == 'all' \|\| inputs\.legs == 'arc' \}\}$/m
    );
  });

  it('reuses the Arc simulator app from the same attempt and builds when no safe artifact is available', () => {
    const arc = stepsOf(ARC_JOB);
    const executor = stepsOf(EXECUTOR_JOB);

    const expectInOrder = (steps: string, sequence: string[]) => {
      let previous = -1;
      for (const step of sequence) {
        const index = steps.indexOf(step);
        expect(index).toBeGreaterThan(previous);
        previous = index;
      }
    };
    expectInOrder(arc, [
      '- name: Build or restore iOS app',
      'uses: ./.github/actions/ios-e2e-app',
      '- name: Archive simulator app',
      'run: bash scripts/ios-e2e-app-archive.sh pack',
      '- name: Upload simulator app',
      'uses: actions/upload-artifact@',
      `path: \${{ runner.temp }}/ios-e2e-app.tar.gz`,
      '- name: Run USDCx bridge-IN E2E (mobile, live testnets)'
    ]);
    const iosAppAction = readFileSync(resolve(__dirname, '../../../.github/actions/ios-e2e-app/action.yml'), 'utf8');
    expect(iosAppAction).toContain('- name: Build iOS app');
    expect(iosAppAction).toContain('yarn test:e2e:mobile:build');
    expectInOrder(executor, [
      '- name: Download simulator app',
      'uses: actions/download-artifact@',
      `path: \${{ runner.temp }}`,
      '- name: Restore simulator app',
      "if: steps.download-simulator-app.outcome == 'success'",
      'run: bash scripts/ios-e2e-app-archive.sh restore',
      "if: steps.restore-simulator-app.outcome != 'success'",
      'yarn test:e2e:mobile:build'
    ]);

    expect(jobBlock(ARC_JOB)).toContain(
      `simulator-app-attempt: \${{ steps.upload-simulator-app.outputs.artifact-id && github.run_attempt }}`
    );
    expect(arc).toContain(`usdcx-simulator-app-\${{ github.run_attempt }}`);
    expect(executor).toContain(`usdcx-simulator-app-\${{ github.run_attempt }}`);
    const conditionOf = (steps: string, name: string) => {
      const step = steps.split(/\n(?= {6}- )/).find(block => block.startsWith(`      - name: ${name}\n`));
      const condition = /^ {8}if: (.*(?:\n {10}.*)*)$/m.exec(step ?? '')?.[1] ?? '';
      return condition
        .replace(/^>-\s*/, '')
        .replace(/\s+/g, ' ')
        .trim();
    };
    const unpatched =
      "steps.inject-web-sdk.outputs.patched == 'false' && steps.inject-guardian.outputs.patched == 'false'";
    expect(conditionOf(arc, 'Archive simulator app')).toBe(`inputs.legs != 'arc' && ${unpatched}`);
    expect(conditionOf(executor, 'Download simulator app')).toBe(
      `needs.mobile-usdcx-live.outputs.simulator-app-attempt == github.run_attempt && ${unpatched}`
    );
  });

  it('packs a temporary simulator bundle and restores those bytes', () => {
    const script = resolve(__dirname, '../../../scripts/ios-e2e-app-archive.sh');
    const root = mkdtempSync(resolve(tmpdir(), 'usdcx-app-archive-'));
    const runnerTemp = resolve(root, 'runner-temp');
    const app = resolve(root, 'ios/App/build/Build/Products/Debug-iphonesimulator/App.app');
    const archive = resolve(runnerTemp, 'ios-e2e-app.tar.gz');
    const plist = resolve(app, 'Info.plist');
    const executable = resolve(app, 'App');
    const options = { cwd: root, env: { ...process.env, RUNNER_TEMP: runnerTemp } };

    try {
      mkdirSync(runnerTemp);
      mkdirSync(app, { recursive: true });
      writeFileSync(plist, 'usdcx-archive-round-trip');
      writeFileSync(executable, 'usdcx-archive-round-trip-bin', { mode: 0o755 });

      execFileSync('bash', [script, 'pack'], options);
      expect(existsSync(archive)).toBe(true);
      const files = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).split('\n');
      expect(files).toEqual(expect.arrayContaining(['App.app/Info.plist', 'App.app/App']));

      rmSync(app, { recursive: true });
      execFileSync('bash', [script, 'restore'], options);
      expect(existsSync(plist) ? readFileSync(plist, 'utf8') : '').toBe('usdcx-archive-round-trip');
      expect(readFileSync(executable, 'utf8')).toBe('usdcx-archive-round-trip-bin');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // One job per source chain the spec knows, none cancelled by another's failure mid-deposit; a dispatch that names one
  // chain spends only that chain's funds.
  it('runs one job per executor source, and one alone on a dispatch that names it', () => {
    const one = SOURCES.map(slug => `inputs.legs == '${slug}' && '${JSON.stringify([slug])}'`).join(' || ');
    expect(jobBlock(EXECUTOR_JOB)).toMatch(/^ {6}fail-fast: false$/m);
    expect(jobBlock(EXECUTOR_JOB)).toContain(
      `\n        source: \${{ fromJSON(${one} || '${JSON.stringify(SOURCES)}') }}\n`
    );
    expect(workflow).toContain(
      ['        options:', '          - all', '          - arc', ...SOURCES.map(slug => `          - ${slug}`)].join(
        '\n'
      )
    );
    expect(stepsOf(EXECUTOR_JOB)).toContain(`\n          USDCX_LIVE_SOURCE: \${{ matrix.source }}\n`);
  });

  it.each([ARC_JOB, EXECUTOR_JOB])(
    "adds the return burn's payout fee to the summary of %s, whatever the run did",
    job => {
      expect(stepsOf(job)).toContain(
        '\n      - name: Add the payout fees to the job summary\n' +
          '        if: always()\n' +
          '        continue-on-error: true\n' +
          '        run: |\n' +
          '          if [ -f test-results/usdcx-payout-fees.md ]; then\n' +
          '            cat test-results/usdcx-payout-fees.md >> "$GITHUB_STEP_SUMMARY"\n' +
          '          fi\n'
      );
    }
  );

  // Both specs match the config's usdcx-live-* glob, and a retry sends a second real deposit.
  it("runs each spec in its own jobs, with no retries, and keeps each source chain's artifact", () => {
    expect(stepsOf(ARC_JOB)).toMatch(/\n {8}run: yarn test:e2e:mobile:usdcx-live:run usdcx-live-deposit\.ios\n/);
    expect(stepsOf(EXECUTOR_JOB)).toMatch(
      /\n {8}run: yarn test:e2e:mobile:usdcx-live:run usdcx-live-executor-deposit\.ios\n/
    );
    expect(stepsOf(EXECUTOR_JOB)).toContain(
      `\n          name: usdcx-live-executor-e2e-\${{ matrix.source }}-\${{ github.run_id }}\n`
    );
    expect(workflow).not.toMatch(/--retries/);
  });

  it('scopes ci-funds-snapshot steps to Arc Testnet in mobile-usdcx-live and per-leg chains in executor', () => {
    const stepNamed = (job: string, name: string) => {
      const found = stepsOf(job)
        .split(/\n(?= {6}- )/)
        .filter(step => step.split('\n').some(line => line.trim().replace(/^- /, '') === `name: ${name}`));
      expect(found).toHaveLength(1);
      return found[0]!;
    };
    for (const [name, phase] of [
      ['Record the CI funds at the start', 'start'],
      ['Record the CI funds at the end', 'end']
    ] as const) {
      const arcStep = stepNamed(ARC_JOB, name);
      expect(arcStep).toContain('uses: ./.github/actions/ci-funds-snapshot');
      expect(arcStep).toContain(`\n          phase: ${phase}\n`);
      expect(arcStep).toContain(`\n          chains: '5042002'\n`);

      const execStep = stepNamed(EXECUTOR_JOB, name);
      expect(execStep).toContain('uses: ./.github/actions/ci-funds-snapshot');
      expect(execStep).toContain(`\n          phase: ${phase}\n`);
      expect(execStep).toContain(
        `\n          chains: \${{ matrix.source == 'base-sepolia' && '84532' || matrix.source == 'arbitrum-sepolia' && '421614' || matrix.source == 'sepolia' && '11155111' || '' }}\n`
      );
      expect(execStep).toContain(`\n          label: \${{ matrix.source }}\n`);
    }
  });
});
