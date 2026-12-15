/**
 * @jest-environment node
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import YAML from 'yaml';

import { JOURNEY_TIMEOUT_MS } from '../helpers/dapp-matrix';

const workflow = readFileSync(resolve(__dirname, '../../../.github/workflows/e2e-dapp.yml'), 'utf8');

const partFiles = (part: string): string[] =>
  workflow.match(new RegExp(`^\\s+${part}\\) files="([a-z -]+)" ;;$`, 'm'))?.[1]?.split(' ') ?? [];

/** One job's block, from its id line to the next job's. */
const jobBlock = (id: string, source = workflow, file = 'e2e-dapp.yml'): string => {
  const start = source.indexOf(`\n  ${id}:\n`);
  if (start === -1) throw new Error(`${file} has no job ${id}`);
  const next = source.slice(start + 1).search(/\n {2}[a-z][\w-]*:\n/);
  return next === -1 ? source.slice(start) : source.slice(start, start + 1 + next);
};

describe('Red Packets Android instrumentation gate', () => {
  const script = resolve(__dirname, '../../../.github/scripts/run-red-packets-android-e2e.sh');
  const testClass = 'com.miden.wallet.RedPacketShareAndClaimTest';
  const testMethod = 'incomingClaimDeepLinkRendersSealedEnvelopeAndMessengerShareBridge';
  const status = (className: string, methodName: string, code: number) => [
    `INSTRUMENTATION_STATUS: class=${className}`,
    'INSTRUMENTATION_STATUS: current=1',
    'INSTRUMENTATION_STATUS: id=AndroidJUnitRunner',
    'INSTRUMENTATION_STATUS: numtests=1',
    'INSTRUMENTATION_STATUS: stream=',
    `INSTRUMENTATION_STATUS: test=${methodName}`,
    `INSTRUMENTATION_STATUS_CODE: ${code}`
  ];
  const started = status(testClass, testMethod, 1);
  const completed = status(testClass, testMethod, 0);
  const successSummary = ['OK (1 test)', 'INSTRUMENTATION_CODE: -1'];

  it.each([
    { name: 'zero executed tests', lines: ['OK (0 tests)'], runnerStatus: 0, expectedStatus: 1 },
    { name: 'wrong test count', lines: [...completed, 'OK (2 tests)'], runnerStatus: 0, expectedStatus: 1 },
    {
      name: 'wrong completed class',
      lines: [...started, ...status('com.miden.wallet.UnrelatedTest', testMethod, 0), ...successSummary],
      runnerStatus: 0,
      expectedStatus: 1
    },
    {
      name: 'wrong completed method',
      lines: [...started, ...status(testClass, 'unrelatedMethod', 0), ...successSummary],
      runnerStatus: 0,
      expectedStatus: 1
    },
    {
      name: 'named start without completion',
      lines: [...started, ...successSummary],
      runnerStatus: 0,
      expectedStatus: 1
    },
    {
      name: 'named test identifiers in separate status bundles',
      lines: [
        'INSTRUMENTATION_STATUS: test=incomingClaimDeepLinkRendersSealedEnvelopeAndMessengerShareBridge',
        'INSTRUMENTATION_STATUS_CODE: 1',
        `INSTRUMENTATION_STATUS: class=${testClass}`,
        'INSTRUMENTATION_STATUS_CODE: 0',
        ...successSummary
      ],
      runnerStatus: 0,
      expectedStatus: 1
    },
    {
      name: 'activity failure',
      lines: [...completed, 'FAILURES!!!', ...successSummary],
      runnerStatus: 0,
      expectedStatus: 1
    },
    { name: 'nonzero runner status', lines: [...completed, ...successSummary], runnerStatus: 7, expectedStatus: 1 },
    {
      name: 'one completed test with CRLF',
      lines: [...started, ...completed, ...successSummary],
      runnerStatus: 0,
      expectedStatus: 0
    }
  ])('qualifies the expected Android test: $name', ({ lines, runnerStatus, expectedStatus }) => {
    const cwd = mkdtempSync(resolve(tmpdir(), 'red-packets-android-'));
    try {
      writeFileSync(
        resolve(cwd, 'adb'),
        [
          '#!/bin/sh',
          'case "$1 $2 $3" in',
          "  'install -r '*) exit 0 ;;",
          "  'shell rm -f /sdcard/demo_part_*.mp4 ') exit 0 ;;",
          "  'shell am instrument')",
          '    printf "%s\\n" "$@" > adb-args',
          '    printf "%s" "$FAKE_INSTRUMENTATION_OUTPUT"',
          '    exit "$FAKE_INSTRUMENTATION_STATUS" ;;',
          '  *) exit 127 ;;',
          'esac'
        ].join('\n'),
        { mode: 0o700 }
      );
      const result = spawnSync('/bin/bash', [script], {
        cwd,
        encoding: 'utf8',
        env: {
          NODE_ENV: 'test',
          PUBLIC_URL: '',
          PATH: `${cwd}:/usr/bin:/bin`,
          RECORD_DEMO_MP4: 'false',
          FAKE_INSTRUMENTATION_OUTPUT: `${lines.join('\r\n')}\r\n`,
          FAKE_INSTRUMENTATION_STATUS: String(runnerStatus)
        },
        timeout: 5_000
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(expectedStatus);
      const selectors = readFileSync(resolve(cwd, 'adb-args'), 'utf8').split('\n');
      expect(selectors).toContain(`${testClass}#${testMethod}`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('dApp E2E workflow', () => {
  it('runs only by dispatch (Release E2E starts it), never on a push, a pull request or a timer of its own', () => {
    expect(workflow).toMatch(/\non:\n {2}workflow_dispatch:/);
    expect(workflow).not.toMatch(/pull_request|schedule:|\n {2}push:/);
  });

  it('pairs main with testnet and next with devnet, as e2e-blockchain.yml does, and never runs the local stack', () => {
    expect(workflow).toContain("github.ref == 'refs/heads/next' && 'devnet' || 'testnet'");
    expect(workflow).toMatch(/E2E_NETWORK: \$\{\{ matrix\.network \}\}/);
    expect(workflow).not.toMatch(/localhost|local-stack|run-local-node|docker/);
  });

  it('runs every leg to the end on first attempts only and cancels superseded runs', () => {
    expect(workflow).toMatch(/fail-fast: false/);
    expect(workflow).toMatch(/--retries=0/);
    expect(workflow).not.toMatch(/--retries=[1-9]/);
    expect(workflow).toMatch(
      /group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\n\s+cancel-in-progress: true/
    );
  });

  it('bounds the run step and still renders, uploads and judges after it', () => {
    expect(workflow).toMatch(/id: run\n\s+continue-on-error: true\n\s+timeout-minutes: 170/);
    expect(workflow).toMatch(/timeout-minutes: \$\{\{ github\.event_name == 'workflow_dispatch' && 250 \|\| 220 \}\}/);
    for (const step of ['Render matrix', 'Upload records', 'Judge']) {
      expect(workflow).toMatch(new RegExp(`- name: ${step}\\n\\s+if: always\\(\\)`));
    }
    // The report carries each journey's duration against its timeout (spec section 6, flake controls).
    expect(workflow).toContain(
      'node scripts/render-dapp-matrix.mjs test-results/dapp-cells test-results/results.json >> "$GITHUB_STEP_SUMMARY"'
    );
    expect(workflow).toMatch(/render-dapp-matrix\.mjs --gate test-results\/dapp-cells test-results\/results\.json/);
  });

  it('splits the journeys into the two parts of spec section 6 and selects every dApp spec file in one of them', () => {
    expect(partFiles('core')).toEqual(['session', 'signing-and-refusals', 'accounts-and-dapps', 'react-adapter']);
    expect(partFiles('writes')).toEqual(['wallet-writes-and-notes', 'custom-requests']);
    // A spec file no part names would never run, and the judge sees only the tests a run selected.
    const selected = [...partFiles('core'), ...partFiles('writes')];
    const specs = readdirSync(resolve(__dirname, '../tests/dapp'))
      .filter(name => name.endsWith('.spec.ts'))
      .map(name => name.replace(/\.spec\.ts$/, ''));
    expect(specs).toContain('session');
    expect(selected).toEqual(expect.arrayContaining(specs));
  });
});

describe('the mobile legs of the dApp E2E workflow', () => {
  const ios = jobBlock('dapp-e2e-ios');
  const android = jobBlock('dapp-e2e-android');

  it('runs the in-app browser journey on two iOS simulators and two Android emulators, one account kind per leg', () => {
    expect(ios).toContain('runs-on: macos-26-xlarge');
    expect(android).toContain('runs-on: ubuntu-latest');
    expect(ios).toContain('--config playwright.ios.dapp-e2e.config.ts');
    expect(android).toContain('--config playwright.android.dapp-e2e.config.ts');
    for (const job of [ios, android]) {
      expect(job).toMatch(/fail-fast: false/);
      expect(job).toMatch(/axis: \[offchain, guardian\]/);
      expect(job).toContain("github.ref == 'refs/heads/next' && 'devnet' || 'testnet'");
      expect(job).toMatch(/E2E_NETWORK: \$\{\{ matrix\.network \}\}/);
      expect(job).toMatch(/--grep " - \$\{\{ matrix\.axis \}\} account" --retries=0/);
    }
    // One run step per job, each on first attempts only.
    expect(workflow.match(/--retries=0/g)).toHaveLength(3);
  });

  it('requires working idb before the iOS dApp journey', () => {
    const setup = ios.slice(ios.indexOf('- name: Set up Python for idb'), ios.indexOf('- name: Pin test pair'));
    expect(setup).not.toContain('continue-on-error');
    expect(setup).toContain('brew install facebook/fb/idb-companion');
    expect(setup).toContain('command -v idb_companion');
    expect(setup).toContain('idb ui tap --help');
  });

  it('lets a dispatch pick the surfaces, and runs every surface by default', () => {
    expect(workflow).toMatch(
      /surface:\n\s+description: Which surfaces run\n\s+type: choice\n\s+options: \[all, extension, mobile\]\n\s+default: all/
    );
    const iosBuild = jobBlock('dapp-e2e-ios-build');
    expect(jobBlock('dapp-e2e')).toMatch(/if: \$\{\{ inputs\.surface != 'mobile' \}\}/);
    expect(iosBuild).toMatch(
      /if: \$\{\{ inputs\.surface != 'extension' && \(github\.ref == 'refs\/heads\/main' \|\| github\.ref == 'refs\/heads\/next' \|\| startsWith\(github\.ref, 'refs\/tags\/'\)\) \}\}/
    );
    expect(ios).toMatch(/needs: dapp-e2e-ios-build/);
    expect(ios).toMatch(
      /if: \$\{\{ always\(\) && !cancelled\(\) && \(needs\.dapp-e2e-ios-build\.result == 'success' \|\| needs\.dapp-e2e-ios-build\.result == 'skipped'\) && inputs\.surface != 'extension' \}\}/
    );
    expect(android).toMatch(/if: \$\{\{ inputs\.surface != 'extension' \}\}/);
  });

  it('bounds each mobile run step around the journey timeout and still renders, uploads and judges after it', () => {
    for (const job of [ios, android]) {
      expect(job).toMatch(/id: run\n\s+continue-on-error: true\n\s+timeout-minutes: 95/);
      for (const step of ['Render matrix', 'Upload records', 'Judge']) {
        expect(job).toMatch(new RegExp(`- name: ${step}\\n\\s+if: always\\(\\)`));
      }
      expect(job).toMatch(/render-dapp-matrix\.mjs --gate test-results\/dapp-cells test-results\/results\.json/);
    }
    // The global setup's probes and the report write fit in the step after a journey that used its whole timeout.
    expect(JOURNEY_TIMEOUT_MS.PL).toBeLessThanOrEqual((95 - 5) * 60_000);
    expect(ios).toMatch(/timeout-minutes: \$\{\{ github\.event_name == 'workflow_dispatch' && 245 \|\| 160 \}\}/);
    expect(android).toMatch(/timeout-minutes: \$\{\{ github\.event_name == 'workflow_dispatch' && 190 \|\| 145 \}\}/);
  });

  it('pins PL1 to a gated-presentation image while the dApp browser suite stays on Android 34 (C-P32)', () => {
    const browser = readFileSync(resolve(__dirname, '../../../.github/workflows/e2e-dapp-browser.yml'), 'utf8');
    const browserAndroid = jobBlock('android-dapp-browser', browser, 'e2e-dapp-browser.yml');
    const authTab = jobBlock('android-auth-tab-acceptance', browser, 'e2e-dapp-browser.yml');
    const images = (text: string): string[] => [
      ...new Set(text.match(/system-images;android-\d+(?:\.\d+)?;[a-z_]+;x86_64/g) ?? [])
    ];
    expect(images(android)).toEqual(['system-images;android-37.0;google_apis;x86_64']);
    expect(images(browserAndroid)).toEqual(['system-images;android-34;default;x86_64']);
    expect(images(authTab)).toEqual(['system-images;android-36;google_apis_playstore;x86_64']);
    // Every Android 37 image aborts surfaceflinger in a loop on these runners, so a pinned Chromium is the provider.
    expect(authTab).not.toContain('system-image-api-level');
    expect(authTab).toContain('AUTH_TAB_PROVIDER: org.chromium.chrome');
    expect(authTab).toMatch(/AUTH_TAB_CHROMIUM_SHA256: [0-9a-f]{64}\n/);
    expect(authTab).toContain('sha256sum --check');
    expect(authTab).toContain('uses: ./.github/actions/start-eligibility-fixture');
    const authTabScript = readFileSync(resolve(__dirname, '../../../.github/scripts/run-auth-tab-acceptance.sh'), 'utf8');
    // Gradle's connected task commits installs without retrying, which the Android 37 image intermittently drops.
    expect(authTabScript).not.toContain('connectedDebugAndroidTest');
    expect(authTabScript).toContain("grep -qxF 'OK (1 test)'");
    expect(authTabScript).toContain('"${provider_version%%.*}" -lt 137');
    // Android 36 keeps one system_server for the whole run, so installs wait only for the package manager.
    for (const probe of [
      'wait_for_stable_system',
      'pidof system_server',
      'restart-reason.txt',
      'system-server-pids.txt'
    ]) {
      expect(authTabScript).not.toContain(probe);
    }
    expect(authTabScript).toContain('for attempt in 1 2 3');
    expect(authTabScript).toContain('for _ in $(seq 1 30); do timeout 15s adb shell pm path android');
    expect(authTabScript).toContain('logcat-crash.txt');
    expect(authTabScript).toContain('verifier_verify_adb_installs');
    expect(authTab).toContain(
      "if: github.event_name != 'workflow_dispatch' || inputs.suite == 'all' || inputs.suite == 'auth-tab'"
    );
    expect(authTab).toMatch(/timeout-minutes: \$\{\{ github\.event_name == 'workflow_dispatch' && 90 \|\| 60 \}\}/);
    expect(android).toContain('E2E_ANDROID_BASE_AVD: Pixel_API_37');
    expect(android).toContain('--name "$E2E_ANDROID_BASE_AVD"');
    expect(android).toContain('grep -qx "$E2E_ANDROID_BASE_AVD"');
    // Older SDK tools write android-0 for dotted API levels, even when the image download succeeds.
    expect(android).toContain("cmdline-tools-version: '15859902'");
    expect(android).toContain('packages: platform-tools');
    expect(android).toContain('ls -l /dev/kvm');
    for (const command of ['"$ANDROID_HOME/emulator/emulator" -accel-check', 'nproc', 'free -m', 'vmstat 1 3']) {
      expect(android).toContain(`${command} || echo "`);
    }
    for (const name of ['Install SDK packages', 'Collect emulator logs']) {
      const step = android.match(new RegExp(`      - name: ${name}\\n(?:(?!      - ).*\\n)*`))?.[0];
      expect(step).toBeDefined();
      expect(step).not.toContain('continue-on-error:');
    }
    const emulator = readFileSync(resolve(__dirname, '../android/helpers/emulator-control.ts'), 'utf8');
    expect(emulator).toContain("const BASE_AVD = process.env.E2E_ANDROID_BASE_AVD ?? 'Pixel_API_34';");
  });

  it('stops the Auth Tab Gradle daemon before the emulator boots and readies Firefox before Playwright', () => {
    const browser = readFileSync(resolve(__dirname, '../../../.github/workflows/e2e-dapp-browser.yml'), 'utf8');
    const authTab = jobBlock('android-auth-tab-acceptance', browser, 'e2e-dapp-browser.yml');
    const acceptance = readFileSync(resolve(__dirname, '../../../.github/scripts/run-auth-tab-acceptance.sh'), 'utf8');
    const build = authTab.indexOf('./gradlew :app:assembleDebugAndroidTest && ./gradlew --stop');
    const runner = authTab.indexOf('name: Run Auth Tab acceptance on Google Play emulator');
    const certificate = acceptance.indexOf('run_instrumentation_test com.miden.wallet.AuthTabCertificateSetupTest');
    const firefoxSetup = acceptance.indexOf('run_instrumentation_test com.miden.wallet.FirefoxCustomTabSetupTest');
    const firefoxProbe = acceptance.indexOf('expectedProvider org.mozilla.firefox');
    const playwright = acceptance.indexOf('yarn playwright test --config playwright.android.auth-tab.config.ts');

    expect(authTab).toContain('bash .github/scripts/run-auth-tab-acceptance.sh');
    expect(build).toBeGreaterThan(-1);
    expect(build).toBeLessThan(runner);
    expect(acceptance).not.toContain('gradlew');
    // Firefox trusts the fixture CA only once its setting is on, so the setting follows the CA install.
    expect(certificate).toBeGreaterThan(-1);
    expect(firefoxSetup).toBeGreaterThan(certificate);
    expect(firefoxProbe).toBeGreaterThan(firefoxSetup);
    expect(playwright).toBeGreaterThan(firefoxProbe);
    expect(acceptance).toContain(
      "grep -F 'firefoxThirdPartyCaEnabled=true firefoxOpenLinksInApps=always' \"$results_dir/firefox-setup.log\""
    );
    const firefoxTest = readFileSync(
      resolve(__dirname, '../../../android/app/src/androidTest/java/com/miden/wallet/FirefoxCustomTabSetupTest.java'),
      'utf8'
    );
    expect(firefoxTest).toContain('Uri.parse("fenix://settings")');
    expect(firefoxTest).toContain('By.res(FIREFOX, "wordmark")');
    expect(firefoxTest).toContain('"Use third party CA certificates"');
  });

  it('runs the full Auth Tab acceptance inside the bounded shared Google Play emulator runner', () => {
    const browser = readFileSync(resolve(__dirname, '../../../.github/workflows/e2e-dapp-browser.yml'), 'utf8');
    const authTab = jobBlock('android-auth-tab-acceptance', browser, 'e2e-dapp-browser.yml');
    const runner = authTab
      .split('- name: Run Auth Tab acceptance on Google Play emulator')[1]
      ?.split('\n      - name:')[0] ?? '';
    const acceptance = readFileSync(resolve(__dirname, '../../../.github/scripts/run-auth-tab-acceptance.sh'), 'utf8');
    const prepare = [
      authTab.indexOf('name: Download pinned Firefox provider'),
      authTab.indexOf('name: Build debug APK'),
      authTab.indexOf('name: Generate run-scoped fixture CA and TLS certificate')
    ];
    const runnerPosition = authTab.indexOf('name: Run Auth Tab acceptance on Google Play emulator');

    expect(prepare.every(position => position >= 0 && position < runnerPosition)).toBe(true);
    expect(runner).toContain('timeout-minutes: 80');
    expect(runner).toContain('uses: reactivecircus/android-emulator-runner@');
    expect(runner).toContain('target: google_apis_playstore');
    expect(runner).toContain('emulator-boot-timeout: 600');
    expect(runner).toContain('bash .github/scripts/run-auth-tab-acceptance.sh');
    const pinBinding = acceptance.indexOf('device_pin=1234');
    const pinSet = acceptance.indexOf('adb shell locksettings set-pin "$device_pin"');
    const certificateSetup = acceptance.indexOf('AuthTabCertificateSetupTest');
    const pinArgument = acceptance.indexOf('caSubject "$AUTH_TAB_CA_SUBJECT" devicePin "$device_pin"');
    const firefoxPinArgument = acceptance.indexOf(
      'FirefoxCustomTabSetupTest firefox-setup.log devicePin "$device_pin"'
    );
    expect(pinBinding).toBeGreaterThan(-1);
    expect(pinSet).toBeGreaterThan(pinBinding);
    // A sleeping screen would return on the PIN keyguard and hide every app the run opens.
    expect(acceptance.indexOf('adb shell svc power stayon true')).toBeGreaterThan(-1);
    expect(acceptance.indexOf('adb shell svc power stayon true')).toBeLessThan(pinSet);
    expect(acceptance.split('devicePin "$device_pin"')).toHaveLength(3);
    expect(pinArgument).toBeGreaterThan(certificateSetup);
    expect(firefoxPinArgument).toBeGreaterThan(pinArgument);
    expect(firefoxPinArgument).toBeLessThan(acceptance.indexOf('expectedProvider "$AUTH_TAB_PROVIDER"'));
    const certificateTest = readFileSync(
      resolve(__dirname, '../../../android/app/src/androidTest/java/com/miden/wallet/AuthTabCertificateSetupTest.java'),
      'utf8'
    );
    expect(certificateTest).toContain('By.res("com.android.settings", "password_entry")');
    expect(certificateTest).toContain('setText(devicePin)');
    expect(certificateTest).toContain('By.res("com.android.settings", "next_button")');
    expect(acceptance).toContain('yarn playwright test --config playwright.android.auth-tab.config.ts');
    expect(authTab).not.toContain('adb wait-for-device');
    // The script installs the wallet APK; the spec only resets and launches it.
    const spec = readFileSync(resolve(__dirname, '../android/tests/auth-tab.android.spec.ts'), 'utf8');
    expect(acceptance).toContain('install_apk android/app/build/outputs/apk/debug/app-debug.apk');
    expect(spec.indexOf('emulator.install')).toBe(-1);
    expect(spec.indexOf('APK_PATH')).toBe(-1);
    const reset = ['emulator.terminate', 'emulator.wipeAppState', 'emulator.grantNotifications', 'emulator.launch'].map(
      call => spec.indexOf(call)
    );
    expect(reset[0]).toBeGreaterThan(-1);
    expect(reset).toEqual([...reset].sort((x, y) => x - y));
  });

  it('keeps Auth Tab evidence collection bounded when emulator boot or acceptance fails', () => {
    const browser = readFileSync(resolve(__dirname, '../../../.github/workflows/e2e-dapp-browser.yml'), 'utf8');
    const authTab = jobBlock('android-auth-tab-acceptance', browser, 'e2e-dapp-browser.yml');
    const acceptance = readFileSync(resolve(__dirname, '../../../.github/scripts/run-auth-tab-acceptance.sh'), 'utf8');
    const evidence = authTab.match(/- name: Write acceptance evidence\n(?:(?!      - name: ).*\n)*/)?.[0];
    expect(evidence).toMatch(/if: always\(\)\n\s+timeout-minutes: 2/);
    expect(evidence).not.toContain('adb logcat');
    expect(acceptance).toContain('trap write_acceptance_evidence EXIT');
    expect(acceptance).toContain('timeout 15s adb logcat');
  });

  const inactivity = 'swipe-reply-started-no-injected: socket-inactivity';
  const firstSwipeEligible = `${inactivity}: first-swipe-eligible`;
  const nativeMilestones = [
    'native-enter-only',
    'native-swipe-succeeded',
    'native-reply-built',
    'native-write-returned'
  ];

  it.each<{ scenario: string; status: number; marker?: string; verdict?: string }>([
    { scenario: 'success', marker: 'result-checks\n', status: 0, verdict: 'PASS' },
    { scenario: 'success ignores the internal marker', marker: `${firstSwipeEligible}\n`, status: 0, verdict: 'PASS' },
    { scenario: 'gesture case', marker: 'capsule-commit\n', status: 23, verdict: 'FAIL (capsule-commit)' },
    { scenario: 'gesture case with extra data', marker: 'capsule-commit\nunexpected-marker-data\n', status: 37 },
    { scenario: 'device phase', marker: 'device-webview-select\n', status: 41, verdict: 'FAIL (device-webview-select)' },
    { scenario: 'device phase with extra data', marker: 'device-webview-select\nunexpected-marker-data\n', status: 43 },
    { scenario: 'handoff', marker: 'swipe-handoff\n', status: 47, verdict: 'FAIL (swipe-handoff)' },
    { scenario: 'handoff with extra data', marker: 'swipe-handoff\nunexpected-marker-data\n', status: 53 },
    { scenario: 'no started reply', marker: 'swipe-reply-no-started\n', status: 61, verdict: 'FAIL (swipe-reply-no-started)' },
    { scenario: 'no started reply with extra data', marker: 'swipe-reply-no-started\nunexpected-marker-data\n', status: 67 },
    {
      scenario: 'coarse started-without-injected fallback',
      marker: 'swipe-reply-started-no-injected\n',
      status: 71,
      verdict: 'FAIL (swipe-reply-started-no-injected)'
    },
    { scenario: 'coarse marker with trailing space', marker: 'swipe-reply-started-no-injected \n', status: 73 },
    {
      scenario: 'framing-protocol',
      marker: 'swipe-reply-started-no-injected: framing-protocol\n',
      status: 77,
      verdict: 'FAIL (swipe-reply-started-no-injected: framing-protocol)'
    },
    {
      scenario: 'socket-error-or-close',
      marker: 'swipe-reply-started-no-injected: socket-error-or-close\n',
      status: 79,
      verdict: 'FAIL (swipe-reply-started-no-injected: socket-error-or-close)'
    },
    {
      scenario: 'socket-inactivity',
      marker: 'swipe-reply-started-no-injected: socket-inactivity\n',
      status: 81,
      verdict: 'FAIL (swipe-reply-started-no-injected: socket-inactivity)'
    },
    { scenario: 'unlisted kind', marker: 'swipe-reply-started-no-injected: synthetic private detail\n', status: 83 },
    { scenario: 'kind on the wrong phase', marker: 'swipe-reply-no-started: socket-inactivity\n', status: 85 },
    { scenario: 'kind with no LF', marker: 'swipe-reply-started-no-injected: socket-inactivity', status: 87 },
    { scenario: 'kind with CRLF', marker: 'swipe-reply-started-no-injected: socket-inactivity\r\n', status: 89 },
    { scenario: 'kind with extra LF', marker: 'swipe-reply-started-no-injected: socket-inactivity\n\n', status: 91 },
    { scenario: 'kind with trailing space', marker: 'swipe-reply-started-no-injected: socket-inactivity \n', status: 93 },
    {
      scenario: 'exact kind followed by an extra line',
      marker: 'swipe-reply-started-no-injected: socket-inactivity\nunexpected-marker-data\n',
      status: 95
    },
    {
      scenario: 'eligible first swipe without native detail prints only the coarse label',
      marker: `${firstSwipeEligible}\n`,
      status: 97,
      verdict: `FAIL (${inactivity})`
    },
    { scenario: 'eligible marker without LF', marker: firstSwipeEligible, status: 98 },
    { scenario: 'eligible marker with junk', marker: `${firstSwipeEligible}\nsynthetic junk\n`, status: 99 },
    ...nativeMilestones.flatMap((milestone, index) => {
      const label = `${inactivity}: ${milestone}`;
      return [
        { scenario: milestone, marker: `${label}\n`, status: 100 + index, verdict: `FAIL (${label})` },
        { scenario: `${milestone} with junk`, marker: `${label}\nsynthetic junk\n`, status: 110 + index }
      ];
    }),
    { scenario: 'missing marker', status: 59 }
  ])('prints only the private API36 gesture verdict: $scenario', ({ marker, status, verdict = 'FAIL (unknown)' }) => {
    const browser = readFileSync(resolve(__dirname, '../../../.github/workflows/e2e-dapp-browser.yml'), 'utf8');
    const steps: { name: string; with?: { script?: unknown } }[] =
      YAML.parse(browser).jobs['android-presentation-gesture'].steps;
    const script = steps.find(step => step.name === 'Run live API36 managed presentation gestures')?.with?.script;
    if (typeof script !== 'string') throw new Error('Missing API36 presentation gesture wrapper');

    // Run the actual folded workflow input, but resolve its relative child path only inside a temp directory.
    const cwd = mkdtempSync(resolve(tmpdir(), 'api36-private-output-'));
    try {
      mkdirSync(resolve(cwd, '.github/scripts'), { recursive: true });
      writeFileSync(
        resolve(cwd, '.github/scripts/run-dapp-presentation-gesture-api36.sh'),
        [
          'printf "%s\\n" "fake child stdout"',
          'printf "%s\\n" "fake child stderr" >&2',
          'if [ -n "$FAKE_MARKER" ]; then',
          '  printf "%s" "$FAKE_MARKER" > "${PRESENTATION_GESTURE_STAGE_FILE:?}" || exit 125',
          'else',
          '  rm -f -- "${PRESENTATION_GESTURE_STAGE_FILE:?}" || exit 125',
          'fi',
          'exit "$FAKE_STATUS"'
        ].join('\n')
      );
      const result = spawnSync('/bin/sh', ['-c', script], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: '/usr/bin:/bin',
          NODE_ENV: 'test',
          PUBLIC_URL: '',
          RUNNER_TEMP: cwd,
          PRESENTATION_GESTURE_PRIVATE_OUTPUT: 'true',
          FAKE_MARKER: marker ?? '',
          FAKE_STATUS: String(status)
        },
        timeout: 5_000
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(status);
      expect(result.stderr).toBe('');
      expect(readdirSync(cwd)).toEqual(['.github']);
      expect(result.stdout).toBe(`Android API36 presentation gestures: ${verdict}\n`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('assigns every in-app browser spec to the mobile leg of its platform', () => {
    const inapp = (dir: string): string[] =>
      readdirSync(resolve(__dirname, dir)).filter(name => /^dapp-inapp\..+\.spec\.ts$/.test(name));
    expect(inapp('../ios/tests')).toEqual(['dapp-inapp.ios.spec.ts']);
    expect(inapp('../android/tests')).toEqual(['dapp-inapp.android.spec.ts']);
    const configs = ['playwright.ios.dapp-e2e.config.ts', 'playwright.android.dapp-e2e.config.ts'];
    expect(
      configs.filter(
        config =>
          !readFileSync(resolve(__dirname, '../../..', config), 'utf8').includes("testMatch: '**/dapp-inapp.*.spec.ts'")
      )
    ).toEqual([]);
  });

  it('never reuses an app build across a run that injected a linked PR', () => {
    const iosAppAction = readFileSync(resolve(__dirname, '../../../.github/actions/ios-e2e-app/action.yml'), 'utf8');
    const notInjectedPattern =
      /patched: \$\{\{ steps\.inject-web-sdk\.outputs\.patched == 'true' \|\| steps\.inject-guardian\.outputs\.patched == 'true' \}\}/;
    const iosBuild = jobBlock('dapp-e2e-ios-build');
    expect(iosBuild).toContain('uses: ./.github/actions/ios-e2e-app');
    expect(iosBuild).toMatch(notInjectedPattern);
    expect(ios).toContain('uses: ./.github/actions/ios-e2e-app');
    expect(ios).toMatch(notInjectedPattern);
    expect(iosAppAction).toContain("id: app-key\n      if: inputs.patched != 'true'");
    expect(iosAppAction).toContain(
      "- name: Restore the app build\n      id: app-cache\n      if: steps.app-key.outputs.key != ''"
    );

    const notInjected =
      "if: steps.inject-web-sdk.outputs.patched != 'true' && steps.inject-guardian.outputs.patched != 'true'";
    expect(android).toContain(`id: apk-key\n        ${notInjected}`);
    expect(android).toContain(
      "- name: Restore the APK build\n        id: apk-cache\n        if: steps.apk-key.outputs.key != ''"
    );
  });

  it('rebuilds the iOS app for a new Xcode, and stops Gradle only after a build started it', () => {
    const iosAppAction = readFileSync(resolve(__dirname, '../../../.github/actions/ios-e2e-app/action.yml'), 'utf8');
    expect(iosAppAction).toMatch(/xcode=\$\(xcodebuild -version \| git hash-object --stdin\)/);
    expect(iosAppAction).toMatch(/-\$\{tree:0:16\}-\$\{xcode:0:12\}" >> "\$GITHUB_OUTPUT"/);
    expect(iosAppAction).toContain('yarn test:e2e:mobile:build');
    expect(android).toContain(
      "- name: Stop the Gradle daemon\n        if: steps.apk-cache.outputs.cache-hit != 'true'"
    );
  });

  // Without the fixture the wallet's access gate blocks onboarding, so no cell runs.
  it.each([
    ['dapp-e2e', 'yarn test:e2e:blockchain:build'],
    ['dapp-e2e-ios-build', 'uses: ./.github/actions/ios-e2e-app'],
    ['dapp-e2e-ios', 'uses: ./.github/actions/ios-e2e-app'],
    ['dapp-e2e-android', 'yarn test:e2e:android:build']
  ])('starts the eligibility fixture before %s builds the wallet', (job, build) => {
    const block = jobBlock(job);
    const fixture = block.indexOf('uses: ./.github/actions/start-eligibility-fixture');
    expect(fixture).not.toBe(-1);
    expect(block.indexOf(build)).toBeGreaterThan(fixture);
  });

  // The failure-only log step runs before the records are uploaded and judged, so a wedged adb must not hold it.
  it.each<[string, number]>([
    ['e2e-dapp.yml', 8],
    ['e2e-android.yml', 5],
    ['e2e-dapp-browser.yml', 3]
  ])(
    'bounds every adb call and the emulator log step in %s',
    (file, calls) => {
      const text = readFileSync(resolve(__dirname, `../../../.github/workflows/${file}`), 'utf8');
      const step = text.match(/ {6}- name: Collect emulator logs.*\n(?:(?! {6}- ).*\n)*/)?.[0];
      expect(step).toBeDefined();
      expect(step).toMatch(/\n {8}timeout-minutes: \d+\n/);
      const adb = (step ?? '').split('\n').filter(line => /(^|\s)adb\s/.test(line));
      expect(adb).toHaveLength(calls);
      expect(adb.filter(line => !/timeout 15s adb\s/.test(line))).toEqual([]);
    }
  );
});
