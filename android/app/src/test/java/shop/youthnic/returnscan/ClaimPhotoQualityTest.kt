package shop.youthnic.returnscan

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import shop.youthnic.returnscan.util.ClaimPhotoQuality

class ClaimPhotoQualityTest {

    private fun patternedLuma(width: Int, height: Int, minVal: Int = 55, maxVal: Int = 215, block: Int = 2): ByteArray {
        val out = ByteArray(width * height)
        for (y in 0 until height) {
            for (x in 0 until width) {
                val cell = ((x / block) + (y / block)) % 2 == 0
                val v = if (cell) maxVal else minVal
                out[y * width + x] = v.toByte()
            }
        }
        return out
    }

    private fun solidLuma(width: Int, height: Int, value: Int): ByteArray =
        ByteArray(width * height) { value.toByte() }

    @Test
    fun evaluateLumaSamplesAcceptsSharpWellLitHighResPhoto() {
        val luma = patternedLuma(160, 120)
        val verdict = ClaimPhotoQuality.evaluateLumaSamples(160, 120, luma, fullWidth = 1600, fullHeight = 1200)

        assertTrue("Expected sharp well-lit photo to pass, got: $verdict", verdict.passed)
        assertTrue("Expected score >= 70, got ${verdict.score}", verdict.score >= 70)
        assertTrue(verdict.issues.isEmpty())
        assertTrue(verdict.badgeText.startsWith("Sharp & Clear"))
    }

    @Test
    fun evaluateLumaSamplesRejectsBlurryFlatPhoto() {
        val luma = solidLuma(160, 120, 128)
        val verdict = ClaimPhotoQuality.evaluateLumaSamples(160, 120, luma, fullWidth = 1600, fullHeight = 1200)

        assertFalse(verdict.passed)
        assertTrue(verdict.issues.contains(ClaimPhotoQuality.QualityIssue.BLURRY))
        assertTrue(verdict.score < 60)
        assertTrue(verdict.guidance.contains("steady", ignoreCase = true))
    }

    @Test
    fun evaluateLumaSamplesRejectsTooDarkPhoto() {
        val luma = patternedLuma(160, 120, minVal = 4, maxVal = 24)
        val verdict = ClaimPhotoQuality.evaluateLumaSamples(160, 120, luma, fullWidth = 1600, fullHeight = 1200)

        assertFalse(verdict.passed)
        assertTrue(verdict.issues.contains(ClaimPhotoQuality.QualityIssue.TOO_DARK))
        assertTrue(verdict.guidance.contains("Torch", ignoreCase = true))
    }

    @Test
    fun evaluateLumaSamplesRejectsOverexposedGlarePhoto() {
        val luma = patternedLuma(160, 120, minVal = 242, maxVal = 255)
        val verdict = ClaimPhotoQuality.evaluateLumaSamples(160, 120, luma, fullWidth = 1600, fullHeight = 1200)

        assertFalse(verdict.passed)
        assertTrue(verdict.issues.contains(ClaimPhotoQuality.QualityIssue.OVEREXPOSED))
    }

    @Test
    fun evaluateLumaSamplesRejectsLowResolutionCapture() {
        val luma = patternedLuma(160, 120)
        val verdict = ClaimPhotoQuality.evaluateLumaSamples(160, 120, luma, fullWidth = 640, fullHeight = 400)

        assertFalse(verdict.passed)
        assertTrue(verdict.issues.contains(ClaimPhotoQuality.QualityIssue.LOW_RESOLUTION))
    }

    @Test
    fun photoSlotSpecJsonRoundTripsAndFindsNextRequiredSlot() {
        val slots = listOf(
            ClaimPhotoQuality.PhotoSlotSpec("shipping_label", "Shipping Label", true, 1, 2, 1, 25),
            ClaimPhotoQuality.PhotoSlotSpec("product_images", "Product Images", true, 2, 10, 1, 25),
            ClaimPhotoQuality.PhotoSlotSpec("attachments", "Extra Proof", false, 0, 5, 0, 25)
        )
        val decoded = ClaimPhotoQuality.PhotoSlotSpec.fromJsonList(
            ClaimPhotoQuality.PhotoSlotSpec.toJsonList(slots)
        )
        assertEquals(slots, decoded)

        val nextAfterLabel = ClaimPhotoQuality.nextPendingPhotoSlot(decoded, "shipping_label")
        assertNotNull(nextAfterLabel)
        assertEquals("product_images", nextAfterLabel?.fieldKey)

        val allSatisfied = decoded.map { it.copy(capturedCount = maxOf(it.capturedCount, it.minCount)) }
        assertNull(ClaimPhotoQuality.nextPendingPhotoSlot(allSatisfied, "product_images"))
    }

    @Test
    fun framingHintAndReadinessSummaryProvideClearOperatorGuidance() {
        assertTrue(ClaimPhotoQuality.framingHintFor("shipping_label", "Label", "Amazon").contains("AWB"))
        assertTrue(ClaimPhotoQuality.framingHintFor("barcode_image", "Barcode", "Flipkart").contains("barcode"))
        assertTrue(ClaimPhotoQuality.framingHintFor("product_images", "Product Received", "Meesho").contains("product"))
        assertTrue(ClaimPhotoQuality.readinessSummary(1, 3, "Product Images", null).contains("Next photo: Product Images"))
        assertTrue(ClaimPhotoQuality.readinessSummary(2, 3, null, "Unpacking Video").contains("Record video: Unpacking Video"))
        assertTrue(ClaimPhotoQuality.readinessSummary(3, 3, null, null).contains("Tap Submit Claim"))
    }
}
