import Foundation
import Capacitor
import LocalAuthentication
import Security
import UIKit
import os.log
import CryptoKit
import CommonCrypto

private let logger = OSLog(subsystem: "com.miden.wallet", category: "LocalBiometric")

// Vault-key wrappers. Three generations exist; only the third is written.
//
// 1. Legacy: bare base64 of an ECIES payload to one Secure Enclave P-256 key, tagged
//    kLegacyKeyTag. Read-only.
// 2. Presence: "up1:<key id>:<base64>", ECIES to a presence-gated Secure Enclave P-256 key of its
//    own, tagged kPresenceKeyTagPrefix + key id. Read-only.
// 3. Keychain item: "kc1:<item id>", a handle that holds no secret. The vault key is the data of a
//    generic-password item (service kVaultKeyItemService, account = item id, a UUID) with
//    kSecAttrAccessibleWhenUnlockedThisDeviceOnly and a `.userPresence` access control, not
//    synchronizable. The Keychain protects it with a symmetric key hierarchy that is tied to this
//    device, so no public-key scheme is used.
//
// A decrypt of generation 1 or 2 also writes a generation 3 item and resolves its handle as
// `rewrapped`. The older keys and unused items are deleted only in a later call that presents a
// generation 3 handle (see removeReplacedWrappers).
private let kLegacyKeyTag = "com.miden.wallet.hardware.key"
// Each presence-gated wrapper has its own key, tagged with this prefix plus the id in the wrapper.
private let kPresenceKeyTagPrefix = "com.miden.wallet.hardware.key.up."
// A legacy wrapper is bare base64, which cannot contain ":", so neither prefix can match it.
private let kPresenceWrapperPrefix = "up1:"
private let kItemWrapperPrefix = "kc1:"
private let kVaultKeyItemService = "com.miden.wallet.vault-key"

/// The time this process started, read from the kernel. Nil if the kernel does not answer.
///
/// App storage is UserDefaults, which can lose a write that it reported in this process. A
/// replacement that JS presents in a process that started after the replacement was made was read
/// back from storage after a restart. Only then is the item or key it replaced deleted.
let midenProcessStartDate: Date? = {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    guard sysctl(&mib, u_int(mib.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
    let start = info.kp_proc.p_un.__p_starttime
    guard start.tv_sec > 0 else { return nil }
    return Date(timeIntervalSince1970: TimeInterval(start.tv_sec) + TimeInterval(start.tv_usec) / 1_000_000)
}()

/// True when this device has a Secure Enclave. HotKeyPlugin uses it too; that file does not import
/// CryptoKit, because CryptoKit's `HashDigest` can make the P256K type of that name ambiguous.
func midenSecureEnclaveAvailable() -> Bool {
    SecureEnclave.isAvailable
}

/// A parsed vault-key wrapper.
private enum VaultWrapper {
    case legacy(payload: Data)
    case presence(tag: String, payload: Data)
    case item(id: String)
}

// Prompt text when the caller sends none, and the one prompt that also approves a hot key reveal.
// The second is never taken from JS, so another action's wording cannot obtain that approval.
private let kFallbackReason = "Authenticate to access your wallet"
let kRevealHotKeyReason = "Reveal your everyday key"
private let kMaxReasonLength = 120

private func promptReason(_ requested: String?, fallback: String) -> String {
    let trimmed = requested?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return trimmed.isEmpty || trimmed.count > kMaxReasonLength ? fallback : trimmed
}

/// Revealing the everyday key reads the vault key and then the hot key. The vault prompt names that
/// action, and the approval issued here lets HotKey skip a second prompt for that one reveal. It
/// holds no LAContext, so it cannot open any keychain key.
///
/// At most one approval exists. It works once, for one public key, for 15 seconds, and is dropped
/// when another prompt starts, on lock and when the app goes to the background.
final class RevealApprovalStore {
    static let shared = RevealApprovalStore()
    static let lifetimeNanoseconds: UInt64 = 15_000_000_000

    private let lock = NSLock()
    private let now: () -> UInt64
    private var latestTicket: UInt64 = 0
    private var approval: (id: String, publicKeyHex: String, issuedAt: UInt64)?
    private var openContexts: [LAContext] = []
    private var backgroundObserver: NSObjectProtocol?

    // CLOCK_MONOTONIC_RAW keeps counting while the device sleeps.
    init(now: @escaping () -> UInt64 = { clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) },
         notifications: NotificationCenter = .default) {
        self.now = now
        backgroundObserver = notifications.addObserver(
            forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil
        ) { [weak self] _ in self?.invalidateAll() }
    }

    /// Call before every prompt. Drops any approval and supersedes every earlier ticket.
    func begin(_ context: LAContext) -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        latestTicket += 1
        approval = nil
        openContexts.append(context)
        return latestTicket
    }

    /// Call once the prompt's work is over, however it ended. The context cannot be used again.
    func end(_ context: LAContext) {
        lock.lock()
        openContexts.removeAll { $0 === context }
        lock.unlock()
        context.invalidate()
    }

    /// Nil when a newer prompt, a lock or a background came after `ticket`.
    func issue(ticket: UInt64, publicKeyHex: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard ticket == latestTicket else { return nil }
        let id = UUID().uuidString
        approval = (id: id, publicKeyHex: publicKeyHex, issuedAt: now())
        return id
    }

    /// The approved public key, once. Removed under the lock, so of two concurrent calls one gets nil.
    func consume(_ id: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard let current = approval, current.id == id else { return nil }
        approval = nil
        guard now() &- current.issuedAt <= Self.lifetimeNanoseconds else { return nil }
        return current.publicKeyHex
    }

    func discard(_ id: String) {
        lock.lock()
        defer { lock.unlock() }
        if approval?.id == id { approval = nil }
    }

    /// Lock and background: no approval survives, none can still be issued, and open prompts close.
    func invalidateAll() {
        lock.lock()
        latestTicket += 1
        approval = nil
        let contexts = openContexts
        openContexts = []
        lock.unlock()
        contexts.forEach { $0.invalidate() }
    }
}

@objc(LocalBiometricPlugin)
public class LocalBiometricPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "LocalBiometricPlugin"
    public let jsName = "LocalBiometric"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "verifyIdentity", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setCredentials", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getCredentials", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteCredentials", returnType: CAPPluginReturnPromise),
        // Hardware security methods for vault key protection
        CAPPluginMethod(name: "isHardwareSecurityAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "hasHardwareKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "generateHardwareKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "encryptWithHardwareKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "decryptWithHardwareKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "discardRevealApproval", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteHardwareKey", returnType: CAPPluginReturnPromise)
    ]

    @objc func isAvailable(_ call: CAPPluginCall) {
        os_log("[LocalBiometric] isAvailable called", log: logger, type: .debug)
        let context = LAContext()
        var error: NSError?
        var result: [String: Any] = [
            "isAvailable": false,
            "biometryType": 0
        ]

        let policy = LAPolicy.deviceOwnerAuthenticationWithBiometrics

        if context.canEvaluatePolicy(policy, error: &error) {
            result["isAvailable"] = true
            switch context.biometryType {
            case .touchID:
                result["biometryType"] = 1
            case .faceID:
                result["biometryType"] = 2
                os_log("[LocalBiometric] FaceID available", log: logger, type: .debug)
            case .opticID:
                result["biometryType"] = 4
            @unknown default:
                result["biometryType"] = 0
            }
        } else if let authError = error {
            result["errorCode"] = convertErrorCode(authError.code)
            result["errorMessage"] = authError.localizedDescription
            os_log("[LocalBiometric] isAvailable error: %{public}@", log: logger, type: .error, authError.localizedDescription)
        }

        os_log("[LocalBiometric] isAvailable result: %{public}@", log: logger, type: .debug, String(describing: result))
        call.resolve(result)
    }

    @objc func verifyIdentity(_ call: CAPPluginCall) {
        os_log("[LocalBiometric] verifyIdentity called", log: logger, type: .debug)
        let context = LAContext()
        let reason = call.getString("reason") ?? "Authenticate to continue"
        let useFallback = call.getBool("useFallback") ?? false

        let policy: LAPolicy = useFallback ? .deviceOwnerAuthentication : .deviceOwnerAuthenticationWithBiometrics

        _ = RevealApprovalStore.shared.begin(context)
        context.evaluatePolicy(policy, localizedReason: reason) { success, error in
            defer { RevealApprovalStore.shared.end(context) }
            if success {
                os_log("[LocalBiometric] verifyIdentity SUCCESS", log: logger, type: .debug)
                call.resolve()
            } else {
                let errorCode = (error as NSError?)?.code ?? 0
                os_log("[LocalBiometric] verifyIdentity FAILED: %{public}@", log: logger, type: .error, error?.localizedDescription ?? "unknown")
                call.reject(error?.localizedDescription ?? "Authentication failed", String(self.convertErrorCode(errorCode)))
            }
        }
    }

    @objc func setCredentials(_ call: CAPPluginCall) {
        os_log("[LocalBiometric] setCredentials called", log: logger, type: .debug)
        guard let server = call.getString("server"),
              let username = call.getString("username"),
              let password = call.getString("password") else {
            os_log("[LocalBiometric] setCredentials missing params", log: logger, type: .error)
            call.reject("Missing required parameters")
            return
        }

        // Use GenericPassword instead of InternetPassword for better simulator compatibility
        let deleteQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: server,
            kSecAttrAccount as String: username
        ]

        // Try to delete existing item first
        SecItemDelete(deleteQuery as CFDictionary)

        let addQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: server,
            kSecAttrAccount as String: username,
            kSecValueData as String: password.data(using: .utf8)!,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]

        let status = SecItemAdd(addQuery as CFDictionary, nil)
        if status == errSecSuccess {
            os_log("[LocalBiometric] setCredentials SUCCESS", log: logger, type: .debug)
            call.resolve()
        } else {
            os_log("[LocalBiometric] setCredentials FAILED: %{public}d", log: logger, type: .error, status)
            call.reject("Failed to store credentials: \(status)")
        }
    }

    @objc func getCredentials(_ call: CAPPluginCall) {
        os_log("[LocalBiometric] getCredentials called", log: logger, type: .debug)
        guard let server = call.getString("server") else {
            call.reject("Missing server parameter")
            return
        }

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: server,
            kSecMatchLimit as String: kSecMatchLimitOne,
            kSecReturnAttributes as String: true,
            kSecReturnData as String: true
        ]

        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)

        if status == errSecSuccess,
           let item = result as? [String: Any],
           let passwordData = item[kSecValueData as String] as? Data,
           let password = String(data: passwordData, encoding: .utf8),
           let username = item[kSecAttrAccount as String] as? String {
            os_log("[LocalBiometric] getCredentials SUCCESS", log: logger, type: .debug)
            call.resolve([
                "username": username,
                "password": password
            ])
        } else {
            os_log("[LocalBiometric] getCredentials FAILED: %{public}d", log: logger, type: .error, status)
            call.reject("Credentials not found")
        }
    }

    @objc func deleteCredentials(_ call: CAPPluginCall) {
        os_log("[LocalBiometric] deleteCredentials called", log: logger, type: .debug)
        guard let server = call.getString("server") else {
            call.reject("Missing server parameter")
            return
        }

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: server
        ]

        let status = SecItemDelete(query as CFDictionary)
        os_log("[LocalBiometric] deleteCredentials status: %{public}d", log: logger, type: .debug, status)
        call.resolve()
    }

    private func convertErrorCode(_ code: Int) -> Int {
        switch code {
        case LAError.biometryNotAvailable.rawValue:
            return 1
        case LAError.biometryLockout.rawValue:
            return 2
        case LAError.biometryNotEnrolled.rawValue:
            return 3
        case LAError.authenticationFailed.rawValue:
            return 10
        case LAError.userCancel.rawValue:
            return 16
        case LAError.passcodeNotSet.rawValue:
            return 14
        default:
            return 0
        }
    }

    // MARK: - Hardware Security Methods (vault key; requires a Secure Enclave device)

    /// Check if Secure Enclave hardware security is available
    /// Returns true only on real devices with Secure Enclave (not on simulator)
    @objc func isHardwareSecurityAvailable(_ call: CAPPluginCall) {
        os_log("[LocalBiometric] isHardwareSecurityAvailable called", log: logger, type: .debug)

        // On Apple Silicon Macs the iOS Simulator can access the host's Secure
        // Enclave, so `SecureEnclave.isAvailable` returns true even on the
        // simulator. That breaks onboarding because `evaluatePolicy` against
        // simulated Face ID is unreliable. Force false on the simulator so the
        // wallet falls back to password-only protection there.
        #if targetEnvironment(simulator)
        os_log("[LocalBiometric] Running on simulator, reporting hardware security as unavailable", log: logger, type: .debug)
        call.resolve(["available": false])
        #else
        let hasSecureEnclave = SecureEnclave.isAvailable

        os_log("[LocalBiometric] Secure Enclave available: %{public}@",
               log: logger, type: .debug,
               String(describing: hasSecureEnclave))

        call.resolve(["available": hasSecureEnclave])
        #endif
    }

    /// True when a vault-key wrapper of any generation can exist: a Secure Enclave vault key or a
    /// vault-key item. Unlock tries the hardware path only when this is true, so a doubtful answer
    /// is true.
    @objc func hasHardwareKey(_ call: CAPPluginCall) {
        os_log("[LocalBiometric] hasHardwareKey called", log: logger, type: .debug)

        let exists = !hardwareKeyTags().isEmpty || hasVaultKeyItem()

        os_log("[LocalBiometric] hasHardwareKey: %{public}@", log: logger, type: .debug, String(describing: exists))
        call.resolve(["exists": exists])
    }

    /// Kept for the cross-platform plugin contract. `encryptWithHardwareKey` makes its own item,
    /// so there is nothing to create here, and nothing may be deleted.
    @objc func generateHardwareKey(_ call: CAPPluginCall) {
        os_log("[LocalBiometric] generateHardwareKey called", log: logger, type: .debug)

        // Secure Enclave is required - no software fallback
        guard SecureEnclave.isAvailable else {
            os_log("[LocalBiometric] Secure Enclave not available, cannot generate hardware key", log: logger, type: .error)
            call.reject("Secure Enclave not available")
            return
        }
        call.resolve()
    }

    /// Store data in a new presence-gated Keychain item, after the owner authenticates, and resolve
    /// its handle. Each call writes a new item and never changes an existing one: JS prepares the
    /// protector of a new wallet before it commits and can discard it, and the wrapper that is
    /// stored now must still decrypt.
    @objc func encryptWithHardwareKey(_ call: CAPPluginCall) {
        os_log("[LocalBiometric] encryptWithHardwareKey called", log: logger, type: .debug)

        guard let data = call.getString("data") else {
            call.reject("Missing 'data' parameter")
            return
        }

        guard let dataBytes = data.data(using: .utf8) else {
            call.reject("Failed to encode data")
            return
        }

        let context = LAContext()
        let reason = promptReason(call.getString("reason"), fallback: "Set up wallet security")
        _ = RevealApprovalStore.shared.begin(context)
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, error in
            defer { RevealApprovalStore.shared.end(context) }
            if !success {
                self.rejectAuthentication(call, error)
                return
            }

            guard let wrapper = self.makeItemWrapper(dataBytes, context: context) else {
                call.reject("Failed to encrypt data")
                return
            }

            os_log("[LocalBiometric] encryptWithHardwareKey success", log: logger, type: .debug)
            call.resolve(["encrypted": wrapper])
        }
    }

    /// Decrypt a wrapper of any generation after the owner authenticates with Face ID, Touch ID or
    /// the device passcode.
    /// A wrapper of an older generation also resolves `rewrapped`: the handle of a new Keychain item,
    /// verified with the same authentication, for the caller to persist. If that item cannot be made,
    /// the decrypt resolves without `rewrapped` and the caller keeps the older wrapper.
    /// The older key is kept in this call. App storage is UserDefaults, so reading the replacement
    /// back does not prove it reached disk, and a lost write after deleting the key would strand the
    /// wallet. A later decrypt of the new handle deletes it (see removeReplacedWrappers).
    @objc func decryptWithHardwareKey(_ call: CAPPluginCall) {
        os_log("[LocalBiometric] decryptWithHardwareKey called", log: logger, type: .debug)

        guard let encrypted = call.getString("encrypted") else {
            call.reject("Missing 'encrypted' parameter")
            return
        }

        let wrapper: VaultWrapper
        if encrypted.hasPrefix(kItemWrapperPrefix) {
            // The id must be the canonical text of a UUID, so a handle names exactly one item.
            let id = String(encrypted.dropFirst(kItemWrapperPrefix.count))
            guard let uuid = UUID(uuidString: id), uuid.uuidString == id else {
                call.reject("Invalid wrapper")
                return
            }
            wrapper = .item(id: id)
        } else if encrypted.hasPrefix(kPresenceWrapperPrefix) {
            let parts = encrypted.dropFirst(kPresenceWrapperPrefix.count).split(separator: ":")
            guard parts.count == 2 else {
                call.reject("Invalid wrapper")
                return
            }
            guard let encryptedData = Data(base64Encoded: String(parts[1])) else {
                call.reject("Invalid base64 data")
                return
            }
            wrapper = .presence(tag: kPresenceKeyTagPrefix + String(parts[0]), payload: encryptedData)
        } else {
            guard let encryptedData = Data(base64Encoded: encrypted) else {
                call.reject("Invalid base64 data")
                return
            }
            wrapper = .legacy(payload: encryptedData)
        }
        let isLegacy: Bool
        switch wrapper {
        case .legacy:
            isLegacy = true
        case .presence, .item:
            isLegacy = false
        }

        let allowRewrap = call.getBool("rewrap") ?? true
        let revealPublicKey = call.getString("revealHotKeyPublicKey")
        let reason = revealPublicKey == nil
            ? promptReason(call.getString("reason"), fallback: kFallbackReason)
            : kRevealHotKeyReason

        // A fresh context per call, never kept, so one approval never covers a later decrypt.
        let context = LAContext()
        let ticket = RevealApprovalStore.shared.begin(context)
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, error in
            defer { RevealApprovalStore.shared.end(context) }
            // With no device passcode there is no prompt to show for a legacy wrapper, and refusing
            // would leave that wallet with only the reset path.
            let noPasscode = isLegacy && (error as NSError?)?.code == LAError.passcodeNotSet.rawValue
            if !success && !noPasscode {
                self.rejectAuthentication(call, error)
                return
            }

            let decryptedOrNil: Data?
            var itemId: String?
            switch wrapper {
            case .legacy(let payload):
                decryptedOrNil = self.unwrap(payload, tag: kLegacyKeyTag, context: context)
            case .presence(let tag, let payload):
                decryptedOrNil = self.unwrap(payload, tag: tag, context: context)
            case .item(let id):
                let (status, data) = self.readVaultKeyItem(id: id, context: context)
                guard status == errSecSuccess else {
                    self.rejectItemRead(call, status)
                    return
                }
                decryptedOrNil = data
                itemId = id
            }
            guard let decrypted = decryptedOrNil,
                  let decryptedString = String(data: decrypted, encoding: .utf8) else {
                call.reject("Failed to decrypt data")
                return
            }

            var response: [String: Any] = ["decrypted": decryptedString]
            // A replacement needs the authentication: without a device passcode (legacy only) no
            // presence-gated item can be made, so that wallet keeps its legacy wrapper.
            // JS passes `rewrap: false` when its migration attempts for this app version are used.
            if itemId == nil, success, allowRewrap {
                if let rewrapped = self.makeItemWrapper(decrypted, context: context) {
                    response["rewrapped"] = rewrapped
                } else {
                    // The older wrapper stays in use. JS reports the failed attempt.
                    response["rewrapFailed"] = true
                }
            }
            if success, let publicKey = revealPublicKey {
                // Superseded, locked or backgrounded since the prompt began: end the reveal here,
                // so HotKey cannot put up a second prompt for it.
                guard let approval = RevealApprovalStore.shared.issue(ticket: ticket, publicKeyHex: publicKey) else {
                    call.reject("Authentication expired. Try again.", "APPROVAL_EXPIRED")
                    return
                }
                response["revealApproval"] = approval
            }

            os_log("[LocalBiometric] decryptWithHardwareKey success", log: logger, type: .debug)
            call.resolve(response)
            if let itemId {
                self.removeReplacedWrappers(keeping: itemId)
            }
        }
    }

    /// With `approval`, drop that one. Without it (lock), drop everything and close open prompts.
    @objc func discardRevealApproval(_ call: CAPPluginCall) {
        if let approval = call.getString("approval") {
            RevealApprovalStore.shared.discard(approval)
        } else {
            RevealApprovalStore.shared.invalidateAll()
        }
        call.resolve()
    }

    /// Delete every vault-key wrapper of every generation: the Secure Enclave keys and all items of
    /// the vault-key service.
    @objc func deleteHardwareKey(_ call: CAPPluginCall) {
        os_log("[LocalBiometric] deleteHardwareKey called", log: logger, type: .debug)
        RevealApprovalStore.shared.invalidateAll()
        hardwareKeyTags().forEach { deleteKey(tag: $0) }
        let status = SecItemDelete([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: kVaultKeyItemService
        ] as CFDictionary)
        os_log("[LocalBiometric] delete vault-key items status: %{public}d", log: logger, type: .debug, status)
        call.resolve()
    }

    // MARK: - Helper Methods

    private func rejectAuthentication(_ call: CAPPluginCall, _ error: Error?) {
        os_log("[LocalBiometric] authentication failed: %{public}@", log: logger, type: .error, error?.localizedDescription ?? "unknown")
        switch (error as NSError?)?.code {
        case LAError.userCancel.rawValue, LAError.systemCancel.rawValue, LAError.appCancel.rawValue:
            call.reject("Authentication cancelled", "USER_CANCELLED")
        case LAError.authenticationFailed.rawValue:
            call.reject("Authentication failed", "AUTH_FAILED")
        default:
            call.reject("Authentication failed: \(error?.localizedDescription ?? "unknown")")
        }
    }

    /// Tags of the vault keys in the keychain: the legacy key and any presence-gated keys.
    private func hardwareKeyTags() -> [String] {
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecMatchLimit as String: kSecMatchLimitAll,
            kSecReturnAttributes as String: true
        ]
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let items = result as? [[String: Any]] else {
            return []
        }
        return items.compactMap { item in
            guard let data = item[kSecAttrApplicationTag as String] as? Data,
                  let tag = String(data: data, encoding: .utf8),
                  tag == kLegacyKeyTag || tag.hasPrefix(kPresenceKeyTagPrefix) else {
                return nil
            }
            return tag
        }
    }

    private func deleteKey(tag: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag.data(using: .utf8)!
        ]
        let status = SecItemDelete(query as CFDictionary)
        os_log("[LocalBiometric] deleteKey status: %{public}d", log: logger, type: .debug, status)
    }

    private func loadPrivateKey(tag: String, context: LAContext) -> SecKey? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag.data(using: .utf8)!,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecUseAuthenticationContext as String: context,
            kSecReturnRef as String: true
        ]
        var keyRef: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &keyRef)
        guard status == errSecSuccess, let key = keyRef else {
            os_log("[LocalBiometric] Failed to get private key: %{public}d", log: logger, type: .error, status)
            return nil
        }
        return (key as! SecKey)
    }

    // MARK: - Keychain-item wrappers (current generation)

    /// Store `data` in a new vault-key item and return its handle only after the item, read back
    /// with the same authenticated context, holds the same bytes. On failure the new item is removed.
    ///
    /// The item needs Face ID, Touch ID or the passcode for every read. `.userPresence` and not
    /// `.biometryCurrentSet`: the latter dies when biometrics are re-enrolled, which would leave a
    /// biometric wallet with only the reset path. The read-back passes the context that the caller
    /// evaluated, so it shows no second prompt.
    private func makeItemWrapper(_ data: Data, context: LAContext) -> String? {
        var accessError: Unmanaged<CFError>?
        guard let accessControl = SecAccessControlCreateWithFlags(
            kCFAllocatorDefault,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            .userPresence,
            &accessError
        ) else {
            os_log("[LocalBiometric] Failed to create access control: %{public}@", log: logger, type: .error, accessError?.takeRetainedValue().localizedDescription ?? "unknown")
            return nil
        }

        let id = UUID().uuidString
        let attributes: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: kVaultKeyItemService,
            kSecAttrAccount as String: id,
            kSecAttrSynchronizable as String: false,
            kSecAttrAccessControl as String: accessControl,
            kSecValueData as String: data
        ]
        let addStatus = SecItemAdd(attributes as CFDictionary, nil)
        guard addStatus == errSecSuccess else {
            os_log("[LocalBiometric] Failed to add vault-key item: %{public}d", log: logger, type: .error, addStatus)
            return nil
        }

        let (readStatus, readBack) = readVaultKeyItem(id: id, context: context)
        guard readStatus == errSecSuccess, readBack == data else {
            os_log("[LocalBiometric] New wrapper failed verification: %{public}d", log: logger, type: .error, readStatus)
            deleteVaultKeyItem(id: id)
            return nil
        }
        return kItemWrapperPrefix + id
    }

    /// Read the data of a vault-key item. `context` must be evaluated already, so the read shows no
    /// prompt of its own.
    private func readVaultKeyItem(id: String, context: LAContext) -> (OSStatus, Data?) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: kVaultKeyItemService,
            kSecAttrAccount as String: id,
            kSecMatchLimit as String: kSecMatchLimitOne,
            kSecUseAuthenticationContext as String: context,
            kSecReturnData as String: true
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        return (status, result as? Data)
    }

    private func rejectItemRead(_ call: CAPPluginCall, _ status: OSStatus) {
        os_log("[LocalBiometric] vault-key item read failed: %{public}d", log: logger, type: .error, status)
        switch status {
        case errSecItemNotFound:
            call.reject("Failed to decrypt data", "KEY_NOT_FOUND")
        case errSecInteractionNotAllowed:
            call.reject("Failed to decrypt data while the device is locked", "DEVICE_LOCKED")
        case errSecUserCanceled:
            call.reject("Authentication cancelled", "USER_CANCELLED")
        case errSecAuthFailed:
            call.reject("Authentication failed", "AUTH_FAILED")
        default:
            call.reject("Failed to decrypt data")
        }
    }

    private func deleteVaultKeyItem(id: String) {
        let status = SecItemDelete([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: kVaultKeyItemService,
            kSecAttrAccount as String: id
        ] as CFDictionary)
        os_log("[LocalBiometric] deleteVaultKeyItem status: %{public}d", log: logger, type: .debug, status)
    }

    /// A context that refuses to show UI. The attribute queries below read no item data, so they
    /// need no authentication; this context makes sure that they never prompt.
    private func nonInteractiveContext() -> LAContext {
        let context = LAContext()
        context.interactionNotAllowed = true
        return context
    }

    /// True when a vault-key item can exist. Only errSecItemNotFound gives false.
    /// errSecInteractionNotAllowed means that an item matched but needs UI. Any other status
    /// means that the Keychain did not answer, and that also counts as true: a false answer
    /// makes Unlock skip the hardware path, which locks a wallet that has no password. A true
    /// answer for a wallet with no item only costs one failed hardware unlock.
    private func hasVaultKeyItem() -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: kVaultKeyItemService,
            kSecMatchLimit as String: kSecMatchLimitOne,
            kSecUseAuthenticationContext as String: nonInteractiveContext(),
            kSecReturnAttributes as String: true
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        return status != errSecItemNotFound
    }

    /// The creation date of each vault-key item, by item id. Nil when the Keychain does not answer.
    private func vaultKeyItemCreationDates() -> [String: Date]? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: kVaultKeyItemService,
            kSecMatchLimit as String: kSecMatchLimitAll,
            kSecUseAuthenticationContext as String: nonInteractiveContext(),
            kSecReturnAttributes as String: true
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return [:] }
        guard status == errSecSuccess, let items = result as? [[String: Any]] else { return nil }
        var dates: [String: Date] = [:]
        for item in items {
            if let id = item[kSecAttrAccount as String] as? String,
               let created = item[kSecAttrCreationDate as String] as? Date {
                dates[id] = created
            }
        }
        return dates
    }

    /// Delete the wrappers that the item `keptId` replaced: the Secure Enclave keys of the older
    /// generations, and every other vault-key item that was made before it. Best-effort; a failure
    /// leaves them for a later call and never fails the decrypt.
    ///
    /// JS presented the handle of `keptId`, so JS stored it. Two rules keep a stored wrapper safe:
    /// - Nothing is deleted unless `keptId` was made before this process started. The handle was
    ///   then read from storage after a restart, so a lost UserDefaults write cannot bring back an
    ///   older wrapper whose key is gone.
    /// - An item made after `keptId` is kept. It can be the protector of a new wallet that JS
    ///   prepared and did not commit yet.
    private func removeReplacedWrappers(keeping keptId: String) {
        guard let processStart = midenProcessStartDate,
              let dates = vaultKeyItemCreationDates(),
              let keptCreated = dates[keptId],
              keptCreated < processStart else {
            return
        }
        hardwareKeyTags().forEach { deleteKey(tag: $0) }
        for (id, created) in dates where id != keptId && created < keptCreated {
            deleteVaultKeyItem(id: id)
        }
    }

    // MARK: - Secure Enclave wrappers (older generations, read-only)

    private func unwrap(_ wrapped: Data, tag: String, context: LAContext) -> Data? {
        guard wrapped.count > 65 + 12 + 16 else { return nil }

        let keyAttributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeyClass as String: kSecAttrKeyClassPublic,
            kSecAttrKeySizeInBits as String: 256
        ]
        var error: Unmanaged<CFError>?
        guard let ephemeralPublicKey = SecKeyCreateWithData(
                  Data(wrapped.prefix(65)) as CFData, keyAttributes as CFDictionary, &error
              ),
              let privateKey = loadPrivateKey(tag: tag, context: context),
              let sharedSecret = SecKeyCopyKeyExchangeResult(
                  privateKey, .ecdhKeyExchangeStandard, ephemeralPublicKey, [:] as CFDictionary, &error
              ) as Data? else {
            os_log("[LocalBiometric] unwrap failed: %{public}@", log: logger, type: .error, error?.takeRetainedValue().localizedDescription ?? "unknown")
            return nil
        }

        return aesGCMDecrypt(
            data: Data(wrapped.dropFirst(65 + 12)),
            key: deriveAESKey(from: sharedSecret),
            iv: Data(wrapped.dropFirst(65).prefix(12))
        )
    }

    private func deriveAESKey(from sharedSecret: Data) -> Data {
        var hash = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
        sharedSecret.withUnsafeBytes { ptr in
            _ = CC_SHA256(ptr.baseAddress, CC_LONG(sharedSecret.count), &hash)
        }
        return Data(hash)
    }

    private func aesGCMDecrypt(data: Data, key: Data, iv: Data) -> Data? {
        guard #available(iOS 13.0, *) else { return nil }

        do {
            let symmetricKey = SymmetricKey(data: key)
            let nonce = try AES.GCM.Nonce(data: iv)
            // Split ciphertext and tag (tag is last 16 bytes)
            let ciphertext = data.dropLast(16)
            let tag = data.suffix(16)
            let sealedBox = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
            return try AES.GCM.open(sealedBox, using: symmetricKey)
        } catch {
            os_log("[LocalBiometric] AES-GCM decrypt error: %{public}@", log: logger, type: .error, error.localizedDescription)
            return nil
        }
    }

}
