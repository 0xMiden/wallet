package com.miden.wallet

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.security.keystore.UserNotAuthenticatedException
import android.util.Base64
import android.util.Log
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.bouncycastle.asn1.sec.SECNamedCurves
import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.params.ECDomainParameters
import org.bouncycastle.crypto.params.ECPrivateKeyParameters
import org.bouncycastle.crypto.signers.ECDSASigner
import org.bouncycastle.crypto.signers.HMacDSAKCalculator
import org.bouncycastle.jcajce.provider.digest.Keccak
import org.bouncycastle.math.ec.ECAlgorithms
import org.bouncycastle.math.ec.ECPoint
import java.math.BigInteger
import java.security.KeyStore
import java.security.PrivateKey
import java.security.ProviderException
import java.security.SecureRandom
import java.security.spec.MGF1ParameterSpec
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.OAEPParameterSpec
import javax.crypto.spec.PSource
import javax.crypto.spec.SecretKeySpec

// Per-account Guardian "hot" signing key (3-key migration, Phase 4b — Android
// counterpart of ios/App/App/HotKeyPlugin.swift).
//
// SECURITY MODEL — hardware-WRAPPED at rest, not hardware-held signing. The
// signing secret is generated in app memory, wrapped under a non-exportable
// Keystore key, and unwrapped back into app memory for every sign/reveal.
// The Keystore guarantee covers the wrapper key only; the plaintext secret
// is in the app process for a short time and is zeroed best-effort. Do not
// describe this key to users or servers as "never leaves secure hardware",
// and do not treat publicKeyHex as an attestation of hardware backing.
//
// CURRENT WRAP (all new keys): a per-account Keystore AES-256-GCM key.
//   - Alias "com.miden.wallet.hot.aes.<b64-suffix>" (ECDSA) or
//     "com.miden.wallet.hot.aes.falcon.<b64-suffix>" (Falcon).
//   - StrongBox first, then TEE on any failure. The KeyInfo of the key must
//     show StrongBox or TEE; a software-backed key is refused as
//     HARDWARE_UNAVAILABLE (the JS facade then uses its software key with the
//     honest weaker contract). A present StrongBox that fails is reported to
//     JS as strongBoxError.
//   - NOT auth-bound: guardian sync signs on the ~3s AutoSync tick, so
//     per-use auth would loop BiometricPrompt (see generateAesWrapperKey).
//     revealHotKey (but not sign) demands fresh user presence through
//     BiometricPrompt before it returns the secret.
//   - The Keystore makes the 12-byte nonce; the tag is 128 bits. The blob is
//     "v2:<b64-suffix>:<b64(nonce || ciphertext || tag)>", with the prefix
//     "falcon:" in front for Falcon. AES-GCM has no payload limit, so Falcon
//     needs no envelope. Each new blob is decrypted through the normal read
//     path before it goes to JS, so JS never gets a blob that was not proven.
//
// LEGACY WRAP (read-only): a per-account Keystore RSA-2048 key, alias
// "com.miden.wallet.hot.<b64-suffix>" or "com.miden.wallet.hot.falcon.<b64-suffix>",
// blob "<b64-suffix>:<b64-OAEP-payload>" or "falcon:<b64-suffix>:<b64-payload>"
// (Falcon: OAEP wraps a random AES key, AES-GCM encrypts the secret). This
// build never makes a legacy key or blob. Sign, reveal and delete still
// accept legacy blobs, and rewrapHotKey moves them to the current wrap:
//   1. rewrapHotKey(legacy blob): unwrap with the RSA key, wrap under an AES
//      key whose alias has the SAME suffix, prove the new blob, and return
//      it. The RSA key stays as it is.
//   2. JS stores the new blob. A later rewrapHotKey(new blob) proves that JS
//      stored it; that call deletes the RSA key with the same suffix.
// If JS does not store the new blob, the legacy blob still signs. Some
// legacy keys from older builds are auth-bound; rewrap does not prompt for
// them and they stay legacy until the user rotates the hot key.
//
// The format of a signature (`0x<r||s||v>`, 65 bytes hex) is the same on iOS.
//
// Legacy OAEP MGF1 digest compatibility: the Keystore can only be RELIED on
// for MGF1-SHA-1. API <= 33 rejects any other explicit MGF1 digest at
// Cipher.init (InvalidAlgorithmParameterException, see AOSP android-13
// AndroidKeyStoreRSACipherSpi.initAlgorithmSpecificParameters), and API >= 35
// enforces the RSA_OAEP_MGF_DIGEST key authorization, which for keys minted
// without setMgf1Digests (impossible before API 35 — e.g. any key that rode an
// OS upgrade) permits SHA-1 only. The last builds that wrote legacy blobs
// used MGF1-SHA-1; earlier builds used MGF1-SHA-256. Unwrap tries SHA-1 and
// then SHA-256. A legacy blob whose parameters the current OS/key
// authorization can no longer satisfy fails as UNWRAP_FAILED — "rotate the
// hot key" — NOT as HARDWARE_UNAVAILABLE.
@CapacitorPlugin(name = "HotKey")
class HotKeyPlugin : Plugin() {

    companion object {
        private const val TAG = "HotKey"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val OAEP_TRANSFORMATION = "RSA/ECB/OAEPWithSHA-256AndMGF1Padding"
        private const val AES_GCM_TRANSFORMATION = "AES/GCM/NoPadding"

        private val falconLibrary by lazy {
            try {
                System.loadLibrary("miden_native_prover_jni")
            } catch (e: LinkageError) {
                throw IllegalStateException("Native Falcon signing library unavailable", e)
            }
        }

        // Wire-format bounds and pure parsing/classification logic live in
        // HotKeyLogic (plain-JUnit-testable, no Keystore).

        // Rejection code for "the device's secure hardware (Keystore/StrongBox)
        // genuinely could not be used" — distinct from user-cancel / key-not-found.
        // The JS facade (secure-hot-key) matches on this to surface a report prompt.
        private const val ERR_HARDWARE_UNAVAILABLE = "HARDWARE_UNAVAILABLE"

        // BC's secp256k1 domain parameters; reused by every sign call.
        private val SECP256K1 = SECNamedCurves.getByName("secp256k1")
        private val DOMAIN = ECDomainParameters(SECP256K1.curve, SECP256K1.g, SECP256K1.n, SECP256K1.h)
        private val HALF_N: BigInteger = SECP256K1.n.shiftRight(1)

        // The AES aliases that a rewrap sealed a blob under in this process.
        // JS stores the new blob, but a write that storage reported in this
        // process can still be lost before it is on disk. If it is lost, the
        // next start reads the legacy blob again. Thus the legacy key of such
        // an alias is deleted only in a later process, which read the new blob
        // from storage after a restart.
        private val aliasesMigratedInThisProcess: MutableSet<String> =
            java.util.Collections.synchronizedSet(HashSet())
    }

    private fun loadFalconLibrary() = falconLibrary

    private external fun generateFalconSecret(): ByteArray
    private external fun falconPublicKey(secret: ByteArray): ByteArray
    private external fun signFalcon(secret: ByteArray, message: ByteArray): ByteArray

    private enum class PendingOp { LEGACY_SIGN, LEGACY_REVEAL, REVEAL_CONFIRM }

    /// One in-flight BiometricPrompt-gated operation. Held as a single object
    /// (not parallel fields) so a callback can atomically check it is still
    /// the owner (`pending === mine`) — a stale prompt callback can never
    /// resolve, reject, or clear a newer operation.
    private class Pending(
        val call: PluginCall,
        val op: PendingOp,
        val payload: ByteArray? = null, // legacy ops: OAEP payload to unwrap post-auth
        val digest: ByteArray? = null, // legacy sign: 32-byte word
        val secret: ByteArray? = null // reveal-confirm: already-unwrapped scalar
    )

    @Volatile
    private var pending: Pending? = null

    /// Serializes rewrapHotKey and deleteHotKey. Both create or delete
    /// aliases that share one suffix, so two of them must not interleave
    /// (for example, a delete between the check and the use of an AES alias
    /// in a rewrap).
    private val aliasLock = Any()

    override fun handleOnDestroy() {
        // Drop (and zero) any operation still waiting on a prompt so a
        // recreated activity can't be wedged into BIOMETRIC_BUSY forever.
        val p = pending
        pending = null
        p?.secret?.let { zero(it) }
        p?.call?.reject("Hot-key operation interrupted", "USER_CANCELLED")
        super.handleOnDestroy()
    }

    @PluginMethod
    fun generateHotKey(call: PluginCall) {
        Log.d(TAG, "generateHotKey called")

        val scheme = call.getString("scheme") ?: "ecdsa"
        val imported = call.getString("secretKeyHex")
        if ((scheme != "ecdsa" && scheme != "falcon") || (imported != null && scheme != "falcon")) {
            call.reject("Unsupported hot-key scheme or import", "INVALID_INPUT")
            return
        }
        if (imported != null && (imported.length != HotKeyLogic.FALCON_SECRET_BYTES * 2 ||
            imported.any { it !in '0'..'9' && it !in 'a'..'f' && it !in 'A'..'F' })) {
            call.reject("Malformed Falcon secret key", "INVALID_INPUT")
            return
        }
        val falcon = scheme == "falcon"
        var secretBytes: ByteArray? = null
        var alias: String? = null
        try {
            val rng = SecureRandom()
            val secret = if (falcon) {
                loadFalconLibrary()
                imported?.let { hexDecode(it) } ?: generateFalconSecret()
            } else {
                generateEcdsaSecret(rng)
            }
            secretBytes = secret
            val publicKeyHex = if (falcon) {
                try {
                    falconPublicKey(secret).toHex()
                } catch (_: IllegalArgumentException) {
                    call.reject("Malformed Falcon secret key", "INVALID_INPUT")
                    return
                }
            } else {
                derivePublicKeyHex(secret)
            }

            val tagSuffix = ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES)
            rng.nextBytes(tagSuffix)
            val tagSuffixB64 = b64(tagSuffix)
            alias = HotKeyLogic.aesAliasFor(falcon, tagSuffixB64)

            val wrapResult = wrapUnderNewAesKey(tagSuffixB64, falcon, secret)

            val result = JSObject()
            result.put("ciphertext", wrapResult.ciphertext)
            result.put("publicKeyHex", publicKeyHex)
            // Present StrongBox that failed to do the job (device degraded to
            // TEE): surface the raw error so the JS facade can report it —
            // the key works, but we want to hear about these devices.
            wrapResult.strongBoxError?.let { result.put("strongBoxError", it) }
            Log.d(TAG, "generateHotKey success")
            call.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "generateHotKey failed: ${e.message}", e)
            // Best-effort cleanup of the orphan Keystore key we may have just created.
            alias?.let { deleteAliasQuietly(it) }
            // A round-trip UnwrapFailed here means THIS device's Keystore
            // can't decrypt what we just encrypted — hardware-unusable for our
            // purposes, so the JS facade should fall back.
            if (e is UnwrapFailedException || isHardwareUnavailable(e)) {
                call.reject("Secure hardware unavailable: ${describeThrowable(e)}", ERR_HARDWARE_UNAVAILABLE)
            } else {
                call.reject("Failed to generate hot key: ${describeThrowable(e)}")
            }
        } finally {
            secretBytes?.let { zero(it) }
        }
    }

    /// Unwrap the secret and sign the 32-byte Miden word using the stored scheme.
    /// ECDSA hashes the word with Keccak first. The returned signature is untagged, 0x-prefixed hex.
    ///
    /// Silent (no BiometricPrompt) for AES keys and for the legacy RSA keys of
    /// recent builds — they are not auth-bound, because guardian sync signs on
    /// the ~3s AutoSync tick (see generateAesWrapperKey). Legacy RSA keys
    /// from older builds ARE auth-bound at the Keystore level and physically
    /// cannot be unwrapped without user auth, so those fall back to the legacy
    /// prompt path until the hot key is rotated (replace-hot-key mints an
    /// unbound one).
    @PluginMethod
    fun signWithHotKey(call: PluginCall) {
        Log.d(TAG, "signWithHotKey called")

        val ciphertext = call.getString("ciphertext")
        val digestHex = call.getString("digestHex")
        if (ciphertext == null || digestHex == null) {
            call.reject("Missing 'ciphertext' or 'digestHex' parameter")
            return
        }

        var wrapFormat = HotKeyLogic.WrapFormat.UNKNOWN
        var opStage = HotKeyLogic.OpStage.PARSE
        try {
            // 1. Strict parse: format, alias and payload.
            val blob = parseBlob(ciphertext)
            wrapFormat = HotKeyLogic.wrapFormatOf(blob.format)
            opStage = HotKeyLogic.OpStage.OTHER
            val falcon = blob.format.falcon

            // 2. Decode the digest (caller passes it 0x-prefixed, matching
            //    Word.toHex()). Must be 32 bytes — Miden Words are 4 felts × 8.
            //    Length-check BEFORE decoding so an oversized string is
            //    rejected without allocation.
            val cleaned = if (digestHex.startsWith("0x")) digestHex.substring(2) else digestHex
            if (cleaned.length != 64) {
                call.reject("Hot-key digest must be 32 hex bytes", "INVALID_INPUT")
                return
            }
            // Scoped catch: a non-hex character is a digest fault (INVALID_INPUT),
            // not a ciphertext fault — the outer catch maps IllegalArgumentException
            // to BAD_CIPHERTEXT, which would mislabel it.
            val digestBytes = try {
                hexDecode(cleaned)
            } catch (e: IllegalArgumentException) {
                call.reject("Hot-key digest must be 32 hex bytes", "INVALID_INPUT")
                return
            }

            // 3. Look up the Keystore wrapper key by alias and unwrap. Only a
            //    legacy auth-bound key throws UserNotAuthenticatedException
            //    here — route it through the BiometricPrompt fallback.
            val unwrapped: ByteArray
            if (blob.format.legacy) {
                val privateKey = keyForAlias(blob.alias) { opStage = it }
                if (privateKey == null) {
                    Log.e(TAG, "signWithHotKey: Keystore key not found at ${blob.alias}")
                    call.reject("Hot-key Keystore key not found", "KEY_NOT_FOUND")
                    return
                }
                try {
                    unwrapped = unwrapHotKey(privateKey, blob.payload, falcon) { opStage = it }
                } catch (e: UserNotAuthenticatedException) {
                    if (falcon) throw e
                    promptForLegacyKey(call, privateKey, blob.payload, digestBytes, PendingOp.LEGACY_SIGN, "Sign transaction")
                    return
                }
            } else {
                val opened = openAesBlob(blob) { opStage = it }
                if (opened == null) {
                    Log.e(TAG, "signWithHotKey: Keystore key not found at ${blob.alias}")
                    call.reject("Hot-key Keystore key not found", "KEY_NOT_FOUND")
                    return
                }
                unwrapped = opened
            }
            opStage = HotKeyLogic.OpStage.OTHER

            try {
                if (unwrapped.size != secretSize(falcon)) {
                    call.reject("Unwrapped hot-key has wrong length")
                    return
                }
                val signatureHex = if (falcon) {
                    loadFalconLibrary()
                    try {
                        "0x" + signFalcon(unwrapped, digestBytes).toHex()
                    } catch (_: IllegalArgumentException) {
                        call.reject("Falcon hot-key signing failed", "INVALID_INPUT")
                        return
                    }
                } else {
                    signRecoverable(unwrapped, digestBytes)
                }
                val res = JSObject()
                res.put("signatureHex", signatureHex)
                Log.d(TAG, "signWithHotKey success")
                call.resolve(res)
            } finally {
                zero(unwrapped)
            }
        } catch (e: Exception) {
            Log.e(TAG, "signWithHotKey failed: ${e.message}", e)
            rejectClassified(call, "Hot-key sign failed", e, wrapFormat, opStage)
        }
    }

    /// Unwrap the hot-key secret inside the Keystore and return its raw hex.
    /// Used by Settings → Reveal Hot Key. Same unwrap path as `signWithHotKey`, minus the signing step, but unlike
    /// sign (which must stay silent for autosync), reveal demands fresh native
    /// user presence: for non-auth-bound keys a BiometricPrompt (biometric or
    /// device credential) must succeed before the secret is returned to JS, so
    /// script running in the WebView can't silently exfiltrate the key. Legacy
    /// auth-bound keys already prompt via their CryptoObject path. The
    /// unwrapped secret is zeroed on every non-success path.
    @PluginMethod
    fun revealHotKey(call: PluginCall) {
        Log.d(TAG, "revealHotKey called")

        val ciphertext = call.getString("ciphertext")
        if (ciphertext == null) {
            call.reject("Missing 'ciphertext' parameter")
            return
        }

        var wrapFormat = HotKeyLogic.WrapFormat.UNKNOWN
        var opStage = HotKeyLogic.OpStage.PARSE
        try {
            val blob = parseBlob(ciphertext)
            wrapFormat = HotKeyLogic.wrapFormatOf(blob.format)
            opStage = HotKeyLogic.OpStage.OTHER
            val falcon = blob.format.falcon

            val unwrapped: ByteArray
            if (blob.format.legacy) {
                val privateKey = keyForAlias(blob.alias) { opStage = it }
                if (privateKey == null) {
                    Log.e(TAG, "revealHotKey: Keystore key not found at ${blob.alias}")
                    call.reject("Hot-key Keystore key not found", "KEY_NOT_FOUND")
                    return
                }
                try {
                    unwrapped = unwrapHotKey(privateKey, blob.payload, falcon) { opStage = it }
                } catch (e: UserNotAuthenticatedException) {
                    if (falcon) throw e
                    promptForLegacyKey(call, privateKey, blob.payload, null, PendingOp.LEGACY_REVEAL, "Reveal device key")
                    return
                }
            } else {
                val opened = openAesBlob(blob) { opStage = it }
                if (opened == null) {
                    Log.e(TAG, "revealHotKey: Keystore key not found at ${blob.alias}")
                    call.reject("Hot-key Keystore key not found", "KEY_NOT_FOUND")
                    return
                }
                unwrapped = opened
            }
            opStage = HotKeyLogic.OpStage.OTHER

            if (unwrapped.size != secretSize(falcon)) {
                zero(unwrapped)
                call.reject("Unwrapped hot-key has wrong length")
                return
            }
            // Ownership of `unwrapped` passes to the presence gate, which
            // zeroes it on every terminal path.
            confirmPresenceThenReveal(call, unwrapped)
        } catch (e: Exception) {
            Log.e(TAG, "revealHotKey failed: ${e.message}", e)
            rejectClassified(call, "Hot-key reveal failed", e, wrapFormat, opStage)
        }
    }

    /// Shared sign/reveal error mapping (stable codes the JS facade can match
    /// on, raw provider messages sanitized). The classification itself is pure
    /// and JUnit-covered — see HotKeyLogic.classify / RejectCode for the code
    /// semantics.
    @androidx.annotation.RequiresApi(Build.VERSION_CODES.TIRAMISU)
    private object KeystoreTransientApi33 {
        fun isTransientFailure(cause: Throwable): Boolean? =
            if (cause is android.security.KeyStoreException) cause.isTransientFailure else null
    }

    private fun readKeystoreTransient(e: Throwable): HotKeyLogic.KeystoreTransient =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            HotKeyLogic.keystoreTransient(e, Build.VERSION.SDK_INT, KeystoreTransientApi33::isTransientFailure)
        } else {
            HotKeyLogic.KeystoreTransient.UNAVAILABLE
        }

    private fun hardwareUnavailableData(
        e: Throwable,
        wrapFormat: HotKeyLogic.WrapFormat,
        opStage: HotKeyLogic.OpStage
    ): JSObject {
        val data = JSObject()
        data.put("hotKeyWrapFormat", wrapFormat.wire)
        data.put("hotKeyOpStage", opStage.wire)
        HotKeyLogic.hardwareUnavailableClass(e)?.let { data.put("hotKeyHardwareClass", it.wire) }
        data.put("hotKeyKeystoreTransient", readKeystoreTransient(e).wire)
        return data
    }

    private fun rejectClassified(
        call: PluginCall,
        prefix: String,
        e: Exception,
        wrapFormat: HotKeyLogic.WrapFormat = HotKeyLogic.WrapFormat.UNKNOWN,
        opStage: HotKeyLogic.OpStage = HotKeyLogic.OpStage.OTHER
    ) {
        when (HotKeyLogic.classify(e)) {
            HotKeyLogic.RejectCode.BAD_CIPHERTEXT ->
                call.reject("$prefix: ${describeThrowable(e)}", "BAD_CIPHERTEXT")
            HotKeyLogic.RejectCode.UNWRAP_FAILED ->
                call.reject("$prefix: ${describeThrowable(e)}", "UNWRAP_FAILED")
            HotKeyLogic.RejectCode.KEY_INVALIDATED ->
                call.reject("$prefix: hot key was invalidated by the OS", "KEY_INVALIDATED")
            HotKeyLogic.RejectCode.HARDWARE_UNAVAILABLE ->
                call.reject(
                    "Secure hardware unavailable: ${describeThrowable(e)}",
                    ERR_HARDWARE_UNAVAILABLE,
                    hardwareUnavailableData(e, wrapFormat, opStage)
                )
            HotKeyLogic.RejectCode.GENERIC ->
                call.reject("$prefix: ${describeThrowable(e)}")
        }
    }

    /// Delete the per-account Keystore hot key. Idempotent for a MISSING alias
    /// (resolves successfully so callers can call this during account deletion
    /// without branching on existence) — but a Keystore failure while deleting
    /// an existing alias is a real error and rejects, so account deletion can't
    /// silently leave wrapper keys behind.
    ///
    /// Delete both the legacy RSA and AES aliases with the blob's suffix,
    /// regardless of format. A migration can leave the AES alias beside a
    /// legacy blob when JS has not stored the rewrapped blob yet.
    @PluginMethod
    fun deleteHotKey(call: PluginCall) {
        Log.d(TAG, "deleteHotKey called")

        val ciphertext = call.getString("ciphertext")
        if (ciphertext == null) {
            call.reject("Missing 'ciphertext' parameter")
            return
        }

        try {
            // Same strict parse as sign/reveal — a malformed blob must not be
            // silently "deleted" as a success.
            val blob = parseBlob(ciphertext)
            synchronized(aliasLock) {
                val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE)
                keyStore.load(null)
                for (alias in HotKeyLogic.wrapperAliasesFor(blob.format.falcon, blob.suffix)) {
                    if (keyStore.containsAlias(alias)) {
                        keyStore.deleteEntry(alias)
                    }
                }
            }
            Log.d(TAG, "deleteHotKey resolved")
            call.resolve()
        } catch (e: IllegalArgumentException) {
            call.reject("Malformed hot-key ciphertext", "BAD_CIPHERTEXT")
        } catch (e: Exception) {
            Log.e(TAG, "deleteHotKey failed: ${e.message}", e)
            call.reject("Failed to delete hot key: ${describeThrowable(e)}")
        }
    }

    /// Move a hot key to the current AES wrap. JS calls this once for each
    /// hot key at every wallet unlock, so it is idempotent and it never
    /// discards a key:
    ///   - Legacy blob: unwrap with the RSA key, wrap under the AES alias with
    ///     the SAME suffix, prove the new blob, and resolve it. The RSA key
    ///     stays as it is, because JS has not stored the new blob yet. An
    ///     auth-bound RSA key would need a BiometricPrompt; do not prompt, and
    ///     resolve the input blob unchanged.
    ///   - Current-format blob: JS stored it, so the RSA key with the same
    ///     suffix is not necessary. Delete that RSA key (best-effort; only
    ///     when the AES blob opens, and only in a later process than the one
    ///     that made the blob) and resolve the input blob unchanged.
    /// A failure rejects with the stable codes and leaves the RSA key and
    /// the legacy blob as they were.
    @PluginMethod
    fun rewrapHotKey(call: PluginCall) {
        Log.d(TAG, "rewrapHotKey called")

        val ciphertext = call.getString("ciphertext")
        if (ciphertext == null) {
            call.reject("Missing 'ciphertext' parameter")
            return
        }

        val blob = try {
            parseBlob(ciphertext)
        } catch (e: IllegalArgumentException) {
            call.reject("Malformed hot-key ciphertext", "BAD_CIPHERTEXT")
            return
        }

        synchronized(aliasLock) {
            if (blob.format.legacy) {
                migrateLegacyBlob(call, blob, ciphertext)
            } else {
                retireLegacyAlias(blob)
                resolveCiphertext(call, ciphertext)
            }
        }
    }

    private fun resolveCiphertext(call: PluginCall, ciphertext: String) {
        val res = JSObject()
        res.put("ciphertext", ciphertext)
        call.resolve(res)
    }

    /// Legacy-to-AES step of rewrapHotKey. The caller holds aliasLock.
    private fun migrateLegacyBlob(call: PluginCall, blob: ParsedHotKeyBlob, ciphertext: String) {
        val falcon = blob.format.falcon

        // Step 1: unwrap with the legacy RSA key. A failure here maps like a
        // sign failure: the legacy blob itself has a problem.
        val secret: ByteArray
        var opStage = HotKeyLogic.OpStage.OTHER
        try {
            val privateKey = keyForAlias(blob.alias) { opStage = it }
            if (privateKey == null) {
                Log.e(TAG, "rewrapHotKey: Keystore key not found at ${blob.alias}")
                call.reject("Hot-key Keystore key not found", "KEY_NOT_FOUND")
                return
            }
            try {
                secret = unwrapHotKey(privateKey, blob.payload, falcon) { opStage = it }
            } catch (e: UserNotAuthenticatedException) {
                // An auth-bound legacy key. Sign keeps its prompt path; the
                // migration does not prompt, so the key stays legacy.
                Log.i(TAG, "rewrapHotKey: legacy key is auth-bound, kept in the legacy format")
                resolveCiphertext(call, ciphertext)
                return
            }
        } catch (e: Exception) {
            Log.e(TAG, "rewrapHotKey legacy unwrap failed: ${describeThrowable(e)}")
            rejectClassified(call, "Hot-key rewrap failed", e, HotKeyLogic.wrapFormatOf(blob.format), opStage)
            return
        }

        // Step 2: wrap under the AES alias with the same suffix. Only an AES
        // key that this call made is deleted on failure. An AES key that was
        // there before can hold the key of a blob that JS already stored.
        val aesAlias = HotKeyLogic.aesAliasFor(falcon, blob.suffix)
        var madeHere = false
        try {
            if (secret.size != secretSize(falcon)) {
                call.reject("Unwrapped hot-key has wrong length")
                return
            }
            val existing = aesKeyForAlias(aesAlias)
            val packed = if (existing != null && !isSoftwareBacked(keyInfoOf(existing))) {
                sealProven(existing, blob.suffix, falcon, secret)
            } else {
                // No AES key, or a software-backed one. A software-backed key
                // never sealed a returned blob (sealing comes after the
                // hardware check), so it is safe to replace.
                madeHere = true
                if (existing != null) deleteAliasQuietly(aesAlias)
                val wrap = wrapUnderNewAesKey(blob.suffix, falcon, secret)
                wrap.strongBoxError?.let { Log.w(TAG, "rewrapHotKey: StrongBox failed, AES key is in the TEE") }
                wrap.ciphertext
            }
            aliasesMigratedInThisProcess.add(aesAlias)
            Log.d(TAG, "rewrapHotKey success")
            resolveCiphertext(call, packed)
        } catch (e: Exception) {
            Log.e(TAG, "rewrapHotKey AES wrap failed: ${describeThrowable(e)}")
            if (madeHere) deleteAliasQuietly(aesAlias)
            // The new wrap failed, not the legacy blob. Map it like
            // generateHotKey: a failed round-trip means this Keystore cannot
            // be used for the new wrap.
            if (e is UnwrapFailedException || isHardwareUnavailable(e)) {
                call.reject("Secure hardware unavailable: ${describeThrowable(e)}", ERR_HARDWARE_UNAVAILABLE)
            } else {
                call.reject("Hot-key rewrap failed: ${describeThrowable(e)}")
            }
        } finally {
            zero(secret)
        }
    }

    /// Current-format step of rewrapHotKey. The caller holds aliasLock.
    /// Delete the legacy RSA alias with the same suffix only when the AES
    /// blob opens to a secret of the correct length. Never throws: a failure
    /// keeps the RSA key, and the next unlock tries again.
    private fun retireLegacyAlias(blob: ParsedHotKeyBlob) {
        // The blob that this process made is possibly not on disk yet.
        if (HotKeyLogic.aesAliasFor(blob.format.falcon, blob.suffix) in aliasesMigratedInThisProcess) return
        val legacyAlias = HotKeyLogic.legacyAliasFor(blob.format.falcon, blob.suffix)
        try {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE)
            keyStore.load(null)
            if (!keyStore.containsAlias(legacyAlias)) return
            val secret = openAesBlob(blob)
            if (secret == null) {
                Log.w(TAG, "rewrapHotKey: AES key not found, legacy key kept")
                return
            }
            val opens = secret.size == secretSize(blob.format.falcon)
            zero(secret)
            if (!opens) {
                Log.w(TAG, "rewrapHotKey: AES blob has wrong length, legacy key kept")
                return
            }
            keyStore.deleteEntry(legacyAlias)
            Log.i(TAG, "rewrapHotKey: legacy key deleted")
        } catch (e: Exception) {
            Log.w(TAG, "rewrapHotKey: legacy key kept: ${describeThrowable(e)}")
        }
    }

    // -- BiometricPrompt paths -------------------------------------------------
    //
    // LEGACY_SIGN / LEGACY_REVEAL exist ONLY for hot keys created by older
    // builds, whose Keystore wrapper was minted with per-use
    // setUserAuthenticationRequired — the OS refuses to unwrap those without a
    // BiometricPrompt CryptoObject, so dropping this path would brick them.
    // Keys created by the current build never come through here; those two ops
    // can be deleted once legacy keys are gone (rotated via replace-hot-key).
    // REVEAL_CONFIRM is the presence gate for current (non-auth-bound) keys'
    // reveal flow and is permanent.

    /// Route a legacy auth-bound key through BiometricPrompt. Only one
    /// prompt-gated op may be in flight at a time.
    private fun promptForLegacyKey(
        call: PluginCall,
        privateKey: PrivateKey,
        payload: ByteArray,
        digest: ByteArray?,
        op: PendingOp,
        subtitle: String
    ) {
        if (pending != null) {
            call.reject("Another hot-key operation is in progress", "BIOMETRIC_BUSY")
            return
        }
        // Fresh cipher: the silent attempt's rejected doFinal left its cipher
        // in an unusable state. Legacy blobs were always wrapped with
        // MGF1-SHA-256 (the only params older builds used), so the post-auth
        // cipher is pinned to that. For these auth-per-use asymmetric keys the
        // auth check fires at doFinal (not init), so this init should not need
        // auth — but guard it defensively so a failure fails the call cleanly.
        val cipher = Cipher.getInstance(OAEP_TRANSFORMATION)
        try {
            cipher.init(Cipher.DECRYPT_MODE, privateKey, oaepParams(MGF1ParameterSpec.SHA256))
        } catch (e: Exception) {
            call.reject("Failed to initialize cipher for legacy hot-key sign", "LEGACY_CIPHER_INIT_FAILED")
            return
        }
        val mine = Pending(call, op, payload = payload, digest = digest)
        pending = mine
        promptForBiometric(mine, cipher, subtitle, HotKeyLogic.promptAuthenticators(Build.VERSION.SDK_INT))
    }

    /// Presence gate for revealHotKey on current (non-auth-bound) keys: hold
    /// the already-unwrapped scalar in pending state and only return it to JS
    /// after a fresh biometric/device-credential success. Takes ownership of
    /// `secret` (zeroed on every terminal path). This prompt carries no
    /// CryptoObject, so a device credential (PIN/pattern/password) is an
    /// acceptable presence proof wherever androidx supports the combination
    /// (see HotKeyLogic.promptAuthenticators) - a secure-lock-screen user without an
    /// enrolled biometric keeps a working Reveal. If no usable authenticator
    /// exists at all, the reveal is REJECTED (AUTH_UNAVAILABLE) — an
    /// INTENTIONAL trade-off (do not "fix" by skipping the gate): a user who
    /// protects the wallet only with its own in-app PIN and has no OS lock
    /// loses Reveal until they enroll one. The app-level unlock cannot
    /// substitute here because it lives in the WebView — compromised script
    /// can call this plugin method directly, bypassing any JS password UI, so
    /// skipping the gate would hand the raw scalar to exactly the devices
    /// with no native auth boundary. The user can enroll a screen
    /// lock/biometric and retry; signing is unaffected. The JS facade treats
    /// AUTH_UNAVAILABLE as a benign (non-reportable) outcome.
    private fun confirmPresenceThenReveal(call: PluginCall, secret: ByteArray) {
        if (pending != null) {
            zero(secret)
            call.reject("Another hot-key operation is in progress", "BIOMETRIC_BUSY")
            return
        }
        val authenticators = HotKeyLogic.promptAuthenticators(Build.VERSION.SDK_INT)
        val canAuthenticate = BiometricManager.from(context).canAuthenticate(authenticators)
        if (canAuthenticate != BiometricManager.BIOMETRIC_SUCCESS) {
            zero(secret)
            Log.w(TAG, "revealHotKey: no usable authenticator ($canAuthenticate), rejecting reveal")
            call.reject(
                "Revealing the hot key requires device authentication (biometric or screen lock), and none is available",
                "AUTH_UNAVAILABLE"
            )
            return
        }
        val mine = Pending(call, PendingOp.REVEAL_CONFIRM, secret = secret)
        pending = mine
        promptForBiometric(mine, cipher = null, subtitle = "Reveal device key", authenticators = authenticators)
    }

    /// Resolves a reveal call with the raw secret hex and zeroes the buffer.
    private fun resolveReveal(call: PluginCall, secret: ByteArray) {
        try {
            val res = JSObject()
            res.put("secretKeyHex", secret.toHex())
            Log.d(TAG, "revealHotKey success")
            call.resolve(res)
        } finally {
            zero(secret)
        }
    }

    private fun promptForBiometric(mine: Pending, cipher: Cipher?, subtitle: String, authenticators: Int) {
        val activity = activity as? FragmentActivity
        if (activity == null) {
            failPending(mine, "Activity not available")
            return
        }

        val executor = ContextCompat.getMainExecutor(context)
        val callback = object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                Log.d(TAG, "Biometric authentication succeeded for hot-key op")
                if (pending !== mine) return // stale callback — a newer op owns the state
                pending = null

                when (mine.op) {
                    PendingOp.REVEAL_CONFIRM -> {
                        val secret = mine.secret
                        if (secret == null) {
                            mine.call.reject("Hot-key reveal post-auth: missing secret")
                            return
                        }
                        resolveReveal(mine.call, secret)
                    }
                    PendingOp.LEGACY_SIGN, PendingOp.LEGACY_REVEAL -> {
                        val cryptoCipher = result.cryptoObject?.cipher
                        val payload = mine.payload
                        if (cryptoCipher == null || payload == null) {
                            mine.call.reject("Cipher not available after authentication")
                            return
                        }
                        var unwrapped: ByteArray? = null
                        try {
                            unwrapped = cryptoCipher.doFinal(payload)
                            if (unwrapped.size != 32) {
                                mine.call.reject("Unwrapped hot-key has wrong length")
                                return
                            }
                            if (mine.op == PendingOp.LEGACY_SIGN) {
                                val digest = mine.digest
                                if (digest == null) {
                                    mine.call.reject("Hot-key sign post-auth: missing digest")
                                    return
                                }
                                val signatureHex = signRecoverable(unwrapped, digest)
                                val res = JSObject()
                                res.put("signatureHex", signatureHex)
                                Log.d(TAG, "signWithHotKey success")
                                mine.call.resolve(res)
                            } else {
                                val toReveal = unwrapped
                                unwrapped = null // resolveReveal takes ownership + zeroes
                                resolveReveal(mine.call, toReveal)
                            }
                        } catch (e: Exception) {
                            Log.e(TAG, "Hot-key post-auth failed: ${e.message}", e)
                            mine.call.reject("Hot-key operation failed: ${e.message}")
                        } finally {
                            unwrapped?.let { zero(it) }
                        }
                    }
                }
            }

            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                Log.e(TAG, "Biometric authentication error: $errorCode - $errString")
                if (pending !== mine) return
                pending = null
                mine.secret?.let { zero(it) }
                when (errorCode) {
                    BiometricPrompt.ERROR_USER_CANCELED,
                    BiometricPrompt.ERROR_NEGATIVE_BUTTON ->
                        mine.call.reject("Authentication cancelled", "USER_CANCELLED")
                    else ->
                        mine.call.reject("Authentication failed: $errString", "AUTH_FAILED")
                }
            }

            override fun onAuthenticationFailed() {
                Log.d(TAG, "Biometric authentication failed (user can retry)")
            }
        }

        // Prompt construction and authenticate() can throw synchronously
        // (e.g. unsupported authenticator combination) — every failure must
        // clear pending state or the plugin wedges into BIOMETRIC_BUSY.
        val promptInfo: BiometricPrompt.PromptInfo
        try {
            val builder = BiometricPrompt.PromptInfo.Builder()
                .setTitle("Miden Wallet")
                .setSubtitle(subtitle)
                .setAllowedAuthenticators(authenticators)
            if (authenticators and BiometricManager.Authenticators.DEVICE_CREDENTIAL == 0) {
                // Biometric-only prompts require an explicit dismiss affordance
                // (and setting one alongside DEVICE_CREDENTIAL is an error).
                builder.setNegativeButtonText("Cancel")
            }
            promptInfo = builder.build()
        } catch (e: Exception) {
            Log.e(TAG, "BiometricPrompt setup failed: ${e.message}", e)
            failPending(mine, "Biometric prompt unavailable: ${e.message}")
            return
        }

        activity.runOnUiThread {
            try {
                val biometricPrompt = BiometricPrompt(activity, executor, callback)
                if (cipher != null) {
                    biometricPrompt.authenticate(promptInfo, BiometricPrompt.CryptoObject(cipher))
                } else {
                    biometricPrompt.authenticate(promptInfo)
                }
            } catch (e: Exception) {
                Log.e(TAG, "BiometricPrompt authenticate failed: ${e.message}", e)
                failPending(mine, "Biometric prompt failed: ${e.message}")
            }
        }
    }

    private fun failPending(mine: Pending, msg: String) {
        if (pending === mine) pending = null
        mine.secret?.let { zero(it) }
        mine.call.reject(msg)
    }

    // -- Keystore AES wrapper key (current) ------------------------------------

    /// Generate the per-account AES wrapper key (deliberately NOT auth-bound —
    /// see generateAesWrapperKey) and return a blob PROVEN to decrypt on this
    /// device. Each attempt generates the key, verifies that it is in secure
    /// hardware (without setIsStrongBoxBacked the Keystore can make a
    /// software key; without the KeyInfo check that key would look like a
    /// hardware success), seals the secret, and opens the packed blob
    /// through the normal read path.
    ///
    /// StrongBox is attempted first, and ANY failure of the attempt — not
    /// just StrongBoxUnavailableException — falls back to the ordinary TEE
    /// Keystore. Key GENERATION only records authorization tags, so a secure
    /// element that cannot run the operation (seen in the field with the
    /// legacy RSA wrap: Galaxy S23 / Android 16 failing the first unwrap with
    /// a null-message KeyStoreException) is only found by the probe. A
    /// TEE-backed key that provably works beats a StrongBox key that does
    /// not; only when the TEE attempt also fails does this throw (→ JS
    /// software fallback at generate time).
    ///
    /// When a PRESENT StrongBox fails (any error other than
    /// StrongBoxUnavailableException, which just means the device has none),
    /// the error is carried on the result so JS can surface a report prompt —
    /// silently degrading to TEE would hide misbehaving secure elements from
    /// us and the user.
    ///
    /// Every failed attempt deletes the alias. Use this only for an alias
    /// that holds no key whose blob JS can have stored.
    private class AesWrapResult(val ciphertext: String, val strongBoxError: String?)

    private fun wrapUnderNewAesKey(suffix: String, falcon: Boolean, secret: ByteArray): AesWrapResult {
        val alias = HotKeyLogic.aesAliasFor(falcon, suffix)
        var lastError: Exception? = null
        var strongBoxError: String? = null
        for (strongBox in listOf(true, false)) {
            try {
                generateAesWrapperKey(alias, strongBox)
                val key = aesKeyForAlias(alias)
                    ?: throw ProviderException("Keystore wrapper key missing right after generation")
                verifyHardwareBacked(keyInfoOf(key))
                return AesWrapResult(sealProven(key, suffix, falcon, secret), strongBoxError)
            } catch (e: Exception) {
                Log.w(TAG, "hot-key wrap attempt (strongBox=$strongBox) failed: ${describeThrowable(e)}")
                deleteAliasQuietly(alias) // failed attempt must not leave a stale entry
                lastError = e
                if (strongBox && e !is StrongBoxUnavailableException) {
                    strongBoxError = describeThrowable(e)
                }
            }
        }
        throw lastError ?: IllegalStateException("hot-key wrap failed with no attempts")
    }

    /// Seal the secret under `key`, pack the blob, and open the packed blob
    /// again through the normal read path (strict parse, alias lookup,
    /// AES-GCM decrypt). Return the blob only when the opened secret is
    /// equal to the input secret.
    private fun sealProven(key: SecretKey, suffix: String, falcon: Boolean, secret: ByteArray): String {
        val packed = HotKeyLogic.packAesBlob(falcon, suffix, b64(aesSeal(key, secret)))
        val probe = openAesBlob(parseBlob(packed))
            ?: throw ProviderException("Keystore wrapper key missing during the round-trip probe")
        try {
            if (!probe.contentEquals(secret)) {
                throw ProviderException("hot-key wrap round-trip mismatch")
            }
        } finally {
            zero(probe)
        }
        return packed
    }

    /// AES-GCM encrypt. The Keystore makes the nonce (randomized encryption
    /// is required on the key), so this code never chooses a nonce.
    /// Result: nonce || ciphertext || tag.
    private fun aesSeal(key: SecretKey, secret: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val nonce = cipher.iv
        if (nonce == null || nonce.size != HotKeyLogic.AES_NONCE_BYTES) {
            throw ProviderException("Keystore returned an unexpected AES-GCM nonce")
        }
        val sealed = cipher.doFinal(secret)
        if (sealed.size != secret.size + HotKeyLogic.AES_TAG_BYTES) {
            throw ProviderException("Keystore returned an unexpected AES-GCM tag length")
        }
        return nonce + sealed
    }

    /// Open an AES-format blob. Returns null when the alias holds no AES key
    /// (the caller rejects KEY_NOT_FOUND). A tag that does not verify is
    /// UnwrapFailedException (UNWRAP_FAILED). KeyPermanentlyInvalidatedException
    /// and Keystore faults go up unchanged, so classify gives KEY_INVALIDATED
    /// or HARDWARE_UNAVAILABLE.
    private fun openAesBlob(
        blob: ParsedHotKeyBlob,
        onStage: (HotKeyLogic.OpStage) -> Unit = {}
    ): ByteArray? {
        val key = aesKeyForAlias(blob.alias, onStage) ?: return null
        val payload = blob.payload
        val nonceBytes = HotKeyLogic.AES_NONCE_BYTES
        try {
            onStage(HotKeyLogic.OpStage.CIPHER_INIT)
            val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(HotKeyLogic.AES_TAG_BYTES * 8, payload, 0, nonceBytes))
            onStage(HotKeyLogic.OpStage.CIPHER_FINAL)
            return cipher.doFinal(payload, nonceBytes, payload.size - nonceBytes)
        } catch (e: AEADBadTagException) {
            throw UnwrapFailedException("hot-key AES-GCM authentication failed", e)
        }
    }

    private fun aesKeyForAlias(
        alias: String,
        onStage: (HotKeyLogic.OpStage) -> Unit = {}
    ): SecretKey? {
        onStage(HotKeyLogic.OpStage.KEYSTORE_LOAD)
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE)
        keyStore.load(null)
        onStage(HotKeyLogic.OpStage.GET_KEY)
        return keyStore.getKey(alias, null) as? SecretKey
    }

    private fun generateAesWrapperKey(alias: String, strongBox: Boolean) {
        // THREAT MODEL: deliberately NOT auth-bound (no setUserAuthenticationRequired).
        // Guardian sync signs with the hot key on the ~3s AutoSync tick, so a
        // per-use auth requirement turns into a continuous BiometricPrompt loop
        // (and concurrent sync signatures fail BIOMETRIC_BUSY while a prompt is
        // up). This mirrors the iOS plugin. Consequence (accepted): the AES
        // WRAPPER key never leaves the Keystore, but the wrapped secret is
        // decrypted into app memory on every sign — code running in the app
        // process can request signatures without user presence. Reveal is
        // presence-gated separately (confirmPresenceThenReveal). If a per-use
        // presence gate is ever reintroduced for signing, background/sync
        // signing must first be routed off the hot key.
        val builder = KeyGenParameterSpec.Builder(
            alias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            // The Keystore makes each nonce; a caller-supplied nonce is refused.
            .setRandomizedEncryptionRequired(true)

        if (strongBox) {
            builder.setIsStrongBoxBacked(true)
        }

        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        gen.init(builder.build())
        gen.generateKey()
    }

    private fun keyInfoOf(key: SecretKey): KeyInfo {
        val factory = SecretKeyFactory.getInstance(key.algorithm, ANDROID_KEYSTORE)
        return factory.getKeySpec(key, KeyInfo::class.java) as? KeyInfo
            ?: throw ProviderException("Keystore returned no KeyInfo for the wrapper key")
    }

    /// True when the key is not in StrongBox or the TEE.
    private fun isSoftwareBacked(info: KeyInfo): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            info.securityLevel == KeyProperties.SECURITY_LEVEL_SOFTWARE
        } else {
            @Suppress("DEPRECATION")
            !info.isInsideSecureHardware
        }

    /// Verify the generated wrapper key actually landed in secure hardware
    /// (StrongBox or TEE). A plain "ordinary Keystore" generation can succeed
    /// with a software-backed key on devices/emulators without a TEE — that
    /// must surface as HARDWARE_UNAVAILABLE (via ProviderException →
    /// isHardwareUnavailable) so the JS facade falls back with the honest
    /// weaker contract instead of presenting software keys as hardware-backed.
    private fun verifyHardwareBacked(info: KeyInfo) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            Log.i(TAG, "hot-key wrapper security level: ${info.securityLevel}")
        } else {
            @Suppress("DEPRECATION")
            Log.i(TAG, "hot-key wrapper insideSecureHardware: ${info.isInsideSecureHardware}")
        }
        if (isSoftwareBacked(info)) {
            throw ProviderException("Keystore wrapper key is software-backed (no TEE/StrongBox)")
        }
    }

    // -- Keystore RSA wrapper key (legacy, read-only) ---------------------------

    /// Legacy unwrap. ECDSA: the OAEP payload is the secret. Falcon: the OAEP
    /// payload is an AES key, and AES-GCM with that key opens the secret.
    private fun unwrapHotKey(
        privateKey: PrivateKey,
        payload: ByteArray,
        falcon: Boolean,
        onStage: (HotKeyLogic.OpStage) -> Unit = {}
    ): ByteArray {
        if (!falcon) return unwrapSecret(privateKey, payload, onStage)
        val nonceOffset = HotKeyLogic.RSA_PAYLOAD_BYTES
        val secretOffset = nonceOffset + HotKeyLogic.FALCON_NONCE_BYTES
        val aesKey = unwrapSecret(privateKey, payload.copyOfRange(0, nonceOffset), onStage)
        try {
            onStage(HotKeyLogic.OpStage.CIPHER_INIT)
            val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
            val params = GCMParameterSpec(HotKeyLogic.FALCON_AUTH_TAG_BYTES * 8, payload, nonceOffset, HotKeyLogic.FALCON_NONCE_BYTES)
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(aesKey, "AES"), params)
            onStage(HotKeyLogic.OpStage.CIPHER_FINAL)
            return cipher.doFinal(payload, secretOffset, payload.size - secretOffset)
        } catch (e: Exception) {
            throw UnwrapFailedException("Falcon hot-key payload authentication failed", e)
        } finally {
            zero(aesKey)
        }
    }

    private fun keyForAlias(
        alias: String,
        onStage: (HotKeyLogic.OpStage) -> Unit = {}
    ): PrivateKey? {
        onStage(HotKeyLogic.OpStage.KEYSTORE_LOAD)
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE)
        keyStore.load(null)
        onStage(HotKeyLogic.OpStage.GET_KEY)
        return keyStore.getKey(alias, null) as? PrivateKey
    }

    /// Silent OAEP unwrap, trying MGF1-SHA-1 (blobs of the last legacy
    /// builds) then MGF1-SHA-256 (blobs from older builds on API >= 34 — see
    /// class doc). An InvalidAlgorithmParameterException /
    /// android.security.KeyStoreException (parameter set the OS or key
    /// authorization refuses) or a BadPaddingException (wrong MGF1 guess)
    /// falls through to the next parameter set.
    /// UserNotAuthenticatedException (legacy auth-bound key) and
    /// KeyPermanentlyInvalidatedException propagate so callers can route to
    /// BiometricPrompt / KEY_INVALIDATED respectively.
    private fun unwrapSecret(
        privateKey: PrivateKey,
        payload: ByteArray,
        onStage: (HotKeyLogic.OpStage) -> Unit = {}
    ): ByteArray {
        var lastError: Exception? = null
        for (mgf1 in listOf(MGF1ParameterSpec.SHA1, MGF1ParameterSpec.SHA256)) {
            try {
                onStage(HotKeyLogic.OpStage.CIPHER_INIT)
                val cipher = Cipher.getInstance(OAEP_TRANSFORMATION)
                cipher.init(Cipher.DECRYPT_MODE, privateKey, oaepParams(mgf1))
                onStage(HotKeyLogic.OpStage.CIPHER_FINAL)
                return cipher.doFinal(payload)
            } catch (e: UserNotAuthenticatedException) {
                throw e
            } catch (e: android.security.keystore.KeyPermanentlyInvalidatedException) {
                throw e
            } catch (e: Exception) {
                lastError = e
            }
        }
        throw UnwrapFailedException("hot-key unwrap failed: ${describeThrowable(lastError)}", lastError)
    }

    // Pure helpers delegated to HotKeyLogic (JUnit-covered there).
    private fun describeThrowable(e: Throwable?): String = HotKeyLogic.describeThrowable(e)

    private fun isHardwareUnavailable(e: Throwable): Boolean = HotKeyLogic.isHardwareUnavailable(e)

    private fun deleteAliasQuietly(alias: String) {
        try {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE)
            keyStore.load(null)
            if (keyStore.containsAlias(alias)) {
                keyStore.deleteEntry(alias)
            }
        } catch (e: Exception) {
            Log.w(TAG, "deleteAliasQuietly($alias) ignored: ${e.message}")
        }
    }

    // -- secp256k1 + Keccak-256 -----------------------------------------------

    private fun secretSize(falcon: Boolean): Int = HotKeyLogic.secretBytes(falcon)

    private fun generateEcdsaSecret(rng: SecureRandom): ByteArray {
        val secret = ByteArray(32)
        do {
            rng.nextBytes(secret)
        } while (!HotKeyLogic.isValidScalar(BigInteger(1, secret), SECP256K1.n))
        return secret
    }

    /**
     * Compressed secp256k1 public key (33 bytes: 0x02/0x03 parity prefix +
     * 32-byte x). Matches what iOS returns via `P256K.Signing.PrivateKey
     * .publicKey.dataRepresentation`; the JS facade asserts `length === 33`.
     */
    private fun derivePublicKeyHex(secret: ByteArray): String {
        val d = BigInteger(1, secret)
        val q = SECP256K1.g.multiply(d).normalize()
        return q.getEncoded(true).toHex()
    }

    /**
     * Keccak-256 the 32-byte word, then ECDSA-sign (recoverable) with
     * deterministic-k (RFC 6979) over secp256k1. Returns r||s||v as a
     * 0x-prefixed hex string (65 bytes). Matches the iOS plugin which uses
     * libsecp256k1's `secp256k1_ecdsa_sign_recoverable`. We canonicalize s
     * to the low half of n so signatures are uniquely-encoded — the iOS
     * libsecp256k1 path does the same internally.
     */
    private fun signRecoverable(secret: ByteArray, digestBytes: ByteArray): String {
        val d = BigInteger(1, secret)
        if (!HotKeyLogic.isValidScalar(d, SECP256K1.n)) {
            throw IllegalArgumentException("hot-key scalar out of secp256k1 range")
        }

        val keccak = Keccak.Digest256()
        val hash = keccak.digest(digestBytes)

        val signer = ECDSASigner(HMacDSAKCalculator(SHA256Digest()))
        signer.init(true, ECPrivateKeyParameters(d, DOMAIN))
        val rs = signer.generateSignature(hash)
        val r = rs[0]
        var s = rs[1]
        if (s > HALF_N) s = SECP256K1.n.subtract(s)

        val pubKey = SECP256K1.g.multiply(d).normalize()
        val v = computeRecoveryId(r, s, hash, pubKey)

        val sig = ByteArray(65)
        System.arraycopy(toFixed32(r), 0, sig, 0, 32)
        System.arraycopy(toFixed32(s), 0, sig, 32, 32)
        sig[64] = v
        return "0x" + sig.toHex()
    }

    private fun computeRecoveryId(r: BigInteger, s: BigInteger, hash: ByteArray, expected: ECPoint): Byte {
        // Recoverable ECDSA has candidates 0..3; 2 and 3 only occur in the
        // astronomically rare x = r + n case, but trying all four costs
        // nothing and removes the edge case (with deterministic k, a skipped
        // candidate would make that (key, digest) pair permanently unsignable).
        for (recId in 0..3) {
            val recovered = recoverPubKey(r, s, hash, recId)
            if (recovered != null && recovered.equals(expected)) {
                return recId.toByte()
            }
        }
        throw IllegalStateException("ECDSA recovery id derivation failed")
    }

    private fun recoverPubKey(r: BigInteger, s: BigInteger, hash: ByteArray, recId: Int): ECPoint? {
        val n = SECP256K1.n
        val curve = SECP256K1.curve
        val prime = curve.field.characteristic
        val i = BigInteger.valueOf((recId / 2).toLong())
        val x = r.add(i.multiply(n))
        if (x >= prime) return null
        val R = decompressPoint(x, recId and 1 == 1) ?: return null
        if (!R.multiply(n).isInfinity) return null
        val e = BigInteger(1, hash)
        val rInv = r.modInverse(n)
        val srInv = rInv.multiply(s).mod(n)
        val eInvrInv = rInv.multiply(n.subtract(e)).mod(n)
        return ECAlgorithms.sumOfTwoMultiplies(SECP256K1.g, eInvrInv, R, srInv).normalize()
    }

    private fun decompressPoint(x: BigInteger, yOdd: Boolean): ECPoint? {
        return try {
            val enc = ByteArray(33)
            enc[0] = if (yOdd) 0x03 else 0x02
            val xb = toFixed32(x)
            System.arraycopy(xb, 0, enc, 1, 32)
            SECP256K1.curve.decodePoint(enc)
        } catch (e: Exception) {
            null
        }
    }

    // -- Helpers ---------------------------------------------------------------

    /// Strict wire-format parse — pure logic in HotKeyLogic (JUnit-covered),
    /// with android.util.Base64 injected as the decoder.
    private fun parseBlob(ct: String): ParsedHotKeyBlob =
        HotKeyLogic.parseBlob(ct) { Base64.decode(it, Base64.NO_WRAP) }

    private fun b64(bytes: ByteArray): String = Base64.encodeToString(bytes, Base64.NO_WRAP)

    private fun oaepParams(mgf1Digest: MGF1ParameterSpec): OAEPParameterSpec =
        // Explicit OAEP params: main digest is always SHA-256 (matches the
        // transformation string); the MGF1 digest varies by Android version —
        // see the class doc and unwrapSecret.
        OAEPParameterSpec("SHA-256", "MGF1", mgf1Digest, PSource.PSpecified.DEFAULT)

    private fun toFixed32(v: BigInteger): ByteArray {
        val raw = v.toByteArray()
        if (raw.size == 32) return raw
        if (raw.size == 33 && raw[0] == 0.toByte()) {
            val out = ByteArray(32)
            System.arraycopy(raw, 1, out, 0, 32)
            return out
        }
        if (raw.size < 32) {
            val out = ByteArray(32)
            System.arraycopy(raw, 0, out, 32 - raw.size, raw.size)
            return out
        }
        throw IllegalStateException("BigInteger too large for 32-byte fixed buffer: ${raw.size}")
    }

    private fun ByteArray.toHex(): String {
        val sb = StringBuilder(size * 2)
        for (b in this) sb.append(String.format("%02x", b))
        return sb.toString()
    }

    private fun hexDecode(s: String): ByteArray {
        if (s.length % 2 != 0) throw IllegalArgumentException("invalid hex length")
        val out = ByteArray(s.length / 2)
        for (i in out.indices) {
            val hi = Character.digit(s[i * 2], 16)
            val lo = Character.digit(s[i * 2 + 1], 16)
            if (hi < 0 || lo < 0) throw IllegalArgumentException("invalid hex char")
            out[i] = ((hi shl 4) + lo).toByte()
        }
        return out
    }

    private fun zero(b: ByteArray) {
        for (i in b.indices) b[i] = 0
    }
}
