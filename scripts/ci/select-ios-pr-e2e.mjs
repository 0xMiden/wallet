import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const FORCE_UPDATE_IOS_PATTERNS = [
  /^ios\//,
  /^playwright\.ios\.config\.ts$/,
  /^playwright\.ios\.force-update\.config\.ts$/,
  /^playwright\/e2e\/ios\/fixtures\//,
  /^playwright\/e2e\/ios\/tests\/force-update\.ios\.spec\.ts$/,
  /^playwright\/e2e\/helpers\/force-update-config\.ts$/,
  /^src\/app\/ForceUpdateGate\.tsx$/,
  /^src\/components\/UpdateNotificationCard\.tsx$/,
  /^src\/lib\/update\//,
  /^\.github\/workflows\/pr-e2e-force-update\.yml$/,
  /^\.github\/actions\/select-ios-pr-e2e\//,
  /^scripts\/ci\/select-ios-pr-e2e\.mjs$/
];

const RED_PACKETS_IOS_DIRECT_PATTERNS = [
  /^ios\/App\/BreadMessagesExtension\//,
  /^ios\/App\/SharedRedPacket\//,
  /^ios\/App\/App\/RedPacketBridgePlugin\.swift$/,
  /^ios\/App\/App\/MessengerSharePlugin\.swift$/,
  /^ios\/App\/AppTests\/RedPacketExtensionTests\.swift$/,
  /^ios\/App\/AppTests\/RedPacketMessagesControllerTests\.swift$/,
  /^ios\/App\/BreadRedPacketUITests\//,
  /^\.github\/workflows\/e2e-red-packets\.yml$/,
  /^\.github\/actions\/select-ios-pr-e2e\//,
  /^scripts\/ci\/select-ios-pr-e2e\.mjs$/
];

export const RED_PACKETS_IOS_CONFIG_FILES = new Set([
  'ios/App/App/Info.plist',
  'ios/App/App/App.entitlements',
  'ios/App/App.xcodeproj/project.pbxproj',
  'ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme'
]);

const VERSION_BUMP_KEY_RE = /^\s*(?:MARKETING_VERSION|CURRENT_PROJECT_VERSION)\s*=\s*[^;]+;\s*$/;
const PLIST_VERSION_KEY_RE = /^\s*<key>(?:CFBundleShortVersionString|CFBundleVersion)<\/key>\s*$/;
const PLIST_VERSION_STRING_RE = /^\s*<string>[0-9]+(?:\.[0-9]+)*<\/string>\s*$/;

function normalizeFiles(files) {
  if (!Array.isArray(files)) return [];
  const entries = [];
  for (const file of files) {
    if (typeof file === 'string') {
      if (file.length > 0) entries.push({ filename: file, patch: undefined });
      continue;
    }
    const filename = String(file?.filename ?? '');
    if (filename.length > 0) {
      entries.push({ filename, patch: file?.patch });
    }
    const previousFilename = typeof file?.previous_filename === 'string' ? file.previous_filename : '';
    if (previousFilename.length > 0 && previousFilename !== filename) {
      entries.push({ filename: previousFilename, patch: undefined });
    }
  }
  return entries;
}

/**
 * Returns true when a patch for Info.plist / project.pbxproj / App.entitlements / App.xcscheme
 * touches ONLY iOS version/build numbers (e.g. CFBundleShortVersionString, CFBundleVersion,
 * MARKETING_VERSION, CURRENT_PROJECT_VERSION). Truncated or missing patches fail safe to false.
 */
export function isPureIosVersionBumpPatch(filename, patch) {
  if (typeof patch !== 'string' || patch.trim().length === 0) return false;
  if (filename !== 'ios/App/App/Info.plist' && filename !== 'ios/App/App.xcodeproj/project.pbxproj') {
    return false;
  }

  const lines = patch.split('\n');
  let sawChange = false;
  let expectingPlistVersionValue = false;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (raw.startsWith('@@') || raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('\\')) {
      expectingPlistVersionValue = false;
      continue;
    }

    const prefix = raw[0];
    const body = raw.slice(1);

    if (prefix === ' ') {
      if (PLIST_VERSION_KEY_RE.test(body)) {
        expectingPlistVersionValue = true;
      } else if (body.trim() !== '') {
        expectingPlistVersionValue = false;
      }
      continue;
    }

    if (prefix !== '+' && prefix !== '-') {
      expectingPlistVersionValue = false;
      continue;
    }

    sawChange = true;
    if (filename.endsWith('project.pbxproj')) {
      if (!VERSION_BUMP_KEY_RE.test(body)) return false;
      continue;
    }

    // Info.plist version bump: context or changed key precedes changed <string>value</string>.
    if (PLIST_VERSION_KEY_RE.test(body)) {
      expectingPlistVersionValue = true;
      continue;
    }
    if (expectingPlistVersionValue && PLIST_VERSION_STRING_RE.test(body)) {
      continue;
    }
    return false;
  }

  return sawChange;
}

export function shouldRunForceUpdateIos(files) {
  const entries = normalizeFiles(files);
  return entries.some(({ filename }) => FORCE_UPDATE_IOS_PATTERNS.some(pattern => pattern.test(filename)));
}

export function shouldRunRedPacketsIos(files) {
  const entries = normalizeFiles(files);
  for (const { filename, patch } of entries) {
    if (RED_PACKETS_IOS_DIRECT_PATTERNS.some(pattern => pattern.test(filename))) {
      return true;
    }
    if (RED_PACKETS_IOS_CONFIG_FILES.has(filename)) {
      if (!isPureIosVersionBumpPatch(filename, patch)) {
        return true;
      }
    }
  }
  return false;
}

function main() {
  const mode = process.argv[2];
  if (mode !== 'force-update' && mode !== 'red-packets') {
    console.error('Usage: node scripts/ci/select-ios-pr-e2e.mjs <force-update|red-packets>');
    process.exitCode = 1;
    return;
  }
  const input = readFileSync(0, 'utf8').trim();
  const files = input ? JSON.parse(input) : [];
  const shouldRun = mode === 'force-update' ? shouldRunForceUpdateIos(files) : shouldRunRedPacketsIos(files);
  process.stdout.write(`${shouldRun}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
