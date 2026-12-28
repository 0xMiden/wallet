package com.miden.wallet

import android.os.Build
import android.security.keystore.StrongBoxUnavailableException
import androidx.biometric.BiometricManager
import java.math.BigInteger

/// Raised when the wrapper key exists but cannot decrypt the blob: a legacy
/// blob that no OAEP parameter set of the current OS/key authorization
/// opens (e.g. an MGF1-SHA-256 blob whose key lost that authorization in an
/// OS upgrade), or an AES-GCM blob whose tag does not verify. This is a
/// blob/key mismatch, NOT a hardware failure. JS gets UNWRAP_FAILED, so it
/// reads as "rotate the hot key", never as defective secure hardware.
class UnwrapFailedException(message: String, cause: Throwable?) : Exception(message, cause)

/// The four wire formats of a native hot-key blob. `legacy` formats are
/// wrapped under a Keystore RSA key (read-only now). The other formats are
/// wrapped under a Keystore AES-256-GCM key.
enum class HotKeyBlobFormat(val falcon: Boolean, val legacy: Boolean) {
    LEGACY_ECDSA(falcon = false, legacy = true),
    LEGACY_FALCON(falcon = true, legacy = true),
    AES_ECDSA(falcon = false, legacy = false),
    AES_FALCON(falcon = true, legacy = false)
}

/// A blob that passed the strict parse. `suffix` is the base64 tag text as it
/// is in the blob; the Keystore alias is derived from it.
class ParsedHotKeyBlob(val format: HotKeyBlobFormat, val suffix: String, val payload: ByteArray) {
    val alias: String get() = HotKeyLogic.aliasFor(format, suffix)
}

/// Pure logic split out of HotKeyPlugin so it is coverable by plain JUnit
/// tests (no Android Keystore, emulator, or Robolectric): wire-format
/// parsing/bounds, scalar validation, reject-code classification and prompt
/// authenticators. Nothing in here may touch Android runtime APIs (Log,
/// Base64, Keystore) - the only Android references are `is`-checks against
/// exception TYPES, which load fine from the unit-test android.jar stubs, and
/// compile-time constants (API levels, authenticator flags). Base64 decoding is injected for the
/// same reason (android.util.Base64 in the plugin, java.util.Base64 in tests).
object HotKeyLogic {
    const val KEY_ALIAS_PREFIX = "com.miden.wallet.hot."

    /// Authenticators for every hot-key prompt, the CryptoObject-carrying
    /// legacy unwrap and the CryptoObject-less reveal gate alike: androidx
    /// rejects CryptoObject + DEVICE_CREDENTIAL below API 30 and does not
    /// support BIOMETRIC_STRONG|DEVICE_CREDENTIAL at all on API 28-29, so
    /// those two releases (the oldest the app runs on) stay biometric-only
    /// with a negative button. The constants inline at compile time, so this
    /// stays callable from plain JUnit.
    fun promptAuthenticators(sdkInt: Int): Int =
        if (sdkInt >= Build.VERSION_CODES.R) {
            BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL
        } else {
            BiometricManager.Authenticators.BIOMETRIC_STRONG
        }

    // Wire formats. The plugin enforces the bounds before any decode, so a
    // hostile JS caller cannot force large native allocations or address
    // arbitrary Keystore aliases.
    //
    //   legacy ECDSA  <suffix>:<payload>             payload = RSA-2048 OAEP (256 bytes)
    //   legacy Falcon falcon:<suffix>:<payload>      payload = OAEP(AES key) || nonce || GCM(secret)
    //   AES ECDSA     v2:<suffix>:<payload>          payload = nonce || GCM(secret) (60 bytes)
    //   AES Falcon    falcon:v2:<suffix>:<payload>   payload = nonce || GCM(secret) (1309 bytes)
    //
    // <suffix> is base64 of 16 random bytes (24 characters). A legacy suffix
    // is always 24 characters, so a legacy blob can never start with "v2:"
    // or "falcon:v2:". The marker is the only thing that selects the format.
    const val TAG_SUFFIX_BYTES = 16
    const val RSA_PAYLOAD_BYTES = 256
    const val MAX_CIPHERTEXT_CHARS = 512
    const val FALCON_PREFIX = "falcon:"
    const val FALCON_KEY_ALIAS_PREFIX = KEY_ALIAS_PREFIX + "falcon."
    const val ECDSA_SECRET_BYTES = 32
    const val FALCON_SECRET_BYTES = 1281
    const val FALCON_NONCE_BYTES = 12
    const val FALCON_AUTH_TAG_BYTES = 16
    private const val FALCON_PAYLOAD_BYTES = RSA_PAYLOAD_BYTES + FALCON_NONCE_BYTES +
        FALCON_SECRET_BYTES + FALCON_AUTH_TAG_BYTES
    const val MAX_FALCON_CIPHERTEXT_CHARS = 2200

    // AES-256-GCM wrap. The Keystore makes the 12-byte nonce; the tag is 128 bits.
    const val AES_VERSION_MARKER = "v2"
    const val AES_BLOB_PREFIX = AES_VERSION_MARKER + ":"
    const val AES_FALCON_BLOB_PREFIX = FALCON_PREFIX + AES_BLOB_PREFIX
    const val AES_KEY_ALIAS_PREFIX = KEY_ALIAS_PREFIX + "aes."
    const val AES_FALCON_KEY_ALIAS_PREFIX = AES_KEY_ALIAS_PREFIX + "falcon."
    const val AES_NONCE_BYTES = 12
    const val AES_TAG_BYTES = 16
    const val AES_ECDSA_PAYLOAD_BYTES = AES_NONCE_BYTES + ECDSA_SECRET_BYTES + AES_TAG_BYTES
    const val AES_FALCON_PAYLOAD_BYTES = AES_NONCE_BYTES + FALCON_SECRET_BYTES + AES_TAG_BYTES

    /// Stable reject codes shared by the sign/reveal error mapping — see
    /// HotKeyPlugin.rejectClassified for the JS-facing messages:
    ///   BAD_CIPHERTEXT   — wire-format violation, nothing was attempted
    ///   UNWRAP_FAILED    — key exists but can't decrypt this blob (no allowed
    ///                      OAEP params, or the AES-GCM tag does not verify)
    ///                      → remedy is hot-key rotation, NOT a hardware report
    ///   KEY_INVALIDATED  — Keystore invalidated the key (e.g. legacy
    ///                      auth-bound key after biometric re-enrollment) →
    ///                      remedy is also rotation
    ///   HARDWARE_UNAVAILABLE — Keystore/StrongBox genuinely unusable
    ///   GENERIC          — everything else (no stable code attached)
    enum class RejectCode { BAD_CIPHERTEXT, UNWRAP_FAILED, KEY_INVALIDATED, HARDWARE_UNAVAILABLE, GENERIC }

    enum class WrapFormat(val wire: String) {
        AES_V2("aes_v2"),
        LEGACY_RSA("legacy_rsa"),
        UNKNOWN("unknown")
    }

    enum class OpStage(val wire: String) {
        PARSE("parse"),
        KEYSTORE_LOAD("keystore_load"),
        GET_KEY("get_key"),
        CIPHER_INIT("cipher_init"),
        CIPHER_FINAL("cipher_final"),
        OTHER("other")
    }

    enum class HardwareClass(val wire: String) {
        STRONGBOX_UNAVAILABLE("strongbox_unavailable"),
        KEYSTORE_EXCEPTION("keystore_exception"),
        PROVIDER_EXCEPTION("provider_exception"),
        NO_SUCH_ALGORITHM("no_such_algorithm"),
        NO_SUCH_PROVIDER("no_such_provider"),
        MESSAGE_MATCH("message_match")
    }

    enum class KeystoreTransient(val wire: String) {
        TRUE("true"),
        FALSE("false"),
        UNAVAILABLE("unavailable")
    }

    fun wrapFormatOf(format: HotKeyBlobFormat?): WrapFormat = when {
        format == null -> WrapFormat.UNKNOWN
        format.legacy -> WrapFormat.LEGACY_RSA
        else -> WrapFormat.AES_V2
    }

    /// Select the wire format from the prefix only. This reads at most the
    /// first 10 characters and does not validate the rest.
    fun detectFormat(ct: String): HotKeyBlobFormat = when {
        ct.startsWith(AES_FALCON_BLOB_PREFIX) -> HotKeyBlobFormat.AES_FALCON
        ct.startsWith(FALCON_PREFIX) -> HotKeyBlobFormat.LEGACY_FALCON
        ct.startsWith(AES_BLOB_PREFIX) -> HotKeyBlobFormat.AES_ECDSA
        else -> HotKeyBlobFormat.LEGACY_ECDSA
    }

    /// Strict parse of all four wire formats. The length bound applies before
    /// any other work, and the decoder runs only on input that passed the
    /// bound. Every fault throws IllegalArgumentException (BAD_CIPHERTEXT).
    fun parseBlob(ct: String, decodeB64: (String) -> ByteArray): ParsedHotKeyBlob {
        val format = detectFormat(ct)
        val maxChars = if (format.falcon) MAX_FALCON_CIPHERTEXT_CHARS else MAX_CIPHERTEXT_CHARS
        if (ct.length > maxChars) {
            throw IllegalArgumentException("Hot-key ciphertext too large")
        }
        return if (format.legacy) parseLegacy(ct, format, decodeB64) else parseAes(ct, format, decodeB64)
    }

    /// Legacy parse. Its rules are the rules of the builds that wrote legacy
    /// blobs; keep them as they are, so every stored legacy blob stays valid.
    private fun parseLegacy(
        ct: String,
        format: HotKeyBlobFormat,
        decodeB64: (String) -> ByteArray
    ): ParsedHotKeyBlob {
        val parts = ct.removePrefix(FALCON_PREFIX).split(":", limit = 2)
        if (parts.size != 2 || parts[0].isEmpty()) {
            throw IllegalArgumentException("Malformed hot-key ciphertext")
        }
        val suffix = decodeB64(parts[0])
        if (suffix.size != TAG_SUFFIX_BYTES) {
            throw IllegalArgumentException("Malformed hot-key ciphertext tag")
        }
        val payload = decodeB64(parts[1])
        val expectedSize = if (format.falcon) FALCON_PAYLOAD_BYTES else RSA_PAYLOAD_BYTES
        if (payload.size != expectedSize) {
            throw IllegalArgumentException("Malformed hot-key ciphertext payload")
        }
        return ParsedHotKeyBlob(format, parts[0], payload)
    }

    /// AES parse. Each segment must have its exact base64 length and only
    /// base64 characters before the decoder sees it.
    private fun parseAes(
        ct: String,
        format: HotKeyBlobFormat,
        decodeB64: (String) -> ByteArray
    ): ParsedHotKeyBlob {
        val body = ct.substring(if (format.falcon) AES_FALCON_BLOB_PREFIX.length else AES_BLOB_PREFIX.length)
        val parts = body.split(":")
        if (parts.size != 2) {
            throw IllegalArgumentException("Malformed hot-key ciphertext")
        }
        val suffixText = parts[0]
        val payloadText = parts[1]
        val payloadBytes = aesPayloadBytes(format.falcon)
        if (suffixText.length != base64Chars(TAG_SUFFIX_BYTES) || !isStrictBase64(suffixText)) {
            throw IllegalArgumentException("Malformed hot-key ciphertext tag")
        }
        if (payloadText.length != base64Chars(payloadBytes) || !isStrictBase64(payloadText)) {
            throw IllegalArgumentException("Malformed hot-key ciphertext payload")
        }
        if (decodeB64(suffixText).size != TAG_SUFFIX_BYTES) {
            throw IllegalArgumentException("Malformed hot-key ciphertext tag")
        }
        val payload = decodeB64(payloadText)
        if (payload.size != payloadBytes) {
            throw IllegalArgumentException("Malformed hot-key ciphertext payload")
        }
        return ParsedHotKeyBlob(format, suffixText, payload)
    }

    /// Build an AES-format blob from the base64 suffix and base64 payload.
    fun packAesBlob(falcon: Boolean, suffix: String, payloadB64: String): String =
        (if (falcon) AES_FALCON_BLOB_PREFIX else AES_BLOB_PREFIX) + suffix + ":" + payloadB64

    /// Keystore alias of a legacy RSA wrapper key.
    fun legacyAliasFor(falcon: Boolean, suffix: String): String =
        (if (falcon) FALCON_KEY_ALIAS_PREFIX else KEY_ALIAS_PREFIX) + suffix

    /// Keystore alias of an AES wrapper key. Base64 has no '.', so this
    /// namespace never overlaps the legacy one for any suffix.
    fun aesAliasFor(falcon: Boolean, suffix: String): String =
        (if (falcon) AES_FALCON_KEY_ALIAS_PREFIX else AES_KEY_ALIAS_PREFIX) + suffix

    /// Every Keystore alias that a hot key with this suffix can have: the
    /// legacy RSA one and the AES one. Deleting the key removes both.
    fun wrapperAliasesFor(falcon: Boolean, suffix: String): List<String> =
        listOf(legacyAliasFor(falcon, suffix), aesAliasFor(falcon, suffix))

    fun aliasFor(format: HotKeyBlobFormat, suffix: String): String =
        if (format.legacy) legacyAliasFor(format.falcon, suffix) else aesAliasFor(format.falcon, suffix)

    fun secretBytes(falcon: Boolean): Int = if (falcon) FALCON_SECRET_BYTES else ECDSA_SECRET_BYTES

    fun aesPayloadBytes(falcon: Boolean): Int = if (falcon) AES_FALCON_PAYLOAD_BYTES else AES_ECDSA_PAYLOAD_BYTES

    /// Length of padded base64 text for `bytes` bytes.
    fun base64Chars(bytes: Int): Int = ((bytes + 2) / 3) * 4

    /// True for padded standard base64 text: only A-Z, a-z, 0-9, '+', '/',
    /// and at most two '=' at the end. No whitespace and no line breaks.
    fun isStrictBase64(s: String): Boolean {
        if (s.isEmpty() || s.length % 4 != 0) return false
        val padding = when {
            s.endsWith("==") -> 2
            s.endsWith("=") -> 1
            else -> 0
        }
        for (i in 0 until s.length - padding) {
            val c = s[i]
            val ok = c in 'A'..'Z' || c in 'a'..'z' || c in '0'..'9' || c == '+' || c == '/'
            if (!ok) return false
        }
        return true
    }

    /// The rejection-sampling predicate for a secp256k1 private scalar:
    /// valid iff 1 <= d < n. Used both at generate time (loop until the
    /// sampled bytes satisfy it) and re-checked at sign time.
    fun isValidScalar(d: BigInteger, n: BigInteger): Boolean = d.signum() != 0 && d < n

    /// Human-readable form for reject messages: never leaks a bare "null"
    /// (newer android.security.KeyStoreExceptions carry a numeric code and a
    /// null message).
    fun describeThrowable(e: Throwable?): String {
        if (e == null) return "unknown error"
        val msg = e.message
        return if (msg.isNullOrEmpty()) e.javaClass.simpleName else "${e.javaClass.simpleName}: $msg"
    }

    /// Shared sign/reveal error classification (order matters and mirrors the
    /// original rejectClassified dispatch: a wire-format fault or an
    /// UnwrapFailedException must win over the hardware heuristic, because
    /// both routinely CARRY Keystore exceptions as their cause).
    fun classify(e: Exception): RejectCode = when {
        e is IllegalArgumentException -> RejectCode.BAD_CIPHERTEXT
        e is UnwrapFailedException -> RejectCode.UNWRAP_FAILED
        e is javax.crypto.AEADBadTagException -> RejectCode.UNWRAP_FAILED
        e is android.security.keystore.KeyPermanentlyInvalidatedException -> RejectCode.KEY_INVALIDATED
        isHardwareUnavailable(e) -> RejectCode.HARDWARE_UNAVAILABLE
        else -> RejectCode.GENERIC
    }

    private fun causeChain(e: Throwable): Sequence<Throwable> = sequence {
        val seen = java.util.Collections.newSetFromMap(java.util.IdentityHashMap<Throwable, Boolean>())
        var cause: Throwable? = e
        while (cause != null && seen.add(cause)) {
            yield(cause)
            cause = cause.cause
        }
    }

    /// Return the closed hardware-unavailable cause class for the first matching
    /// link in the cause chain, or null when no link matches.
    fun hardwareUnavailableClass(e: Throwable): HardwareClass? {
        for (cause in causeChain(e)) {
            if (cause is StrongBoxUnavailableException) return HardwareClass.STRONGBOX_UNAVAILABLE
            if (cause is java.security.NoSuchAlgorithmException) return HardwareClass.NO_SUCH_ALGORITHM
            if (cause is java.security.NoSuchProviderException) return HardwareClass.NO_SUCH_PROVIDER
            val name = cause.javaClass.name
            if (name.contains("StrongBox")) return HardwareClass.STRONGBOX_UNAVAILABLE
            if (name.contains("KeyStoreException")) return HardwareClass.KEYSTORE_EXCEPTION
            if (name.contains("ProviderException")) return HardwareClass.PROVIDER_EXCEPTION
            val msg = cause.message ?: ""
            if (msg.contains("INCOMPATIBLE_MGF_DIGEST") ||
                msg.contains("Keymaster") ||
                msg.contains("Keystore") ||
                msg.contains("StrongBox")
            ) {
                return HardwareClass.MESSAGE_MATCH
            }
        }
        return null
    }

    /// Report whether an android.security.KeyStoreException in the cause chain
    /// is marked transient (API >= 33). The predicate is injected so this stays
    /// plain-JUnit-testable without android.security.KeyStoreException runtime stubs.
    fun keystoreTransient(
        e: Throwable,
        sdkInt: Int,
        isTransientFailure: (Throwable) -> Boolean?
    ): KeystoreTransient {
        if (sdkInt < Build.VERSION_CODES.TIRAMISU) return KeystoreTransient.UNAVAILABLE
        for (cause in causeChain(e)) {
            val transient = isTransientFailure(cause)
            if (transient != null) {
                return if (transient) KeystoreTransient.TRUE else KeystoreTransient.FALSE
            }
        }
        return KeystoreTransient.UNAVAILABLE
    }

    /// Classify a caught exception as "secure hardware genuinely unusable"
    /// (Keystore/Keymaster/StrongBox failure) vs an ordinary error. Walks the
    /// cause chain because Keymaster errors surface wrapped — e.g. an
    /// android.security.KeyStoreException (INCOMPATIBLE_MGF_DIGEST and friends)
    /// arrives as the cause of a ProviderException / crypto exception thrown from
    /// cipher.doFinal or key generation. Matches by class-name substring and
    /// message so we don't have to import every vendor-specific exception type.
    fun isHardwareUnavailable(e: Throwable): Boolean = hardwareUnavailableClass(e) != null
}
