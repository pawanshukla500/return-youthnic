package shop.youthnic.returnscan.util

import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.sqrt

/**
 * Pure Kotlin quality, lighting, sharpness, and guided-slot rules for claim evidence photos.
 * Zero Android framework dependencies so JVM unit tests exercise every threshold directly.
 */
object ClaimPhotoQuality {

    const val MIN_LONG_EDGE_PX = 800
    const val MIN_SHORT_EDGE_PX = 480
    const val MIN_MEAN_BRIGHTNESS = 45.0
    const val MAX_MEAN_BRIGHTNESS = 225.0
    const val MAX_SHADOW_RATIO = 0.78
    const val MAX_GLARE_RATIO = 0.45
    const val MIN_MEAN_LAPLACIAN = 4.5
    const val MIN_CONTRAST_STDDEV = 12.0
    const val AUTO_CAPTURE_MIN_SCORE = 78
    const val AUTO_CAPTURE_STEADY_FRAMES = 4

    enum class QualityIssue(val shortLabel: String, val guidance: String) {
        EMPTY("No image", "No image data captured. Please retake photo."),
        LOW_RESOLUTION("Low resolution", "Move slightly closer so full label or product detail is sharp (>= 800x480)."),
        TOO_DARK("Too dark", "Too dark — turn on Torch or move under overhead light."),
        OVEREXPOSED("Too bright", "Strong glare detected — tilt label slightly away from light."),
        BLURRY("Blurry", "Hold phone steady and tap the subject to focus before capturing.")
    }

    data class Verdict(
        val passed: Boolean,
        val score: Int,
        val brightness: Double,
        val sharpness: Int,
        val badgeText: String,
        val guidance: String,
        val issues: List<QualityIssue>
    )

    /** Lightweight slot descriptor passed to the in-app Guided Claim Photo Studio. */
    data class PhotoSlotSpec(
        val fieldKey: String,
        val fieldLabel: String,
        val required: Boolean,
        val minCount: Int,
        val maxCount: Int,
        val capturedCount: Int,
        val maxFileSizeMb: Int
    ) {
        val requiredTarget: Int get() = if (required) maxOf(1, minCount) else 0
        val needsMoreRequired: Boolean get() = required && capturedCount < requiredTarget
        val canAddMore: Boolean get() = capturedCount < maxCount

        fun progressLabel(): String = "$capturedCount / $maxCount"

        companion object {
            fun toJsonList(slots: List<PhotoSlotSpec>): String {
                val arr = JSONArray()
                for (s in slots) {
                    arr.put(JSONObject().apply {
                        put("fieldKey", s.fieldKey)
                        put("fieldLabel", s.fieldLabel)
                        put("required", s.required)
                        put("minCount", s.minCount)
                        put("maxCount", s.maxCount)
                        put("capturedCount", s.capturedCount)
                        put("maxFileSizeMb", s.maxFileSizeMb)
                    })
                }
                return arr.toString()
            }

            fun fromJsonList(raw: String?): List<PhotoSlotSpec> {
                if (raw.isNullOrBlank()) return emptyList()
                return try {
                    val arr = JSONArray(raw)
                    (0 until arr.length()).mapNotNull { i ->
                        val o = arr.optJSONObject(i) ?: return@mapNotNull null
                        val key = o.optString("fieldKey").trim()
                        if (key.isEmpty()) return@mapNotNull null
                        PhotoSlotSpec(
                            fieldKey = key,
                            fieldLabel = o.optString("fieldLabel").ifBlank { key },
                            required = o.optBoolean("required", false),
                            minCount = o.optInt("minCount", 1).coerceAtLeast(0),
                            maxCount = o.optInt("maxCount", 5).coerceAtLeast(1),
                            capturedCount = o.optInt("capturedCount", 0).coerceAtLeast(0),
                            maxFileSizeMb = o.optInt("maxFileSizeMb", 25).coerceIn(1, 100)
                        )
                    }
                } catch (_: Exception) {
                    emptyList()
                }
            }
        }
    }

    /**
     * Evaluates an 8-bit grayscale [luma] grid of size [width] x [height] (with optional original photo size
     * [fullWidth] x [fullHeight]) for brightness, glare, contrast, resolution, and center-ROI edge sharpness.
     */
    fun evaluateLumaSamples(
        width: Int,
        height: Int,
        luma: ByteArray,
        fullWidth: Int = width,
        fullHeight: Int = height
    ): Verdict {
        if (width < 8 || height < 8 || luma.size < width * height) {
            return Verdict(
                passed = false,
                score = 0,
                brightness = 0.0,
                sharpness = 0,
                badgeText = "No Image Data",
                guidance = QualityIssue.EMPTY.guidance,
                issues = listOf(QualityIssue.EMPTY)
            )
        }

        // Analyze center 70% ROI so dark packing-table borders do not penalize a centered label/item.
        val x0 = (width * 0.15).roundToInt().coerceIn(1, width - 3)
        val x1 = (width * 0.85).roundToInt().coerceIn(x0 + 2, width - 2)
        val y0 = (height * 0.15).roundToInt().coerceIn(1, height - 3)
        val y1 = (height * 0.85).roundToInt().coerceIn(y0 + 2, height - 2)

        var sum = 0.0
        var sumSq = 0.0
        var darkCount = 0
        var glareCount = 0
        var roiCount = 0
        var lapSum = 0.0
        var lapCount = 0

        for (y in y0..y1) {
            val row = y * width
            val rowUp = (y - 1) * width
            val rowDown = (y + 1) * width
            for (x in x0..x1) {
                val c = luma[row + x].toInt() and 0xFF
                sum += c
                sumSq += (c * c).toDouble()
                if (c <= 22) darkCount++
                if (c >= 250) glareCount++
                roiCount++

                val u = luma[rowUp + x].toInt() and 0xFF
                val d = luma[rowDown + x].toInt() and 0xFF
                val l = luma[row + x - 1].toInt() and 0xFF
                val r = luma[row + x + 1].toInt() and 0xFF
                lapSum += abs(4 * c - u - d - l - r).toDouble()
                lapCount++
            }
        }

        val mean = if (roiCount > 0) sum / roiCount else 0.0
        val variance = if (roiCount > 0) (sumSq / roiCount - mean * mean).coerceAtLeast(0.0) else 0.0
        val stddev = sqrt(variance)
        val darkRatio = if (roiCount > 0) darkCount.toDouble() / roiCount else 1.0
        val glareRatio = if (roiCount > 0) glareCount.toDouble() / roiCount else 0.0
        val meanLap = if (lapCount > 0) lapSum / lapCount else 0.0
        val sharpness = ((meanLap / 12.0) * 100.0).roundToInt().coerceIn(0, 100)

        val issues = mutableListOf<QualityIssue>()
        if (mean < MIN_MEAN_BRIGHTNESS || darkRatio > MAX_SHADOW_RATIO) {
            issues.add(QualityIssue.TOO_DARK)
        } else if (mean > MAX_MEAN_BRIGHTNESS || glareRatio > MAX_GLARE_RATIO) {
            issues.add(QualityIssue.OVEREXPOSED)
        }

        if (fullWidth > 0 && fullHeight > 0 &&
            (maxOf(fullWidth, fullHeight) < MIN_LONG_EDGE_PX || minOf(fullWidth, fullHeight) < MIN_SHORT_EDGE_PX)
        ) {
            issues.add(QualityIssue.LOW_RESOLUTION)
        }

        if (meanLap < MIN_MEAN_LAPLACIAN || stddev < MIN_CONTRAST_STDDEV) {
            issues.add(QualityIssue.BLURRY)
        }

        val lightingScore = (100.0 - abs(mean - 130.0) * 0.8).coerceIn(0.0, 100.0)
        val contrastScore = ((stddev / 45.0) * 100.0).coerceIn(0.0, 100.0)
        var overall = (sharpness * 0.60 + lightingScore * 0.25 + contrastScore * 0.15).roundToInt().coerceIn(0, 100)
        if (issues.isNotEmpty()) {
            overall = minOf(overall, 59)
        } else {
            overall = maxOf(overall, 70)
        }

        val primary = issues.firstOrNull()
        val passed = primary == null
        val badgeText = if (passed) {
            "Sharp & Clear ($overall%)"
        } else {
            "${primary!!.shortLabel} ($overall%)"
        }
        val guidance = if (passed) {
            "Proper & accurate — ready to save"
        } else {
            primary!!.guidance
        }

        return Verdict(
            passed = passed,
            score = overall,
            brightness = mean,
            sharpness = sharpness,
            badgeText = badgeText,
            guidance = guidance,
            issues = issues
        )
    }

    /** Returns an actionable framing instruction tailored to the evidence slot key/label. */
    fun framingHintFor(fieldKey: String, fieldLabel: String, marketplace: String = ""): String {
        val key = fieldKey.lowercase(Locale.US)
        val label = fieldLabel.lowercase(Locale.US)
        val portal = marketplace.trim().ifBlank { "Claim" }
        return when {
            key.contains("label") || key.contains("waybill") || label.contains("label") || label.contains("waybill") ->
                "Center $portal shipping label in frame · Keep AWB & Order ID crisp and flat"
            key.contains("barcode") || label.contains("barcode") ->
                "Align courier/product barcode inside the green box · Hold 15–20 cm away"
            key.contains("package") || key.contains("outer") || label.contains("outer") || label.contains("packaging") ->
                "Capture full outer flyer/box with tamper seal & label visible in one frame"
            key.contains("product") || key.contains("damage") || key.contains("wrong") ||
                label.contains("product") || label.contains("damage") || label.contains("wrong") ->
                "Show full returned product + clear close-up of tag, color, wrong item, or defect"
            key.contains("missing") || label.contains("missing") ->
                "Lay opened packet & all received items flat side by side in bright light"
            key.contains("invoice") || key.contains("attach") || key.contains("document") || label.contains("invoice") ->
                "Keep invoice or document edges inside guide · Text must be readable without glare"
            else ->
                "Center $fieldLabel inside green guide · Ensure bright light and sharp focus"
        }
    }

    /**
     * Picks the next photo slot that still requires evidence, starting right after [currentFieldKey] if possible,
     * falling back to any required incomplete slot, or null when all required slots are already satisfied.
     */
    fun nextPendingPhotoSlot(slots: List<PhotoSlotSpec>, currentFieldKey: String = ""): PhotoSlotSpec? {
        if (slots.isEmpty()) return null
        val curIdx = slots.indexOfFirst { it.fieldKey == currentFieldKey }
        if (curIdx >= 0) {
            val after = slots.subList(curIdx + 1, slots.size).firstOrNull { it.needsMoreRequired }
            if (after != null) return after
        }
        return slots.firstOrNull { it.needsMoreRequired }
    }

    /** Builds the Step 2 automation status line guiding operators toward one-tap submission. */
    fun readinessSummary(
        requiredDone: Int,
        requiredTotal: Int,
        nextPhotoLabel: String?,
        missingVideoLabel: String?
    ): String = when {
        requiredTotal <= 0 -> "Ready — capture optional evidence or tap Submit Claim"
        nextPhotoLabel != null -> "$requiredDone / $requiredTotal required ready · Next photo: $nextPhotoLabel"
        missingVideoLabel != null -> "$requiredDone / $requiredTotal required ready · Record video: $missingVideoLabel"
        else -> "All $requiredTotal required evidence ready · Tap Submit Claim below"
    }
}
