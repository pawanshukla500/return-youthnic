package shop.youthnic.returnscan.util

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.camera.core.ImageProxy
import shop.youthnic.returnscan.data.ImageCache
import java.io.File

/**
 * Android CameraX / Bitmap bridge for [ClaimPhotoQuality]. Samples Y-plane luminance directly from
 * [ImageProxy] without Bitmap allocation for fast live telemetry, and verifies captured JPEG files off the main thread.
 */
object EvidencePhotoQualityCheck {

    private const val LIVE_SAMPLE_W = 160
    private const val LIVE_SAMPLE_H = 120

    /** Evaluates one live CameraX [ImageAnalysis] frame cleanly for real-time sharpness and lighting hints. */
    fun evaluateImageProxy(image: ImageProxy): ClaimPhotoQuality.Verdict {
        val plane = image.planes.firstOrNull() ?: return ClaimPhotoQuality.evaluateLumaSamples(0, 0, ByteArray(0))
        val imgW = image.width
        val imgH = image.height
        if (imgW < 16 || imgH < 16) return ClaimPhotoQuality.evaluateLumaSamples(0, 0, ByteArray(0))

        val buffer = plane.buffer
        val rowStride = plane.rowStride
        val pixelStride = plane.pixelStride
        val grid = ByteArray(LIVE_SAMPLE_W * LIVE_SAMPLE_H)

        for (gy in 0 until LIVE_SAMPLE_H) {
            val sy = (gy * imgH) / LIVE_SAMPLE_H
            val rowBase = sy * rowStride
            val outBase = gy * LIVE_SAMPLE_W
            for (gx in 0 until LIVE_SAMPLE_W) {
                val sx = (gx * imgW) / LIVE_SAMPLE_W
                val idx = rowBase + sx * pixelStride
                if (idx in 0 until buffer.limit()) {
                    grid[outBase + gx] = buffer.get(idx)
                }
            }
        }
        // Live preview frames target full capture >= MIN_LONG_EDGE_PX; judge sharpness & lighting live without false resolution warns.
        return ClaimPhotoQuality.evaluateLumaSamples(
            width = LIVE_SAMPLE_W,
            height = LIVE_SAMPLE_H,
            luma = grid,
            fullWidth = maxOf(imgW, ClaimPhotoQuality.MIN_LONG_EDGE_PX),
            fullHeight = maxOf(imgH, ClaimPhotoQuality.MIN_SHORT_EDGE_PX)
        )
    }

    /** Evaluates a captured JPEG [file] on disk for sharpness, lighting, glare, and real resolution. Blocking: call off main thread. */
    fun evaluateJpegFile(file: File): ClaimPhotoQuality.Verdict {
        if (!file.isFile || file.length() <= 0L) {
            return ClaimPhotoQuality.evaluateLumaSamples(0, 0, ByteArray(0))
        }
        var bitmap: Bitmap? = null
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(file.absolutePath, bounds)
            val fullW = bounds.outWidth
            val fullH = bounds.outHeight
            if (fullW <= 0 || fullH <= 0) {
                return ClaimPhotoQuality.evaluateLumaSamples(0, 0, ByteArray(0))
            }

            val sampled = ImageCache.decodeSampledBitmap(file.absolutePath, 240, 240, Bitmap.Config.ARGB_8888)
                ?: return ClaimPhotoQuality.evaluateLumaSamples(0, 0, ByteArray(0))
            bitmap = sampled
            val w = sampled.width
            val h = sampled.height
            val pixels = IntArray(w * h)
            sampled.getPixels(pixels, 0, w, 0, 0, w, h)
            val luma = ByteArray(pixels.size)
            for (i in pixels.indices) {
                val px = pixels[i]
                val r = (px shr 16) and 0xFF
                val g = (px shr 8) and 0xFF
                val b = px and 0xFF
                luma[i] = ((77 * r + 150 * g + 29 * b) shr 8).toByte()
            }
            ClaimPhotoQuality.evaluateLumaSamples(w, h, luma, fullWidth = fullW, fullHeight = fullH)
        } catch (_: Exception) {
            ClaimPhotoQuality.evaluateLumaSamples(0, 0, ByteArray(0))
        } catch (_: OutOfMemoryError) {
            ClaimPhotoQuality.evaluateLumaSamples(0, 0, ByteArray(0))
        } finally {
            bitmap?.recycle()
        }
    }
}
