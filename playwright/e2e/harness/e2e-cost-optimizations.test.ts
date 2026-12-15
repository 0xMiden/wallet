/**
 * @jest-environment node
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import YAML from 'yaml';

import { MOBILE_BUILD_ENV_KEYS, hashMobileBuildEnv } from '../../../scripts/ci/ios-e2e-app-env-hash.mjs';
import {
  isPureIosVersionBumpPatch,
  shouldRunForceUpdateIos,
  shouldRunRedPacketsIos
} from '../../../scripts/ci/select-ios-pr-e2e.mjs';

const ROOT = resolve(__dirname, '../../..');

function readWorkflow(name: string): string {
  return readFileSync(resolve(ROOT, '.github/workflows', name), 'utf8');
}

function parseWorkflow(name: string): {
  on?: Record<string, unknown>;
  jobs?: Record<
    string,
    {
      needs?: string | string[];
      if?: string;
      'runs-on'?: string;
      steps?: Array<{ id?: string; name?: string; uses?: string; if?: string; run?: string }>;
    }
  >;
} {
  return YAML.parse(readWorkflow(name)) as ReturnType<typeof parseWorkflow>;
}

describe('PR iOS E2E file selection', () => {
  it('skips force-update-ios on shared JS/extension changes and runs on iOS/update paths', () => {
    expect(
      shouldRunForceUpdateIos([
        'src/app/App.tsx',
        'playwright/fixtures/extension.ts',
        'playwright/tests/force-update.spec.ts',
        'src/lib/remote-config/fetch.ts'
      ])
    ).toBe(false);

    expect(shouldRunForceUpdateIos(['ios/App/App/UpdateAvailabilityPlugin.swift'])).toBe(true);
    expect(shouldRunForceUpdateIos(['src/app/ForceUpdateGate.tsx'])).toBe(true);
    expect(shouldRunForceUpdateIos(['src/components/UpdateNotificationCard.tsx'])).toBe(true);
    expect(shouldRunForceUpdateIos(['src/lib/update/policy.ts'])).toBe(true);
    expect(shouldRunForceUpdateIos(['playwright.ios.force-update.config.ts'])).toBe(true);
    expect(shouldRunForceUpdateIos(['playwright/e2e/ios/tests/force-update.ios.spec.ts'])).toBe(true);
    expect(shouldRunForceUpdateIos(['.github/workflows/pr-e2e-force-update.yml'])).toBe(true);
    expect(shouldRunForceUpdateIos(['scripts/ci/select-ios-pr-e2e.mjs'])).toBe(true);
  });

  it('recognizes pure iOS version bump patches only when no other config changed', () => {
    const purePbxprojPatch = [
      '@@ -100,7 +100,7 @@',
      ' \t\t\tbuildSettings = {',
      '-\t\t\t\tCURRENT_PROJECT_VERSION = 10;',
      '+\t\t\t\tCURRENT_PROJECT_VERSION = 11;',
      '-\t\t\t\tMARKETING_VERSION = 1.19.4;',
      '+\t\t\t\tMARKETING_VERSION = 1.19.5;'
    ].join('\n');
    expect(isPureIosVersionBumpPatch('ios/App/App/App.xcodeproj/project.pbxproj', purePbxprojPatch)).toBe(true);

    const mixedPbxprojPatch = [
      '@@ -100,7 +100,7 @@',
      '-\t\t\t\tMARKETING_VERSION = 1.19.4;',
      '+\t\t\t\tMARKETING_VERSION = 1.19.5;',
      '+ \t\t\t\tCODE_SIGN_ENTITLEMENTS = App/App.entitlements;'
    ].join('\n');
    expect(isPureIosVersionBumpPatch('ios/App/App/App.xcodeproj/project.pbxproj', mixedPbxprojPatch)).toBe(false);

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
        }
      ])
    ).toBe(false);

    expect(shouldRunRedPacketsIos([{ filename: 'ios/App/BreadMessagesExtension/MessagesViewController.swift' }])).toBe(
      true
    );
    expect(shouldRunRedPacketsIos([{ filename: 'ios/App/App/RedPacketBridgePlugin.swift' }])).toBe(true);
    expect(shouldRunRedPacketsIos([{ filename: 'ios/App/App/Info.plist', patch: undefined }])).toBe(true);
    expect(shouldRunRedPacketsIos([{ filename: 'ios/App/App/App.entitlements', patch: '@@ -1 +1 @@\n+foo' }])).toBe(
      true
    );
    expect(shouldRunRedPacketsIos([{ filename: '.github/workflows/e2e-red-packets.yml' }])).toBe(true);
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
});

describe('Shared iOS simulator app build env hash', () => {
  it('is deterministic, covers every build-time key, and ignores unrelated env vars', () => {
    const base = { E2E_NETWORK: 'testnet', UNRELATED_A: '1' };
    const same = { E2E_NETWORK: 'testnet', UNRELATED_A: '2', RUNNER_TEMP: '/tmp/other' };
    expect(hashMobileBuildEnv(base)).toMatch(/^[0-9a-f]{12}$/);
    expect(hashMobileBuildEnv(base)).toBe(hashMobileBuildEnv(same));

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
  it('gates PR iOS simulator jobs in pr-e2e-force-update.yml and e2e-red-packets.yml', () => {
    const forceUpdate = parseWorkflow('pr-e2e-force-update.yml');
    expect(forceUpdate.jobs?.['select-surfaces']?.['runs-on']).toBe('ubuntu-slim');
    expect(forceUpdate.jobs?.['force-update-ios']?.needs).toBe('select-surfaces');
    expect(forceUpdate.jobs?.['force-update-ios']?.if).toMatch(
      /^\$\{\{ needs\.select-surfaces\.outputs\.run_ios == 'true' \}\}$/
    );
    expect(forceUpdate.jobs?.['force-update-chrome']?.needs).toBeUndefined();
    expect(forceUpdate.jobs?.['force-update-android']?.needs).toBeUndefined();

    const redPackets = parseWorkflow('e2e-red-packets.yml');
    expect(redPackets.jobs?.['select-surfaces']?.['runs-on']).toBe('ubuntu-slim');
    expect(redPackets.jobs?.['ios-e2e']?.needs).toBe('select-surfaces');
    expect(redPackets.jobs?.['ios-e2e']?.if).toMatch(
      /^\$\{\{ needs\.select-surfaces\.outputs\.run_ios == 'true' \}\}$/
    );
    expect(redPackets.jobs?.['stitch-demo-mp4']?.if).toMatch(
      /^\$\{\{ success\(\) && needs\.ios-e2e\.result == 'success' && \(github\.event_name == 'pull_request' \|\| inputs\.record_demo_mp4 == true\) \}\}$/
    );
  });

  it.each([
    ['e2e-dapp.yml', ['dapp-e2e-ios-build', 'dapp-e2e-ios']],
    ['e2e-blockchain.yml', ['mobile-devnet', 'mobile-testnet', 'mobile-guardian-devnet', 'mobile-guardian-testnet']],
    ['e2e-usdcx-live.yml', ['mobile-usdcx-live']],
    ['e2e-dapp-browser.yml', ['ios-dapp-browser']],
    ['e2e-bridge-in.yml', ['mobile-bridge-in-testnet']],
    ['pr-e2e-force-update.yml', ['force-update-ios']]
  ])('shares the env-aware ios-e2e-app-v3 cache across unpatched jobs in %s', (file, jobIds) => {
    const parsed = parseWorkflow(file);
    for (const id of jobIds) {
      const steps = parsed.jobs?.[id]?.steps ?? [];
      const keyStep = steps.find(step => step.id === 'app-key');
      const restoreStep = steps.find(step => step.id === 'app-cache');
      const buildStep = steps.find(step => step.name === 'Build iOS app');
      const saveStep = steps.find(step => step.name === 'Save the app build');
      expect(keyStep?.if).toBe(
        "steps.inject-web-sdk.outputs.patched != 'true' && steps.inject-guardian.outputs.patched != 'true'"
      );
      expect(keyStep?.run).toContain('scripts/ci/ios-e2e-app-env-hash.mjs');
      expect(keyStep?.run).toContain('ios-e2e-app-v3-');
      expect(restoreStep?.uses).toMatch(/^actions\/cache\/restore@/);
      expect(buildStep?.if).toBe("steps.app-cache.outputs.cache-hit != 'true'");
      expect(saveStep?.uses).toMatch(/^actions\/cache\/save@/);
    }
  });

  it.each([
    ['e2e-usdcx.yml', ['chrome-usdcx-arc', 'chrome-usdcx-l2']],
    ['e2e-deposit-address.yml', ['deposit-address-e2e']],
    ['e2e-bridge.yml', ['chrome-bridge-testnet']],
    ['e2e-red-packets.yml', ['chrome-testnet-e2e']],
    ['e2e-multi-device.yml', ['build', 'suite']]
  ])('runs public-testnet Chrome suites in %s on free ubuntu-latest runners', (file, jobIds) => {
    const parsed = parseWorkflow(file);
    for (const id of jobIds) {
      expect(parsed.jobs?.[id]?.['runs-on']).toBe('ubuntu-latest');
    }
  });
});
