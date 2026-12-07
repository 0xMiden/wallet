import fs from 'fs';
import path from 'path';

// No jest test can run Swift, and the simulator has no passcode-protected Keychain, so this checks the
// source for the item access control, the authentication step and the migration rules.
const source = fs.readFileSync(path.resolve(__dirname, '../../../ios/App/App/LocalBiometricPlugin.swift'), 'utf8');
const body = (name: string) => source.slice(source.indexOf(`func ${name}(`)).split('\n    }\n')[0]!;

describe('LocalBiometricPlugin.swift access control', () => {
  it('creates vault-key items that need user presence and survive biometric re-enrolment', () => {
    expect(source.match(/SecAccessControlCreateWithFlags\(/g)).toHaveLength(1);
    expect(body('makeItemWrapper')).toMatch(
      /SecAccessControlCreateWithFlags\(\s+kCFAllocatorDefault,\s+kSecAttrAccessibleWhenUnlockedThisDeviceOnly,\s+\.userPresence,/
    );
    expect(source).not.toMatch(/^[^/\n]*\.biometryCurrentSet/m);
  });

  it('makes no Secure Enclave key: the older wrappers are read-only', () => {
    expect(source).not.toMatch(/SecKeyCreateRandomKey|kSecAttrTokenIDSecureEnclave|SecKeyCreateEncryptedData/);
  });

  it('authenticates the owner before decrypting any wrapper', () => {
    const decrypt = body('decryptWithHardwareKey');
    const prompt = decrypt.indexOf('context.evaluatePolicy(.deviceOwnerAuthentication');
    expect(prompt).toBeGreaterThan(-1);
    expect(decrypt).toContain('let noPasscode = isLegacy && ');
    expect(decrypt).toMatch(/if !success && !noPasscode \{\s+self\.rejectAuthentication\(call, error\)\s+return\s+\}/);
    expect(decrypt.indexOf('self.unwrap(')).toBeGreaterThan(prompt);
  });

  it('authenticates the owner before creating a wallet key, the only prompt of iOS setup', () => {
    const encrypt = body('encryptWithHardwareKey');
    const prompt = encrypt.indexOf('context.evaluatePolicy(.deviceOwnerAuthentication');
    expect(prompt).toBeGreaterThan(-1);
    expect(encrypt).toMatch(/if !success \{\s+self\.rejectAuthentication\(call, error\)\s+return\s+\}/);
    expect(encrypt.indexOf('self.makeItemWrapper(')).toBeGreaterThan(prompt);
  });

  it('returns a new item only after it reads the same data back under the authenticated context', () => {
    const make = body('makeItemWrapper');
    const readBack = make.indexOf('readVaultKeyItem(id: id, context: context)');
    expect(readBack).toBeGreaterThan(make.indexOf('SecItemAdd('));
    expect(make).toMatch(
      /guard readStatus == errSecSuccess, readBack == data else \{\n[^\n]+\n\s+deleteVaultKeyItem\(id: id\)\s+return nil\s+\}/
    );
    expect(make.indexOf('return kItemWrapperPrefix + id')).toBeGreaterThan(readBack);
  });

  it('never deletes an older wrapper while migrating, so an unsaved replacement cannot strand the wallet', () => {
    const decrypt = body('decryptWithHardwareKey');
    // The decrypt deletes nothing itself. The one cleanup call is for a wrapper that is an item already.
    expect(decrypt).not.toMatch(/deleteKey|SecItemDelete|deleteHardwareKey|hardwareKeyTags|deleteVaultKeyItem/);
    expect(decrypt.match(/removeReplacedWrappers\(/g)).toHaveLength(1);
    expect(decrypt).toMatch(/if let itemId \{\s+self\.removeReplacedWrappers\(keeping: itemId\)\s+\}/);
    // That cleanup waits for a process that started after the kept item was made, and it keeps newer items.
    const cleanup = body('removeReplacedWrappers');
    expect(cleanup).toMatch(
      /guard let processStart = midenProcessStartDate,\s+let dates = vaultKeyItemCreationDates\(\),\s+let keptCreated = dates\[keptId\],\s+keptCreated < processStart else \{\s+return\s+\}/
    );
    expect(cleanup).toContain('where id != keptId && created < keptCreated');
  });

  it('skips the replacement when JS has no migration attempt left', () => {
    const decrypt = body('decryptWithHardwareKey');
    expect(decrypt).toContain('let allowRewrap = call.getBool("rewrap") ?? true');
    // The one call that makes a replacement is behind that flag.
    expect(decrypt.match(/makeItemWrapper\(/g)).toHaveLength(1);
    expect(decrypt).toMatch(
      /if itemId == nil, success, allowRewrap \{\s+if let rewrapped = self\.makeItemWrapper\(decrypted, context: context\) \{/
    );
  });

  it('tells JS when a replacement was tried and could not be made', () => {
    expect(body('decryptWithHardwareKey')).toMatch(
      /response\["rewrapped"\] = rewrapped\s+\} else \{\n[^\n]+\n\s+response\["rewrapFailed"\] = true\s+\}/
    );
  });

  it('reports a hardware key unless the Keychain says that no item exists', () => {
    expect(body('hasVaultKeyItem')).toContain('return status != errSecItemNotFound');
  });
});

describe('one-use reveal approval', () => {
  const hotKey = fs.readFileSync(path.resolve(__dirname, '../../../ios/App/App/HotKeyPlugin.swift'), 'utf8');
  const code = (swift: string) => swift.replace(/^\s*\/\/.*$/gm, '');
  const both = code(source + hotKey);
  const store = code(
    source.slice(source.indexOf('final class RevealApprovalStore'), source.indexOf('@objc(LocalBiometricPlugin)'))
  );

  it('never lets one authentication be reused by time or by a kept context', () => {
    expect(both).not.toContain('touchIDAuthenticationAllowableReuseDuration');
    expect(both).not.toMatch(/(static|private) (var|let) \w+(: LAContext\??| = LAContext\()/);
  });

  it('invalidates the context of every prompt once its work is over', () => {
    const prompts = both.match(/\.evaluatePolicy\(/g)!;
    expect(both.match(/defer \{ RevealApprovalStore\.shared\.end\(\w+\) \}/g)).toHaveLength(prompts.length);
    expect(both.match(/RevealApprovalStore\.shared\.begin\(\w+\)/g)).toHaveLength(prompts.length);
    expect(store).toContain('context.invalidate()');
  });

  it('issues an approval only after a successful prompt that showed the fixed reveal text', () => {
    const decrypt = code(body('decryptWithHardwareKey'));
    expect(both.match(/\.issue\(ticket:/g)).toHaveLength(1);
    expect(decrypt).toContain('if success, let publicKey = revealPublicKey {');
    expect(decrypt).toMatch(
      /revealPublicKey == nil\s+\? promptReason\(call\.getString\("reason"\), fallback: kFallbackReason\)\s+: kRevealHotKeyReason/
    );
  });

  it('spends an approval once, under a lock, within 15 seconds, and drops it on lock and background', () => {
    expect(store).toContain('static let lifetimeNanoseconds: UInt64 = 15_000_000_000');
    expect(store).toContain('UIApplication.didEnterBackgroundNotification');
    expect(store).toMatch(
      /func consume\(_ id: String\) -> String\? \{\s+lock\.lock\(\)\s+defer \{ lock\.unlock\(\) \}\s+guard let current = approval, current\.id == id else \{ return nil \}\s+approval = nil/
    );
  });

  it('refuses a stale approval instead of prompting, and checks the revealed key against the approved one', () => {
    const reveal = code(
      hotKey.slice(hotKey.indexOf('@objc func revealHotKey'), hotKey.indexOf('@objc func deleteHotKey'))
    );
    expect(reveal).toMatch(
      /guard let publicKey = RevealApprovalStore\.shared\.consume\(approval\) else \{\s+call\.reject\([^\n]+"APPROVAL_EXPIRED"\)\s+return/
    );
    expect(reveal).toContain('performReveal(call, blob: blob, approvedPublicKeyHex: publicKey)');
    expect(reveal).toMatch(
      /let publicKey = scheme == \.falcon\s+\? MidenFalconHotKey\.publicKey\(for: unwrapped\)\s+: \(try\? P256K\.Signing\.PrivateKey\(dataRepresentation: unwrapped\)\)\?\.publicKey\.dataRepresentation/
    );
    expect(reveal).toMatch(
      /guard publicKey\.map\(hotKeyHex\) == normalizedPublicKeyHex\(approved\) else \{\s+zeroBytes\(&unwrapped\)\s+call\.reject\([^\n]+"APPROVAL_MISMATCH"\)\s+return/
    );
    expect(reveal.indexOf('"APPROVAL_MISMATCH"')).toBeLessThan(reveal.indexOf('"secretKeyHex"'));
  });

  it('leaves hot key signing silent', () => {
    const sign = code(
      hotKey.slice(hotKey.indexOf('@objc func signWithHotKey'), hotKey.indexOf('@objc func revealHotKey'))
    );
    expect(sign).not.toMatch(/LAContext|evaluatePolicy|RevealApprovalStore/);
    expect(code(hotKey)).not.toMatch(/\.userPresence|\.biometryCurrentSet/);
  });
});
