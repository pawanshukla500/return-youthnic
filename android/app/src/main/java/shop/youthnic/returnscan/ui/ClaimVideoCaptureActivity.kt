package shop.youthnic.returnscan.ui

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CaptureRequest
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Range
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.camera.camera2.interop.Camera2CameraInfo
import androidx.camera.camera2.interop.Camera2Interop
import androidx.camera.core.AspectRatio
import androidx.camera.core.CameraSelector
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.video.FallbackStrategy
import androidx.camera.video.FileOutputOptions
import androidx.camera.video.Quality
import androidx.camera.video.QualitySelector
import androidx.camera.video.Recorder
import androidx.camera.video.Recording
import androidx.camera.video.VideoCapture
import androidx.camera.video.VideoRecordEvent
import androidx.core.content.ContextCompat
import com.google.android.material.snackbar.Snackbar
import shop.youthnic.returnscan.claim.EvidenceUploads
import shop.youthnic.returnscan.databinding.ActivityClaimVideoBinding
import shop.youthnic.returnscan.util.CameraTuning
import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit

class ClaimVideoCaptureActivity : AppCompatActivity() {

    private lateinit var binding: ActivityClaimVideoBinding
    private var recording: Recording? = null
    private var outputFile: File? = null
    private val handler = Handler(Looper.getMainLooper())
    private var startedAt = 0L
    private var useHd: Boolean = false
    /** Myntra asks for 4:3; dropped for the rest of this screen when the camera has no 4:3 HD size. */
    private var fourByThree: Boolean = false
    private var maxBytes: Long = MAX_BYTES
    private var stopAtBytes: Long = STOP_AT_BYTES

    private val monitor = object : Runnable {
        override fun run() {
            val file = outputFile ?: return
            val elapsed = System.currentTimeMillis() - startedAt
            val sizeMb = file.length().toDouble() / (1024.0 * 1024.0)
            // HUD labels intent, not a verified resolution: HD is preferred (4:3 target) but SD remains the fallback.
            val label = if (useHd) "video (HD preferred)" else "480p SD MP4"
            val limitMb = maxBytes / (1024 * 1024)
            binding.tvVideoStatus.text = "Recording $label · ${TimeUnit.MILLISECONDS.toSeconds(elapsed)}s"
            binding.tvVideoSize.text = String.format(java.util.Locale.US, "%.1f / %d MB", sizeMb, limitMb)
            if (file.length() >= stopAtBytes || elapsed >= MAX_DURATION_MS) {
                recording?.stop()
            } else {
                handler.postDelayed(this, 250)
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityClaimVideoBinding.inflate(layoutInflater)
        setContentView(binding.root)
        useHd = intent.getBooleanExtra(EXTRA_HD, false)
        fourByThree = useHd
        val maxMb = intent.getIntExtra(EXTRA_MAX_MB, 25).coerceIn(1, 200)
        maxBytes = maxMb.toLong() * 1024L * 1024L
        stopAtBytes = (maxBytes * 95 / 100).coerceAtLeast(1024L)
        binding.btnStopVideo.setOnClickListener { recording?.stop() }
        startCamera()
    }

    private fun startCamera() {
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            // The screen may have closed while the camera started; a recording begun now would never be finished.
            if (isFinishing || isDestroyed) return@addListener
            val preview = Preview.Builder().build().also {
                it.setSurfaceProvider(binding.previewVideo.surfaceProvider)
            }
            val recorder = Recorder.Builder()
                .setQualitySelector(
                    if (fourByThree) {
                        // 4:3 at HD only: an SD fallback would bind and record Myntra's video below HD. When 4:3 HD is
                        // missing the bind fails and the retry below drops 4:3 instead.
                        QualitySelector.from(Quality.HD)
                    } else if (useHd) {
                        QualitySelector.fromOrderedList(
                            listOf(Quality.HD, Quality.SD, Quality.LOWEST),
                            FallbackStrategy.lowerQualityOrHigherThan(Quality.HD)
                        )
                    } else {
                        QualitySelector.fromOrderedList(
                            listOf(Quality.SD, Quality.LOWEST),
                            FallbackStrategy.lowerQualityOrHigherThan(Quality.SD)
                        )
                    }
                )
                // Myntra HD prefers 4:3 (960x720 / 720x960); Meesho SD keeps the camera default aspect. Never use
                // VideoCapture.Builder.setTargetAspectRatio: in CameraX 1.3.4 it always throws, which crashed the app.
                .apply { if (fourByThree) setAspectRatio(AspectRatio.RATIO_4_3) }
                .build()
            // A camera that cannot say its frame rates still records, at CameraX's own choice.
            val capture = VideoCapture.Builder(recorder)
                .apply { runCatching { holdSteadyFps(this, future.get()) } }
                .build()
            try {
                val provider = future.get()
                provider.unbindAll()
                provider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, preview, capture)
            } catch (e: Exception) {
                if (fourByThree) {
                    // This camera has no 4:3 HD size (the emulator has only 1280x720): record HD at its own aspect.
                    fourByThree = false
                    startCamera()
                    return@addListener
                }
                // A camera that cannot record sends the operator back to the claim screen; it must never crash the app.
                Toast.makeText(this, "Camera could not start video: ${e.message ?: "unknown error"}", Toast.LENGTH_LONG).show()
                finish()
                return@addListener
            }
            startRecording(capture)
        }, ContextCompat.getMainExecutor(this))
    }

    /**
     * Holds the recording at the back camera's steadiest listed frame-rate range. Through Camera2Interop: on LEGACY
     * cameras CameraX 1.3.4 ignores setTargetFrameRate and records at the widest range (e.g. 7-30 fps), which a dim
     * unboxing slows to a few frames a second.
     */
    @SuppressLint("UnsafeOptInUsageError")
    private fun holdSteadyFps(builder: VideoCapture.Builder<Recorder>, provider: ProcessCameraProvider) {
        val camera = CameraSelector.DEFAULT_BACK_CAMERA.filter(provider.availableCameraInfos).firstOrNull() ?: return
        val ranges = Camera2CameraInfo.from(camera)
            .getCameraCharacteristic(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES) ?: return
        val (lower, upper) = CameraTuning.steadyVideoFpsRange(ranges.map { it.lower to it.upper }) ?: return
        Camera2Interop.Extender(builder).setCaptureRequestOption(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, Range(lower, upper))
    }

    private fun startRecording(capture: VideoCapture<Recorder>) {
        val dir = File(filesDir, EvidenceUploads.DIR).apply { mkdirs() }
        val fieldKey = intent.getStringExtra(EXTRA_FIELD_KEY).orEmpty().ifBlank { "video" }
        val file = File(dir, "claim-$fieldKey-${UUID.randomUUID()}.mp4")
        outputFile = file
        recording = capture.output
            .prepareRecording(this, FileOutputOptions.Builder(file).build())
            .start(ContextCompat.getMainExecutor(this)) { event ->
                when (event) {
                    is VideoRecordEvent.Start -> {
                        startedAt = System.currentTimeMillis()
                        binding.btnStopVideo.isEnabled = true
                        handler.post(monitor)
                    }
                    is VideoRecordEvent.Finalize -> finishRecording(event)
                }
            }
    }

    private fun finishRecording(event: VideoRecordEvent.Finalize) {
        handler.removeCallbacks(monitor)
        binding.btnStopVideo.isEnabled = false
        val file = outputFile
        recording = null
        if (isFinishing || isDestroyed) {
            // The operator left mid-recording: nobody takes this video, so keep no partial MP4.
            file?.delete()
            return
        }
        if (file == null || event.hasError() || !file.exists() || file.length() == 0L || file.length() > maxBytes) {
            file?.delete()
            val limitMb = maxBytes / (1024 * 1024)
            Snackbar.make(binding.root, "Video could not be saved under $limitMb MB. Please record again.", Snackbar.LENGTH_LONG).show()
            binding.root.postDelayed({ startCamera() }, 1800)
            return
        }
        setResult(Activity.RESULT_OK, Intent().putExtra(EXTRA_FILE_PATH, file.absolutePath))
        finish()
    }

    override fun onDestroy() {
        handler.removeCallbacks(monitor)
        // Still recording means the operator left (back, or the screen closed) before Stop: the MP4 is partial.
        if (recording != null) {
            recording?.close()
            outputFile?.delete()
        }
        super.onDestroy()
    }

    companion object {
        const val EXTRA_FILE_PATH = "claim_video_file_path"
        const val EXTRA_FIELD_KEY = "claim_video_field_key"
        const val EXTRA_MAX_MB = "claim_video_max_mb"
        const val EXTRA_HD = "claim_video_hd"
        const val MAX_BYTES = 25L * 1024L * 1024L
        private const val STOP_AT_BYTES = 24L * 1024L * 1024L
        private const val MAX_DURATION_MS = 150_000L
    }
}
