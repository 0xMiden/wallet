package com.miden.wallet

import androidx.biometric.BiometricManager
import java.math.BigInteger
import java.security.ProviderException
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/// Plain-JVM coverage for the pure hot-key logic (HotKeyLogic): the four
/// wire formats and their bounds, alias derivation, the scalar
/// rejection-sampling predicate, and reject-code classification. The decoder
/// is java.util.Base64 here (the plugin injects android.util.Base64) — both
/// throw IllegalArgumentException on malformed input, which parseBlob relies on.
class HotKeyLogicTest {

    private val decodeB64 = { s: String -> java.util.Base64.getDecoder().decode(s) }
    private val encodeB64 = { b: ByteArray -> java.util.Base64.getEncoder().encodeToString(b) }

    private val legacyFalconPayloadBytes = 256 + 12 + 1281 + 16

    private fun validCiphertext(
        tag: ByteArray = ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES) { it.toByte() },
        payload: ByteArray = ByteArray(HotKeyLogic.RSA_PAYLOAD_BYTES) { (it % 251).toByte() }
    ): String = encodeB64(tag) + ":" + encodeB64(payload)

    private fun legacyFalconCiphertext(
        tag: ByteArray = ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES) { 23 },
        payload: ByteArray = ByteArray(legacyFalconPayloadBytes) { 71 }
    ): String = "falcon:" + encodeB64(tag) + ":" + encodeB64(payload)

    private fun aesCiphertext(
        falcon: Boolean,
        tag: ByteArray = ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES) { (it + 40).toByte() },
        payload: ByteArray = ByteArray(if (falcon) 12 + 1281 + 16 else 12 + 32 + 16) { (it % 199).toByte() }
    ): String = HotKeyLogic.packAesBlob(falcon, encodeB64(tag), encodeB64(payload))

    private val rejectingDecoder = { _: String -> throw AssertionError("decoder must not be called") }

    private fun assertRejected(ct: String, decode: (String) -> ByteArray = decodeB64) {
        try {
            HotKeyLogic.parseBlob(ct, decode)
        } catch (_: IllegalArgumentException) {
            return
        }
        throw AssertionError("expected IllegalArgumentException for: ${ct.take(40)}")
    }

    // -- parseBlob: legacy ECDSA ---------------------------------------------

    @Test
    fun parseBlob_roundTripsALegacyEcdsaBlob() {
        val tag = ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES) { 7 }
        val payload = ByteArray(HotKeyLogic.RSA_PAYLOAD_BYTES) { 9 }
        val blob = HotKeyLogic.parseBlob(validCiphertext(tag, payload), decodeB64)

        assertEquals(HotKeyBlobFormat.LEGACY_ECDSA, blob.format)
        assertEquals(encodeB64(tag), blob.suffix)
        assertEquals(HotKeyLogic.KEY_ALIAS_PREFIX + encodeB64(tag), blob.alias)
        assertArrayEquals(payload, blob.payload)
    }

    @Test
    fun parseBlob_keepsLegacyFalconInItsOwnNamespace() {
        val tag = ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES) { 23 }
        val encrypted = ByteArray(legacyFalconPayloadBytes) { 71 }
        val blob = HotKeyLogic.parseBlob(legacyFalconCiphertext(tag, encrypted), decodeB64)

        assertEquals(HotKeyBlobFormat.LEGACY_FALCON, blob.format)
        assertEquals("com.miden.wallet.hot.falcon." + encodeB64(tag), blob.alias)
        assertArrayEquals(encrypted, blob.payload)
    }

    @Test(expected = IllegalArgumentException::class)
    fun parseBlob_willNotTreatEcdsaPayloadAsFalcon() {
        HotKeyLogic.parseBlob("falcon:" + validCiphertext(), decodeB64)
    }

    @Test(expected = IllegalArgumentException::class)
    fun parseBlob_rejectsOversizedInputBeforeDecoding() {
        // One char over the bound; the decoder must never see it.
        HotKeyLogic.parseBlob("a".repeat(HotKeyLogic.MAX_CIPHERTEXT_CHARS + 1), rejectingDecoder)
    }

    @Test(expected = IllegalArgumentException::class)
    fun parseBlob_rejectsMissingSeparator() {
        HotKeyLogic.parseBlob(encodeB64(ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES)), decodeB64)
    }

    @Test(expected = IllegalArgumentException::class)
    fun parseBlob_rejectsEmptyTag() {
        HotKeyLogic.parseBlob(":" + encodeB64(ByteArray(HotKeyLogic.RSA_PAYLOAD_BYTES)), decodeB64)
    }

    @Test(expected = IllegalArgumentException::class)
    fun parseBlob_rejectsWrongTagLength() {
        HotKeyLogic.parseBlob(validCiphertext(tag = ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES - 1)), decodeB64)
    }

    @Test(expected = IllegalArgumentException::class)
    fun parseBlob_rejectsWrongPayloadLength() {
        HotKeyLogic.parseBlob(validCiphertext(payload = ByteArray(HotKeyLogic.RSA_PAYLOAD_BYTES + 1)), decodeB64)
    }

    @Test(expected = IllegalArgumentException::class)
    fun parseBlob_rejectsMalformedBase64() {
        HotKeyLogic.parseBlob("!!!not-base64!!!:AAAA", decodeB64)
    }

    @Test(expected = IllegalArgumentException::class)
    fun parseBlob_rejectsExtraSeparators() {
        // split(limit = 2) leaves the second ':' inside the payload part,
        // which must then fail base64 decoding.
        HotKeyLogic.parseBlob(validCiphertext() + ":extra", decodeB64)
    }

    // -- parseBlob: AES formats ------------------------------------------------

    @Test
    fun parseBlob_readsAnAesEcdsaBlob() {
        val tag = ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES) { 5 }
        val payload = ByteArray(60) { (it * 3).toByte() }
        val ct = aesCiphertext(falcon = false, tag = tag, payload = payload)
        val blob = HotKeyLogic.parseBlob(ct, decodeB64)

        assertTrue(ct.startsWith("v2:"))
        assertEquals(HotKeyBlobFormat.AES_ECDSA, blob.format)
        assertEquals(encodeB64(tag), blob.suffix)
        assertEquals("com.miden.wallet.hot.aes." + encodeB64(tag), blob.alias)
        assertArrayEquals(payload, blob.payload)
    }

    @Test
    fun parseBlob_readsAnAesFalconBlob() {
        val tag = ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES) { 6 }
        val payload = ByteArray(12 + 1281 + 16) { (it * 7).toByte() }
        val ct = aesCiphertext(falcon = true, tag = tag, payload = payload)
        val blob = HotKeyLogic.parseBlob(ct, decodeB64)

        assertTrue(ct.startsWith("falcon:v2:"))
        assertEquals(HotKeyBlobFormat.AES_FALCON, blob.format)
        assertEquals(encodeB64(tag), blob.suffix)
        assertEquals("com.miden.wallet.hot.aes.falcon." + encodeB64(tag), blob.alias)
        assertArrayEquals(payload, blob.payload)
    }

    @Test
    fun parseBlob_aesPayloadSizesMatchTheFormat() {
        assertEquals(60, HotKeyLogic.AES_ECDSA_PAYLOAD_BYTES)
        assertEquals(1309, HotKeyLogic.AES_FALCON_PAYLOAD_BYTES)
    }

    @Test
    fun parseBlob_rejectsAnAesEcdsaBlobWithAFalconOrLegacyPayload() {
        assertRejected(aesCiphertext(falcon = false, payload = ByteArray(HotKeyLogic.AES_FALCON_PAYLOAD_BYTES)))
        assertRejected(aesCiphertext(falcon = false, payload = ByteArray(HotKeyLogic.RSA_PAYLOAD_BYTES)))
        assertRejected(aesCiphertext(falcon = false, payload = ByteArray(HotKeyLogic.AES_ECDSA_PAYLOAD_BYTES - 1)))
        assertRejected(aesCiphertext(falcon = false, payload = ByteArray(HotKeyLogic.AES_ECDSA_PAYLOAD_BYTES + 1)))
    }

    @Test
    fun parseBlob_rejectsAnAesFalconBlobWithAnEcdsaOrLegacyPayload() {
        assertRejected(aesCiphertext(falcon = true, payload = ByteArray(HotKeyLogic.AES_ECDSA_PAYLOAD_BYTES)))
        assertRejected(aesCiphertext(falcon = true, payload = ByteArray(legacyFalconPayloadBytes)))
        assertRejected(aesCiphertext(falcon = true, payload = ByteArray(HotKeyLogic.AES_FALCON_PAYLOAD_BYTES - 1)))
    }

    @Test
    fun parseBlob_rejectsAnAesBlobWithAWrongTag() {
        assertRejected(aesCiphertext(falcon = false, tag = ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES - 1)))
        assertRejected(aesCiphertext(falcon = true, tag = ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES + 1)))
        assertRejected("v2::" + encodeB64(ByteArray(HotKeyLogic.AES_ECDSA_PAYLOAD_BYTES)))
    }

    @Test
    fun parseBlob_rejectsAesBlobsWithMissingOrExtraSegments() {
        val good = aesCiphertext(falcon = false)
        assertRejected("v2:")
        assertRejected("v2:" + good.substringAfter("v2:").substringBefore(":"))
        assertRejected("$good:")
        assertRejected("$good:extra")
        assertRejected("falcon:v2:")
        assertRejected(aesCiphertext(falcon = true) + ":x")
        // A second version marker is not accepted.
        assertRejected("v2:" + good)
    }

    @Test
    fun parseBlob_rejectsAesBlobsWithNonBase64TextBeforeDecoding() {
        val good = aesCiphertext(falcon = false)
        val suffix = good.substringAfter("v2:").substringBefore(":")
        val payload = good.substringAfterLast(":")
        // Same length, but one character outside the base64 alphabet.
        assertRejected("v2:" + suffix.replaceRange(0, 1, "-") + ":" + payload, rejectingDecoder)
        assertRejected("v2:" + suffix + ":" + payload.replaceRange(3, 4, "_"), rejectingDecoder)
        assertRejected("v2:" + suffix + ":" + payload.replaceRange(3, 4, " "), rejectingDecoder)
        // '=' inside the text, not at the end.
        assertRejected("v2:" + suffix.replaceRange(0, 1, "=") + ":" + payload, rejectingDecoder)
        // Wrong length is refused before decoding.
        assertRejected("v2:" + suffix + ":" + payload + "AAAA", rejectingDecoder)
        assertRejected("v2:" + suffix.dropLast(4) + ":" + payload, rejectingDecoder)
    }

    @Test
    fun parseBlob_rejectsOversizedAesBlobsBeforeDecoding() {
        assertRejected("v2:" + "A".repeat(HotKeyLogic.MAX_CIPHERTEXT_CHARS), rejectingDecoder)
        assertRejected("falcon:v2:" + "A".repeat(HotKeyLogic.MAX_FALCON_CIPHERTEXT_CHARS), rejectingDecoder)
    }

    // -- detectFormat ----------------------------------------------------------

    @Test
    fun detectFormat_selectsEachOfTheFourShapes() {
        assertEquals(HotKeyBlobFormat.LEGACY_ECDSA, HotKeyLogic.detectFormat(validCiphertext()))
        assertEquals(HotKeyBlobFormat.LEGACY_FALCON, HotKeyLogic.detectFormat(legacyFalconCiphertext()))
        assertEquals(HotKeyBlobFormat.AES_ECDSA, HotKeyLogic.detectFormat(aesCiphertext(falcon = false)))
        assertEquals(HotKeyBlobFormat.AES_FALCON, HotKeyLogic.detectFormat(aesCiphertext(falcon = true)))
    }

    @Test
    fun detectFormat_neverReadsALegacySuffixThatStartsWithV2AsTheMarker() {
        // Bytes 0xBF 0x60 encode to "v2A...": a legacy suffix can start with
        // "v2", but it is 24 characters, so ':' never follows the "v2".
        val tag = ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES)
        tag[0] = 0xBF.toByte()
        tag[1] = 0x60
        val legacy = validCiphertext(tag = tag)
        assertTrue(legacy.startsWith("v2"))
        assertEquals(HotKeyBlobFormat.LEGACY_ECDSA, HotKeyLogic.detectFormat(legacy))
        assertEquals(HotKeyBlobFormat.LEGACY_ECDSA, HotKeyLogic.parseBlob(legacy, decodeB64).format)

        val legacyFalcon = legacyFalconCiphertext(tag = tag)
        assertTrue(legacyFalcon.startsWith("falcon:v2"))
        assertEquals(HotKeyBlobFormat.LEGACY_FALCON, HotKeyLogic.detectFormat(legacyFalcon))
        assertEquals(HotKeyBlobFormat.LEGACY_FALCON, HotKeyLogic.parseBlob(legacyFalcon, decodeB64).format)
    }

    @Test
    fun detectFormat_legacyAndAesBlobsNeverShareAPrefix() {
        // Every valid legacy blob has ':' at index 24 (ECDSA) or 31 (Falcon),
        // and an AES blob has ':' at index 2 (ECDSA) or 9 (Falcon).
        assertEquals(24, validCiphertext().indexOf(':'))
        assertEquals(31, legacyFalconCiphertext().indexOf(':', startIndex = "falcon:".length))
        assertEquals(2, aesCiphertext(falcon = false).indexOf(':'))
        assertEquals(9, aesCiphertext(falcon = true).indexOf(':', startIndex = "falcon:".length))
    }

    // -- aliases ---------------------------------------------------------------

    @Test
    fun aliases_deriveFourDistinctNamespacesFromOneSuffix() {
        val suffix = encodeB64(ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES) { 1 })
        val legacyEcdsa = HotKeyLogic.legacyAliasFor(false, suffix)
        val legacyFalcon = HotKeyLogic.legacyAliasFor(true, suffix)
        val aesEcdsa = HotKeyLogic.aesAliasFor(false, suffix)
        val aesFalcon = HotKeyLogic.aesAliasFor(true, suffix)

        assertEquals("com.miden.wallet.hot.$suffix", legacyEcdsa)
        assertEquals("com.miden.wallet.hot.falcon.$suffix", legacyFalcon)
        assertEquals("com.miden.wallet.hot.aes.$suffix", aesEcdsa)
        assertEquals("com.miden.wallet.hot.aes.falcon.$suffix", aesFalcon)
        assertEquals(4, setOf(legacyEcdsa, legacyFalcon, aesEcdsa, aesFalcon).size)

        assertEquals(legacyEcdsa, HotKeyLogic.aliasFor(HotKeyBlobFormat.LEGACY_ECDSA, suffix))
        assertEquals(legacyFalcon, HotKeyLogic.aliasFor(HotKeyBlobFormat.LEGACY_FALCON, suffix))
        assertEquals(aesEcdsa, HotKeyLogic.aliasFor(HotKeyBlobFormat.AES_ECDSA, suffix))
        assertEquals(aesFalcon, HotKeyLogic.aliasFor(HotKeyBlobFormat.AES_FALCON, suffix))
    }

    @Test
    fun wrapperAliasesFor_returnsLegacyAndAesAliasesForEachKeyType() {
        val suffix = encodeB64(ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES) { 2 })

        assertEquals(
            listOf(HotKeyLogic.legacyAliasFor(false, suffix), HotKeyLogic.aesAliasFor(false, suffix)),
            HotKeyLogic.wrapperAliasesFor(false, suffix)
        )
        assertEquals(
            listOf(HotKeyLogic.legacyAliasFor(true, suffix), HotKeyLogic.aesAliasFor(true, suffix)),
            HotKeyLogic.wrapperAliasesFor(true, suffix)
        )
    }

    @Test
    fun aliases_legacyAndAesBlobsWithOneSuffixPointToTheSameSuffix() {
        val tag = ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES) { 77 }
        val legacy = HotKeyLogic.parseBlob(validCiphertext(tag = tag), decodeB64)
        val aes = HotKeyLogic.parseBlob(aesCiphertext(falcon = false, tag = tag), decodeB64)
        assertEquals(legacy.suffix, aes.suffix)
        assertEquals(legacy.alias, HotKeyLogic.legacyAliasFor(aes.format.falcon, aes.suffix))
        assertEquals(aes.alias, HotKeyLogic.aesAliasFor(legacy.format.falcon, legacy.suffix))

        val legacyFalcon = HotKeyLogic.parseBlob(legacyFalconCiphertext(tag = tag), decodeB64)
        val aesFalcon = HotKeyLogic.parseBlob(aesCiphertext(falcon = true, tag = tag), decodeB64)
        assertEquals(legacyFalcon.alias, HotKeyLogic.legacyAliasFor(aesFalcon.format.falcon, aesFalcon.suffix))
        assertEquals(aesFalcon.alias, HotKeyLogic.aesAliasFor(legacyFalcon.format.falcon, legacyFalcon.suffix))
    }

    @Test
    fun aliases_noLegacySuffixCanReachTheAesNamespace() {
        // Base64 has no '.', so "com.miden.wallet.hot.<suffix>" never starts
        // with "com.miden.wallet.hot.aes.".
        for (b in 0..255) {
            val suffix = encodeB64(ByteArray(HotKeyLogic.TAG_SUFFIX_BYTES) { b.toByte() })
            assertFalse(HotKeyLogic.legacyAliasFor(false, suffix).startsWith(HotKeyLogic.AES_KEY_ALIAS_PREFIX))
            assertFalse(HotKeyLogic.legacyAliasFor(true, suffix).startsWith(HotKeyLogic.AES_KEY_ALIAS_PREFIX))
        }
    }

    // -- length bounds -----------------------------------------------------------

    @Test
    fun bounds_everyValidBlobFitsItsBoundAndContainsASeparator() {
        val legacy = validCiphertext()
        val legacyFalcon = legacyFalconCiphertext()
        val aes = aesCiphertext(falcon = false)
        val aesFalcon = aesCiphertext(falcon = true)

        assertEquals(24 + 1 + 344, legacy.length)
        assertEquals(7 + 24 + 1 + 2088, legacyFalcon.length)
        assertEquals(3 + 24 + 1 + 80, aes.length)
        assertEquals(10 + 24 + 1 + 1748, aesFalcon.length)

        assertTrue(legacy.length <= HotKeyLogic.MAX_CIPHERTEXT_CHARS)
        assertTrue(aes.length <= HotKeyLogic.MAX_CIPHERTEXT_CHARS)
        assertTrue(legacyFalcon.length <= HotKeyLogic.MAX_FALCON_CIPHERTEXT_CHARS)
        assertTrue(aesFalcon.length <= HotKeyLogic.MAX_FALCON_CIPHERTEXT_CHARS)

        for (ct in listOf(legacy, legacyFalcon, aes, aesFalcon)) assertTrue(ct.contains(':'))
        assertTrue(legacyFalcon.startsWith("falcon:"))
        assertTrue(aesFalcon.startsWith("falcon:"))
    }

    @Test
    fun base64Chars_matchesPaddedEncoding() {
        for (n in listOf(1, 2, 3, 16, 60, 256, 1309, 1565)) {
            assertEquals(encodeB64(ByteArray(n)).length, HotKeyLogic.base64Chars(n))
        }
    }

    @Test
    fun isStrictBase64_acceptsOnlyPaddedStandardBase64() {
        assertTrue(HotKeyLogic.isStrictBase64("AAAA"))
        assertTrue(HotKeyLogic.isStrictBase64("ab+/"))
        assertTrue(HotKeyLogic.isStrictBase64("AA=="))
        assertTrue(HotKeyLogic.isStrictBase64("AAA="))
        assertFalse(HotKeyLogic.isStrictBase64(""))
        assertFalse(HotKeyLogic.isStrictBase64("AAA"))
        assertFalse(HotKeyLogic.isStrictBase64("A==="))
        assertFalse(HotKeyLogic.isStrictBase64("A=AA"))
        assertFalse(HotKeyLogic.isStrictBase64("ab-_"))
        assertFalse(HotKeyLogic.isStrictBase64("AA A"))
        assertFalse(HotKeyLogic.isStrictBase64("AA\nA"))
    }

    // -- isValidScalar --------------------------------------------------------

    // secp256k1 group order.
    private val n = BigInteger("FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141", 16)

    @Test
    fun isValidScalar_acceptsTheInclusiveRangeOneToNMinusOne() {
        assertTrue(HotKeyLogic.isValidScalar(BigInteger.ONE, n))
        assertTrue(HotKeyLogic.isValidScalar(n.subtract(BigInteger.ONE), n))
    }

    @Test
    fun isValidScalar_rejectsZeroNAndAbove() {
        assertFalse(HotKeyLogic.isValidScalar(BigInteger.ZERO, n))
        assertFalse(HotKeyLogic.isValidScalar(n, n))
        assertFalse(HotKeyLogic.isValidScalar(n.add(BigInteger.ONE), n))
    }

    // -- classify -------------------------------------------------------------

    @Test
    fun classify_mapsWireFormatFaultsToBadCiphertext() {
        assertEquals(
            HotKeyLogic.RejectCode.BAD_CIPHERTEXT,
            HotKeyLogic.classify(IllegalArgumentException("Malformed hot-key ciphertext"))
        )
    }

    @Test
    fun classify_mapsUnwrapFailedToRotationNotHardware() {
        // The realistic shape this PR exists for: an UnwrapFailedException
        // CARRYING a Keystore cause. Blob/key mismatch must classify as
        // UNWRAP_FAILED (rotate), never HARDWARE_UNAVAILABLE — even though
        // the cause chain alone would satisfy the hardware heuristic.
        val e = UnwrapFailedException(
            "hot-key unwrap failed",
            Exception("INCOMPATIBLE_MGF_DIGEST")
        )
        assertEquals(HotKeyLogic.RejectCode.UNWRAP_FAILED, HotKeyLogic.classify(e))
        assertEquals(
            HotKeyLogic.RejectCode.UNWRAP_FAILED,
            HotKeyLogic.classify(UnwrapFailedException("hot-key unwrap failed", FakeKeyStoreException(null)))
        )
    }

    @Test
    fun classify_mapsAnAesTagFailureToUnwrapFailed() {
        assertEquals(
            HotKeyLogic.RejectCode.UNWRAP_FAILED,
            HotKeyLogic.classify(javax.crypto.AEADBadTagException("tag mismatch"))
        )
        assertEquals(
            HotKeyLogic.RejectCode.UNWRAP_FAILED,
            HotKeyLogic.classify(UnwrapFailedException("hot-key AES-GCM authentication failed", javax.crypto.AEADBadTagException()))
        )
    }

    @Test
    fun classify_mapsProviderExceptionToHardwareUnavailable() {
        assertEquals(
            HotKeyLogic.RejectCode.HARDWARE_UNAVAILABLE,
            HotKeyLogic.classify(ProviderException("Keystore wrapper key is software-backed"))
        )
    }

    @Test
    fun classify_mapsUnknownErrorsToGeneric() {
        assertEquals(HotKeyLogic.RejectCode.GENERIC, HotKeyLogic.classify(RuntimeException("boom")))
    }

    // -- isHardwareUnavailable ------------------------------------------------

    // Name-based matching target: the substring is what the classifier keys
    // on, standing in for android.security.KeyStoreException (whose stub
    // constructor can't run on the plain JVM).
    private class FakeKeyStoreException(message: String?) : Exception(message)

    @Test
    fun isHardwareUnavailable_matchesByClassNameSubstring() {
        assertTrue(HotKeyLogic.isHardwareUnavailable(FakeKeyStoreException(null)))
        assertTrue(HotKeyLogic.isHardwareUnavailable(ProviderException("x")))
        assertTrue(HotKeyLogic.isHardwareUnavailable(java.security.NoSuchAlgorithmException("x")))
    }

    @Test
    fun isHardwareUnavailable_matchesByMessage() {
        assertTrue(HotKeyLogic.isHardwareUnavailable(Exception("INCOMPATIBLE_MGF_DIGEST")))
        assertTrue(HotKeyLogic.isHardwareUnavailable(Exception("Keymaster HAL returned -62")))
        assertTrue(HotKeyLogic.isHardwareUnavailable(Exception("StrongBox init failed")))
    }

    @Test
    fun isHardwareUnavailable_walksTheCauseChain() {
        val wrapped = RuntimeException("outer", Exception("mid", FakeKeyStoreException(null)))
        assertTrue(HotKeyLogic.isHardwareUnavailable(wrapped))
    }

    @Test
    fun isHardwareUnavailable_rejectsOrdinaryErrors() {
        assertFalse(HotKeyLogic.isHardwareUnavailable(RuntimeException("boom")))
        assertFalse(HotKeyLogic.isHardwareUnavailable(IllegalStateException("nope", RuntimeException("inner"))))
    }

    // -- promptAuthenticators ------------------------------------------------

    @Test
    fun promptAuthenticators_isBiometricOnlyOnApi28And29() {
        assertEquals(BiometricManager.Authenticators.BIOMETRIC_STRONG, HotKeyLogic.promptAuthenticators(28))
        assertEquals(BiometricManager.Authenticators.BIOMETRIC_STRONG, HotKeyLogic.promptAuthenticators(29))
    }

    @Test
    fun promptAuthenticators_allowsTheDeviceCredentialFromApi30() {
        val both = BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL
        assertEquals(both, HotKeyLogic.promptAuthenticators(30))
        assertEquals(both, HotKeyLogic.promptAuthenticators(35))
    }

    // -- describeThrowable ----------------------------------------------------

    @Test
    fun describeThrowable_neverLeaksABareNull() {
        assertEquals("unknown error", HotKeyLogic.describeThrowable(null))
        assertEquals("FakeKeyStoreException", HotKeyLogic.describeThrowable(FakeKeyStoreException(null)))
        assertEquals(
            "FakeKeyStoreException: code -1000",
            HotKeyLogic.describeThrowable(FakeKeyStoreException("code -1000"))
        )
    }

    // -- hardware-unavailable diagnostics -------------------------------------

    private class FakeStrongBoxKeyStoreException(message: String?) : Exception(message)

    @Test
    fun wrapFormatOf_mapsAllBlobFormatsAndNull() {
        assertEquals(HotKeyLogic.WrapFormat.AES_V2, HotKeyLogic.wrapFormatOf(HotKeyBlobFormat.AES_ECDSA))
        assertEquals(HotKeyLogic.WrapFormat.AES_V2, HotKeyLogic.wrapFormatOf(HotKeyBlobFormat.AES_FALCON))
        assertEquals(HotKeyLogic.WrapFormat.LEGACY_RSA, HotKeyLogic.wrapFormatOf(HotKeyBlobFormat.LEGACY_ECDSA))
        assertEquals(HotKeyLogic.WrapFormat.LEGACY_RSA, HotKeyLogic.wrapFormatOf(HotKeyBlobFormat.LEGACY_FALCON))
        assertEquals(HotKeyLogic.WrapFormat.UNKNOWN, HotKeyLogic.wrapFormatOf(null))
    }

    @Test
    fun hardwareUnavailableClass_distinguishesEachCauseClass() {
        assertEquals(
            HotKeyLogic.HardwareClass.STRONGBOX_UNAVAILABLE,
            HotKeyLogic.hardwareUnavailableClass(FakeStrongBoxKeyStoreException("x"))
        )
        assertEquals(
            HotKeyLogic.HardwareClass.KEYSTORE_EXCEPTION,
            HotKeyLogic.hardwareUnavailableClass(FakeKeyStoreException(null))
        )
        assertEquals(
            HotKeyLogic.HardwareClass.PROVIDER_EXCEPTION,
            HotKeyLogic.hardwareUnavailableClass(ProviderException("outer", FakeKeyStoreException(null)))
        )
        assertEquals(
            HotKeyLogic.HardwareClass.NO_SUCH_ALGORITHM,
            HotKeyLogic.hardwareUnavailableClass(java.security.NoSuchAlgorithmException("x"))
        )
        assertEquals(
            HotKeyLogic.HardwareClass.NO_SUCH_PROVIDER,
            HotKeyLogic.hardwareUnavailableClass(java.security.NoSuchProviderException("x"))
        )
        assertEquals(
            HotKeyLogic.HardwareClass.MESSAGE_MATCH,
            HotKeyLogic.hardwareUnavailableClass(Exception("Keymaster HAL returned -62"))
        )
        assertEquals(null, HotKeyLogic.hardwareUnavailableClass(RuntimeException("boom")))
    }

    @Test
    fun hardwareUnavailableClass_guardsCauseCycles() {
        val a = RuntimeException("a")
        val b = RuntimeException("b", a)
        a.initCause(b)
        assertEquals(null, HotKeyLogic.hardwareUnavailableClass(a))
    }

    @Test
    fun keystoreTransient_respectsApiLevelWalksChainAndGuardsCycles() {
        val wrapped = ProviderException("outer", FakeKeyStoreException("inner"))
        assertEquals(
            HotKeyLogic.KeystoreTransient.UNAVAILABLE,
            HotKeyLogic.keystoreTransient(wrapped, 32) { throw AssertionError("must not run below API 33") }
        )
        assertEquals(
            HotKeyLogic.KeystoreTransient.TRUE,
            HotKeyLogic.keystoreTransient(wrapped, 33) { if (it is FakeKeyStoreException) true else null }
        )
        assertEquals(
            HotKeyLogic.KeystoreTransient.FALSE,
            HotKeyLogic.keystoreTransient(wrapped, 35) { if (it is FakeKeyStoreException) false else null }
        )
        assertEquals(
            HotKeyLogic.KeystoreTransient.UNAVAILABLE,
            HotKeyLogic.keystoreTransient(ProviderException("no ks"), 33) { null }
        )
        val a = RuntimeException("a")
        val b = RuntimeException("b", a)
        a.initCause(b)
        assertEquals(
            HotKeyLogic.KeystoreTransient.UNAVAILABLE,
            HotKeyLogic.keystoreTransient(a, 33) { null }
        )
    }

    @Test
    fun hardwareDiagnosticEnums_matchClosedWireValues() {
        assertEquals(listOf("aes_v2", "legacy_rsa", "unknown"), HotKeyLogic.WrapFormat.values().map { it.wire })
        assertEquals(
            listOf("parse", "keystore_load", "get_key", "cipher_init", "cipher_final", "other"),
            HotKeyLogic.OpStage.values().map { it.wire }
        )
        assertEquals(
            listOf(
                "strongbox_unavailable",
                "keystore_exception",
                "provider_exception",
                "no_such_algorithm",
                "no_such_provider",
                "message_match"
            ),
            HotKeyLogic.HardwareClass.values().map { it.wire }
        )
        assertEquals(
            listOf("true", "false", "unavailable"),
            HotKeyLogic.KeystoreTransient.values().map { it.wire }
        )
    }
}
