/**
 * @jest-environment node
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import YAML from 'yaml';

import { MOBILE_BUILD_ENV_KEYS, hashMobileBuildEnv } from '../../../scripts/ci/ios-e2e-app-env-hash.mjs';
import {
  RED_PACKETS_IOS_CONFIG_FILES,
  isPureIosVersionBumpPatch,
  shouldRunForceUpdateIos,
  shouldRunRedPacketsIos
} from '../../../scripts/ci/select-ios-pr-e2e.mjs';

const ROOT = resolve(__dirname, '../../..');

function readRepoFile(rel: string): string {
  return readFileSync(resolve(ROOT, rel), 'utf8');
}

function parseWorkflow(name: string): {
  on?: { pull_request?: { paths?: string[] } };
  jobs?: Record<
    string,
    {
      needs?: string | string[];
      if?: string;
      'runs-on'?: string;
      steps?: Array<{
        id?: string;
        name?: string;
        uses?: string;
        with?: Record<string, string>;
        if?: string;
        run?: string;
      }>;
    }
  >;
} {
  return YAML.parse(readRepoFile(`.github/workflows/${name}`)) as ReturnType<typeof parseWorkflow>;
}

describe('PR iOS E2E file selection', () => {
  it('skips force-update-ios on shared JS/extension changes and runs on iOS/update/fixture paths', () => {
    expect(
      shouldRunForceUpdateIos([
        'src/app/App.tsx',
        'playwright/fixtures/extension.ts',
        'playwright/tests/force-update.spec.ts',
        'src/lib/remote-config/fetch.ts'
      ])
    ).toBe(false);

    expect(shouldRunForceUpdateIos(['ios/App/App/UpdateAvailabilityPlugin.swift'])).toBe(true);
    expect(shouldRunForceUpdateIos(['playwright.ios.config.ts'])).toBe(true);
    expect(shouldRunForceUpdateIos(['playwright.ios.force-update.config.ts'])).toBe(true);
    expect(shouldRunForceUpdateIos(['playwright/e2e/ios/fixtures/two-simulators.ts'])).toBe(true);
    expect(shouldRunForceUpdateIos(['playwright/e2e/ios/tests/force-update.ios.spec.ts'])).toBe(true);
    expect(shouldRunForceUpdateIos(['playwright/e2e/helpers/force-update-config.ts'])).toBe(true);
    expect(shouldRunForceUpdateIos(['src/app/ForceUpdateGate.tsx'])).toBe(true);
    expect(shouldRunForceUpdateIos(['src/components/UpdateNotificationCard.tsx'])).toBe(true);
    expect(shouldRunForceUpdateIos(['src/lib/update/policy.ts'])).toBe(true);
    expect(shouldRunForceUpdateIos(['.github/workflows/pr-e2e-force-update.yml'])).toBe(true);
    expect(shouldRunForceUpdateIos(['.github/actions/select-ios-pr-e2e/action.yml'])).toBe(true);
    expect(shouldRunForceUpdateIos(['scripts/ci/select-ios-pr-e2e.mjs'])).toBe(true);
  });

  it('recognizes pure iOS version bump patches on real Info.plist and project.pbxproj paths only', () => {
    const purePbxprojPatch = [
      '@@ -100,7 +100,7 @@',
      ' \t\t\tbuildSettings = {',
      '-\t\t\t\tCURRENT_PROJECT_VERSION = 10;',
      '+\t\t\t\tCURRENT_PROJECT_VERSION = 11;',
      '-\t\t\t\tMARKETING_VERSION = 1.19.4;',
      '+\t\t\t\tMARKETING_VERSION = 1.19.5;'
    ].join('\n');
    expect(isPureIosVersionBumpPatch('ios/App/App.xcodeproj/project.pbxproj', purePbxprojPatch)).toBe(true);

    const mixedPbxprojPatch = [
      '@@ -100,7 +100,7 @@',
      '-\t\t\t\tMARKETING_VERSION = 1.19.4;',
      '+\t\t\t\tMARKETING_VERSION = 1.19.5;',
      '+ \t\t\t\tCODE_SIGN_ENTITLEMENTS = App/App.entitlements;'
    ].join('\n');
    expect(isPureIosVersionBumpPatch('ios/App/App.xcodeproj/project.pbxproj', mixedPbxprojPatch)).toBe(false);

    const purePlistPatch = [
      '@@ -10,7 +10,7 @@',
      ' \t<key>CFBundleShortVersionString</key>',
      '-\t<string>1.19.4</string>',
      '+\t<string>1.19.5</string>',
      ' \t<key>CFBundleVersion</key>',
      '-\t<string>10</string>',
      '+\t<string>11</string>'
    ].join('\n');
    expect(isPureIosVersionBumpPatch('ios/App/App/Info.plist', purePlistPatch)).toBe(true);

    const urlSchemePlistPatch = [
      '@@ -20,4 +20,4 @@',
      ' \t<key>CFBundleURLName</key>',
      '-\t<string>old</string>',
      '+\t<string>new</string>'
    ].join('\n');
    expect(isPureIosVersionBumpPatch('ios/App/App/Info.plist', urlSchemePlistPatch)).toBe(false);

    expect(isPureIosVersionBumpPatch('ios/App/App/Info.plist', undefined)).toBe(false);
    expect(isPureIosVersionBumpPatch('ios/App/App/App.entitlements', purePlistPatch)).toBe(false);
  });

  it('skips red-packets ios-e2e on shared files and pure version bumps, but runs on extension/config changes', () => {
    expect(
      shouldRunRedPacketsIos([
        { filename: 'src/screens/red-packets/index.tsx' },
        { filename: 'playwright/fixtures/extension.ts' },
        { filename: 'android/app/src/main/AndroidManifest.xml' },
        {
          filename: 'ios/App/App/Info.plist',
          patch: ' \t<key>CFBundleVersion</key>\n-\t<string>10</string>\n+\t<string>11</string>'
        },
        {
          filename: 'ios/App/App.xcodeproj/project.pbxproj',
          patch: '-\t\t\t\tMARKETING_VERSION = 1.19.4;\n+\t\t\t\tMARKETING_VERSION = 1.19.5;'
        }
      ])
    ).toBe(false);

    expect(shouldRunRedPacketsIos([{ filename: 'ios/App/BreadMessagesExtension/MessagesViewController.swift' }])).toBe(
      true
    );
    expect(shouldRunRedPacketsIos([{ filename: 'ios/App/App/RedPacketBridgePlugin.swift' }])).toBe(true);
    expect(shouldRunRedPacketsIos([{ filename: 'ios/App/App/Info.plist', patch: undefined }])).toBe(true);
    expect(shouldRunRedPacketsIos([{ filename: 'ios/App/App.xcodeproj/project.pbxproj', patch: undefined }])).toBe(
      true
    );
    expect(
      shouldRunRedPacketsIos([
        {
          filename: 'ios/App/App.xcodeproj/project.pbxproj',
          patch: '+ \t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.miden.changed;'
        }
      ])
    ).toBe(true);
    expect(
      shouldRunRedPacketsIos([
        { filename: 'ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme', patch: undefined }
      ])
    ).toBe(true);
    expect(shouldRunRedPacketsIos([{ filename: 'ios/App/App/App.entitlements', patch: '@@ -1 +1 @@\n+foo' }])).toBe(
      true
    );
    expect(shouldRunRedPacketsIos([{ filename: '.github/workflows/e2e-red-packets.yml' }])).toBe(true);
    expect(shouldRunRedPacketsIos([{ filename: '.github/actions/select-ios-pr-e2e/action.yml' }])).toBe(true);
    expect(shouldRunRedPacketsIos([{ filename: 'scripts/ci/select-ios-pr-e2e.mjs' }])).toBe(true);
  });

  it('matches CLI output for both selector modes', () => {
    const script = resolve(ROOT, 'scripts/ci/select-ios-pr-e2e.mjs');
    const skipOut = execFileSync(process.execPath, [script, 'force-update'], {
      input: JSON.stringify([{ filename: 'src/app/App.tsx' }]),
      encoding: 'utf8'
    }).trim();
    const runOut = execFileSync(process.execPath, [script, 'red-packets'], {
      input: JSON.stringify([{ filename: 'ios/App/SharedRedPacket/Codec.swift' }]),
      encoding: 'utf8'
    }).trim();
    expect(skipOut).toBe('false');
    expect(runOut).toBe('true');
  });

  it('selects iOS E2E when files are renamed out of monitored paths without reusing new-file patches', () => {
    expect(
      shouldRunForceUpdateIos([{ filename: 'docs/moved.ts', previous_filename: 'src/lib/update/policy.ts' }])
    ).toBe(true);
    expect(
      shouldRunRedPacketsIos([
        { filename: 'docs/moved.swift', previous_filename: 'ios/App/BreadMessagesExtension/Foo.swift' }
      ])
    ).toBe(true);
    expect(
      shouldRunRedPacketsIos([
        {
          filename: 'docs/moved.plist',
          previous_filename: 'ios/App/App/Info.plist',
          patch: ' \t<key>CFBundleVersion</key>\n-\t<string>10</string>\n+\t<string>11</string>'
        }
      ])
    ).toBe(true);
    expect(shouldRunForceUpdateIos([{ filename: 'docs/a.md', previous_filename: 'src/app/App.tsx' }])).toBe(false);
    expect(
      shouldRunRedPacketsIos([
        {
          filename: 'ios/App/App/Info.plist',
          previous_filename: 'ios/App/App/Info.plist',
          patch: ' \t<key>CFBundleVersion</key>\n-\t<string>10</string>\n+\t<string>11</string>'
        }
      ])
    ).toBe(false);
  });
});

describe('Shared iOS simulator app build env hash', () => {
  it('is deterministic, matches E2E_NETWORK precedence, covers build-time keys, and ignores unrelated vars', () => {
    const base = { E2E_NETWORK: 'testnet', UNRELATED_A: '1' };
    const same = { E2E_NETWORK: 'testnet', UNRELATED_A: '2', RUNNER_TEMP: '/tmp/other' };
    expect(hashMobileBuildEnv(base)).toMatch(/^[0-9a-f]{12}$/);
    expect(hashMobileBuildEnv(base)).toBe(hashMobileBuildEnv(same));
    expect(hashMobileBuildEnv({ E2E_NETWORK: 'devnet', MIDEN_NETWORK: 'testnet' })).toBe(
      hashMobileBuildEnv({ E2E_NETWORK: 'devnet' })
    );

    for (const key of ['E2E_NETWORK', 'E2E_EVM_RPC_URL', 'MIDEN_REMOTE_CONFIG_URL', 'MIDEN_UPDATE_NOTIFICATIONS']) {
      expect(hashMobileBuildEnv({ ...base, [key]: 'https://override.example' })).not.toBe(hashMobileBuildEnv(base));
    }
    expect(MOBILE_BUILD_ENV_KEYS).toContain('FEATURE_ELIGIBILITY_URL');
    expect(MOBILE_BUILD_ENV_KEYS).toContain('E2E_EVM_RPC_URL');

    const cliOut = execFileSync(process.execPath, [resolve(ROOT, 'scripts/ci/ios-e2e-app-env-hash.mjs')], {
      env: { ...process.env, ...base },
      encoding: 'utf8'
    }).trim();
    expect(cliOut).toBe(hashMobileBuildEnv({ ...process.env, ...base }));
  });
});

describe('E2E cost optimization workflow structure', () => {
  it('gates PR iOS simulator jobs and self-triggers on selector script changes', () => {
    const forceUpdate = parseWorkflow('pr-e2e-force-update.yml');
    expect(forceUpdate.on?.pull_request?.paths).toContain('scripts/ci/select-ios-pr-e2e.mjs');
    expect(forceUpdate.jobs?.['select-surfaces']?.['runs-on']).toBe('ubuntu-slim');
    expect(forceUpdate.jobs?.['force-update-ios']?.needs).toBe('select-surfaces');
    expect(forceUpdate.jobs?.['force-update-ios']?.if).toMatch(
      /^\$\{\{ needs\.select-surfaces\.outputs\.run_ios == 'true' \}\}$/
    );
    expect(forceUpdate.jobs?.['force-update-chrome']?.needs).toBeUndefined();
    expect(forceUpdate.jobs?.['force-update-android']?.needs).toBeUndefined();

    const redPackets = parseWorkflow('e2e-red-packets.yml');
    expect(redPackets.on?.pull_request?.paths).toContain('scripts/ci/select-ios-pr-e2e.mjs');
    expect(redPackets.jobs?.['select-surfaces']?.['runs-on']).toBe('ubuntu-slim');
    expect(redPackets.jobs?.['ios-e2e']?.needs).toBe('select-surfaces');
    expect(redPackets.jobs?.['ios-e2e']?.if).toMatch(
      /^\$\{\{ needs\.select-surfaces\.outputs\.run_ios == 'true' \}\}$/
    );
    expect(redPackets.jobs?.['stitch-demo-mp4']?.if).toMatch(
      /^\$\{\{ success\(\) && needs\.ios-e2e\.result == 'success' && \(github\.event_name == 'pull_request' \|\| inputs\.record_demo_mp4 == true\) \}\}$/
    );

    for (const [wfFile, wf, mode] of [
      ['pr-e2e-force-update.yml', forceUpdate, 'force-update'],
      ['e2e-red-packets.yml', redPackets, 'red-packets']
    ] as const) {
      expect(wf.on?.pull_request?.paths).toContain('.github/actions/select-ios-pr-e2e/**');
      const steps = wf.jobs?.['select-surfaces']?.steps ?? [];
      const checkoutStep = steps.find(step => step.uses?.startsWith('actions/checkout@'));
      expect(checkoutStep?.if).toBeUndefined();
      expect(checkoutStep?.with?.['sparse-checkout']).toContain('.github/actions/select-ios-pr-e2e');
      expect(checkoutStep?.with?.['sparse-checkout']).toContain('scripts/ci/select-ios-pr-e2e.mjs');
      const selectStep = steps.find(step => step.uses === './.github/actions/select-ios-pr-e2e');
      expect(selectStep?.id).toBe('select');
      expect(selectStep?.with?.mode).toBe(mode);
      expect(readRepoFile(`.github/workflows/${wfFile}`)).not.toContain('configFiles');
    }

    const selectActionRaw = readRepoFile('.github/actions/select-ios-pr-e2e/action.yml');
    const selectAction = YAML.parse(selectActionRaw) as {
      inputs?: Record<string, unknown>;
      outputs?: Record<string, { value?: string }>;
      runs?: { steps?: Array<{ id?: string; uses?: string; with?: Record<string, string> }> };
    };
    expect(selectAction.inputs?.mode).toBeDefined();
    expect(selectAction.outputs?.run_ios?.value).toMatch(/^\$\{\{ steps\.select\.outputs\.run_ios \}\}$/);
    expect(
      selectAction.runs?.steps?.some(step => step.id === 'select' && step.uses?.startsWith('actions/github-script@'))
    ).toBe(true);
    expect(selectActionRaw).not.toContain('new Set([');
    expect(selectActionRaw).not.toContain('Info.plist');
    expect(selectActionRaw).toContain('RED_PACKETS_IOS_CONFIG_FILES');
    expect(selectActionRaw).toContain('previous_filename');
    expect(RED_PACKETS_IOS_CONFIG_FILES.has('ios/App/App/Info.plist')).toBe(true);
  });

  it('defines a single shared ./.github/actions/ios-e2e-app composite action for unpatched cache builds', () => {
    const action = YAML.parse(readRepoFile('.github/actions/ios-e2e-app/action.yml')) as {
      runs?: {
        using?: string;
        steps?: Array<{ id?: string; name?: string; uses?: string; if?: string; run?: string }>;
      };
    };
    const steps = action.runs?.steps ?? [];
    const keyStep = steps.find(step => step.id === 'app-key');
    const restoreStep = steps.find(step => step.id === 'app-cache');
    const buildStep = steps.find(step => step.name === 'Build iOS app');
    const saveStep = steps.find(step => step.name === 'Save the app build');
    expect(action.runs?.using).toBe('composite');
    expect(keyStep?.if).toBe("inputs.patched != 'true'");
    expect(keyStep?.run).toContain('scripts/ci/ios-e2e-app-env-hash.mjs');
    expect(keyStep?.run).toContain('ios-e2e-app-v3-');
    expect(restoreStep?.uses).toMatch(/^actions\/cache\/restore@/);
    expect(buildStep?.if).toBe("steps.app-cache.outputs.cache-hit != 'true'");
    expect(saveStep?.uses).toMatch(/^actions\/cache\/save@/);
  });

  it.each([
    ['e2e-dapp.yml', ['dapp-e2e-ios-build', 'dapp-e2e-ios']],
    ['e2e-blockchain.yml', ['mobile-devnet', 'mobile-testnet', 'mobile-guardian-devnet', 'mobile-guardian-testnet']],
    ['e2e-usdcx-live.yml', ['mobile-usdcx-live']],
    ['e2e-dapp-browser.yml', ['ios-dapp-browser']],
    ['e2e-bridge-in.yml', ['mobile-bridge-in-testnet']],
    ['pr-e2e-force-update.yml', ['force-update-ios']]
  ])('invokes ./.github/actions/ios-e2e-app with the patched guard in %s', (file, jobIds) => {
    const parsed = parseWorkflow(file);
    for (const id of jobIds) {
      const steps = parsed.jobs?.[id]?.steps ?? [];
      const appStep = steps.find(step => step.uses === './.github/actions/ios-e2e-app');
      expect(appStep).toBeDefined();
      expect(appStep?.with?.patched).toMatch(
        /^\$\{\{ steps\.inject-web-sdk\.outputs\.patched == 'true' \|\| steps\.inject-guardian\.outputs\.patched == 'true' \}\}$/
      );
    }
  });

  it('uses ubuntu-latest on shorter public-testnet Chrome suites while keeping chrome-usdcx-l2 on 8x', () => {
    const cases: Array<[string, string, string]> = [
      ['e2e-usdcx.yml', 'chrome-usdcx-arc', 'ubuntu-latest'],
      ['e2e-usdcx.yml', 'chrome-usdcx-l2', 'warp-ubuntu-latest-x64-8x'],
      ['e2e-deposit-address.yml', 'deposit-address-e2e', 'ubuntu-latest'],
      ['e2e-bridge.yml', 'chrome-bridge-testnet', 'ubuntu-latest'],
      ['e2e-red-packets.yml', 'chrome-testnet-e2e', 'ubuntu-latest'],
      ['e2e-multi-device.yml', 'build', 'ubuntu-latest'],
      ['e2e-multi-device.yml', 'suite', 'ubuntu-latest']
    ];
    for (const [file, jobId, expectedRunner] of cases) {
      const parsed = parseWorkflow(file);
      expect(parsed.jobs?.[jobId]?.['runs-on']).toBe(expectedRunner);
    }
  });
});
