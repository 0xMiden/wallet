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
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.ProviderException
import java.security.PublicKey
import java.security.SecureRandom
import java.security.spec.MGF1ParameterSpec
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.OAEPParameterSpec
import javax.crypto.spec.PSource
import javax.crypto.spec.SecretKeySpec

// Per-account Guardian "hot" signing key (3-key migration, Phase 4b — Android
// counterpart of ios/App/App/HotKeyPlugin.swift).
//
// SECURITY MODEL — hardware-WRAPPED at rest, not hardware-held signing. The
// signing secret is generated in app memory, wrapped under a non-exportable
// Keystore RSA key, and unwrapped back into app memory for every sign/reveal.
// The Keystore guarantee covers the RSA wrapper key only; the plaintext secret transiently
// exists in the app process and is zeroed best-effort. Do not describe this
// key to users or servers as "never leaves secure hardware", and do not treat
// publicKeyHex as an attestation of hardware backing.
//
// Storage layout mirrors iOS so the JS facade stays platform-agnostic:
//   - Per-account RSA-2048 key in Android Keystore aliased
//     "com.miden.wallet.hot.<b64-suffix>", StrongBox-backed when available;
//     the generated key's KeyInfo is verified as StrongBox/TEE-backed and a
//     software-backed result is rejected as HARDWARE_UNAVAILABLE (JS facade
//     then falls back to its software key with the honest weaker contract).
//     NOT auth-bound: guardian sync signs on the ~3s AutoSync tick, so
//     per-use auth would loop BiometricPrompt (see generateRsaWrapperKey).
//     Legacy keys from older builds ARE auth-bound and take a prompt
//     fallback until rotated. revealHotKey (but not sign — autosync) demands
//     fresh user presence via BiometricPrompt before returning the secret.
//   - Returned ciphertext is "<b64-suffix>:<b64-OAEP-payload>" so signWith /
//     deleteWith can recover the alias from the blob alone. Falcon adds a scheme
//     prefix, an independent alias namespace, and an AES-GCM envelope.
//
// The k256 secret is wrapped with RSA-OAEP-SHA-256 because Android Keystore
// can't do EC-encrypt directly; iOS uses ECIES (the SE-native primitive). The
// wire format (`<suffix>:<payload>`) and signature format (`0x<r||s||v>`,
// 65 bytes hex) are identical across both platforms.
//
// OAEP MGF1 digest compatibility: the Keystore can only be RELIED on for
// MGF1-SHA-1. API <= 33 rejects any other explicit MGF1 digest at Cipher.init
// (InvalidAlgorithmParameterException, see AOSP android-13
// AndroidKeyStoreRSACipherSpi.initAlgorithmSpecificParameters), and API >= 35
// enforces the RSA_OAEP_MGF_DIGEST key authorization, which for keys minted
// without setMgf1Digests (impossible before API 35 — e.g. any key that rode an
// OS upgrade) permits SHA-1 only. New blobs are therefore always wrapped with
// MGF1-SHA-1 (the MGF1 digest choice does not weaken OAEP), which survives
// every OS upgrade; unwrap additionally tries MGF1-SHA-256 for blobs written
// by older builds, and generateHotKey round-trips the blob before returning so
// an unsignable blob can never be handed to JS. (Public-key encryption runs in
// a software provider, which is why older builds could produce blobs the
// Keystore could then never decrypt.) A blob whose parameters the current
// OS/key authorization can no longer satisfy fails as UNWRAP_FAILED — "rotate
// the hot key" — NOT as HARDWARE_UNAVAILABLE.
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
            val tagSuffixB64 = Base64.encodeToString(tagSuffix, Base64.NO_WRAP)
            alias = (if (falcon) HotKeyLogic.FALCON_KEY_ALIAS_PREFIX else HotKeyLogic.KEY_ALIAS_PREFIX) + tagSuffixB64

            val wrapResult = if (falcon) wrapFalconSecret(alias, secret, rng) else wrapSecretProven(alias, secret)
            val prefix = if (falcon) HotKeyLogic.FALCON_PREFIX else ""
            val packed = prefix + tagSuffixB64 + ":" + Base64.encodeToString(wrapResult.wrapped, Base64.NO_WRAP)

            val result = JSObject()
            result.put("ciphertext", packed)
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
    /// Silent (no BiometricPrompt) for keys created by the current plugin —
    /// they are not auth-bound, because guardian sync signs on the ~3s AutoSync
    /// tick (see generateRsaWrapperKey). Keys created by older builds ARE
    /// auth-bound at the Keystore level and physically cannot be unwrapped
    /// without user auth, so those fall back to the legacy prompt path until
    /// the hot key is rotated (replace-hot-key mints an unbound one).
    @PluginMethod
    fun signWithHotKey(call: PluginCall) {
        Log.d(TAG, "signWithHotKey called")

        val ciphertext = call.getString("ciphertext")
        val digestHex = call.getString("digestHex")
        if (ciphertext == null || digestHex == null) {
            call.reject("Missing 'ciphertext' or 'digestHex' parameter")
            return
        }

        try {
            // 1. Split tag from payload.
            val (alias, payload) = parseCiphertext(ciphertext)
            val falcon = alias.startsWith(HotKeyLogic.FALCON_KEY_ALIAS_PREFIX)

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

            // 3. Look up the Keystore wrapper private key by alias.
            val privateKey = keyForAlias(alias)
            if (privateKey == null) {
                Log.e(TAG, "signWithHotKey: Keystore key not found at $alias")
                call.reject("Hot-key Keystore key not found", "KEY_NOT_FOUND")
                return
            }

            // 4. Unwrap directly. Only a legacy auth-bound key throws
            //    UserNotAuthenticatedException here — route it through the
            //    BiometricPrompt fallback.
            val unwrapped: ByteArray
            try {
                unwrapped = unwrapHotKey(privateKey, payload, falcon)
            } catch (e: UserNotAuthenticatedException) {
                if (falcon) throw e
                promptForLegacyKey(call, privateKey, payload, digestBytes, PendingOp.LEGACY_SIGN, "Sign transaction")
                return
            }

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
            rejectClassified(call, "Hot-key sign failed", e)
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

        try {
            val (alias, payload) = parseCiphertext(ciphertext)
            val falcon = alias.startsWith(HotKeyLogic.FALCON_KEY_ALIAS_PREFIX)

            val privateKey = keyForAlias(alias)
            if (privateKey == null) {
                Log.e(TAG, "revealHotKey: Keystore key not found at $alias")
                call.reject("Hot-key Keystore key not found", "KEY_NOT_FOUND")
                return
            }

            val unwrapped: ByteArray
            try {
                unwrapped = unwrapHotKey(privateKey, payload, falcon)
            } catch (e: UserNotAuthenticatedException) {
                if (falcon) throw e
                promptForLegacyKey(call, privateKey, payload, null, PendingOp.LEGACY_REVEAL, "Reveal device key")
                return
            }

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
            rejectClassified(call, "Hot-key reveal failed", e)
        }
    }

    /// Shared sign/reveal error mapping (stable codes the JS facade can match
    /// on, raw provider messages sanitized). The classification itself is pure
    /// and JUnit-covered — see HotKeyLogic.classify / RejectCode for the code
    /// semantics.
    private fun rejectClassified(call: PluginCall, prefix: String, e: Exception) {
        when (HotKeyLogic.classify(e)) {
            HotKeyLogic.RejectCode.BAD_CIPHERTEXT ->
                call.reject("$prefix: ${describeThrowable(e)}", "BAD_CIPHERTEXT")
            HotKeyLogic.RejectCode.UNWRAP_FAILED ->
                call.reject("$prefix: ${describeThrowable(e)}", "UNWRAP_FAILED")
            HotKeyLogic.RejectCode.KEY_INVALIDATED ->
                call.reject("$prefix: hot key was invalidated by the OS", "KEY_INVALIDATED")
            HotKeyLogic.RejectCode.HARDWARE_UNAVAILABLE ->
                call.reject("Secure hardware unavailable: ${describeThrowable(e)}", ERR_HARDWARE_UNAVAILABLE)
            HotKeyLogic.RejectCode.GENERIC ->
                call.reject("$prefix: ${describeThrowable(e)}")
        }
    }

    /// Delete the per-account Keystore hot key. Idempotent for a MISSING alias
    /// (resolves successfully so callers can call this during account deletion
    /// without branching on existence) — but a Keystore failure while deleting
    /// an existing alias is a real error and rejects, so account deletion can't
    /// silently leave wrapper keys behind.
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
            val (alias, _) = parseCiphertext(ciphertext)
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE)
            keyStore.load(null)
            if (keyStore.containsAlias(alias)) {
                keyStore.deleteEntry(alias)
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

    // -- Keystore wrapper key -------------------------------------------------

    /// Generate the per-account RSA wrapper key (deliberately NOT auth-bound —
    /// see generateRsaWrapperKey) and return a blob PROVEN to decrypt on this
    /// device: each attempt generates the key, verifies it landed in secure
    /// hardware (omitting setIsStrongBoxBacked only means "ordinary Keystore" —
    /// without the KeyInfo check a software key would masquerade as a hardware
    /// success), OAEP-wraps the secret (MGF1-SHA-1, the only parameter set
    /// every Keystore/OS combination can decrypt — see class doc; same role as
    /// the iOS eciesEncryptionStandardX963SHA256AESGCM blob, opaque to JS),
    /// and round-trips the blob through a real Keystore decrypt.
    ///
    /// StrongBox is attempted first, and ANY failure of the attempt — not
    /// just StrongBoxUnavailableException — falls back to the ordinary TEE
    /// Keystore: key GENERATION only records authorization tags and the
    /// public-key encrypt runs in a software provider, so a secure element
    /// that can't actually execute our OAEP decrypt (seen in the field:
    /// Galaxy S23 / Android 16 failing the first unwrap with a null-message
    /// KeyStoreException) is only ever caught by the probe. A TEE-backed key
    /// that provably works beats a StrongBox key that doesn't; only when the
    /// TEE attempt also fails does generate reject (→ JS software fallback).
    ///
    /// When a PRESENT StrongBox fails (any error other than
    /// StrongBoxUnavailableException, which just means the device has none),
    /// the error is carried on the result so JS can surface a report prompt —
    /// silently degrading to TEE would hide misbehaving secure elements from
    /// us and the user.
    private class WrapResult(val wrapped: ByteArray, val strongBoxError: String?)

    private fun wrapSecretProven(alias: String, secretBytes: ByteArray): WrapResult {
        val attempts = listOf(true, false)
        var lastError: Exception? = null
        var strongBoxError: String? = null
        for (strongBox in attempts) {
            try {
                val wrapperPub = generateRsaWrapperKey(alias, strongBox)
                val wrapperPriv = keyForAlias(alias)
                    ?: throw ProviderException("Keystore wrapper key missing right after generation")
                verifyHardwareBacked(wrapperPriv)

                val cipher = Cipher.getInstance(OAEP_TRANSFORMATION)
                cipher.init(Cipher.ENCRYPT_MODE, wrapperPub, oaepParams(MGF1ParameterSpec.SHA1))
                val wrapped = cipher.doFinal(secretBytes)

                var probe: ByteArray? = null
                try {
                    probe = unwrapSecret(wrapperPriv, wrapped)
                    if (!probe.contentEquals(secretBytes)) {
                        throw ProviderException("hot-key wrap round-trip mismatch")
                    }
                } finally {
                    probe?.let { zero(it) }
                }
                return WrapResult(wrapped, strongBoxError)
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

    // A serialized Falcon key exceeds RSA-OAEP's payload limit. Use Keystore RSA
    // to wrap a per-key AES key and authenticate the Falcon secret with AES-GCM.
    private fun wrapFalconSecret(alias: String, secret: ByteArray, rng: SecureRandom): WrapResult {
        val aesKey = ByteArray(32)
        try {
            rng.nextBytes(aesKey)
            val wrappedKey = wrapSecretProven(alias, aesKey)
            val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(aesKey, "AES"))
            check(cipher.iv.size == HotKeyLogic.FALCON_NONCE_BYTES)
            val payload = wrappedKey.wrapped + cipher.iv + cipher.doFinal(secret)
            val privateKey = keyForAlias(alias)
                ?: throw ProviderException("Keystore wrapper key missing right after generation")
            val probe = unwrapHotKey(privateKey, payload, falcon = true)
            try {
                check(probe.contentEquals(secret)) { "Falcon hot-key wrap round-trip mismatch" }
            } finally {
                zero(probe)
            }
            return WrapResult(payload, wrappedKey.strongBoxError)
        } finally {
            zero(aesKey)
        }
    }

    private fun unwrapHotKey(privateKey: PrivateKey, payload: ByteArray, falcon: Boolean): ByteArray {
        if (!falcon) return unwrapSecret(privateKey, payload)
        val nonceOffset = HotKeyLogic.RSA_PAYLOAD_BYTES
        val secretOffset = nonceOffset + HotKeyLogic.FALCON_NONCE_BYTES
        val aesKey = unwrapSecret(privateKey, payload.copyOfRange(0, nonceOffset))
        try {
            val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
            val params = GCMParameterSpec(HotKeyLogic.FALCON_AUTH_TAG_BYTES * 8, payload, nonceOffset, HotKeyLogic.FALCON_NONCE_BYTES)
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(aesKey, "AES"), params)
            return cipher.doFinal(payload, secretOffset, payload.size - secretOffset)
        } catch (e: Exception) {
            throw UnwrapFailedException("Falcon hot-key payload authentication failed", e)
        } finally {
            zero(aesKey)
        }
    }

    private fun keyForAlias(alias: String): PrivateKey? {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE)
        keyStore.load(null)
        return keyStore.getKey(alias, null) as? PrivateKey
    }

    private fun generateRsaWrapperKey(alias: String, strongBox: Boolean): PublicKey {
        val gen = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, ANDROID_KEYSTORE)
        // THREAT MODEL: deliberately NOT auth-bound (no setUserAuthenticationRequired).
        // Guardian sync signs with the hot key on the ~3s AutoSync tick, so a
        // per-use auth requirement turns into a continuous BiometricPrompt loop
        // (and concurrent sync signatures fail BIOMETRIC_BUSY while a prompt is
        // up). This mirrors the iOS plugin, which keeps `.privateKeyUsage` only
        // on the SE key for the same reason. Consequence (accepted): the RSA
        // WRAPPER key never leaves the Keystore, but the wrapped k256 secret is
        // decrypted into app memory on every sign — code running in the app
        // process can request signatures without user presence. Reveal is
        // presence-gated separately (confirmPresenceThenReveal). If a per-use
        // presence gate is ever reintroduced for signing, background/sync
        // signing must first be routed off the hot key.
        val builder = KeyGenParameterSpec.Builder(
            alias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setKeySize(2048)
            // SHA-1 MUST be authorized even though our OAEP main digest is
            // SHA-256: on API <= 33 the Keystore can only run OAEP with
            // MGF1-SHA-1 (see class doc), and pre-Android-13 Keymaster
            // additionally authorizes the MGF1 function against this DIGEST
            // list (no separate MGF1 tag), refusing any OAEP-MGF1 op unless
            // SHA-1 is present (INCOMPATIBLE_MGF_DIGEST at decrypt; public-key
            // encrypt runs in software and never hits this).
            .setDigests(KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_SHA1)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_RSA_OAEP)

        // Android 15+ exposes the dedicated RSA_OAEP_MGF_DIGEST tag, which
        // defaults to SHA-1 only; MGF1-SHA256 must be authorized explicitly or
        // decrypt fails the same way.
        if (Build.VERSION.SDK_INT >= 35) {
            builder.setMgf1Digests(KeyProperties.DIGEST_SHA1, KeyProperties.DIGEST_SHA256)
        }

        if (strongBox) {
            builder.setIsStrongBoxBacked(true)
        }

        gen.initialize(builder.build())
        return gen.generateKeyPair().public
    }

    /// Verify the generated wrapper key actually landed in secure hardware
    /// (StrongBox or TEE). A plain "ordinary Keystore" generation can succeed
    /// with a software-backed key on devices/emulators without a TEE — that
    /// must surface as HARDWARE_UNAVAILABLE (via ProviderException →
    /// isHardwareUnavailable) so the JS facade falls back with the honest
    /// weaker contract instead of presenting software keys as hardware-backed.
    private fun verifyHardwareBacked(privateKey: PrivateKey) {
        val factory = KeyFactory.getInstance(privateKey.algorithm, ANDROID_KEYSTORE)
        val info = factory.getKeySpec(privateKey, KeyInfo::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val level = info.securityLevel
            Log.i(TAG, "hot-key wrapper security level: $level")
            if (level == KeyProperties.SECURITY_LEVEL_SOFTWARE) {
                throw ProviderException("Keystore wrapper key is software-backed (no TEE/StrongBox)")
            }
        } else {
            @Suppress("DEPRECATION")
            val insideSecureHardware = info.isInsideSecureHardware
            Log.i(TAG, "hot-key wrapper insideSecureHardware: $insideSecureHardware")
            if (!insideSecureHardware) {
                throw ProviderException("Keystore wrapper key is software-backed (no TEE/StrongBox)")
            }
        }
    }

    /// Silent OAEP unwrap, trying MGF1-SHA-1 (all blobs written by the current
    /// build) then MGF1-SHA-256 (blobs from older builds on API >= 34 — see
    /// class doc). An InvalidAlgorithmParameterException /
    /// android.security.KeyStoreException (parameter set the OS or key
    /// authorization refuses) or a BadPaddingException (wrong MGF1 guess)
    /// falls through to the next parameter set.
    /// UserNotAuthenticatedException (legacy auth-bound key) and
    /// KeyPermanentlyInvalidatedException propagate so callers can route to
    /// BiometricPrompt / KEY_INVALIDATED respectively.
    private fun unwrapSecret(privateKey: PrivateKey, payload: ByteArray): ByteArray {
        var lastError: Exception? = null
        for (mgf1 in listOf(MGF1ParameterSpec.SHA1, MGF1ParameterSpec.SHA256)) {
            try {
                val cipher = Cipher.getInstance(OAEP_TRANSFORMATION)
                cipher.init(Cipher.DECRYPT_MODE, privateKey, oaepParams(mgf1))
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

    private fun secretSize(falcon: Boolean): Int = if (falcon) HotKeyLogic.FALCON_SECRET_BYTES else 32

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
    private fun parseCiphertext(ct: String): Pair<String, ByteArray> =
        HotKeyLogic.parseCiphertext(ct) { Base64.decode(it, Base64.NO_WRAP) }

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
