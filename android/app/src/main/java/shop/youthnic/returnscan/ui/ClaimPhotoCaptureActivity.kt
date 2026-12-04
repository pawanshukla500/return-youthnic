package shop.youthnic.returnscan.ui

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.hardware.camera2.CameraMetadata
import android.hardware.camera2.CaptureRequest
import android.os.Bundle
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.annotation.OptIn
import androidx.appcompat.app.AppCompatActivity
import androidx.camera.camera2.interop.Camera2Interop
import androidx.camera.camera2.interop.ExperimentalCamera2Interop
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.FocusMeteringAction
import androidx.camera.core.AspectRatio
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.google.android.material.snackbar.Snackbar
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import shop.youthnic.returnscan.R
import shop.youthnic.returnscan.ReturnScanApp
import shop.youthnic.returnscan.claim.EvidenceUploads
import shop.youthnic.returnscan.data.ImageCache
import shop.youthnic.returnscan.databinding.ActivityClaimPhotoBinding
import shop.youthnic.returnscan.util.CameraTuning
import shop.youthnic.returnscan.util.ClaimPhotoQuality
import shop.youthnic.returnscan.util.Cue
import shop.youthnic.returnscan.util.EvidencePhoto
import shop.youthnic.returnscan.util.EvidencePhotoQualityCheck
import java.io.File
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * In-app CameraX Guided Claim Photo Studio.
 * Evaluates live frame sharpness/lighting, supports tap-to-focus, torch, zoom, and optional Auto-Snap,
 * verifies every captured photo before returning to [ClaimCaptureActivity], and steps operators cleanly
 * through required slots so claims are accurate on the first attempt.
 */
class ClaimPhotoCaptureActivity : AppCompatActivity() {

    private lateinit var binding: ActivityClaimPhotoBinding
    private var cameraProvider: ProcessCameraProvider? = null
    private var camera: Camera? = null
    private var imageCapture: ImageCapture? = null
    private val cameraExecutor: ExecutorService by lazy { Executors.newSingleThreadExecutor() }

    private var marketplaceName: String = "Meesho"
    private var subOrderText: String = ""
    private var guidedMode: Boolean = false
    private val isFlipkartFast: Boolean get() = marketplaceName.equals("Flipkart", ignoreCase = true)
    private val isAmazonFast: Boolean get() = marketplaceName.equals("Amazon", ignoreCase = true)
    private val isMyntraFast: Boolean get() = marketplaceName.contains("myntra", ignoreCase = true)
    private val isFastCapture: Boolean get() = isFlipkartFast || isAmazonFast || isMyntraFast
    private val slots = mutableListOf<ClaimPhotoQuality.PhotoSlotSpec>()
    private var activeSlotIndex = 0

    private val acceptedItems = mutableListOf<AcceptedShot>()
    private var pendingReviewFile: File? = null
    private var pendingReviewScore: Int = 0

    private var isTorchOn = false
    private var isZoomedIn = false
    private var autoSnapEnabled = false
    private var isCapturing = false
    private var lastAnalyzedAt = 0L
    private var lastAutoSnapAt = 0L
    private var consecutiveSharpFrames = 0

    data class AcceptedShot(val fieldKey: String, val file: File, val score: Int) {
        fun encode(): String = "$fieldKey|${file.absolutePath}|$score"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityClaimPhotoBinding.inflate(layoutInflater)
        setContentView(binding.root)

        marketplaceName = intent.getStringExtra(EXTRA_MARKETPLACE).orEmpty().ifBlank { "Meesho" }
        subOrderText = intent.getStringExtra(EXTRA_SUB_ORDER).orEmpty().trim()
        guidedMode = intent.getBooleanExtra(EXTRA_GUIDED_MODE, false)
        autoSnapEnabled = intent.getBooleanExtra(EXTRA_AUTO_SNAP_DEFAULT, false)

        val parsedSlots = ClaimPhotoQuality.PhotoSlotSpec.fromJsonList(intent.getStringExtra(EXTRA_SLOTS_JSON))
        if (parsedSlots.isEmpty()) {
            val fallbackKey = intent.getStringExtra(EXTRA_INITIAL_FIELD_KEY).orEmpty().ifBlank { "product_images" }
            val fallbackLabel = intent.getStringExtra(EXTRA_INITIAL_FIELD_LABEL).orEmpty().ifBlank { "Claim Photo" }
            slots.add(ClaimPhotoQuality.PhotoSlotSpec(fallbackKey, fallbackLabel, true, 1, 10, 0, 25))
        } else {
            slots.addAll(parsedSlots)
        }

        if (isFlipkartFast) {
            slots.sortBy { if (it.fieldKey == "reverse_waybill") 0 else 1 }
        }
        // The camera opens on the category the operator tapped (initialKey). Never silently start on
        // another category: that saved the photo under a category the operator never chose. A tapped
        // slot that is already full (server media counts toward capturedCount) falls back to the first
        // slot still needing photos instead of dead-ending every shutter press.
        val initialKey = intent.getStringExtra(EXTRA_INITIAL_FIELD_KEY).orEmpty()
        val tappedIndex = slots.indexOfFirst { it.fieldKey == initialKey }
        // Replaceable singleton slots (serial) stay shootable when full: retaking replaces in place.
        val shootable = { s: ClaimPhotoQuality.PhotoSlotSpec -> EvidenceUploads.canCapture(s.fieldKey, s.capturedCount, s.maxCount) }
        activeSlotIndex = tappedIndex.takeIf { it >= 0 && shootable(slots[it]) }
            ?: slots.indexOfFirst { shootable(it) }.takeIf { it >= 0 }
            ?: tappedIndex.takeIf { it >= 0 }
            ?: slots.indexOfFirst { it.needsMoreRequired }.takeIf { it >= 0 }
            ?: 0

        setupHeaderAndControls()
        renderActiveSlotUi()
        startCamera()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (binding.cardReviewOverlay.visibility == View.VISIBLE) {
                    discardPendingReviewAndResume()
                } else {
                    finishStudioWithResults()
                }
            }
        })
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun setupHeaderAndControls() {
        binding.ivPhotoMarketplaceLogo.setImageResource(MarketplaceBrandUi.logoResFor(marketplaceName))
        binding.tvPhotoMarketplace.text = "$marketplaceName · Guided Camera"
        binding.tvPhotoSubOrder.text = if (subOrderText.isNotBlank()) "Order / Sub Order: $subOrderText" else "Tap subject to focus"

        binding.btnPhotoClose.setOnClickListener {
            discardPendingReviewFileOnly()
            finishStudioWithResults()
        }
        binding.btnPhotoTorch.setOnClickListener { toggleTorch() }
        binding.btnPhotoZoom.setOnClickListener { toggleZoom() }
        binding.btnAutoSnapToggle.setOnClickListener {
            autoSnapEnabled = !autoSnapEnabled
            consecutiveSharpFrames = 0
            updateAutoSnapButton()
        }
        updateAutoSnapButton()

        binding.btnSystemCameraFallback.setOnClickListener {
            discardPendingReviewFileOnly()
            val slot = currentSlot()
            setResult(
                Activity.RESULT_OK,
                Intent().apply {
                    putStringArrayListExtra(EXTRA_CAPTURED_ITEMS, ArrayList(acceptedItems.map { it.encode() }))
                    putExtra(EXTRA_USE_SYSTEM_CAMERA, true)
                    putExtra(EXTRA_ACTIVE_FIELD_KEY, slot?.fieldKey ?: "")
                }
            )
            finish()
        }

        if (isFastCapture) {
            binding.btnAutoSnapToggle.visibility = View.GONE
            binding.btnFinishCapture.visibility = View.GONE
            // Amazon keeps the system-camera fallback as its CameraX recovery path.
            if (isFlipkartFast) binding.btnSystemCameraFallback.visibility = View.GONE
            binding.layoutPhotoSlotChips.visibility = View.GONE
        }
        binding.btnCapturePhoto.setOnClickListener { capturePhoto() }
        binding.btnFinishCapture.setOnClickListener {
            discardPendingReviewFileOnly()
            finishStudioWithResults()
        }

        binding.btnReviewRetake.setOnClickListener { discardPendingReviewAndResume() }
        binding.btnReviewAcceptNext.setOnClickListener { acceptPendingReview(advanceToNext = true) }
        binding.btnReviewAddMore.setOnClickListener { acceptPendingReview(advanceToNext = false) }
        binding.btnReviewUseAnyway.setOnClickListener { acceptPendingReview(advanceToNext = true) }

        binding.previewPhoto.setOnTouchListener { view, event ->
            if (event.action == MotionEvent.ACTION_UP) {
                triggerTapFocus(event.x, event.y, view.width, view.height)
            }
            true
        }
    }

    private fun currentSlot(): ClaimPhotoQuality.PhotoSlotSpec? = slots.getOrNull(activeSlotIndex)

    private fun renderActiveSlotUi() {
        val slot = currentSlot() ?: return
        val reqMark = if (slot.required) " *" else ""
        binding.tvPhotoSlotTitle.text = "${slot.fieldLabel}$reqMark"
        binding.tvPhotoSlotCount.text = slot.progressLabel()
        binding.tvPhotoFramingHint.text = ClaimPhotoQuality.framingHintFor(slot.fieldKey, slot.fieldLabel, marketplaceName)
        binding.btnFinishCapture.text = "Done (${acceptedItems.size})"
        if (!isFastCapture) renderSlotChips()
    }

    private fun renderSlotChips() {
        binding.layoutPhotoSlotChips.removeAllViews()
        val density = resources.displayMetrics.density
        val padH = (10 * density).toInt()
        val padV = (5 * density).toInt()
        val gap = (6 * density).toInt()

        for ((index, slot) in slots.withIndex()) {
            val isActive = index == activeSlotIndex
            val reqMet = !slot.needsMoreRequired && (!slot.required || slot.capturedCount > 0)
            val prefix = when {
                reqMet -> "✓ "
                slot.required -> "• "
                else -> ""
            }
            val tv = TextView(this).apply {
                text = "$prefix${slot.fieldLabel} (${slot.capturedCount}/${slot.maxCount})"
                textSize = 11.5f
                setPadding(padH, padV, padH, padV)
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { marginEnd = gap }
                setTextColor(
                    when {
                        isActive -> Color.parseColor("#06281E")
                        reqMet -> Color.parseColor("#A7F3D0")
                        else -> Color.parseColor("#E2E8F0")
                    }
                )
                setBackgroundColor(
                    when {
                        isActive -> Color.parseColor("#10B981")
                        reqMet -> Color.parseColor("#0E5847")
                        else -> Color.parseColor("#1E293B")
                    }
                )
                setOnClickListener {
                    if (binding.cardReviewOverlay.visibility == View.VISIBLE || isCapturing) return@setOnClickListener
                    activeSlotIndex = index
                    consecutiveSharpFrames = 0
                    renderActiveSlotUi()
                }
            }
            binding.layoutPhotoSlotChips.addView(tv)
        }
    }

    private fun updateAutoSnapButton() {
        binding.btnAutoSnapToggle.text = if (autoSnapEnabled) "Auto-Snap: ON" else "Auto-Snap: OFF"
        binding.btnAutoSnapToggle.setTextColor(
            if (autoSnapEnabled) Color.parseColor("#34D399") else Color.WHITE
        )
    }

    private fun startCamera() {
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            if (isFinishing || isDestroyed) return@addListener
            try {
                cameraProvider = future.get()
                bindCamera()
            } catch (e: Exception) {
                showStudioMessage(e.message ?: "Unable to start camera. Tap Sys to use system camera.")
            }
        }, ContextCompat.getMainExecutor(this))
    }

    @OptIn(ExperimentalCamera2Interop::class)
    private fun bindCamera() {
        val provider = cameraProvider ?: return
        provider.unbindAll()

        // Shared 4:3 preview (capture output is already RATIO_4_3). 640x480 matches the analysis stream.
        val previewBuilder = Preview.Builder()
            .setResolutionSelector(CameraTuning.resolutionSelector(640, 480))
        Camera2Interop.Extender(previewBuilder).setCaptureRequestOption(
            CaptureRequest.CONTROL_AF_MODE,
            CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE
        )
        val preview = previewBuilder.build().also {
            it.setSurfaceProvider(binding.previewPhoto.surfaceProvider)
        }

        val captureBuilder = ImageCapture.Builder()
            .setCaptureMode(ImageCapture.CAPTURE_MODE_MAXIMIZE_QUALITY)
            .setTargetAspectRatio(AspectRatio.RATIO_4_3)
        Camera2Interop.Extender(captureBuilder).setCaptureRequestOption(
            CaptureRequest.CONTROL_AF_MODE,
            CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE
        )
        imageCapture = captureBuilder.build()

        val analysisBuilder = ImageAnalysis.Builder()
            .setResolutionSelector(CameraTuning.resolutionSelector(640, 480))
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
        Camera2Interop.Extender(analysisBuilder).setCaptureRequestOption(
            CaptureRequest.CONTROL_AF_MODE,
            CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE
        )
        val analysis = analysisBuilder.build().apply {
            setAnalyzer(cameraExecutor) { proxy ->
                try {
                    val now = SystemClock.elapsedRealtime()
                    if (!isCapturing &&
                        binding.cardReviewOverlay.visibility != View.VISIBLE &&
                        now - lastAnalyzedAt >= LIVE_ANALYZE_INTERVAL_MS
                    ) {
                        lastAnalyzedAt = now
                        val verdict = EvidencePhotoQualityCheck.evaluateImageProxy(proxy)
                        runOnUiThread { applyLiveQualityTelemetry(verdict) }
                    }
                } finally {
                    proxy.close()
                }
            }
        }

        try {
            camera = provider.bindToLifecycle(
                this,
                CameraSelector.DEFAULT_BACK_CAMERA,
                preview,
                imageCapture,
                analysis
            )
            camera?.cameraControl?.enableTorch(isTorchOn)
            camera?.cameraControl?.setLinearZoom(if (isZoomedIn) 0.35f else 0f)
        } catch (e: Exception) {
            showStudioMessage(e.message ?: "Camera unavailable on this device. Tap Sys for system camera.")
        }
    }

    private fun applyLiveQualityTelemetry(verdict: ClaimPhotoQuality.Verdict) {
        if (isFinishing || isDestroyed || isCapturing || binding.cardReviewOverlay.visibility == View.VISIBLE) return

        val slot = currentSlot()
        val canShootMore = slot != null &&
            EvidenceUploads.canCapture(slot.fieldKey, slot.capturedCount, slot.maxCount)

        if (verdict.passed) {
            binding.viewPhotoFrame.setBackgroundResource(R.drawable.bg_photo_frame_emerald)
            binding.tvLiveQualityPill.setBackgroundColor(Color.parseColor("#065F46"))
            if (autoSnapEnabled && canShootMore) {
                if (verdict.score >= ClaimPhotoQuality.AUTO_CAPTURE_MIN_SCORE) {
                    consecutiveSharpFrames++
                    val remaining = (ClaimPhotoQuality.AUTO_CAPTURE_STEADY_FRAMES - consecutiveSharpFrames).coerceAtLeast(0)
                    binding.tvLiveQualityPill.text = if (remaining == 0) {
                        "✓ Sharp (${verdict.score}%) · Auto-capturing…"
                    } else {
                        "● Sharp (${verdict.score}%) · Hold steady ($remaining)…"
                    }
                    val now = SystemClock.elapsedRealtime()
                    if (consecutiveSharpFrames >= ClaimPhotoQuality.AUTO_CAPTURE_STEADY_FRAMES &&
                        now - lastAutoSnapAt >= AUTO_SNAP_COOLDOWN_MS
                    ) {
                        lastAutoSnapAt = now
                        consecutiveSharpFrames = 0
                        capturePhoto()
                    }
                } else {
                    consecutiveSharpFrames = 0
                    binding.tvLiveQualityPill.text = "✓ ${verdict.badgeText} · Tap Click"
                }
            } else {
                consecutiveSharpFrames = 0
                binding.tvLiveQualityPill.text = "✓ ${verdict.badgeText} · Ready"
            }
        } else {
            consecutiveSharpFrames = 0
            binding.viewPhotoFrame.setBackgroundResource(R.drawable.bg_photo_frame_warn)
            binding.tvLiveQualityPill.setBackgroundColor(Color.parseColor("#92400E"))
            binding.tvLiveQualityPill.text = "⚠ ${verdict.guidance}"
        }
    }

    private fun triggerTapFocus(x: Float, y: Float, width: Int, height: Int) {
        val cam = camera ?: return
        val point = binding.previewPhoto.meteringPointFactory.createPoint(x, y)
        val action = FocusMeteringAction.Builder(point, FocusMeteringAction.FLAG_AF or FocusMeteringAction.FLAG_AE)
            .setAutoCancelDuration(3, TimeUnit.SECONDS)
            .build()
        cam.cameraControl.startFocusAndMetering(action)

        val ringSize = binding.viewFocusRing.layoutParams.width
        binding.viewFocusRing.x = (x - ringSize / 2f).coerceIn(0f, maxOf(0f, (width - ringSize).toFloat()))
        binding.viewFocusRing.y = (y - ringSize / 2f).coerceIn(0f, maxOf(0f, (height - ringSize).toFloat()))
        binding.viewFocusRing.visibility = View.VISIBLE
        binding.viewFocusRing.alpha = 1f
        binding.viewFocusRing.animate().alpha(0f).setDuration(750L).withEndAction {
            binding.viewFocusRing.visibility = View.GONE
        }.start()
    }

    private fun toggleTorch() {
        val cam = camera ?: return
        if (!cam.cameraInfo.hasFlashUnit()) {
            showStudioMessage("No camera flash/torch on this device.")
            return
        }
        isTorchOn = !isTorchOn
        cam.cameraControl.enableTorch(isTorchOn)
        binding.btnPhotoTorch.text = if (isTorchOn) "Torch On" else "Torch Off"
    }

    private fun toggleZoom() {
        val cam = camera ?: return
        isZoomedIn = !isZoomedIn
        cam.cameraControl.setLinearZoom(if (isZoomedIn) 0.35f else 0f)
        binding.btnPhotoZoom.text = if (isZoomedIn) "1.6x" else "1x"
    }

    private fun capturePhoto() {
        val slot = currentSlot() ?: return
        if (isCapturing || binding.cardReviewOverlay.visibility == View.VISIBLE) return
        if (!EvidenceUploads.canCapture(slot.fieldKey, slot.capturedCount, slot.maxCount)) {
            showStudioMessage("${slot.fieldLabel} already has its maximum of ${slot.maxCount} file(s).")
            return
        }
        val cap = imageCapture ?: return
        isCapturing = true
        binding.btnCapturePhoto.isEnabled = false
        binding.tvLiveQualityPill.text = "Capturing & checking quality…"

        val dir = File(filesDir, EvidenceUploads.DIR).apply { mkdirs() }
        val file = File(dir, "claim-${slot.fieldKey}-${UUID.randomUUID()}.jpg")
        val options = ImageCapture.OutputFileOptions.Builder(file).build()

        cap.takePicture(
            options,
            ContextCompat.getMainExecutor(this),
            object : ImageCapture.OnImageSavedCallback {
                override fun onImageSaved(outputFileResults: ImageCapture.OutputFileResults) {
                    (application as ReturnScanApp).soundManager.play(Cue.OK)
                    processCapturedFile(slot, file)
                }

                override fun onError(exception: ImageCaptureException) {
                    file.delete()
                    isCapturing = false
                    binding.btnCapturePhoto.isEnabled = true
                    showStudioMessage(exception.message ?: "Photo capture failed. Hold steady and try again.")
                }
            }
        )
    }

    private fun processCapturedFile(slot: ClaimPhotoQuality.PhotoSlotSpec, file: File) {
        lifecycleScope.launch {
            val maxBytes = minOf(slot.maxFileSizeMb.toLong() * 1024L * 1024L, MAX_IMAGE_BYTES)
            // Fast capture never shows a preview in the studio: skip the 1024px decode entirely so
            // capture -> ready stays responsive instead of holding the shutter off the main thread.
            val decodePreview = !isFastCapture
            val (verdict, sizeOk, previewBmp) = withContext(Dispatchers.IO) {
                EvidencePhoto.downscaleInPlace(file)
                val v = EvidencePhotoQualityCheck.evaluateJpegFile(file)
                val ok = file.isFile && file.length() in 1L..maxBytes
                val bmp = if (decodePreview && ok) ImageCache.decodeSampledBitmap(file.absolutePath, 1024, 1024) else null
                Triple(v, ok, bmp)
            }

            isCapturing = false
            binding.btnCapturePhoto.isEnabled = true

            if (isFinishing || isDestroyed) {
                previewBmp?.recycle()
                file.delete()
                return@launch
            }
            if (!sizeOk) {
                previewBmp?.recycle()
                file.delete()
                showStudioMessage("Photo exceeds ${slot.maxFileSizeMb} MB limit. Please capture again.")
                return@launch
            }

            if (isFastCapture) {
                // Fast: auto-save locally and stay ready. No review gate; quality still scored for telemetry.
                previewBmp?.recycle()
                acceptFastShot(slot, file, verdict.score)
                return@launch
            }
            pendingReviewFile = file
            pendingReviewScore = verdict.score
            showReviewOverlay(slot, verdict, previewBmp)
        }
    }

    private fun showReviewOverlay(
        slot: ClaimPhotoQuality.PhotoSlotSpec,
        verdict: ClaimPhotoQuality.Verdict,
        previewBmp: android.graphics.Bitmap?
    ) {
        binding.tvReviewSlot.text = slot.fieldLabel
        binding.tvReviewVerdict.text = verdict.badgeText
        binding.tvReviewGuidance.text = verdict.guidance
        if (previewBmp != null) {
            binding.ivCapturedPreview.setImageBitmap(previewBmp)
        } else {
            binding.ivCapturedPreview.setImageResource(R.drawable.ic_camera)
        }

        val predictedNextCount = if (slot.fieldKey in EvidenceUploads.REPLACED_SLOTS) 1 else slot.capturedCount + 1
        val canAddMore = slot.fieldKey !in EvidenceUploads.REPLACED_SLOTS && predictedNextCount < slot.maxCount
        val simulatedSlots = slots.mapIndexed { idx, item ->
            if (idx == activeSlotIndex) item.copy(capturedCount = predictedNextCount) else item
        }
        val nextSlot = ClaimPhotoQuality.nextPendingPhotoSlot(simulatedSlots, slot.fieldKey)

        if (verdict.passed) {
            binding.cardReviewOverlay.strokeColor = Color.parseColor("#10B981")
            binding.tvReviewVerdict.setBackgroundColor(Color.parseColor("#059669"))
            binding.btnReviewAcceptNext.visibility = View.VISIBLE
            binding.btnReviewAcceptNext.text = when {
                guidedMode && nextSlot != null -> "Use Photo · Next: ${nextSlot.fieldLabel} →"
                nextSlot != null -> "Use Photo · Next Required →"
                else -> "Use Photo & Finish ✓"
            }
            binding.btnReviewAddMore.visibility = if (canAddMore) View.VISIBLE else View.GONE
            binding.btnReviewRetake.text = "Retake"
            binding.btnReviewUseAnyway.visibility = View.GONE
        } else {
            binding.cardReviewOverlay.strokeColor = Color.parseColor("#F59E0B")
            binding.tvReviewVerdict.setBackgroundColor(Color.parseColor("#D97706"))
            binding.btnReviewAcceptNext.visibility = View.GONE
            binding.btnReviewAddMore.visibility = View.GONE
            binding.btnReviewRetake.text = "Retake Clear Photo"
            binding.btnReviewUseAnyway.visibility = View.VISIBLE
        }

        binding.cardReviewOverlay.visibility = View.VISIBLE
    }

    private fun acceptFastShot(slot: ClaimPhotoQuality.PhotoSlotSpec, file: File, score: Int) {
        if (slot.fieldKey in EvidenceUploads.REPLACED_SLOTS) {
            val iter = acceptedItems.iterator()
            while (iter.hasNext()) {
                val existing = iter.next()
                if (existing.fieldKey == slot.fieldKey) {
                    try {
                        if (existing.file.absolutePath != file.absolutePath) existing.file.delete()
                    } catch (_: Exception) {}
                    iter.remove()
                }
            }
            slots[activeSlotIndex] = slot.copy(capturedCount = 1)
        } else {
            slots[activeSlotIndex] = slot.copy(capturedCount = slot.capturedCount + 1)
        }
        acceptedItems.add(AcceptedShot(slot.fieldKey, file, score))
        if (isFlipkartFast && slot.fieldKey == "reverse_waybill") {
            val evidenceIndex = slots.indexOfFirst { it.fieldKey == "product_images" }
            if (evidenceIndex >= 0) activeSlotIndex = evidenceIndex
        } else if (isAmazonFast && !slots[activeSlotIndex].canAddMore) {
            // Switch to the next category only when this one is full (limit reached), in field order.
            val nextIndex = slots.indexOfFirst { it.canAddMore }
            if (nextIndex >= 0) activeSlotIndex = nextIndex
        }
        consecutiveSharpFrames = 0
        renderActiveSlotUi()
    }

    private fun acceptPendingReview(advanceToNext: Boolean) {
        val slot = currentSlot() ?: return
        val file = pendingReviewFile ?: return
        val score = pendingReviewScore
        pendingReviewFile = null
        pendingReviewScore = 0
        binding.cardReviewOverlay.visibility = View.GONE

        if (slot.fieldKey in EvidenceUploads.REPLACED_SLOTS) {
            val iter = acceptedItems.iterator()
            while (iter.hasNext()) {
                val existing = iter.next()
                if (existing.fieldKey == slot.fieldKey) {
                    try {
                        if (existing.file.absolutePath != file.absolutePath) existing.file.delete()
                    } catch (_: Exception) {}
                    iter.remove()
                }
            }
            slots[activeSlotIndex] = slot.copy(capturedCount = 1)
        } else {
            slots[activeSlotIndex] = slot.copy(capturedCount = slot.capturedCount + 1)
        }
        acceptedItems.add(AcceptedShot(slot.fieldKey, file, score))

        val nextSlot = if (advanceToNext) ClaimPhotoQuality.nextPendingPhotoSlot(slots, slot.fieldKey) else null
        if (advanceToNext && nextSlot != null) {
            activeSlotIndex = slots.indexOfFirst { it.fieldKey == nextSlot.fieldKey }.coerceAtLeast(0)
            consecutiveSharpFrames = 0
            renderActiveSlotUi()
            return
        }

        if (advanceToNext) {
            finishStudioWithResults()
            return
        }

        consecutiveSharpFrames = 0
        renderActiveSlotUi()
    }

    private fun discardPendingReviewFileOnly() {
        try {
            pendingReviewFile?.delete()
        } catch (_: Exception) {}
        pendingReviewFile = null
        pendingReviewScore = 0
    }

    private fun discardPendingReviewAndResume() {
        discardPendingReviewFileOnly()
        binding.cardReviewOverlay.visibility = View.GONE
        consecutiveSharpFrames = 0
    }

    private fun finishStudioWithResults() {
        val resultIntent = Intent().apply {
            putStringArrayListExtra(EXTRA_CAPTURED_ITEMS, ArrayList(acceptedItems.map { it.encode() }))
            putExtra(EXTRA_USE_SYSTEM_CAMERA, false)
        }
        setResult(Activity.RESULT_OK, resultIntent)
        finish()
    }

    private fun showStudioMessage(msg: String) {
        Snackbar.make(binding.root, msg, Snackbar.LENGTH_LONG).show()
    }

    override fun onDestroy() {
        discardPendingReviewFileOnly()
        cameraExecutor.shutdown()
        super.onDestroy()
    }

    companion object {
        const val EXTRA_MARKETPLACE = "extra_marketplace"
        const val EXTRA_SUB_ORDER = "extra_sub_order"
        const val EXTRA_SLOTS_JSON = "extra_slots_json"
        const val EXTRA_INITIAL_FIELD_KEY = "extra_initial_field_key"
        const val EXTRA_INITIAL_FIELD_LABEL = "extra_initial_field_label"
        const val EXTRA_GUIDED_MODE = "extra_guided_mode"
        const val EXTRA_AUTO_SNAP_DEFAULT = "extra_auto_snap_default"

        const val EXTRA_CAPTURED_ITEMS = "extra_captured_items"
        const val EXTRA_USE_SYSTEM_CAMERA = "extra_use_system_camera"
        const val EXTRA_ACTIVE_FIELD_KEY = "extra_active_field_key"

        private const val LIVE_ANALYZE_INTERVAL_MS = 250L
        private const val AUTO_SNAP_COOLDOWN_MS = 2200L
        private const val MAX_IMAGE_BYTES = 25L * 1024L * 1024L
    }
}
