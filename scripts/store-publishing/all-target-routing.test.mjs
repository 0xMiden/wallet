import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { validateBuildRequest } from './create-receipt.mjs';

const root = new URL('../../', import.meta.url);
const request = {
  releaseTag: 'v1.17.7',
  sourceSha: 'b'.repeat(40),
  platform: 'all',
  network: 'testnet',
  buildNumber: '7'
};

test('standard signed build request includes official Chrome Devnet after the production stores', () => {
  const plan = validateBuildRequest(request);
  assert.deepEqual(
    plan.targets?.map(target => [target.platform, target.network, target.identity]),
    [
      ['chrome', 'testnet', 'coajhopfooegmaifelglfboehacldcbo'],
      ['ios', 'testnet', 'com.miden.bread'],
      ['android', 'testnet', 'com.miden.wallet'],
      ['chrome', 'devnet', 'eeghndabgeicdpkbcohgglidpfpiafnb']
    ]
  );
});

test('all-target build delegates to independent existing child producers instead of sharing their result', () => {
  const workflow = readFileSync(new URL('.github/workflows/build-store-artifacts.yml', root), 'utf8');
  assert.match(workflow, /release-plan\.mjs[^\n]*--stage build/);
  assert.match(workflow, /platform:[\s\S]*?default: all/);
  assert.match(workflow, /request_token:/);
  assert.match(workflow, /actions: write/);
  assert.match(workflow, /GITHUB_RUN_ATTEMPT !== '1'/);
  assert.match(workflow, /inputs\.platform != 'all'/);
});

test('iOS release signing requires the extension profile and exported bundle only when the source has it', () => {
  const workflow = readFileSync(new URL('.github/workflows/build-store-artifacts.yml', root), 'utf8');
  assert.match(workflow, /if \[\[ -f source\/ios\/App\/BreadMessagesExtension\/BreadMessagesExtension\.entitlements \]\]; then/);
  assert.match(workflow, /else\s+unset APPLE_MESSAGES_PROVISIONING_PROFILE_BASE64/);
  assert.match(workflow, /if \[\[ -f "\$extension_entitlements" \]\]; then\s+verify_args\+=\(--extension-entitlements "\$extension_entitlements"\)/);
  assert.match(workflow, /apple-profile\.py verify-ipa[\s\S]*?"\$\{verify_args\[@\]\}"/);
});

test('Xcode selects the production APNs plist for the Wallet Release target only', () => {
  const project = readFileSync(new URL('ios/App/App.xcodeproj/project.pbxproj', root), 'utf8');
  assert.deepEqual([...project.matchAll(/CODE_SIGN_ENTITLEMENTS = (.+);/g)].map(match => match[1]), [
    'App/App.entitlements',
    'App/AppStore.entitlements',
    'BreadMessagesExtension/BreadMessagesExtension.entitlements',
    'BreadMessagesExtension/BreadMessagesExtension.entitlements'
  ]);
});

test('the Wallet Release plist adds only the production push entitlement', () => {
  const debug = readFileSync(new URL('ios/App/App/App.entitlements', root), 'utf8');
  const releasePath = new URL('ios/App/App/AppStore.entitlements', root);
  const release = existsSync(releasePath) ? readFileSync(releasePath, 'utf8') : '';
  const productionApns = /<key>aps-environment<\/key>\s*<string>production<\/string>/;
  const normalize = text => text.replace(/>\s+</g, '><').trim();
  assert.match(release, productionApns, 'Release plist does not request production APNs');
  assert.doesNotMatch(debug, /<key>aps-environment<\/key>/);
  assert.equal(normalize(release.replace(productionApns, '')), normalize(debug));
});

test('the protected export verifies the native Release plist with fallback for older source', () => {
  const workflow = readFileSync(new URL('.github/workflows/build-store-artifacts.yml', root), 'utf8');
  const signing = workflow.split('- name: Archive and export a signed device IPA without store upload')[1];
  assert.match(signing, /entitlements=ios\/App\/App\/App\.entitlements/);
  assert.match(
    signing,
    /if \[\[ -f ios\/App\/App\/PushAlertsPlugin\.swift && -f ios\/App\/App\/AppStore\.entitlements \]\]; then\s+entitlements=ios\/App\/App\/AppStore\.entitlements\s+elif /,
    'protected export does not verify the Release plist'
  );
  assert.match(
    signing,
    /elif \[\[ -f ios\/App\/App\/PushAlertsPlugin\.swift \]\]; then[\s\S]*?PlistBuddy -c 'Add :aps-environment string production' "\$entitlements"[\s\S]*?fi[\s\S]*?xcodebuild archive/,
    'historical push source does not inject production APNs'
  );
  assert.match(signing, /verify_args=\(--entitlements "\$entitlements"\)/);
  const scripts = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).scripts;
  assert.match(scripts['mobile:ios:release'], /-configuration Release/);
  assert.match(scripts['mobile:ios:export'], /-exportOptionsPlist ios\/App\/ExportOptions\.plist/);
  const localExport = readFileSync(new URL('ios/App/ExportOptions.plist', root), 'utf8');
  assert.match(localExport, /<key>destination<\/key>\s*<string>upload<\/string>/);
  assert.doesNotMatch(localExport, /<key>aps-environment<\/key>/);
  const readme = readFileSync(new URL('README.md', root), 'utf8');
  assert.match(readme, /\(scripts\/store-publishing\/README\.md\)/);
  assert.doesNotMatch(readme, /Export IPA for App Store/);
});

test('publication remains the exact individual proof workflow and exposes optional request correlation', () => {
  const workflow = readFileSync(new URL('.github/workflows/publish-stores.yml', root), 'utf8');
  assert.match(workflow, /request_token:/);
  assert.match(workflow, /run-name:.*Store request/);
  assert.match(workflow, /options: \[chrome, ios, android\]/);
  assert.match(workflow, /group: wallet-store-publishing/);
  assert.match(workflow, /options: \[none, create-new-play-edit, submit-pending-play-changes\]/);
});

test('standard local build explicitly preserves a separate Chrome Devnet archive', () => {
  const scripts = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).scripts;
  assert.match(scripts['build-all'], /build-chrome-devnet\.mjs/);
  assert.match(scripts['store:build'], /release-plan\.mjs --stage build/);
  assert.match(scripts['store:publish'], /release-plan\.mjs/);
});
