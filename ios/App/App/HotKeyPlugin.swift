import Foundation
import Capacitor
import LocalAuthentication
import Security
import os.log
import P256K
import CryptoSwift
import NativeProverPlugin

// Per-account Guardian "hot" signing key (3-key migration, Phase 4).
// Split out of LocalBiometricPlugin so this plugin owns one concern: the hot
// key used for transaction signing. The vault-key paths stay in LocalBiometric.
//
// SECURITY MODEL: the Keychain holds the secret at rest; signing does not occur
// in hardware (same contract as the Android plugin). The signing secret is
// generated in app memory and stored as a Keychain generic-password item. The
// Keychain encrypts the item with a symmetric key hierarchy that is tied to
// this device (the Secure Enclave holds the class keys). The plugin reads the
// secret back into app memory for every sign or reveal and zeroes its copy
// best-effort. Signing is silent (guardian autosync signs every ~3s, also while
// the device is locked); revealHotKey demands fresh device-owner authentication
// (Face ID / Touch ID / passcode) before the secret goes to JS.
//
// Storage layout (current):
//   - Generic-password item, service "com.miden.wallet.hot.item.ecdsa" (Falcon:
//     "com.miden.wallet.hot.item.falcon"), account "<b64-suffix>",
//     kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, no access control,
//     not synchronizable.
//   - The returned ciphertext is a handle that holds no secret:
//     "kc1:<b64-suffix>" (Falcon: "falcon:kc1:<b64-suffix>").
//
// Storage layout (legacy, read-only): earlier builds ECIES-wrapped the secret
// to a per-account Secure Enclave P-256 key tagged
// "com.miden.wallet.hot.<b64-suffix>" (Falcon: "com.miden.wallet.hot.falcon.")
// and returned "<b64-suffix>:<b64-ECIES-payload>" (Falcon adds "falcon:").
// Sign, reveal and delete still accept those blobs. rewrapHotKey copies a
// legacy secret into an item under the same suffix, and removes the legacy
// key only after JS presents the new handle in a later process.

private let logger = OSLog(subsystem: "com.miden.wallet", category: "HotKey")

private let kHotKeyTagPrefix = "com.miden.wallet.hot."
private let kHotKeyItemServicePrefix = "com.miden.wallet.hot.item."
// Version marker of a Keychain-item handle. A legacy blob starts with a
// 24-character base64 tag suffix, which cannot be "kc1", so the two formats
// cannot be confused.
private let kItemBlobMarker = "kc1:"

// Wire-format bounds, mirroring the Android plugin: 16-byte tag suffix
// (24 b64 chars) + ':' + ECIES X963-SHA256-AESGCM payload (ephemeral pubkey
// 65 + ciphertext 32 + GCM tag 16 = 113 bytes; bounded loosely rather than
// pinned so an SDK-side format change doesn't brick parsing). Enforced before
// any decode so a hostile JS caller can't force large allocations or address
// arbitrary Keychain tags.
private let kMaxCiphertextChars = 512
private let kTagSuffixBytes = 16
private let kTagSuffixChars = 24
private let kMinPayloadBytes = 48
private let kMaxPayloadBytes = 256

// Serializes each write-and-verify of a hot-key item, so that two calls for
// the same suffix cannot interleave their write and their read-back.
private let hotKeyItemLock = NSLock()

// The item handles that rewrapHotKey handed out in this process, whether it
// added, reused or overwrote the item. Read and written under hotKeyItemLock.
// See removeMigratedLegacyKey.
private var hotKeyHandlesIssuedInThisProcess = Set<String>()

private enum HotKeyScheme: String {
    case ecdsa, falcon

    var secretLength: Int { self == .falcon ? MidenFalconHotKey.secretLength : 32 }
    var wirePrefix: String { self == .falcon ? "falcon:" : "" }
    var tagPrefix: String { self == .falcon ? kHotKeyTagPrefix + "falcon." : kHotKeyTagPrefix }
    var itemService: String { kHotKeyItemServicePrefix + rawValue }
}

/// A parsed hot-key ciphertext: a legacy Secure Enclave wrap or a handle to a Keychain item.
private enum HotKeyBlob {
    case legacy(scheme: HotKeyScheme, suffix: String, fullTagData: Data, payload: Data)
    case item(scheme: HotKeyScheme, suffix: String)

    var scheme: HotKeyScheme {
        switch self {
        case .legacy(let scheme, _, _, _), .item(let scheme, _):
            return scheme
        }
    }
}

/// A reject message and its stable code (nil where the plugin rejected without a code).
private struct HotKeyFailure: Error {
    let message: String
    let code: String?

    init(_ message: String, _ code: String?) {
        self.message = message
        self.code = code
    }
}

private func hotKeyHex(_ bytes: Data) -> String {
    bytes.map { String(format: "%02x", $0) }.joined()
}

private func normalizedPublicKeyHex(_ hex: String) -> String {
    let lower = hex.lowercased()
    return lower.hasPrefix("0x") ? String(lower.dropFirst(2)) : lower
}

private func itemBlob(scheme: HotKeyScheme, suffix: String) -> String {
    scheme.wirePrefix + kItemBlobMarker + suffix
}

private func itemIdentity(scheme: HotKeyScheme, suffix: String) -> [String: Any] {
    [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: scheme.itemService,
        kSecAttrAccount as String: suffix
    ]
}

private func legacyKeyIdentity(scheme: HotKeyScheme, suffix: String) -> [String: Any]? {
    guard let tagData = (scheme.tagPrefix + suffix).data(using: .utf8) else { return nil }
    return [
        kSecClass as String: kSecClassKey,
        kSecAttrApplicationTag as String: tagData
    ]
}

@objc(HotKeyPlugin)
public class HotKeyPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "HotKeyPlugin"
    public let jsName = "HotKey"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "generateHotKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "signWithHotKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteHotKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "revealHotKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "rewrapHotKey", returnType: CAPPluginReturnPromise)
    ]

    @objc func generateHotKey(_ call: CAPPluginCall) {
        os_log("[HotKey] generateHotKey called", log: logger, type: .debug)
        guard let scheme = HotKeyScheme(rawValue: call.getString("scheme") ?? "ecdsa") else {
            call.reject("Unsupported hot-key scheme", "INVALID_INPUT")
            return
        }
        if scheme == .falcon {
            generateFalconHotKey(call)
            return
        }
        guard call.getString("secretKeyHex") == nil else {
            call.reject("Unsupported hot-key import", "INVALID_INPUT")
            return
        }

        // 1. Random k256 secret, rejection-sampled: P256K.Signing.PrivateKey
        //    validates 1 <= d < n, so resample the astronomically rare
        //    out-of-range draw instead of failing the whole call.
        // 2. Derive compressed k256 public key (33 bytes: 0x02/0x03 parity
        //    prefix + 32-byte x). Miden SDK's PublicKey.deserialize expects
        //    the compressed form; this matches what jsFallback.ts emits via
        //    AuthSecretKey.publicKey().serialize().slice(1). P256K's default
        //    format is .compressed, so `dataRepresentation` is already the
        //    33-byte form — no stripping needed.
        var secretBytes = Data(count: 32)
        var publicKeyHexOrNil: String?
        for _ in 0..<8 {
            let rngStatus = secretBytes.withUnsafeMutableBytes { raw -> Int32 in
                guard let base = raw.baseAddress else { return errSecParam }
                return SecRandomCopyBytes(kSecRandomDefault, 32, base)
            }
            guard rngStatus == errSecSuccess else {
                zeroBytes(&secretBytes)
                call.reject("Failed to generate hot-key secret: \(rngStatus)")
                return
            }
            if let pk = try? P256K.Signing.PrivateKey(dataRepresentation: secretBytes) {
                publicKeyHexOrNil = hotKeyHex(pk.publicKey.dataRepresentation)
                break
            }
        }
        guard let publicKeyHex = publicKeyHexOrNil else {
            zeroBytes(&secretBytes)
            call.reject("Failed to derive hot-key public key")
            return
        }

        storeNewHotKey(call, secretBytes: &secretBytes, publicKeyHex: publicKeyHex, scheme: .ecdsa)
    }

    private func generateFalconHotKey(_ call: CAPPluginCall) {
        var secret: Data
        if let input = call.getString("secretKeyHex") {
            guard input.utf8.count == MidenFalconHotKey.secretLength * 2,
                  input.utf8.allSatisfy({ (48...57).contains($0) || (65...70).contains($0) || (97...102).contains($0) })
            else {
                call.reject("Invalid Falcon secret key", "INVALID_INPUT")
                return
            }
            secret = Data(hex: input)
        } else if let generated = MidenFalconHotKey.generateSecret() {
            secret = generated
        } else {
            call.reject("Could not generate Falcon hot key")
            return
        }
        guard let publicKey = MidenFalconHotKey.publicKey(for: secret) else {
            zeroBytes(&secret)
            call.reject("Invalid Falcon secret key", "INVALID_INPUT")
            return
        }
        storeNewHotKey(call, secretBytes: &secret, publicKeyHex: hotKeyHex(publicKey), scheme: .falcon)
    }

    private func storeNewHotKey(
        _ call: CAPPluginCall, secretBytes: inout Data, publicKeyHex: String, scheme: HotKeyScheme
    ) {
        // 3. Refuse where the legacy Secure Enclave wrap was refused, so the JS
        //    facade falls back to its software key on the same devices as before.
        if let reason = hotKeyStorageUnavailableReason() {
            zeroBytes(&secretBytes)
            call.reject("Secure hardware unavailable: \(reason)", "HARDWARE_UNAVAILABLE")
            return
        }

        // 4. Random 16-byte suffix: the account of the Keychain item.
        var tagSuffix = Data(count: kTagSuffixBytes)
        let tagStatus = tagSuffix.withUnsafeMutableBytes { raw -> Int32 in
            guard let base = raw.baseAddress else { return errSecParam }
            return SecRandomCopyBytes(kSecRandomDefault, kTagSuffixBytes, base)
        }
        guard tagStatus == errSecSuccess else {
            zeroBytes(&secretBytes)
            call.reject("Failed to generate hot-key tag: \(tagStatus)")
            return
        }
        let suffix = tagSuffix.base64EncodedString()

        // 5. Store the secret in a generic-password item and read it back.
        //    THREAT MODEL: the item has NO access control and NO presence
        //    check on read. Guardian sync signs with the hot key on the ~3s
        //    AutoSync tick, so any per-use presence gate turns into a
        //    continuous Face ID / Touch ID prompt loop. If a per-use gate is
        //    ever added, background/sync signing must first be routed off the
        //    hot key (or the gate scoped to user-initiated operations only).
        //    Reveal alone is presence-gated (see revealHotKey).
        //
        //    Accessibility is `AfterFirstUnlockThisDeviceOnly`, NOT
        //    `WhenUnlockedThisDeviceOnly`: the same AutoSync tick also signs
        //    while the device is locked / screen off, and a WhenUnlocked item
        //    fails those reads with errSecInteractionNotAllowed (-25308).
        //    AfterFirstUnlock keeps the item readable any time after the first
        //    post-boot unlock, and ThisDeviceOnly keeps it out of backups and
        //    off other devices.
        //
        //    The write is proven by the read-back, so a blob that cannot sign is
        //    never handed to JS. Any write failure keeps the earlier contract:
        //    HARDWARE_UNAVAILABLE, which makes the JS facade fall back.
        let failure = storeItemSecret(secretBytes, scheme: scheme, suffix: suffix, acceptExistingItem: false)
        zeroBytes(&secretBytes)
        if let failure {
            call.reject(failure.message, "HARDWARE_UNAVAILABLE")
            return
        }

        os_log("[HotKey] generateHotKey success", log: logger, type: .debug)
        call.resolve([
            "ciphertext": itemBlob(scheme: scheme, suffix: suffix),
            "publicKeyHex": publicKeyHex
        ])
    }

    /// Read the hot-key secret (silent: no per-use presence gate, because
    /// guardian sync signs every ~3s) and sign the Miden word with the stored
    /// scheme. ECDSA hashes the word with Keccak first. The returned signature
    /// is untagged, 0x-prefixed hex.
    @objc func signWithHotKey(_ call: CAPPluginCall) {
        os_log("[HotKey] signWithHotKey called", log: logger, type: .debug)

        guard let ciphertext = call.getString("ciphertext"),
              let digestHex = call.getString("digestHex") else {
            call.reject("Missing 'ciphertext' or 'digestHex' parameter")
            return
        }

        // 1. Parse the blob (strict, bounded — see parseCiphertext).
        guard let blob = parseCiphertext(ciphertext) else {
            call.reject("Malformed hot-key ciphertext", "BAD_CIPHERTEXT")
            return
        }
        let scheme = blob.scheme

        // 2. Decode the digest (caller passes it 0x-prefixed, matching
        //    Word.toHex()). Must be 32 bytes — Miden Words are 4 felts × 8.
        //    Length-check BEFORE decoding (CryptoSwift's `Data(hex:)` silently
        //    skips invalid characters, so the post-decode count check alone
        //    would accept a padded/garbled string of the right density). Use
        //    CryptoSwift so the same lib that does the Keccak hashes the
        //    bytes it parsed.
        let cleanedHex = digestHex.hasPrefix("0x") ? String(digestHex.dropFirst(2)) : digestHex
        guard cleanedHex.count == 64 else {
            call.reject("Hot-key digest must be 32 hex bytes", "INVALID_INPUT")
            return
        }
        let digestBytes = Data(hex: cleanedHex)
        guard digestBytes.count == 32 else {
            call.reject("Hot-key digest must be 32 hex bytes", "INVALID_INPUT")
            return
        }

        // 3. Get the secret from the Keychain item or the legacy wrap.
        var unwrapped: Data
        switch loadSecret(blob, operation: "signWithHotKey") {
        case .failure(let failure):
            call.reject(failure.message, failure.code)
            return
        case .success(let secret):
            unwrapped = secret
        }

        if scheme == .falcon {
            let signature = MidenFalconHotKey.sign(secret: unwrapped, message: digestBytes)
            zeroBytes(&unwrapped)
            guard let signature else {
                call.reject("Falcon hot-key signing failed", "INVALID_INPUT")
                return
            }
            call.resolve(["signatureHex": "0x" + hotKeyHex(signature)])
            return
        }

        // 4. Keccak-256 the word, then ECDSA-sign (recoverable) with secp256k1.
        //    Use P256K.Recovery (not Signing) so we can pull the recovery id.
        //    `compactRepresentation` returns (signature: Data, recoveryId: Int32):
        //    64-byte r||s plus the 0/1 recovery byte. We emit r||s||v (65 bytes)
        //    where v is the raw recovery id. If the consumer expects Ethereum-
        //    style v, add 27 on the JS side — keeping it raw here so we don't
        //    bake a chain convention into the native plugin.
        let keccakDigest = digestBytes.sha3(.keccak256)
        let signatureHex: String
        do {
            let pk = try P256K.Recovery.PrivateKey(dataRepresentation: unwrapped)
            // P256K 0.25: `HashDigest` throws if the input is not 32 bytes.
            // `signature(for:)` and `compactRepresentation` do not throw.
            let digestBuffer = try HashDigest(Array(keccakDigest))
            let sig = pk.signature(for: digestBuffer)
            let compact = sig.compactRepresentation
            let v = UInt8(truncatingIfNeeded: compact.recoveryId)
            let rs = compact.signature.map { String(format: "%02x", $0) }.joined()
            signatureHex = "0x" + rs + String(format: "%02x", v)
        } catch {
            zeroBytes(&unwrapped)
            call.reject("Hot-key ECDSA sign failed: \(error.localizedDescription)")
            return
        }

        zeroBytes(&unwrapped)

        os_log("[HotKey] signWithHotKey success", log: logger, type: .debug)
        call.resolve(["signatureHex": signatureHex])
    }

    /// Read the hot-key secret and return it as hex. Used by Settings → Reveal
    /// Hot Key. Same read path as `signWithHotKey`, minus the signing step —
    /// but unlike sign (which must stay silent for autosync), reveal demands
    /// fresh device-owner authentication (Face ID / Touch ID / passcode) BEFORE
    /// the read, so script running in the WebView can't silently exfiltrate the
    /// key (parity with Android's confirmPresenceThenReveal). If no
    /// authentication method is available at all, the reveal is rejected
    /// (AUTH_UNAVAILABLE) rather than skipping the gate — an INTENTIONAL
    /// trade-off (do not "fix" by skipping): the wallet's own in-app unlock
    /// cannot substitute, because it lives in the WebView and compromised
    /// script can call this plugin method directly, bypassing any JS password
    /// UI. A user with no passcode/biometric enrolled must set one up to
    /// reveal; signing is unaffected, and the JS facade treats
    /// AUTH_UNAVAILABLE as a benign (non-reportable) outcome. The gate is the
    /// same for a Keychain-item handle and a legacy blob. The secret is zeroed
    /// before returning.
    @objc func revealHotKey(_ call: CAPPluginCall) {
        os_log("[HotKey] revealHotKey called", log: logger, type: .debug)

        guard let ciphertext = call.getString("ciphertext") else {
            call.reject("Missing 'ciphertext' parameter")
            return
        }

        guard let blob = parseCiphertext(ciphertext) else {
            call.reject("Malformed hot-key ciphertext", "BAD_CIPHERTEXT")
            return
        }

        // An approval from the vault prompt of this same reveal stands in for the prompt below. One
        // that is spent, expired or dropped is refused: it never falls back to a new prompt, which
        // could appear after a lock.
        if let approval = call.getString("approval") {
            guard let publicKey = RevealApprovalStore.shared.consume(approval) else {
                call.reject("Authentication expired. Try again.", "APPROVAL_EXPIRED")
                return
            }
            performReveal(call, blob: blob, approvedPublicKeyHex: publicKey)
            return
        }

        // Presence gate before touching the key material. deviceOwner
        // Authentication includes the passcode fallback, so any secured
        // device can pass; only a device with no auth at all rejects.
        let laContext = LAContext()
        var canEvaluateError: NSError?
        guard laContext.canEvaluatePolicy(.deviceOwnerAuthentication, error: &canEvaluateError) else {
            os_log(
                "[HotKey] revealHotKey: no usable authenticator: %{public}@",
                log: logger, type: .error, canEvaluateError?.localizedDescription ?? "unknown"
            )
            call.reject(
                "Revealing the hot key requires device authentication (biometric or passcode), and none is available",
                "AUTH_UNAVAILABLE"
            )
            return
        }
        _ = RevealApprovalStore.shared.begin(laContext)
        laContext.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: kRevealHotKeyReason) { [weak self] success, error in
            defer { RevealApprovalStore.shared.end(laContext) }
            guard let self else { return }
            guard success else {
                let nsError = error as NSError?
                if nsError?.domain == LAError.errorDomain,
                   nsError?.code == LAError.userCancel.rawValue || nsError?.code == LAError.appCancel.rawValue ||
                   nsError?.code == LAError.systemCancel.rawValue {
                    call.reject("Authentication cancelled", "USER_CANCELLED")
                } else {
                    call.reject("Authentication failed: \(nsError?.localizedDescription ?? "unknown")", "AUTH_FAILED")
                }
                return
            }
            self.performReveal(call, blob: blob, approvedPublicKeyHex: nil)
        }
    }

    /// Post-auth reveal body: read the secret, check the approval, resolve.
    private func performReveal(_ call: CAPPluginCall, blob: HotKeyBlob, approvedPublicKeyHex: String?) {
        let scheme = blob.scheme
        var unwrapped: Data
        switch loadSecret(blob, operation: "revealHotKey") {
        case .failure(let failure):
            call.reject(failure.message, failure.code)
            return
        case .success(let secret):
            unwrapped = secret
        }
        if let approved = approvedPublicKeyHex {
            let publicKey = scheme == .falcon
                ? MidenFalconHotKey.publicKey(for: unwrapped)
                : (try? P256K.Signing.PrivateKey(dataRepresentation: unwrapped))?.publicKey.dataRepresentation
            guard publicKey.map(hotKeyHex) == normalizedPublicKeyHex(approved) else {
                zeroBytes(&unwrapped)
                call.reject("This approval was for another key", "APPROVAL_MISMATCH")
                return
            }
        }

        let secretKeyHex = hotKeyHex(unwrapped)
        zeroBytes(&unwrapped)

        os_log("[HotKey] revealHotKey success", log: logger, type: .debug)
        call.resolve(["secretKeyHex": secretKeyHex])
    }

    /// Move a legacy hot key into a Keychain item. JS calls this once per hot
    /// key at each wallet unlock and stores the blob it gets back.
    ///
    /// - Legacy blob: read the secret through the legacy Secure Enclave key,
    ///   write it to the item whose account is the legacy suffix (a repeated
    ///   call finds that one item and leaves no orphan), read it back, and
    ///   resolve the new handle. This call never deletes or changes the legacy
    ///   key, so the legacy blob stays usable until JS stores the new one. On a
    ///   failure, an item that this call could not prove is removed.
    /// - Keychain-item handle: JS stored it, so the legacy key with the same
    ///   suffix is no longer needed. Remove it (best-effort, see
    ///   removeMigratedLegacyKey) and resolve the input unchanged.
    @objc func rewrapHotKey(_ call: CAPPluginCall) {
        os_log("[HotKey] rewrapHotKey called", log: logger, type: .debug)

        guard let ciphertext = call.getString("ciphertext") else {
            call.reject("Missing 'ciphertext' parameter")
            return
        }
        guard let blob = parseCiphertext(ciphertext) else {
            call.reject("Malformed hot-key ciphertext", "BAD_CIPHERTEXT")
            return
        }

        switch blob {
        case .item(let scheme, let suffix):
            removeMigratedLegacyKey(scheme: scheme, suffix: suffix)
            call.resolve(["ciphertext": ciphertext])
        case .legacy(let scheme, let suffix, let fullTagData, let payload):
            // The new handle must pass the strict parse, else JS would store a
            // blob that sign refuses. A legacy suffix that is not canonical
            // base64 stays on its legacy blob.
            let handle = itemBlob(scheme: scheme, suffix: suffix)
            guard parseCiphertext(handle) != nil else {
                call.reject("Malformed hot-key ciphertext", "BAD_CIPHERTEXT")
                return
            }
            // Recorded before the item is written: from here on, JS can hold
            // this handle from this process, so its legacy key stays.
            hotKeyItemLock.lock()
            hotKeyHandlesIssuedInThisProcess.insert(handle)
            hotKeyItemLock.unlock()
            var secret: Data
            switch unwrapLegacySecret(
                scheme: scheme, fullTagData: fullTagData, payload: payload, operation: "rewrapHotKey"
            ) {
            case .failure(let failure):
                call.reject(failure.message, failure.code)
                return
            case .success(let unwrapped):
                secret = unwrapped
            }
            let failure = storeItemSecret(secret, scheme: scheme, suffix: suffix, acceptExistingItem: true)
            zeroBytes(&secret)
            if let failure {
                call.reject(failure.message, failure.code)
                return
            }
            os_log("[HotKey] rewrapHotKey success", log: logger, type: .debug)
            call.resolve(["ciphertext": handle])
        }
    }

    /// Delete the per-account hot key. Idempotent for a MISSING key
    /// (resolves successfully so callers can call this during account deletion
    /// without branching on existence) — but a Keychain failure while deleting
    /// an existing key is a real error and rejects, so account deletion can't
    /// silently leave key material behind (parity with Android).
    @objc func deleteHotKey(_ call: CAPPluginCall) {
        os_log("[HotKey] deleteHotKey called", log: logger, type: .debug)

        guard let ciphertext = call.getString("ciphertext") else {
            call.reject("Missing 'ciphertext' parameter")
            return
        }

        // Same strict parse as sign/reveal — a malformed blob must not be
        // silently "deleted" as a success.
        guard let blob = parseCiphertext(ciphertext) else {
            call.reject("Malformed hot-key ciphertext", "BAD_CIPHERTEXT")
            return
        }

        // Both blob formats of one key share the suffix, so each delete removes
        // the legacy key and the item. A rewrap that JS did not store yet leaves
        // an item next to the legacy blob, and the secret must not outlive the
        // account.
        var queries: [[String: Any]] = []
        switch blob {
        case .legacy(let scheme, let suffix, let fullTagData, _):
            queries.append([
                kSecClass as String: kSecClassKey,
                kSecAttrApplicationTag as String: fullTagData
            ])
            queries.append(itemIdentity(scheme: scheme, suffix: suffix))
        case .item(let scheme, let suffix):
            queries.append(itemIdentity(scheme: scheme, suffix: suffix))
            if let legacyKey = legacyKeyIdentity(scheme: scheme, suffix: suffix) {
                queries.append(legacyKey)
            }
        }

        for query in queries {
            let status = SecItemDelete(query as CFDictionary)
            os_log("[HotKey] deleteHotKey status: %{public}d", log: logger, type: .debug, status)
            guard status == errSecSuccess || status == errSecItemNotFound else {
                call.reject("Failed to delete hot key: \(status)")
                return
            }
        }
        call.resolve()
    }

    // MARK: - Secret storage

    /// Nil when this device can hold a hot key. Otherwise the reason, and
    /// generate rejects with HARDWARE_UNAVAILABLE where the legacy Secure
    /// Enclave wrap was refused, so the JS facade falls back to its software
    /// key on the same devices as before.
    private func hotKeyStorageUnavailableReason() -> String? {
        #if targetEnvironment(simulator)
        // The legacy simulator build made a permanent software P-256 key with
        // these attributes (no Secure Enclave token). Make that key and remove
        // it at once, so the simulator falls back exactly when it did before.
        // This probe is compiled for the simulator only.
        let probeTag = kHotKeyTagPrefix + "simulator-probe"
        guard let probeTagData = probeTag.data(using: .utf8) else { return "probe tag" }
        var accessError: Unmanaged<CFError>?
        guard let accessControl = SecAccessControlCreateWithFlags(
            kCFAllocatorDefault,
            kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            .privateKeyUsage,
            &accessError
        ) else {
            return accessError?.takeRetainedValue().localizedDescription ?? "unknown"
        }
        let attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecPrivateKeyAttrs as String: [
                kSecAttrIsPermanent as String: true,
                kSecAttrApplicationTag as String: probeTagData,
                kSecAttrAccessControl as String: accessControl
            ]
        ]
        var keyError: Unmanaged<CFError>?
        let probeKey = SecKeyCreateRandomKey(attributes as CFDictionary, &keyError)
        SecItemDelete([
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: probeTagData
        ] as CFDictionary)
        guard probeKey != nil else {
            return keyError?.takeRetainedValue().localizedDescription ?? "unknown"
        }
        return nil
        #else
        // A device without a Secure Enclave could not make the legacy wrapper
        // key. The Keychain class keys also depend on the Secure Enclave.
        return midenSecureEnclaveAvailable() ? nil : "Secure Enclave not available"
        #endif
    }

    private func loadSecret(_ blob: HotKeyBlob, operation: String) -> Result<Data, HotKeyFailure> {
        switch blob {
        case .legacy(let scheme, _, let fullTagData, let payload):
            return unwrapLegacySecret(scheme: scheme, fullTagData: fullTagData, payload: payload, operation: operation)
        case .item(let scheme, let suffix):
            return readItemSecret(scheme: scheme, suffix: suffix, operation: operation)
        }
    }

    /// Read the secret of a Keychain-item handle. The item has no access
    /// control, so the read is silent.
    private func readItemSecret(scheme: HotKeyScheme, suffix: String, operation: String) -> Result<Data, HotKeyFailure> {
        let (status, data) = copyItemData(itemIdentity(scheme: scheme, suffix: suffix))
        guard status == errSecSuccess, var secret = data else {
            os_log("[HotKey] %{public}@: item read failed %{public}d", log: logger, type: .error, operation, status)
            switch status {
            case errSecItemNotFound:
                return .failure(HotKeyFailure("Hot-key item not found: \(status)", "KEY_NOT_FOUND"))
            case errSecInteractionNotAllowed:
                // -25308: before the first unlock after boot. Transient, NOT
                // broken hardware; the caller retries on the next tick.
                return .failure(HotKeyFailure("Hot key not accessible while device is locked", "DEVICE_LOCKED"))
            case errSecUserCanceled:
                return .failure(HotKeyFailure("Authentication cancelled", "USER_CANCELLED"))
            case errSecAuthFailed:
                return .failure(HotKeyFailure("Authentication failed", "AUTH_FAILED"))
            default:
                return .failure(HotKeyFailure("Secure hardware unavailable: Keychain status \(status)", "HARDWARE_UNAVAILABLE"))
            }
        }
        guard secret.count == scheme.secretLength else {
            zeroBytes(&secret)
            return .failure(HotKeyFailure("Unwrapped hot-key has wrong length", nil))
        }
        return .success(secret)
    }

    /// Read the secret of a legacy blob: look up the Secure Enclave key by tag
    /// and ECIES-decrypt the payload. Silent — the legacy key carries only
    /// `.privateKeyUsage`, no per-use presence gate.
    private func unwrapLegacySecret(
        scheme: HotKeyScheme, fullTagData: Data, payload: Data, operation: String
    ) -> Result<Data, HotKeyFailure> {
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: fullTagData,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecReturnRef as String: true
        ]
        var keyRef: CFTypeRef?
        let lookupStatus = SecItemCopyMatching(query as CFDictionary, &keyRef)
        guard lookupStatus == errSecSuccess, let foundKey = keyRef else {
            os_log("[HotKey] %{public}@: SE key not found %{public}d", log: logger, type: .error, operation, lookupStatus)
            if lookupStatus == errSecUserCanceled {
                return .failure(HotKeyFailure("Authentication cancelled", "USER_CANCELLED"))
            } else if lookupStatus == errSecAuthFailed {
                return .failure(HotKeyFailure("Authentication failed", "AUTH_FAILED"))
            }
            return .failure(HotKeyFailure("Hot-key SE key not found: \(lookupStatus)", "KEY_NOT_FOUND"))
        }
        // `as? SecKey` is a no-op for CoreFoundation types — it always succeeds,
        // so a conditional cast never guards against a foreign item (and
        // Xcode 26+ rejects it as an error). Validate the CF type id, then
        // force-cast, which is the correct way to defensively downcast to SecKey.
        guard CFGetTypeID(foundKey) == SecKeyGetTypeID() else {
            return .failure(HotKeyFailure("Hot-key Keychain item is not a SecKey", nil))
        }
        let sePrivateKey = foundKey as! SecKey

        var decError: Unmanaged<CFError>?
        guard var unwrapped = SecKeyCreateDecryptedData(
            sePrivateKey,
            .eciesEncryptionStandardX963SHA256AESGCM,
            payload as CFData,
            &decError
        ) as Data? else {
            let nsError = decError?.takeRetainedValue() as? NSError
            let msg = nsError?.localizedDescription ?? "unknown"
            os_log("[HotKey] %{public}@ decrypt failed: %{public}@", log: logger, type: .error, operation, msg)
            if nsError?.domain == LAError.errorDomain && nsError?.code == LAError.userCancel.rawValue {
                return .failure(HotKeyFailure("Authentication cancelled", "USER_CANCELLED"))
            } else if nsError?.domain == LAError.errorDomain && nsError?.code == LAError.authenticationFailed.rawValue {
                return .failure(HotKeyFailure("Authentication failed", "AUTH_FAILED"))
            } else if nsError?.code == Int(errSecInteractionNotAllowed) {
                // -25308: the key's accessibility condition isn't met (device
                // locked / before first unlock) — a transient state, NOT broken
                // hardware. Legacy WhenUnlocked keys hit this on the locked-phone
                // AutoSync tick; the caller should just retry on the next tick.
                return .failure(HotKeyFailure("Hot key not accessible while device is locked", "DEVICE_LOCKED"))
            }
            // Not a user-driven cancel/auth failure: the SE couldn't unwrap.
            // Code it so the JS facade surfaces the report prompt.
            return .failure(HotKeyFailure("Secure hardware unavailable: \(msg)", "HARDWARE_UNAVAILABLE"))
        }
        guard unwrapped.count == scheme.secretLength else {
            zeroBytes(&unwrapped)
            return .failure(HotKeyFailure("Unwrapped hot-key has wrong length", nil))
        }
        return .success(unwrapped)
    }

    /// Write `secret` to the item of `suffix` and read it back. Returns nil
    /// only when the item holds exactly `secret`.
    ///
    /// With `acceptExistingItem` (rewrap), an item that already exists is one
    /// that an earlier rewrap of the same legacy key made. If it holds
    /// `secret`, it is kept as it is: JS can hold a handle to it. If it holds
    /// other bytes, no call proved it, so it is overwritten, and removed if the
    /// overwrite fails. If it cannot be read now, it is kept and the call fails.
    /// An item that this call adds and cannot prove is removed.
    private func storeItemSecret(
        _ secret: Data, scheme: HotKeyScheme, suffix: String, acceptExistingItem: Bool
    ) -> HotKeyFailure? {
        hotKeyItemLock.lock()
        defer { hotKeyItemLock.unlock() }

        let identity = itemIdentity(scheme: scheme, suffix: suffix)
        var attributes = identity
        attributes[kSecValueData as String] = secret
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        attributes[kSecAttrSynchronizable as String] = false
        let addStatus = SecItemAdd(attributes as CFDictionary, nil)

        if addStatus == errSecDuplicateItem && acceptExistingItem {
            let (readStatus, existing) = copyItemData(identity)
            guard readStatus == errSecSuccess, var existingSecret = existing else {
                return itemStatusFailure(readStatus)
            }
            let matches = existingSecret == secret
            zeroBytes(&existingSecret)
            if matches { return nil }

            let update: [String: Any] = [
                kSecValueData as String: secret,
                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            ]
            let updateStatus = SecItemUpdate(identity as CFDictionary, update as CFDictionary)
            guard updateStatus == errSecSuccess else {
                SecItemDelete(identity as CFDictionary)
                return itemStatusFailure(updateStatus)
            }
            if itemHolds(identity, secret) { return nil }
            SecItemDelete(identity as CFDictionary)
            return HotKeyFailure("Secure hardware unavailable: round-trip mismatch", "HARDWARE_UNAVAILABLE")
        }

        guard addStatus == errSecSuccess else {
            os_log("[HotKey] item write failed %{public}d", log: logger, type: .error, addStatus)
            return itemStatusFailure(addStatus)
        }
        if itemHolds(identity, secret) { return nil }
        SecItemDelete(identity as CFDictionary)
        return HotKeyFailure("Secure hardware unavailable: round-trip mismatch", "HARDWARE_UNAVAILABLE")
    }

    private func itemStatusFailure(_ status: OSStatus) -> HotKeyFailure {
        if status == errSecInteractionNotAllowed {
            return HotKeyFailure("Hot key not accessible while device is locked", "DEVICE_LOCKED")
        }
        return HotKeyFailure("Secure hardware unavailable: Keychain status \(status)", "HARDWARE_UNAVAILABLE")
    }

    /// True when the item reads back as exactly `secret`. The read-back copy is zeroed.
    private func itemHolds(_ identity: [String: Any], _ secret: Data) -> Bool {
        let (status, data) = copyItemData(identity)
        guard status == errSecSuccess, var readBack = data else { return false }
        let matches = readBack == secret
        zeroBytes(&readBack)
        return matches
    }

    private func copyItemData(_ identity: [String: Any]) -> (OSStatus, Data?) {
        var query = identity
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        return (status, result as? Data)
    }

    /// Remove the legacy Secure Enclave key of a migrated hot key. JS presents
    /// the handle, so JS stored it. App storage is UserDefaults, which can
    /// still lose a write that it reported in this process. Thus the key is
    /// removed only when this process did not hand out the handle and the item
    /// was made before this process started: the handle was then read back
    /// from storage after a restart. The creation date alone is not enough,
    /// because a rewrap reuses an item that an earlier process made, so a
    /// handle this process handed out can name an older item. Best-effort; a
    /// failure leaves the key for a later call.
    private func removeMigratedLegacyKey(scheme: HotKeyScheme, suffix: String) {
        hotKeyItemLock.lock()
        let issuedInThisProcess = hotKeyHandlesIssuedInThisProcess.contains(itemBlob(scheme: scheme, suffix: suffix))
        hotKeyItemLock.unlock()
        guard !issuedInThisProcess,
              let processStart = midenProcessStartDate,
              let created = itemCreationDate(itemIdentity(scheme: scheme, suffix: suffix)),
              created < processStart,
              let legacyKey = legacyKeyIdentity(scheme: scheme, suffix: suffix) else {
            return
        }
        let status = SecItemDelete(legacyKey as CFDictionary)
        os_log("[HotKey] legacy key cleanup status: %{public}d", log: logger, type: .debug, status)
    }

    private func itemCreationDate(_ identity: [String: Any]) -> Date? {
        var query = identity
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecReturnAttributes as String] = true
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let attributes = result as? [String: Any] else {
            return nil
        }
        return attributes[kSecAttrCreationDate as String] as? Date
    }

    /// Strict wire-format parse, bounded before any decode. Accepted:
    ///   - handle: "kc1:<24-char b64 of 16-byte suffix>" (Falcon: "falcon:" first)
    ///   - legacy: "<24-char b64 of 16-byte tag>:<b64 ECIES payload within bounds>"
    ///     (Falcon: "falcon:" first)
    /// Returns nil on anything else — callers reject with BAD_CIPHERTEXT.
    private func parseCiphertext(_ ciphertext: String) -> HotKeyBlob? {
        let scheme: HotKeyScheme = ciphertext.hasPrefix(HotKeyScheme.falcon.wirePrefix) ? .falcon : .ecdsa
        let maxPayload = scheme == .falcon ? scheme.secretLength + kMaxPayloadBytes : kMaxPayloadBytes
        let maxCiphertext = scheme == .falcon ? 2200 : kMaxCiphertextChars
        guard ciphertext.utf8.count <= maxCiphertext else { return nil }
        let body = ciphertext.dropFirst(scheme.wirePrefix.count)

        if body.hasPrefix(kItemBlobMarker) {
            let suffix = String(body.dropFirst(kItemBlobMarker.count))
            // The suffix must be the canonical base64 of 16 bytes, so one key
            // has exactly one handle.
            guard suffix.utf8.count == kTagSuffixChars,
                  let decoded = Data(base64Encoded: suffix),
                  decoded.count == kTagSuffixBytes,
                  decoded.base64EncodedString() == suffix else {
                return nil
            }
            return .item(scheme: scheme, suffix: suffix)
        }

        let parts = body.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2,
              let suffix = Data(base64Encoded: String(parts[0])),
              suffix.count == kTagSuffixBytes,
              let payload = Data(base64Encoded: String(parts[1])),
              payload.count >= scheme.secretLength + kMinPayloadBytes - 32,
              payload.count <= maxPayload,
              let fullTagData = (scheme.tagPrefix + String(parts[0])).data(using: .utf8)
        else {
            return nil
        }
        return .legacy(scheme: scheme, suffix: String(parts[0]), fullTagData: fullTagData, payload: payload)
    }

    private func zeroBytes(_ data: inout Data) {
        data.withUnsafeMutableBytes { raw in
            if let base = raw.baseAddress {
                memset_s(base, raw.count, 0, raw.count)
            }
        }
    }
}
