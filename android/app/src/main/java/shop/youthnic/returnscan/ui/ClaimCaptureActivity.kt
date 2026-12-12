package shop.youthnic.returnscan.ui

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.InputFilter
import android.view.LayoutInflater
import android.view.View
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.ImageView
import android.widget.LinearLayout
import androidx.activity.addCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.lifecycle.Observer
import androidx.lifecycle.lifecycleScope
import androidx.work.WorkInfo
import androidx.work.WorkManager
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.snackbar.Snackbar
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import shop.youthnic.returnscan.R
import shop.youthnic.returnscan.ReturnScanApp
import shop.youthnic.returnscan.claim.AmazonSafeT
import shop.youthnic.returnscan.claim.ClaimEvidenceUploadWorker
import shop.youthnic.returnscan.claim.ClaimMarketplaceConfig
import shop.youthnic.returnscan.claim.DraftFile
import shop.youthnic.returnscan.claim.EvidenceDraft
import shop.youthnic.returnscan.claim.EvidenceDraftStore
import shop.youthnic.returnscan.claim.EvidenceUploads
import shop.youthnic.returnscan.data.BenchScan
import shop.youthnic.returnscan.data.ClaimFieldTemplate
import shop.youthnic.returnscan.data.ClaimFormInput
import shop.youthnic.returnscan.data.ClaimPayload
import shop.youthnic.returnscan.data.ClaimReturnLookup
import shop.youthnic.returnscan.data.ClaimTemplate
import shop.youthnic.returnscan.data.ImageCache
import shop.youthnic.returnscan.databinding.ActivityClaimCaptureBinding
import shop.youthnic.returnscan.databinding.ItemClaimEvidenceCardBinding
import shop.youthnic.returnscan.util.ClaimPhotoQuality
import shop.youthnic.returnscan.util.EvidencePhoto
import shop.youthnic.returnscan.util.EvidencePhotoSizing
import shop.youthnic.returnscan.util.NewestWins
import java.io.File
import java.util.Locale
import java.util.UUID

class ClaimCaptureActivity : AppCompatActivity() {

    private lateinit var binding: ActivityClaimCaptureBinding
    private val api get() = (application as ReturnScanApp).apiClient
    private val imageCache get() = (application as ReturnScanApp).imageCache
    private val sessionManager get() = (application as ReturnScanApp).sessionManager

    private var lookupData: ClaimReturnLookup? = null
    /**
     * The bench scan File Claim saved before opening this screen (EXTRA_SCAN_ID), or null when the screen was opened
     * another way. The claim for that return is filed on this scan, whatever scan the lookup names.
     */
    private var benchScan: BenchScan? = null
    /** The true Amazon Order ID from the launch intent; blank while the lookup has not supplied one. */
    private var amazonOrderId = ""
    private var selectedTemplate: ClaimTemplate? = null
    private var currentStep = 1 // 1: Return Details, 2: Click Claim Images

    private var selectedMarketplace: ClaimMarketplaceConfig.MarketplaceSpec = ClaimMarketplaceConfig.MEESHO
    private var selectedMarketplaceId: Int? = null
    private var suppressMarketplaceSelection = false
    private var suppressIssueSelection = false
    private var currentIssues: List<ClaimMarketplaceConfig.IssueOption> = ClaimMarketplaceConfig.MEESHO_ISSUES
    private var currentFlipkartAreaIndex: Int = 0
    private var currentFlipkartTypes: List<ClaimMarketplaceConfig.IssueOption> = emptyList()
    private var suppressAreaSelection: Boolean = false
    private var selectedMissingLabels: Set<String> = emptySet()
    private var currentEvidenceFields: List<ClaimFieldTemplate> =
        ClaimMarketplaceConfig.defaultEvidenceFieldsFor(ClaimMarketplaceConfig.MEESHO)

    private var selectedIssueCode = ClaimMarketplaceConfig.MEESHO_ISSUES[0].code
    private var selectedIssueLabel = ClaimMarketplaceConfig.MEESHO_ISSUES[0].label
    // State of the Packet options of the marketplace on screen (applyFlipkartChrome sets them and the spinner's adapter):
    // Meesho starts on Tampered, Ajio on its Select… placeholder (Unknown).
    private var packetStates: List<Pair<String, String>> = emptyList()
    private var selectedPacketState = "Unknown"
    // The state the operator picked and the return it was picked for (returnKey; blank: none was loaded). Saved with the
    // screen, so one Android recreates (process death, a uiMode, locale or font-scale change) puts it back on that return.
    private var packetPick: String? = null
    private var packetPickReturn = ""

    // Captured evidence files keyed by fieldKey
    private data class CapturedFile(
        val file: File,
        val mimeType: String,
        val fieldKey: String
    )
    private val capturedFiles = mutableMapOf<String, MutableList<CapturedFile>>()
    private val photoQualityScores = mutableMapOf<String, Int>()
    private val evidenceCardBindings = mutableMapOf<String, ItemClaimEvidenceCardBinding>()
    /** Each slot's maxCount, so a Product images card shows 0 / 10 (or 3 / 10) and Attachments 0 / 5. */
    private val evidenceMaxCounts = mutableMapOf<String, Int>()
    /** Each slot's label, for the message that refuses a capture past its maximum. */
    private val evidenceLabels = mutableMapOf<String, String>()
    /** Each slot's max file size in MB from the active template. */
    private val evidenceMaxSizeMb = mutableMapOf<String, Int>()

    private var pendingFieldKey = ""
    private var pendingPhotoFile: File? = null
    /** Bumped each time captured evidence is cleared, so a photo still being shrunk never joins another return's claim. */
    private var evidenceGeneration = 0
    /**
     * Camera photos still being shrunk. Submit waits for them so none is left off the claim, a slot's maximum counts
     * them, and the draft lists them so a kill while one is shrunk does not lose it.
     */
    private val photosBeingSaved = mutableListOf<DraftFile>()
    /** Orders captures per slot, so a photo that finishes shrinking late never replaces a newer one in a one-file slot. */
    private val slotCaptureOrder = NewestWins()
    /** Orders return lookups, so only the newest one's answer fills the form. */
    private val lookupOrder = NewestWins()
    /** Captured evidence and the photo being taken, saved on every change so killing the app loses neither. */
    private val evidenceDraftStore by lazy { EvidenceDraftStore(File(filesDir, EvidenceUploads.DRAFT_FILE)) }
    /** The return the captured evidence belongs to (ClaimPayload.returnKey), saved with it. */
    private var evidenceReturnKey = ""

    // Activity Result Launchers
    private val takePhotoLauncher = registerForActivityResult(ActivityResultContracts.TakePicture()) { success ->
        val file = pendingPhotoFile
        pendingPhotoFile = null
        if (success && file != null && file.exists()) {
            acceptCameraPhoto(file, pendingFieldKey)
        } else {
            file?.delete()
            saveEvidenceDraft()
        }
    }

    /**
     * Shrinks a camera photo off the main thread, then adds it to [fieldKey] unless the evidence was cleared meanwhile
     * or, in a one-file slot, a later capture for that slot has started (recording this one would delete the newer file).
     * Until then the photo is listed in the draft, so a kill while it is shrunk keeps it: the restore shrinks it again.
     */
    private fun acceptCameraPhoto(file: File, fieldKey: String) {
        val generation = evidenceGeneration
        val ticket = slotCaptureOrder.next(fieldKey)
        val saving = DraftFile(file.absolutePath, "image/jpeg", fieldKey)
        photosBeingSaved.add(saving)
        saveEvidenceDraft()
        // The camera app writes the photo at full resolution (12 MP and up); shrink it off the main thread first.
        lifecycleScope.launch {
            withContext(Dispatchers.IO) { EvidencePhoto.downscaleInPlace(file) }
            // Off the list before it is recorded, so the draft never names it twice. A shrink cancelled because the
            // screen closed never gets here, and the saved draft still lists the photo.
            photosBeingSaved.remove(saving)
            val newest = fieldKey !in EvidenceUploads.REPLACED_SLOTS || slotCaptureOrder.isNewest(fieldKey, ticket)
            if (generation == evidenceGeneration && newest) {
                val maxBytes = maxBytesForField(fieldKey, isVideo = false)
                if (file.length() > maxBytes) {
                    file.delete()
                    saveEvidenceDraft()
                    showMessage("Captured photo exceeds size limit (${maxBytes / (1024 * 1024)} MB).")
                } else {
                    recordCapturedEvidence(fieldKey, file, "image/jpeg")
                }
            } else {
                // A saved draft that still lists it names a deleted file, which a restore skips (photosToShrink).
                file.delete()
            }
        }
    }

    private var pendingPermissionAction: (() -> Unit)? = null

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { permissions ->
        val anyDenied = permissions.values.any { !it }
        if (!anyDenied) {
            val action = pendingPermissionAction
            pendingPermissionAction = null
            action?.invoke()
        } else {
            pendingPermissionAction = null
            showMessage("Required camera or storage permission was denied.")
        }
    }

    private fun checkAndRun(permissions: Array<String>, action: () -> Unit) {
        val missing = permissions.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) {
            action()
        } else {
            pendingPermissionAction = action
            permissionLauncher.launch(missing.toTypedArray())
        }
    }

    private val pickGalleryLauncher = registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) copyUriToEvidence(uri, pendingFieldKey)
    }

    private val recordVideoLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode != Activity.RESULT_OK) return@registerForActivityResult
        val path = result.data?.getStringExtra(ClaimVideoCaptureActivity.EXTRA_FILE_PATH).orEmpty()
        if (path.isNotBlank()) {
            val file = File(path)
            val maxBytes = maxBytesForField(pendingFieldKey, isVideo = true)
            if (file.exists() && file.length() <= maxBytes) {
                recordCapturedEvidence(pendingFieldKey, file, "video/mp4")
            } else {
                file.delete()
                showMessage("Video exceeds maximum permitted size (${maxBytes / (1024 * 1024)} MB). Please record again.")
            }
        }
    }

    private val guidedPhotoLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode != Activity.RESULT_OK) return@registerForActivityResult
        val data = result.data ?: return@registerForActivityResult
        val encodedItems = data.getStringArrayListExtra(ClaimPhotoCaptureActivity.EXTRA_CAPTURED_ITEMS).orEmpty()
        for (raw in encodedItems) {
            val parts = raw.split("|", limit = 3)
            val key = parts.getOrNull(0).orEmpty().trim()
            val path = parts.getOrNull(1).orEmpty().trim()
            val score = parts.getOrNull(2)?.toIntOrNull() ?: 0
            if (key.isBlank() || path.isBlank()) continue
            val file = File(path)
            if (!file.exists() || file.length() <= 0L) continue
            val max = evidenceMaxCounts[key] ?: 1
            val saving = photosBeingSaved.count { it.fieldKey == key }
            if (!EvidenceUploads.canCapture(key, capturedFiles[key]?.size ?: 0, max, saving)) {
                file.delete()
                continue
            }
            if (score > 0) photoQualityScores[file.absolutePath] = score
            acceptCameraPhoto(file, key)
        }
        if (data.getBooleanExtra(ClaimPhotoCaptureActivity.EXTRA_USE_SYSTEM_CAMERA, false)) {
            val fallbackKey = data.getStringExtra(ClaimPhotoCaptureActivity.EXTRA_ACTIVE_FIELD_KEY)
                .orEmpty().ifBlank { pendingFieldKey }
            if (fallbackKey.isNotBlank() && startCaptureFor(fallbackKey)) {
                launchSystemCameraPhoto(fallbackKey)
            }
        }
        updateGuidedReadinessCard()
    }

    private val scanBarcodeLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK) {
            val code = result.data?.getStringExtra(BarcodeScanCaptureActivity.EXTRA_SCANNED_CODE).orEmpty()
            if (code.isNotBlank()) {
                when (targetScanField) {
                    TARGET_SEARCH -> {
                        binding.etClaimSearch.setText(code)
                        searchReturn(code)
                    }
                    TARGET_PACKET_ID -> {
                        binding.etPacketId.setText(code)
                        updateDescriptionAndTitle(selectedIssueCode)
                    }
                    TARGET_AWB -> {
                        binding.etAwbNumber.setText(code)
                        updateDescriptionAndTitle(selectedIssueCode)
                    }
                }
            }
        }
    }

    private var targetScanField = TARGET_SEARCH

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        packetPick = savedInstanceState?.getString(STATE_PACKET_PICK)
        packetPickReturn = savedInstanceState?.getString(STATE_PACKET_PICK_RETURN).orEmpty()
        binding = ActivityClaimCaptureBinding.inflate(layoutInflater)
        setContentView(binding.root)

        val extraMarketplace = intent.getStringExtra(EXTRA_MARKETPLACE).orEmpty().trim()
        selectedMarketplace = ClaimMarketplaceConfig.fromName(extraMarketplace)
        selectedMarketplaceId = intent.getIntExtra(EXTRA_MARKETPLACE_ID, 0).takeIf { it > 0 }

        setupMarketplaceDropdown()
        setupListeners()
        applyMarketplaceUi(selectedMarketplace, rebuildDefaultCards = true)
        // A restored pick shows at once; the lookup keeps it on its return or judges another return afresh.
        packetPick?.let { pick ->
            val restoredIdx = packetStates.indexOfFirst { it.first == ClaimMarketplaceConfig.packetStateFor(selectedMarketplace, pick) }
            if (restoredIdx >= 0) {
                selectedPacketState = packetStates[restoredIdx].first
                binding.spinnerStateOfPacket.setSelection(restoredIdx, false)
            }
        }

        restoreEvidenceDraft()
        observeQueuedUploads()

        // 1. The return to claim comes only from the Intent, all of it from one scan. A remembered return is never mixed
        //    in field by field; the server lookup below fills in the rest, and Proceed and Submit wait for it.
        val awb = intent.getStringExtra(EXTRA_TRACKING_AWB).orEmpty().trim()
        val order = intent.getStringExtra(EXTRA_ORDER_ID).orEmpty().trim()
        amazonOrderId = order
        val rawSubOrder = intent.getStringExtra(EXTRA_SUB_ORDER_ID).orEmpty().trim().ifBlank { order }
        // Amazon has no sub-orders: the Order Item ID (e.g. TXzm0GGYs) must never stand in for the Order ID
        // (e.g. 171-4677350-6199535) on the form, the lookup, or the description — blank stays blank.
        val subOrder = if (ClaimMarketplaceConfig.isThreeSection(selectedMarketplace)) order else rawSubOrder
        val packetId = intent.getStringExtra(EXTRA_PACKET_ID).orEmpty().trim()
        val title = intent.getStringExtra(EXTRA_PRODUCT_TITLE).orEmpty().trim()
        val sku = intent.getStringExtra(EXTRA_PRODUCT_SKU).orEmpty().trim()
        val masterSku = intent.getStringExtra(EXTRA_MASTER_SKU).orEmpty().trim()
        val imageUrl = intent.getStringExtra(EXTRA_IMAGE_URL).orEmpty().trim()
        val issueCode = intent.getStringExtra(EXTRA_ISSUE_CODE).orEmpty().trim()
        val scanId = intent.getIntExtra(EXTRA_SCAN_ID, 0)
        val expectedReturnId = intent.getIntExtra(EXTRA_EXPECTED_RETURN_ID, 0)
        benchScan = if (scanId > 0) BenchScan(scanId, subOrder, awb, expectedReturnId) else null

        // 2. Prefill Return Details IMMEDIATELY in UI
        if (awb.isNotBlank()) binding.etAwbNumber.setText(awb)
        if (subOrder.isNotBlank()) binding.etSubOrderNumber.setText(subOrder)
        binding.etPacketId.setText(if (packetId.isNotBlank()) packetId else "NA")

        val displayOrder = subOrder.ifBlank { order.ifBlank { awb } }
        if (displayOrder.isNotBlank()) {
            binding.tvOrderNumber.text = displayOrder
        }

        // Product preview card
        if (title.isNotBlank() || masterSku.isNotBlank() || sku.isNotBlank()) {
            binding.tvProductTitle.text = title.ifBlank { masterSku.ifBlank { sku } }
            binding.tvProductSku.text = "Master SKU: ${masterSku.ifBlank { sku }} · Listing: $sku"
            binding.tvItemQtyBadge.text = "Ordered: 1"
            binding.tvBadQtyBadge.text = "Bad Qty: 1 (Issue Claim)"
        }

        if (imageUrl.isNotBlank()) {
            imageCache.load(imageUrl, binding.ivProductThumb, android.R.drawable.ic_menu_gallery)
            binding.ivProductThumb.setOnClickListener {
                startActivity(Intent(this, ImageViewerActivity::class.java).apply {
                    putExtra(ImageViewerActivity.EXTRA_IMAGE_URL, imageUrl)
                    putExtra(ImageViewerActivity.EXTRA_TITLE, "${title.ifBlank { masterSku }} · $masterSku")
                })
            }
        }

        // Match issue dropdown for the selected marketplace if issueCode is known
        selectIssueAt(ClaimMarketplaceConfig.mapDetectedIssueIndex(selectedMarketplace, issueCode))

        // 3. Immediately prefill Description and Claim Title from local data
        updateDescriptionAndTitle(selectedIssueCode)

        // 4. In background, fire searchReturn to enrich TAT, templates, customer info, etc.
        val query = subOrder.ifBlank { awb.ifBlank { order } }
        if (query.isNotBlank()) {
            binding.etClaimSearch.setText(query)
            searchReturn(query)
        }
    }

    private fun setupMarketplaceDropdown() {
        val marketplaces = ClaimMarketplaceConfig.ALL.map { spec ->
            if (spec.supportsAutoFiling) "${spec.displayName} (Auto & Image Store)" else "${spec.displayName} (Image Store)"
        }
        binding.spinnerMarketplace.adapter = MarketplaceBrandUi.logoSpinnerAdapter(this, marketplaces)
        suppressMarketplaceSelection = true
        binding.spinnerMarketplace.setSelection(ClaimMarketplaceConfig.indexOf(selectedMarketplace), false)
        suppressMarketplaceSelection = false
        binding.spinnerMarketplace.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                if (suppressMarketplaceSelection) return
                val picked = ClaimMarketplaceConfig.ALL.getOrNull(position) ?: return
                if (picked.key == selectedMarketplace.key) return
                selectedMarketplace = picked
                selectedMarketplaceId = null
                // Cancel any in-flight lookup and invalidate stale return data, template, and evidence from the
                // previous marketplace so a claim can never be submitted against the wrong return or template.
                lookupOrder.next(LOOKUP)
                binding.progressClaim.visibility = View.GONE
                binding.btnClaimSearch.isEnabled = true
                if (lookupData != null) {
                    val dropped = clearLoadedReturn("Search a ${picked.displayName} return to load details")
                    val droppedNote = if (dropped > 0) " ($dropped evidence file(s) cleared)" else ""
                    showMessage("Switched to ${picked.displayName}. Search a ${picked.displayName} return before proceeding$droppedNote.")
                }
                applyMarketplaceUi(picked, rebuildDefaultCards = true)
                updateDescriptionAndTitle(selectedIssueCode)
            }
            override fun onNothingSelected(parent: AdapterView<*>?) {}
        }

        // State of the Packet: its options and adapter follow the marketplace (applyFlipkartChrome). Its own restore would
        // land after a fast lookup and put back the wrong marketplace's position; the saved packetPick is used instead.
        binding.spinnerStateOfPacket.isSaveEnabled = false
        binding.spinnerStateOfPacket.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                val picked = packetStates.getOrNull(position)?.first ?: "Unknown"
                // The code moves the spinner only to the state it has just set, so any other state is the operator's pick.
                if (picked != selectedPacketState) {
                    packetPick = picked
                    packetPickReturn = lookupData?.let { ClaimPayload.packetPickKey(it) }.orEmpty()
                }
                selectedPacketState = picked
                // Change only the state line, so a description the operator already edited is kept.
                ClaimMarketplaceConfig.withPacketState(binding.etClaimContent.text?.toString().orEmpty(), selectedPacketState)
                    ?.let { binding.etClaimContent.setText(it) }
                    ?: updateDescriptionAndTitle(selectedIssueCode)
            }
            override fun onNothingSelected(parent: AdapterView<*>?) {}
        }

        // Setup Issue Dropdown for the active marketplace
        bindIssueSpinner(selectedMarketplace)
    }

    private fun bindIssueSpinner(spec: ClaimMarketplaceConfig.MarketplaceSpec) {
        currentIssues = spec.issues
        if (ClaimMarketplaceConfig.isTwoSection(spec)) {
            bindFlipkartIssueSpinners()
        } else {
            binding.tvLabelIssueArea.visibility = View.GONE
            binding.spinnerFlipkartArea.visibility = View.GONE
            currentFlipkartTypes = emptyList()
            val labels = currentIssues.map { it.label }
            binding.spinnerMeeshoIssue.adapter = ArrayAdapter(
                this,
                android.R.layout.simple_spinner_dropdown_item,
                labels
            )
            binding.spinnerStep2Issue.adapter = ArrayAdapter(
                this,
                android.R.layout.simple_spinner_dropdown_item,
                labels
            )
            selectedIssueCode = currentIssues[0].code
            selectedIssueLabel = currentIssues[0].label
            binding.tvStep2IssueLabel.text = selectedIssueLabel
            val listener = object : AdapterView.OnItemSelectedListener {
                override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                    if (suppressIssueSelection) return
                    selectIssueAt(position)
                    updateDescriptionAndTitle(selectedIssueCode)
                }
                override fun onNothingSelected(parent: AdapterView<*>?) {}
            }
            binding.spinnerMeeshoIssue.onItemSelectedListener = listener
            binding.spinnerStep2Issue.onItemSelectedListener = listener
        }
        renderMissingComponentSelector()
    }

    private fun bindFlipkartIssueSpinners() {
        binding.tvLabelIssueArea.visibility = View.VISIBLE
        binding.spinnerFlipkartArea.visibility = View.VISIBLE
        binding.spinnerFlipkartArea.adapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_dropdown_item,
            ClaimMarketplaceConfig.FLIPKART_AREAS.map { it.label }
        )
        val areaIndex = ClaimMarketplaceConfig.flipkartAreaIndexForType(selectedIssueCode)
        currentFlipkartAreaIndex = if (areaIndex >= 0) areaIndex else 0
        currentFlipkartTypes = ClaimMarketplaceConfig.flipkartTypesForArea(currentFlipkartAreaIndex)
        val typeLabels = currentFlipkartTypes.map { it.label }
        binding.spinnerMeeshoIssue.adapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_dropdown_item,
            typeLabels
        )
        binding.spinnerStep2Issue.adapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_dropdown_item,
            typeLabels
        )
        val typeIndex = ClaimMarketplaceConfig.flipkartTypeIndexForType(selectedIssueCode)
        val safeTypeIndex = if (typeIndex >= 0) typeIndex else 0
        selectedIssueCode = currentFlipkartTypes[safeTypeIndex].code
        selectedIssueLabel = currentFlipkartTypes[safeTypeIndex].label
        binding.tvStep2IssueLabel.text = selectedIssueLabel
        suppressAreaSelection = true
        binding.spinnerFlipkartArea.setSelection(currentFlipkartAreaIndex, false)
        binding.spinnerMeeshoIssue.setSelection(safeTypeIndex, false)
        binding.spinnerStep2Issue.setSelection(safeTypeIndex, false)
        suppressAreaSelection = false
        val typeListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                if (suppressIssueSelection || suppressAreaSelection) return
                selectFlipkartTypeAt(position)
                updateDescriptionAndTitle(selectedIssueCode)
            }
            override fun onNothingSelected(parent: AdapterView<*>?) {}
        }
        binding.spinnerMeeshoIssue.onItemSelectedListener = typeListener
        binding.spinnerStep2Issue.onItemSelectedListener = typeListener
        binding.spinnerFlipkartArea.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                if (suppressAreaSelection) return
                selectFlipkartAreaAt(position)
                updateDescriptionAndTitle(selectedIssueCode)
            }
            override fun onNothingSelected(parent: AdapterView<*>?) {}
        }
    }

    private fun selectFlipkartAreaAt(areaIndex: Int) {
        currentFlipkartAreaIndex = areaIndex.coerceIn(0, (ClaimMarketplaceConfig.FLIPKART_AREAS.size - 1).coerceAtLeast(0))
        currentFlipkartTypes = ClaimMarketplaceConfig.flipkartTypesForArea(currentFlipkartAreaIndex)
        val typeLabels = currentFlipkartTypes.map { it.label }
        suppressIssueSelection = true
        suppressAreaSelection = true
        binding.spinnerMeeshoIssue.adapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_dropdown_item,
            typeLabels
        )
        binding.spinnerStep2Issue.adapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_dropdown_item,
            typeLabels
        )
        binding.spinnerFlipkartArea.setSelection(currentFlipkartAreaIndex, false)
        suppressAreaSelection = false
        selectFlipkartTypeAt(0)
        suppressIssueSelection = false
    }

    private fun selectFlipkartTypeAt(typeIndex: Int) {
        val safeIdx = typeIndex.coerceIn(0, (currentFlipkartTypes.size - 1).coerceAtLeast(0))
        val item = currentFlipkartTypes.getOrNull(safeIdx) ?: return
        selectedIssueCode = item.code
        selectedIssueLabel = item.label
        binding.tvStep2IssueLabel.text = selectedIssueLabel
        val areaIndex = ClaimMarketplaceConfig.flipkartAreaIndexForType(item.code)
        if (areaIndex >= 0 && areaIndex != currentFlipkartAreaIndex) {
            currentFlipkartAreaIndex = areaIndex
            currentFlipkartTypes = ClaimMarketplaceConfig.flipkartTypesForArea(areaIndex)
            suppressAreaSelection = true
            binding.spinnerFlipkartArea.setSelection(areaIndex, false)
            suppressAreaSelection = false
            val labels = currentFlipkartTypes.map { it.label }
            binding.spinnerMeeshoIssue.adapter = ArrayAdapter(
                this,
                android.R.layout.simple_spinner_dropdown_item,
                labels
            )
            binding.spinnerStep2Issue.adapter = ArrayAdapter(
                this,
                android.R.layout.simple_spinner_dropdown_item,
                labels
            )
            val innerIdx = ClaimMarketplaceConfig.flipkartTypeIndexForType(item.code).coerceAtLeast(0)
            suppressIssueSelection = true
            binding.spinnerMeeshoIssue.setSelection(innerIdx, false)
            binding.spinnerStep2Issue.setSelection(innerIdx, false)
            suppressIssueSelection = false
        } else {
            suppressIssueSelection = true
            binding.spinnerMeeshoIssue.setSelection(safeIdx, false)
            binding.spinnerStep2Issue.setSelection(safeIdx, false)
            suppressIssueSelection = false
        }
        renderMissingComponentSelector()
    }

    private fun selectIssueAt(index: Int) {
        if (ClaimMarketplaceConfig.isTwoSection(selectedMarketplace)) {
            val code = currentIssues.getOrNull(index.coerceIn(0, (currentIssues.size - 1).coerceAtLeast(0)))?.code ?: return
            val areaIndex = ClaimMarketplaceConfig.flipkartAreaIndexForType(code)
            if (areaIndex >= 0 && areaIndex != currentFlipkartAreaIndex) {
                currentFlipkartAreaIndex = areaIndex
                currentFlipkartTypes = ClaimMarketplaceConfig.flipkartTypesForArea(areaIndex)
                val labels = currentFlipkartTypes.map { it.label }
                suppressAreaSelection = true
                binding.spinnerFlipkartArea.adapter = ArrayAdapter(
                    this,
                    android.R.layout.simple_spinner_dropdown_item,
                    ClaimMarketplaceConfig.FLIPKART_AREAS.map { it.label }
                )
                binding.spinnerFlipkartArea.setSelection(areaIndex, false)
                binding.spinnerMeeshoIssue.adapter = ArrayAdapter(
                    this,
                    android.R.layout.simple_spinner_dropdown_item,
                    labels
                )
                binding.spinnerStep2Issue.adapter = ArrayAdapter(
                    this,
                    android.R.layout.simple_spinner_dropdown_item,
                    labels
                )
                suppressAreaSelection = false
            }
            selectFlipkartTypeAt(ClaimMarketplaceConfig.flipkartTypeIndexForType(code).coerceAtLeast(0))
            renderMissingComponentSelector()
            return
        }
        val safeIdx = index.coerceIn(0, (currentIssues.size - 1).coerceAtLeast(0))
        val item = currentIssues.getOrNull(safeIdx) ?: return
        selectedIssueCode = item.code
        selectedIssueLabel = item.label
        binding.tvStep2IssueLabel.text = selectedIssueLabel
        suppressIssueSelection = true
        binding.spinnerMeeshoIssue.setSelection(safeIdx, false)
        binding.spinnerStep2Issue.setSelection(safeIdx, false)
        suppressIssueSelection = false
        renderMissingComponentSelector()
    }

    private fun applyMarketplaceUi(
        spec: ClaimMarketplaceConfig.MarketplaceSpec,
        rebuildDefaultCards: Boolean,
        rebindIssues: Boolean = true
    ) {
        binding.ivClaimMarketplaceLogo.setImageResource(MarketplaceBrandUi.logoResFor(spec.displayName))
        binding.ivClaimMarketplaceLogo.contentDescription = "${spec.displayName} logo"
        binding.ivStep2MarketplaceLogo.setImageResource(MarketplaceBrandUi.logoResFor(spec.displayName))
        binding.tvStep2MarketplaceName.text = "${spec.displayName} · Claim Image Store"
        binding.tvLabelSubOrder.text = spec.orderFieldLabel
        binding.etSubOrderNumber.hint = spec.orderFieldHint
        binding.tvPacketIdHelp.text = spec.packetIdHelp
        applyFlipkartChrome(spec)
        binding.tvClaimScreenTitle.text = if (currentStep == 2) {
            "${spec.displayName} · Click Images"
        } else {
            "${spec.displayName} · Return Details"
        }
        binding.tvTatTitle.text = ClaimMarketplaceConfig.tatBannerTitle(spec, spec.tatDays, overdue = false)
        if (rebindIssues) {
            bindIssueSpinner(spec)
        }
        if (rebuildDefaultCards) {
            buildDynamicEvidenceCards(ClaimMarketplaceConfig.defaultEvidenceFieldsFor(spec))
        }
    }

    private fun applyFlipkartChrome(spec: ClaimMarketplaceConfig.MarketplaceSpec) {
        // Flipkart (2-section), Amazon (SAFE-T 3-section) and Myntra drop the Accept/File tabs:
        // File a Claim is already active. State of the Packet is a Meesho-only field: hidden for all three.
        // Myntra keeps Packet ID (Order/Line ID context) visible; only State of the Packet is removed.
        if (ClaimMarketplaceConfig.isTwoSection(spec) || ClaimMarketplaceConfig.isThreeSection(spec) || ClaimMarketplaceConfig.isMyntraSection(spec)) {
            binding.layoutClaimTabs.visibility = View.GONE
            binding.tvLabelStateOfPacket.visibility = View.GONE
            binding.spinnerStateOfPacket.visibility = View.GONE
            // Keep Packet ID (Amazon LPN) and the claim title for Amazon; Flipkart hides both.
            // Explicitly restore for Amazon so a prior Flipkart selection cannot leave them hidden.
            if (ClaimMarketplaceConfig.isTwoSection(spec)) {
                binding.tvLabelPacketId.visibility = View.GONE
                binding.layoutPacketIdRow.visibility = View.GONE
                binding.tvPacketIdHelp.visibility = View.GONE
                binding.tvLabelClaimTitle.visibility = View.GONE
                binding.layoutClaimTitle.visibility = View.GONE
            } else {
                binding.tvLabelPacketId.visibility = View.VISIBLE
                binding.layoutPacketIdRow.visibility = View.VISIBLE
                binding.tvPacketIdHelp.visibility = View.VISIBLE
                binding.tvLabelClaimTitle.visibility = View.VISIBLE
                binding.layoutClaimTitle.visibility = View.VISIBLE
            }
            // Hidden defaults so the server contract still gets packet/state/title.
            if (binding.etPacketId.text.isNullOrBlank()) binding.etPacketId.setText("NA")
            selectedPacketState = "Unknown"
        } else {
            binding.layoutClaimTabs.visibility = View.VISIBLE
            binding.tvLabelStateOfPacket.visibility = View.VISIBLE
            binding.spinnerStateOfPacket.visibility = View.VISIBLE
            binding.tvLabelPacketId.visibility = View.VISIBLE
            binding.layoutPacketIdRow.visibility = View.VISIBLE
            binding.tvPacketIdHelp.visibility = View.VISIBLE
            binding.tvLabelClaimTitle.visibility = View.VISIBLE
            binding.layoutClaimTitle.visibility = View.VISIBLE
            val options = ClaimMarketplaceConfig.packetStatesFor(spec)
            if (options != packetStates) {
                // New options start on their first (Meesho: Tampered), so a Meesho default never carries over to Ajio.
                packetStates = options
                selectedPacketState = options.first().first
                binding.spinnerStateOfPacket.adapter = ArrayAdapter(
                    this,
                    android.R.layout.simple_spinner_dropdown_item,
                    options.map { it.second }
                )
            }
            // A state these options lack (the hidden marketplaces' Unknown) becomes the first; the spinner shows the value sent.
            selectedPacketState = ClaimMarketplaceConfig.packetStateFor(spec, selectedPacketState)
            binding.spinnerStateOfPacket.setSelection(packetStates.indexOfFirst { it.first == selectedPacketState }, false)
        }
        renderMissingComponentSelector()
    }

    private fun selectedMissingComponents(): List<String> {
        val pool = if (ClaimMarketplaceConfig.isMyntraSection(selectedMarketplace)) {
            ClaimMarketplaceConfig.MYNTRA_MISSING_COMPONENTS
        } else {
            ClaimMarketplaceConfig.FLIPKART_MISSING_COMPONENTS
        }
        val ordered = pool.filter { it in selectedMissingLabels }
        val out = mutableListOf<String>()
        out.addAll(ordered.filter { it != "Other" })
        if ("Other" in ordered) {
            val note = binding.etMissingOther.text?.toString()?.trim().orEmpty()
            if (note.isNotEmpty()) out.add(note)
        }
        return out
    }

    private fun amazonDamageCode(): String =
        AmazonSafeT.DAMAGE_OPTIONS.getOrNull(binding.spinnerAmazonDamage.selectedItemPosition - 1)?.first.orEmpty()

    /** Why this Amazon claim cannot be queued (a damaged or used one: photographed) yet; null when it can, or not Amazon. */
    private fun amazonSafeTProblem(): String? {
        if (!ClaimMarketplaceConfig.isThreeSection(selectedMarketplace)) return null
        if (AmazonSafeT.isDamage(selectedIssueCode)) {
            return AmazonSafeT.damageProblem(amazonDamageCode(), binding.etDamageDetails.text?.toString().orEmpty())
        }
        return if (AmazonSafeT.isMissing(selectedIssueCode)) AmazonSafeT.missingProblem(lookupData?.safetMissing) else null
    }

    private fun setupListeners() {
        // Set once here so Android restores the pick itself when it recreates the screen.
        binding.spinnerAmazonDamage.adapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_dropdown_item,
            listOf(AmazonSafeT.DAMAGE_PROMPT) + AmazonSafeT.DAMAGE_OPTIONS.map { it.second }
        )
        binding.checkFlipkartObd.setOnCheckedChangeListener { _, _ -> updateDescriptionAndTitle(selectedIssueCode) }
        binding.etDamageDetails.addTextChangedListener(object : android.text.TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: android.text.Editable?) { updateDescriptionAndTitle(selectedIssueCode) }
        })
        binding.etMissingOther.addTextChangedListener(object : android.text.TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: android.text.Editable?) { updateDescriptionAndTitle(selectedIssueCode) }
        })
        onBackPressedDispatcher.addCallback(this) {
            if (currentStep == 2) {
                showStep(1)
            } else {
                finish()
            }
        }

        binding.btnClaimBack.setOnClickListener {
            if (currentStep == 2) {
                showStep(1)
            } else {
                finish()
            }
        }

        binding.btnClaimInfo.setOnClickListener {
            showInfoDialog()
        }

        binding.btnClaimSearch.setOnClickListener {
            val query = binding.etClaimSearch.text?.toString()?.trim().orEmpty()
            if (query.length < 3) {
                showMessage("Enter at least 3 characters from AWB or Order ID.")
            } else {
                searchReturn(query)
            }
        }

        binding.btnScanSearchAwb.setOnClickListener {
            targetScanField = TARGET_SEARCH
            val intent = Intent(this, BarcodeScanCaptureActivity::class.java).apply {
                putExtra(BarcodeScanCaptureActivity.EXTRA_TITLE, "Scan AWB / Order Barcode")
            }
            scanBarcodeLauncher.launch(intent)
        }

        binding.btnCopySubOrder.setOnClickListener {
            val text = binding.etSubOrderNumber.text?.toString()?.trim().orEmpty()
            if (text.isNotBlank()) {
                val clipboard = getSystemService(CLIPBOARD_SERVICE) as ClipboardManager
                clipboard.setPrimaryClip(ClipData.newPlainText("Sub Order Number", text))
                showMessage("Sub Order Number copied: $text")
            }
        }

        binding.tabAcceptReturn.setOnClickListener {
            MaterialAlertDialogBuilder(this)
                .setTitle("Accept Return")
                .setMessage("To accept this return as verified inventory without filing a claim, proceed through standard Return Verification.")
                .setPositiveButton("Verify Return") { _, _ -> finish() }
                .setNegativeButton("Stay on Claim", null)
                .show()
        }


        binding.btnProceedToUpload.setOnClickListener {
            if (validateStep1()) {
                showStep(2)
            }
        }

        binding.btnScanPacketId.setOnClickListener {
            targetScanField = TARGET_PACKET_ID
            val intent = Intent(this, BarcodeScanCaptureActivity::class.java).apply {
                putExtra(BarcodeScanCaptureActivity.EXTRA_TITLE, "Scan Flyer / Packet Barcode")
            }
            scanBarcodeLauncher.launch(intent)
        }

        binding.btnScanAwbNumber.setOnClickListener {
            targetScanField = TARGET_AWB
            val intent = Intent(this, BarcodeScanCaptureActivity::class.java).apply {
                putExtra(BarcodeScanCaptureActivity.EXTRA_TITLE, "Scan AWB Barcode")
            }
            scanBarcodeLauncher.launch(intent)
        }

        binding.btnSubmitClaim.setOnClickListener {
            submitCompleteClaim()
        }

        binding.btnQuickUpdateQueue.setOnClickListener {
            if (validateStep1()) {
                submitCompleteClaim()
            }
        }

        binding.btnStartGuidedCapture.setOnClickListener {
            startGuidedCaptureFlow()
        }
    }

    private fun searchReturn(query: String) {
        // Only the newest lookup may fill the form. An earlier one answering late would replace the return being
        // reviewed, and lookupData with it, so Proceed and Submit would confirm and file that other return.
        val ticket = lookupOrder.next(LOOKUP)
        binding.progressClaim.visibility = View.VISIBLE
        binding.btnClaimSearch.isEnabled = false

        lifecycleScope.launch {
            var result = api.lookupClaimReturn(query, selectedMarketplaceId)
            val fallbackNeeded = selectedMarketplaceId != null && (
                (result.isSuccess && result.getOrNull() == null) ||
                    (result.exceptionOrNull() as? shop.youthnic.returnscan.data.ApiException)?.code == 404
                )
            if (fallbackNeeded) {
                result = api.lookupClaimReturn(query, null)
            }
            if (!lookupOrder.isNewest(LOOKUP, ticket)) return@launch
            binding.progressClaim.visibility = View.GONE
            binding.btnClaimSearch.isEnabled = true

            result.onSuccess { lookup ->
                if (lookup != null && lookup.found) {
                    binding.tvClaimMessage.visibility = View.GONE
                    populateReturnDetails(lookup)
                } else {
                    showMessage("No matching return found for that tracking number or order.")
                }
            }.onFailure {
                showMessage(it.message ?: "Failed to find return details.")
            }
        }
    }

    private fun populateReturnDetails(data: ClaimReturnLookup) {
        // The unscoped fallback search can find a return on a marketplace with no claim flow (Shopify). Refuse it:
        // fromName() below would file it under its default, Meesho. A blank name keeps that default. A return loaded
        // before is dropped too, or Submit would file that one while the operator is on this one.
        if (data.marketplace.isNotBlank() && ClaimMarketplaceConfig.resolveOrNull(data.marketplace) == null) {
            val dropped = if (lookupData != null) clearLoadedReturn("Search a ${selectedMarketplace.displayName} return to load details") else 0
            val droppedNote = if (dropped > 0) " ($dropped evidence file(s) cleared)" else ""
            showMessage("This return is on ${data.marketplace}, which has no claim flow in the app. It cannot be claimed here$droppedNote.")
            return
        }
        // Captured evidence belongs to the return it was captured for. The same return keeps it and its cards as they
        // are; a different one (the sub order was corrected or changed) drops it, so it never goes on this claim.
        // Evidence restored after the app was killed stays on the first lookup only if it is the return it was saved for.
        val sameReturn = ClaimPayload.sameReturn(lookupData, data)
        val keepEvidence = sameReturn || (lookupData == null && ClaimPayload.isReturn(evidenceReturnKey, data))
        val droppedEvidence = if (keepEvidence) 0 else clearCapturedEvidence()
        val pick = packetPick?.takeIf { ClaimPayload.packetPickIsFor(packetPickReturn, lookupData, data) }
        lookupData = data
        if (ClaimMarketplaceConfig.isTwoSection(selectedMarketplace)) {
            selectedMissingLabels = data.missingItems
                .flatMap { item -> ClaimMarketplaceConfig.FLIPKART_MISSING_COMPONENTS.filter { item.label.contains(it, ignoreCase = true) } }
                .toSet()
        } else if (ClaimMarketplaceConfig.isMyntraSection(selectedMarketplace)) {
            selectedMissingLabels = data.missingItems
                .flatMap { item -> ClaimMarketplaceConfig.MYNTRA_MISSING_COMPONENTS.filter { item.label.contains(it, ignoreCase = true) } }
                .toSet()
            // Unmapped scanned labels stay in lookup.missingItems; the description falls back to them when no box is checked.
        } else {
            selectedMissingLabels = data.missingItems.map { it.label }.toSet()
        }
        evidenceReturnKey = ClaimPayload.returnKey(data)
        binding.layoutStepReturnDetails.visibility = View.VISIBLE

        // Sync UI to the return's authoritative marketplace from the server
        val resolvedSpec = ClaimMarketplaceConfig.fromName(data.marketplace)
        val marketplaceChanged = resolvedSpec.key != selectedMarketplace.key
        selectedMarketplace = resolvedSpec
        if (data.marketplaceId > 0) selectedMarketplaceId = data.marketplaceId
        suppressMarketplaceSelection = true
        binding.spinnerMarketplace.setSelection(ClaimMarketplaceConfig.indexOf(resolvedSpec), false)
        suppressMarketplaceSelection = false
        applyMarketplaceUi(resolvedSpec, rebuildDefaultCards = false, rebindIssues = marketplaceChanged)

        // Show existing claim banner & action controls when updating issue / adding evidence to a captured claim
        val existing = data.existingClaim
        if (existing != null) {
            val postSubmitted = ClaimMarketplaceConfig.isPostSubmissionStatus(existing.status)
            val savedIssueLabel = existing.reason.ifBlank { existing.issueCode.ifBlank { "Claim recorded" } }
            binding.tvExistingClaimNotice.text = when {
                postSubmitted ->
                    "Existing Claim #${existing.id} (${existing.status}) · $savedIssueLabel · ${existing.mediaCount} file(s) stored. Already submitted on ${resolvedSpec.displayName}; reopen as Reclaim on Web Claims if needed."
                existing.evidenceComplete ->
                    "Existing Claim #${existing.id} (${existing.status}) · Issue: $savedIssueLabel · ${existing.mediaCount} required file(s) stored. Wrong issue? Switch to Missing / Damaged below and tap Update & Queue."
                else ->
                    "Existing Claim #${existing.id} (${existing.status}) · Issue: $savedIssueLabel · ${existing.mediaCount} file(s) stored. Change issue if needed and upload remaining photos."
            }
            binding.cardExistingClaim.visibility = View.VISIBLE
            binding.btnQuickUpdateQueue.visibility = if (!postSubmitted && existing.evidenceComplete) View.VISIBLE else View.GONE
            binding.btnProceedToUpload.text = if (postSubmitted) {
                "View / Add Supplementary Photos  →"
            } else {
                "Change Issue / Review Photos  →"
            }
            binding.btnSubmitClaim.text = if (postSubmitted) "Add Photos to Claim" else "Update & Queue Claim"
        } else {
            binding.cardExistingClaim.visibility = View.GONE
            binding.btnQuickUpdateQueue.visibility = View.GONE
            binding.btnProceedToUpload.text = "Proceed to Click Claim Images  →"
            binding.btnSubmitClaim.text = "Submit Claim & Upload Images"
        }

        // Top Order Summary Card
        val displayOrder = data.orderId.ifBlank { data.subOrderId.ifBlank { data.trackingNumber } }
        binding.tvOrderNumber.text = displayOrder
        binding.tvCustomerName.text = data.customerName
        val totalQty = data.items.sumOf { it.quantity }.coerceAtLeast(1)
        binding.tvOrderTotalAndQty.text = String.format(Locale.US, "₹ %.2f · Qty: %d", data.totalPrice, totalQty)
        binding.tvReturnInitBadge.text = data.returnStatus.ifBlank { "Return Init" }
        binding.tvDaysSinceShipped.text = "${data.daysSinceShipped} days since shipped"

        // Item Card
        val item = data.items.firstOrNull()
        if (item != null) {
            val title = item.title.ifBlank { item.masterSku.ifBlank { item.sku } }
            val masterSku = item.masterSku.ifBlank { item.sku }
            binding.tvProductTitle.text = title
            binding.tvProductSku.text = "Master SKU: $masterSku · Listing: ${item.sku}"
            binding.tvItemQtyBadge.text = "Ordered: ${item.quantity}"
            binding.tvBadQtyBadge.text = "Bad Qty: 1 (Issue Claim)"

            if (item.imageUrl.isNotBlank()) {
                imageCache.load(item.imageUrl, binding.ivProductThumb, android.R.drawable.ic_menu_gallery)
                binding.ivProductThumb.setOnClickListener {
                    startActivity(Intent(this, ImageViewerActivity::class.java).apply {
                        putExtra(ImageViewerActivity.EXTRA_IMAGE_URL, item.imageUrl)
                        putExtra(ImageViewerActivity.EXTRA_TITLE, "${item.title} · ${item.masterSku}")
                    })
                }
            } else {
                binding.ivProductThumb.setImageResource(android.R.drawable.ic_menu_gallery)
            }
        }

        // Pre-fill Support Form Inputs (Sub Order / Order Item ID, AWB = Tracking ID, Packet ID = Flyer ID or NA)
        // Amazon has no sub-orders: the lookup's Order Item ID must never overwrite the form's Order ID.
        // A lookup with no Order ID never fills the field with the item ID; Proceed stays blocked.
        if (ClaimMarketplaceConfig.isThreeSection(selectedMarketplace)) {
            if (data.orderId.isNotBlank()) amazonOrderId = data.orderId
            else {
                amazonOrderId = ""
                showMessage("Amazon Order ID not found for this return. Search again by Order ID or AWB before proceeding.")
            }
        }
        val resolvedSubOrder = if (ClaimMarketplaceConfig.isThreeSection(selectedMarketplace)) data.orderId
            else data.subOrderId.ifBlank { data.orderId }
        val resolvedAwb = data.awb.ifBlank { data.trackingNumber }
        val resolvedPacketId = data.packetId.takeIf { it.isNotBlank() && it != "NA" }
            ?: existing?.packetId?.takeIf { it.isNotBlank() && it != "NA" }
            ?: "NA"

        binding.etSubOrderNumber.setText(resolvedSubOrder)
        binding.etAwbNumber.setText(resolvedAwb)
        binding.etPacketId.setText(resolvedPacketId)

        // The operator's own pick for this parcel wins: made before it loaded, or before Android recreated the screen. A
        // different parcel is judged afresh: its saved claim's state, else Tampered (Ajio: Select…), never the previous
        // return's.
        if (pick != null || !sameReturn) {
            selectedPacketState = ClaimMarketplaceConfig.packetStateFor(selectedMarketplace, pick ?: existing?.packetState)
            val savedPacketIdx = packetStates.indexOfFirst { it.first == selectedPacketState }
            if (savedPacketIdx >= 0) binding.spinnerStateOfPacket.setSelection(savedPacketIdx, false)
        }
        packetPick = pick
        packetPickReturn = ClaimPayload.packetPickKey(data)

        // Pre-select existing claim issue (or detected scan issue) when loading a new return/marketplace
        if (!sameReturn || marketplaceChanged) {
            val preferredIssue = existing?.issueCode?.takeIf { it.isNotBlank() }
                ?: data.detectedIssueCode
                ?: data.standardReasons.firstOrNull()?.code
            selectIssueAt(ClaimMarketplaceConfig.mapDetectedIssueIndex(selectedMarketplace, preferredIssue))
        }

        // Display Turnaround Time (TAT) Banner for the active marketplace
        binding.cardClaimTatBanner.visibility = View.VISIBLE
        val daysRem = data.daysRemaining
        val recDate = data.receivedDate ?: "Today"
        val effectiveTat = if (data.tatDays > 0) data.tatDays else selectedMarketplace.tatDays
        val dueDate = data.dueDate ?: "In $effectiveTat days"
        if (data.overdue || (daysRem != null && daysRem < 0)) {
            val overdueBy = if (daysRem != null) -daysRem else 1
            binding.tvTatTitle.text = ClaimMarketplaceConfig.tatBannerTitle(selectedMarketplace, effectiveTat, overdue = true)
            binding.tvTatBadge.text = "Overdue"
            binding.tvTatSubtitle.text = "Received: $recDate · Claim Due: $dueDate · Expired by $overdueBy day(s)"
            binding.cardClaimTatBanner.setCardBackgroundColor(0xFFFEF2F2.toInt())
            binding.cardClaimTatBanner.strokeColor = 0xFFFECACA.toInt()
            binding.tvTatBadge.backgroundTintList = ColorStateList.valueOf(0xFFDC2626.toInt())
            binding.tvTatTitle.setTextColor(0xFF991B1B.toInt())
            binding.tvTatSubtitle.setTextColor(0xFFB91C1C.toInt())
        } else {
            val remaining = daysRem ?: effectiveTat
            binding.tvTatTitle.text = ClaimMarketplaceConfig.tatBannerTitle(selectedMarketplace, effectiveTat, overdue = false)
            binding.tvTatBadge.text = "$remaining days left"
            binding.tvTatSubtitle.text = "Received: $recDate · File by: $dueDate · $remaining day(s) remaining"
            binding.cardClaimTatBanner.setCardBackgroundColor(0xFFF0FDF4.toInt())
            binding.cardClaimTatBanner.strokeColor = 0xFF86EFAC.toInt()
            binding.tvTatBadge.backgroundTintList = ColorStateList.valueOf(0xFF22C55E.toInt())
            binding.tvTatTitle.setTextColor(0xFF166534.toInt())
            binding.tvTatSubtitle.setTextColor(0xFF15803D.toInt())
        }

        // Update Title & Description with all loaded details
        updateDescriptionAndTitle(selectedIssueCode)

        // This return replaces the remembered one whole, so nothing from an earlier return is left beside it
        sessionManager.saveLastScannedReturn(
            awb = resolvedAwb,
            orderId = data.orderId,
            subOrderId = resolvedSubOrder,
            flyerId = if (resolvedPacketId != "NA") resolvedPacketId else "",
            marketplace = data.marketplace,
            productTitle = item?.title.orEmpty(),
            sku = item?.sku.orEmpty(),
            masterSku = item?.masterSku.orEmpty(),
            imageUrl = item?.imageUrl.orEmpty(),
            issueCode = data.detectedIssueCode.orEmpty()
        )

        // Select server's active template for this marketplace, or fall back to its standard 5 slots
        val defaultFields = ClaimMarketplaceConfig.defaultEvidenceFieldsFor(selectedMarketplace)
        selectedTemplate = data.templates.firstOrNull()
            ?: ClaimTemplate(
                id = 0,
                name = "${selectedMarketplace.displayName} Claim Evidence",
                description = "Standard evidence slots for ${selectedMarketplace.displayName}",
                fields = defaultFields
            )

        if (!sameReturn || marketplaceChanged) {
            buildDynamicEvidenceCards(selectedTemplate?.fields ?: defaultFields)
        } else {
            for (fieldKey in evidenceCardBindings.keys) renderEvidenceCard(fieldKey)
        }
        // Flipkart: File a Claim opens automatically after scanning (never submits). Others start at Return Details.
        if (ClaimMarketplaceConfig.isTwoSection(selectedMarketplace)) {
            showStep(2)
        } else {
            showStep(1)
        }
        if (droppedEvidence > 0) {
            showMessage("$droppedEvidence evidence file(s) from the previous return were removed. Capture evidence again for $resolvedSubOrder.")
        } else if (marketplaceChanged) {
            showMessage("Switched to ${selectedMarketplace.displayName} for this return.")
        }
        // Said as soon as the return loads, before any evidence is captured; Proceed and Submit refuse it too.
        benchScanBlockMessage(resolvedSubOrder, resolvedAwb)?.let { showMessage(it) }
    }

    private fun effectiveLookupForDescription(): ClaimReturnLookup? {
        val data = lookupData ?: return null
        val isMyntraMissing = ClaimMarketplaceConfig.isMyntraSection(selectedMarketplace) &&
            selectedIssueCode in setOf("missing_items", "shortage_in_return", "empty_box")
        val isFlipkartMissing = ClaimMarketplaceConfig.isTwoSection(selectedMarketplace) && selectedIssueCode == "missing_items"
        if (!isFlipkartMissing && !isMyntraMissing) return data
        if (data.missingItems.isEmpty()) return data
        // Fixed-component selections map back to scan items by name; the amount follows the description.
        val pool = if (ClaimMarketplaceConfig.isMyntraSection(selectedMarketplace)) {
            ClaimMarketplaceConfig.MYNTRA_MISSING_COMPONENTS
        } else {
            ClaimMarketplaceConfig.FLIPKART_MISSING_COMPONENTS
        }
        val chosen = data.missingItems.filter { item ->
            pool.any { item.label.contains(it, ignoreCase = true) && it in selectedMissingLabels }
        }
        return data.copy(missingItems = chosen, missingAmount = chosen.sumOf { it.amount })
    }

    private fun renderMissingComponentSelector() {
        val isFlipkart = ClaimMarketplaceConfig.isTwoSection(selectedMarketplace)
        val isMyntra = ClaimMarketplaceConfig.isMyntraSection(selectedMarketplace)
        val showMissing = (isFlipkart && selectedIssueCode == "missing_items") ||
            (isMyntra && selectedIssueCode in setOf("missing_items", "shortage_in_return", "empty_box"))
        binding.layoutMissingComponents.visibility = if (showMissing) View.VISIBLE else View.GONE
        binding.checkFlipkartObd.visibility = if (isFlipkart && selectedIssueCode == "wrong_return") View.VISIBLE else View.GONE
        val isAmazon = ClaimMarketplaceConfig.isThreeSection(selectedMarketplace)
        val amazonDamage = isAmazon && AmazonSafeT.isDamage(selectedIssueCode)
        val amazonMissing = isAmazon && AmazonSafeT.isMissing(selectedIssueCode)
        binding.spinnerAmazonDamage.visibility = if (amazonDamage) View.VISIBLE else View.GONE
        binding.tvAmazonMissing.visibility = if (amazonMissing) View.VISIBLE else View.GONE
        if (amazonMissing) {
            val missing = lookupData?.safetMissing
            val problem = AmazonSafeT.missingProblem(missing)
            binding.tvAmazonMissing.text = AmazonSafeT.missingSummary(missing) + (problem?.let { "\n\n$it" } ?: "")
        }
        binding.etDamageDetails.hint = if (amazonDamage) "Observed condition * (e.g. torn seam, stain on the front)" else "Damage details (optional)"
        binding.etDamageDetails.filters = if (amazonDamage) arrayOf(InputFilter.LengthFilter(AmazonSafeT.CONDITION_LIMIT)) else arrayOf()
        binding.etDamageDetails.visibility = if ((isFlipkart && selectedIssueCode == "damaged_return") || amazonDamage ||
                (isMyntra && selectedIssueCode in setOf("damaged_return", "stained_product", "damaged_packaging"))) View.VISIBLE else View.GONE
        if (!showMissing) return
        val container = binding.layoutMissingCheckboxes
        container.removeAllViews()
        val components = if (isMyntra) ClaimMarketplaceConfig.MYNTRA_MISSING_COMPONENTS else ClaimMarketplaceConfig.FLIPKART_MISSING_COMPONENTS
        for (component in components) {
            val box = android.widget.CheckBox(this)
            box.text = component
            box.isChecked = component in selectedMissingLabels
            box.setTextSize(13f)
            box.setOnCheckedChangeListener { _, isChecked ->
                selectedMissingLabels = if (isChecked) selectedMissingLabels + component else selectedMissingLabels - component
                if (component == "Other") {
                    binding.etMissingOther.visibility = if (isChecked) View.VISIBLE else View.GONE
                }
                updateDescriptionAndTitle(selectedIssueCode)
            }
            container.addView(box)
        }
        binding.etMissingOther.visibility = if ("Other" in selectedMissingLabels) View.VISIBLE else View.GONE
    }

    private fun updateDescriptionAndTitle(code: String) {
        val data = effectiveLookupForDescription()
        // Only the form and the looked-up return feed the description; a remembered earlier return never does.
        val subOrder = binding.etSubOrderNumber.text?.toString()?.trim().orEmpty()
            .ifBlank { data?.subOrderId?.ifBlank { data.orderId } ?: "" }

        val awb = binding.etAwbNumber.text?.toString()?.trim().orEmpty()
            .ifBlank { data?.awb?.ifBlank { data.trackingNumber } ?: "" }

        val packetId = binding.etPacketId.text?.toString()?.trim().orEmpty()
            .ifBlank { data?.packetId ?: "" }
            .ifBlank { "NA" }

        val text = ClaimMarketplaceConfig.buildTitleAndDescription(
            spec = selectedMarketplace,
            issueCode = code,
            issueLabel = selectedIssueLabel,
            subOrder = subOrder,
            awb = awb,
            packetId = packetId,
            packetState = selectedPacketState,
            lookup = data,
            missingComponents = if (ClaimMarketplaceConfig.isTwoSection(selectedMarketplace) ||
                (ClaimMarketplaceConfig.isMyntraSection(selectedMarketplace) && code in setOf("missing_items", "shortage_in_return", "empty_box")))
                selectedMissingComponents() else emptyList(),
            damageDetails = if (ClaimMarketplaceConfig.isTwoSection(selectedMarketplace) ||
                (ClaimMarketplaceConfig.isMyntraSection(selectedMarketplace) && code in setOf("damaged_return", "stained_product", "damaged_packaging")))
                binding.etDamageDetails.text?.toString()?.trim().orEmpty() else "",
            obdReported = if (ClaimMarketplaceConfig.isTwoSection(selectedMarketplace)) binding.checkFlipkartObd.isChecked else false
        )
        binding.etClaimTitle.setText(text.title)
        binding.etClaimContent.setText(text.description)
    }

    private fun buildDynamicEvidenceCards(fields: List<ClaimFieldTemplate>) {
        binding.layoutDynamicEvidenceCards.removeAllViews()
        evidenceCardBindings.clear()
        evidenceMaxCounts.clear()
        evidenceLabels.clear()
        evidenceMaxSizeMb.clear()

        val baseFields = if (fields.isEmpty()) {
            ClaimMarketplaceConfig.defaultEvidenceFieldsFor(selectedMarketplace)
        } else {
            fields
        }
        // Flipkart 2-section store: only Evidence Images + Shipping Label, evidence minimum 4 even if a stale server template still says 1.
        // Amazon SAFE-T store: only the 3 portal categories, even if a stale server template still names the old 5 slots.
        // Myntra store: only Shipping Label + Product & Outer Packing + damaged video.
        val effectiveFields = if (ClaimMarketplaceConfig.isMyntraSection(selectedMarketplace)) {
            val serverMyntra = ClaimMarketplaceConfig.MYNTRA_EVIDENCE_FIELDS.mapNotNull { safe ->
                baseFields.find { it.fieldKey == safe.fieldKey }
            }
            if (serverMyntra.isEmpty()) ClaimMarketplaceConfig.MYNTRA_EVIDENCE_FIELDS else serverMyntra
        } else if (ClaimMarketplaceConfig.isTwoSection(selectedMarketplace)) {
            listOf(
                baseFields.find { it.fieldKey == "product_images" }?.copy(minCount = maxOf(4, baseFields.find { it.fieldKey == "product_images" }?.minCount ?: 4))
                    ?: ClaimMarketplaceConfig.defaultEvidenceFieldsFor(selectedMarketplace).first { it.fieldKey == "product_images" },
                baseFields.find { it.fieldKey == "reverse_waybill" }
                    ?: ClaimMarketplaceConfig.defaultEvidenceFieldsFor(selectedMarketplace).first { it.fieldKey == "reverse_waybill" }
            )
        } else if (ClaimMarketplaceConfig.isThreeSection(selectedMarketplace)) {
            // Honor omissions once the server supplies SAFE-T fields (an Admin
            // disabling a category must stick); only legacy templates with no
            // SAFE-T field at all fall back to the full 3-category default.
            val serverSafe = ClaimMarketplaceConfig.AMAZON_SAFE_FIELDS.mapNotNull { safe ->
                baseFields.find { it.fieldKey == safe.fieldKey }
            }
            if (serverSafe.isEmpty()) ClaimMarketplaceConfig.AMAZON_SAFE_FIELDS else serverSafe
        } else {
            baseFields
        }
        currentEvidenceFields = effectiveFields

        val inflater = LayoutInflater.from(this)
        for (field in effectiveFields) {
            val card = ItemClaimEvidenceCardBinding.inflate(inflater, binding.layoutDynamicEvidenceCards, false)
            val isRequired = field.required
            val reqSuffix = if (isRequired) " *" else ""
            card.tvEvidenceLabel.text = "${field.fieldLabel}$reqSuffix"
            evidenceMaxCounts[field.fieldKey] = field.maxCount
            evidenceLabels[field.fieldKey] = field.fieldLabel
            evidenceMaxSizeMb[field.fieldKey] = if (field.fieldType == "video") field.maxFileSizeMb.coerceIn(1, 200) else field.maxFileSizeMb.coerceIn(1, 25)

            val isVideo = field.fieldType == "video"
            if (isVideo) {
                val isMyntraVideo = field.fieldKey == "damaged_product_outer_packaging_video"
                card.btnCapturePrimary.text = if (isMyntraVideo) "Record Video" else "Record Video (480p SD)"
                card.btnCapturePrimary.setOnClickListener {
                    if (!startCaptureFor(field.fieldKey)) return@setOnClickListener
                    // The unpacking video has no sound track, so only the camera permission is needed.
                    checkAndRun(arrayOf(android.Manifest.permission.CAMERA)) {
                        recordVideoLauncher.launch(videoIntent(field.fieldKey, field.maxFileSizeMb, isMyntraVideo))
                    }
                }
                card.btnPickGallery.setOnClickListener {
                    if (!startCaptureFor(field.fieldKey)) return@setOnClickListener
                    val perms = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        arrayOf(android.Manifest.permission.READ_MEDIA_VIDEO)
                    } else {
                        arrayOf(android.Manifest.permission.READ_EXTERNAL_STORAGE)
                    }
                    checkAndRun(perms) {
                        pickGalleryLauncher.launch("video/*")
                    }
                }
            } else {
                card.btnCapturePrimary.text = "Click Photo"
                card.btnCapturePrimary.setOnClickListener {
                    if (!startCaptureFor(field.fieldKey)) return@setOnClickListener
                    checkAndRun(arrayOf(android.Manifest.permission.CAMERA)) {
                        launchCameraPhoto(field.fieldKey)
                    }
                }
                card.btnPickGallery.setOnClickListener {
                    if (!startCaptureFor(field.fieldKey)) return@setOnClickListener
                    val perms = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        arrayOf(android.Manifest.permission.READ_MEDIA_IMAGES)
                    } else {
                        arrayOf(android.Manifest.permission.READ_EXTERNAL_STORAGE)
                    }
                    checkAndRun(perms) {
                        pickGalleryLauncher.launch("image/*")
                    }
                }
            }

            card.btnDeleteEvidence.setOnClickListener {
                removeEvidence(field.fieldKey)
            }

            evidenceCardBindings[field.fieldKey] = card
            binding.layoutDynamicEvidenceCards.addView(card.root)
            renderEvidenceCard(field.fieldKey)
        }
        updateGuidedReadinessCard()
    }

    /** Builds the slot list passed to CameraX Guided Photo Studio, counting both local captures and already-saved server media. */
    private fun photoSlotSpecsForStudio(): List<ClaimPhotoQuality.PhotoSlotSpec> {
        val saved = serverMediaCounts()
        return currentEvidenceFields
            .filter { it.fieldType != "video" }
            .map { f ->
                val totalCaptured = (capturedFiles[f.fieldKey]?.size ?: 0) + (saved[f.fieldKey] ?: 0)
                ClaimPhotoQuality.PhotoSlotSpec(
                    fieldKey = f.fieldKey,
                    fieldLabel = f.fieldLabel,
                    required = f.required,
                    minCount = f.minCount,
                    maxCount = f.maxCount,
                    capturedCount = totalCaptured,
                    maxFileSizeMb = f.maxFileSizeMb
                )
            }
    }

    private fun startGuidedCaptureFlow() {
        val slots = photoSlotSpecsForStudio()
        val nextPhoto = ClaimPhotoQuality.nextPendingPhotoSlot(slots)
        if (nextPhoto != null) {
            if (!startCaptureFor(nextPhoto.fieldKey)) return
            checkAndRun(arrayOf(android.Manifest.permission.CAMERA)) {
                launchGuidedPhotoStudio(nextPhoto.fieldKey, guidedMode = true)
            }
            return
        }
        val missingVideo = currentEvidenceFields.firstOrNull { field ->
            field.fieldType == "video" && field.required &&
                ((capturedFiles[field.fieldKey]?.size ?: 0) + (serverMediaCounts()[field.fieldKey] ?: 0)) < maxOf(1, field.minCount)
        }
        if (missingVideo != null) {
            if (!startCaptureFor(missingVideo.fieldKey)) return
            val isMyntraVideo = missingVideo.fieldKey == "damaged_product_outer_packaging_video"
            checkAndRun(arrayOf(android.Manifest.permission.CAMERA)) {
                recordVideoLauncher.launch(videoIntent(missingVideo.fieldKey, missingVideo.maxFileSizeMb, isMyntraVideo))
            }
            return
        }
        // Optional extra photos only when a slot still has capacity; claim submission stays exclusively on Submit
        val firstPhoto = slots.firstOrNull { it.canAddMore }
        if (firstPhoto != null) {
            if (!startCaptureFor(firstPhoto.fieldKey)) return
            checkAndRun(arrayOf(android.Manifest.permission.CAMERA)) {
                launchGuidedPhotoStudio(firstPhoto.fieldKey, guidedMode = true)
            }
        } else {
            showMessage("All evidence slots are filled. Tap Submit Claim below.")
        }
    }

    private fun updateGuidedReadinessCard() {
        val requiredFields = currentEvidenceFields.filter { it.required }
        val saved = serverMediaCounts()
        val requiredDone = requiredFields.count { f ->
            val have = (capturedFiles[f.fieldKey]?.size ?: 0) + (saved[f.fieldKey] ?: 0)
            have >= maxOf(1, f.minCount)
        }
        val requiredTotal = requiredFields.size
        val studioSlots = photoSlotSpecsForStudio()
        val nextPhoto = ClaimPhotoQuality.nextPendingPhotoSlot(studioSlots)
        val canCaptureExtraPhoto = studioSlots.any { it.canAddMore }
        val missingVideo = currentEvidenceFields.firstOrNull { f ->
            f.fieldType == "video" && f.required &&
                ((capturedFiles[f.fieldKey]?.size ?: 0) + (saved[f.fieldKey] ?: 0)) < maxOf(1, f.minCount)
        }

        binding.tvGuidedReadinessSummary.text = ClaimPhotoQuality.readinessSummary(
            requiredDone = requiredDone,
            requiredTotal = requiredTotal,
            nextPhotoLabel = nextPhoto?.fieldLabel,
            missingVideoLabel = missingVideo?.fieldLabel
        )
        val pct = if (requiredTotal <= 0) 100 else ((requiredDone * 100) / requiredTotal).coerceIn(0, 100)
        binding.progressGuidedReadiness.progress = pct

        val totalCaptured = capturedFiles.values.sumOf { it.size }
        when {
            nextPhoto != null -> {
                binding.btnStartGuidedCapture.visibility = View.VISIBLE
                binding.btnStartGuidedCapture.text = "Auto-Capture Next: ${nextPhoto.fieldLabel}  →"
                binding.btnSubmitClaim.text = "Submit Claim & Upload Images"
            }
            missingVideo != null -> {
                binding.btnStartGuidedCapture.visibility = View.VISIBLE
                binding.btnStartGuidedCapture.text = "Record Required Video: ${missingVideo.fieldLabel}  →"
                binding.btnSubmitClaim.text = "Submit Claim & Upload Images"
            }
            else -> {
                binding.btnStartGuidedCapture.visibility = if (canCaptureExtraPhoto) View.VISIBLE else View.GONE
                binding.btnStartGuidedCapture.text = "Capture Extra Photo (Optional)"
                binding.btnSubmitClaim.text = if (totalCaptured > 0) {
                    "✓ All Ready — Submit Claim ($totalCaptured file${if (totalCaptured == 1) "" else "s"})"
                } else {
                    "✓ All Saved — Update & Queue Claim Now"
                }
            }
        }
    }

    /**
     * Remembers, on disk too, which slot the camera, recorder or picker fills: Android may kill the app meanwhile.
     * Returns false, and says why, when the slot already holds its maximum ([EvidenceUploads.canCapture]): the server
     * would refuse the extra file and the claim would go out without it.
     */
    private fun startCaptureFor(fieldKey: String): Boolean {
        val max = evidenceMaxCounts[fieldKey] ?: 1
        // Photos still being shrunk count too: each joins the slot when it is done and could take it past its maximum.
        val saving = photosBeingSaved.count { it.fieldKey == fieldKey }
        if (!EvidenceUploads.canCapture(fieldKey, capturedFiles[fieldKey]?.size ?: 0, max, saving)) {
            val stillSaving = if (saving > 0) ", counting $saving photo(s) still being saved" else ""
            showMessage("${evidenceLabels[fieldKey] ?: fieldKey} already has its maximum of $max file(s)$stillSaving. Remove them with the card's X to capture again.")
            return false
        }
        pendingFieldKey = fieldKey
        saveEvidenceDraft()
        return true
    }

    private fun launchCameraPhoto(fieldKey: String) {
        launchGuidedPhotoStudio(fieldKey, guidedMode = false)
    }

    private fun videoIntent(fieldKey: String, maxMb: Int, hd: Boolean): Intent = Intent(this, ClaimVideoCaptureActivity::class.java).apply {
        putExtra(ClaimVideoCaptureActivity.EXTRA_FIELD_KEY, fieldKey)
        putExtra(ClaimVideoCaptureActivity.EXTRA_MAX_MB, maxMb)
        putExtra(ClaimVideoCaptureActivity.EXTRA_HD, hd)
    }

    private fun launchGuidedPhotoStudio(fieldKey: String, guidedMode: Boolean) {
        val subOrder = binding.etSubOrderNumber.text?.toString()?.trim().orEmpty()
            .ifBlank { binding.etAwbNumber.text?.toString()?.trim().orEmpty() }
        val slots = photoSlotSpecsForStudio()
        val intent = Intent(this, ClaimPhotoCaptureActivity::class.java).apply {
            putExtra(ClaimPhotoCaptureActivity.EXTRA_MARKETPLACE, selectedMarketplace.displayName)
            putExtra(ClaimPhotoCaptureActivity.EXTRA_SUB_ORDER, subOrder)
            putExtra(ClaimPhotoCaptureActivity.EXTRA_SLOTS_JSON, ClaimPhotoQuality.PhotoSlotSpec.toJsonList(slots))
            putExtra(ClaimPhotoCaptureActivity.EXTRA_INITIAL_FIELD_KEY, fieldKey)
            putExtra(ClaimPhotoCaptureActivity.EXTRA_INITIAL_FIELD_LABEL, evidenceLabels[fieldKey] ?: fieldKey)
            putExtra(ClaimPhotoCaptureActivity.EXTRA_GUIDED_MODE, guidedMode)
        }
        guidedPhotoLauncher.launch(intent)
    }

    private fun launchSystemCameraPhoto(fieldKey: String) {
        val file = createEvidenceFile(fieldKey, ".jpg")
        pendingPhotoFile = file
        pendingFieldKey = fieldKey
        saveEvidenceDraft()
        val uri = FileProvider.getUriForFile(this, "$packageName.updates", file)
        takePhotoLauncher.launch(uri)
    }

    private fun maxBytesForField(fieldKey: String, isVideo: Boolean): Long {
        val cap = if (isVideo) MAX_VIDEO_BYTES else MAX_IMAGE_BYTES
        val slotLimitMb = evidenceMaxSizeMb[fieldKey] ?: return cap
        return minOf(slotLimitMb.toLong() * 1024L * 1024L, cap)
    }

    private fun copyUriToEvidence(uri: Uri, fieldKey: String) {
        val mime = contentResolver.getType(uri).orEmpty().ifBlank { "application/octet-stream" }
        val ext = when {
            mime == "image/png" -> ".png"
            mime == "image/webp" -> ".webp"
            mime.startsWith("image/") -> ".jpg"
            mime == "video/mp4" -> ".mp4"
            mime.startsWith("video/") -> ".mp4"
            else -> ".bin"
        }
        val file = createEvidenceFile(fieldKey, ext)
        try {
            contentResolver.openInputStream(uri)?.use { inStream ->
                file.outputStream().use { outStream -> inStream.copyTo(outStream) }
            } ?: throw IllegalStateException("Cannot open input stream.")

            val maxBytes = maxBytesForField(fieldKey, isVideo = ext == ".mp4")
            if (file.length() > maxBytes) {
                file.delete()
                showMessage("Selected file exceeds size limit (${maxBytes / (1024 * 1024)} MB).")
                return
            }
            recordCapturedEvidence(fieldKey, file, mime)
        } catch (e: Exception) {
            file.delete()
            showMessage(e.message ?: "Failed to process selected file.")
        }
    }

    private fun recordCapturedEvidence(fieldKey: String, file: File, mimeType: String) {
        // Now the slot's newest capture, so a camera photo taken before it and still being shrunk never replaces it.
        slotCaptureOrder.next(fieldKey)
        val list = capturedFiles.getOrPut(fieldKey) { mutableListOf() }
        // Clean up replaced file for single-item evidence slots to keep device storage clean
        if (fieldKey in EvidenceUploads.REPLACED_SLOTS) {
            for (old in list) {
                try {
                    if (old.file.exists() && old.file.absolutePath != file.absolutePath) {
                        old.file.delete()
                    }
                } catch (_: Exception) {}
            }
            list.clear()
        }
        list.add(CapturedFile(file, mimeType, fieldKey))
        saveEvidenceDraft()
        renderEvidenceCard(fieldKey)
        updateGuidedReadinessCard()
        showMessage("Saved ${file.name}")
    }

    private fun serverMediaCounts(): Map<String, Int> =
        lookupData?.existingClaim?.mediaCountsByField ?: emptyMap()

    /** Shows the slot's latest captured file on its card plus a thumbnail strip for multi-image slots. */
    private fun renderEvidenceCard(fieldKey: String) {
        val card = evidenceCardBindings[fieldKey] ?: return
        val list = capturedFiles[fieldKey].orEmpty()
        val latest = list.lastOrNull()
        val saved = serverMediaCounts()[fieldKey] ?: 0
        val countSuffix = if (saved > 0) " ($saved saved)" else ""
        if (latest == null) {
            card.layoutEvidencePreview.visibility = View.GONE
            card.scrollEvidenceGallery.visibility = View.GONE
            card.layoutEvidenceGallery.removeAllViews()
            card.tvEvidenceCount.text = "0 / ${evidenceMaxCounts[fieldKey] ?: 1}$countSuffix"
            return
        }
        val file = latest.file
        card.layoutEvidencePreview.visibility = View.VISIBLE
        card.tvEvidenceFileName.text = file.name
        val sizeMb = file.length().toDouble() / (1024.0 * 1024.0)
        val quality = photoQualityScores[file.absolutePath]
        card.tvEvidenceFileSize.text = if (quality != null && quality > 0) {
            String.format(Locale.US, "%.2f MB · ✓ Sharp %d%% · Ready for upload", sizeMb, quality)
        } else {
            String.format(Locale.US, "%.2f MB · Ready for upload", sizeMb)
        }
        card.tvEvidenceCount.text = "${list.size} / ${evidenceMaxCounts[fieldKey] ?: 1}$countSuffix"

        if (latest.mimeType.startsWith("image/")) {
            // Placeholder first, so the previous return's photo never shows; a failed decode leaves the placeholder.
            card.ivEvidenceThumb.setImageResource(R.drawable.ic_camera)
            card.ivEvidenceThumb.setOnClickListener { openLocalImagePreview(file, evidenceLabels[fieldKey] ?: fieldKey) }
            // Sampled decode off the main thread: a full-size decode here froze the screen and could run out of memory.
            lifecycleScope.launch {
                val thumb = withContext(Dispatchers.IO) {
                    try {
                        ImageCache.decodeSampledBitmap(
                            file.absolutePath, EvidencePhotoSizing.THUMBNAIL_PX, EvidencePhotoSizing.THUMBNAIL_PX
                        )
                    } catch (_: Exception) {
                        null
                    } catch (_: OutOfMemoryError) {
                        null
                    }
                }
                // Show it only while this file is still the slot's latest capture.
                if (thumb != null && capturedFiles[fieldKey]?.lastOrNull()?.file == file) {
                    card.ivEvidenceThumb.setImageBitmap(thumb)
                }
            }
        } else {
            card.ivEvidenceThumb.setImageResource(android.R.drawable.ic_media_play)
            card.ivEvidenceThumb.setOnClickListener(null)
        }

        // Render scrollable thumbnail strip whenever a multi-photo slot has 2+ captured images
        val imageItems = list.filter { it.mimeType.startsWith("image/") }
        if (imageItems.size > 1) {
            card.scrollEvidenceGallery.visibility = View.VISIBLE
            card.layoutEvidenceGallery.removeAllViews()
            val thumbPx = (56 * resources.displayMetrics.density).toInt()
            val gapPx = (8 * resources.displayMetrics.density).toInt()
            for ((idx, item) in imageItems.withIndex()) {
                val iv = ImageView(this).apply {
                    layoutParams = LinearLayout.LayoutParams(thumbPx, thumbPx).apply {
                        marginEnd = gapPx
                    }
                    scaleType = ImageView.ScaleType.CENTER_CROP
                    setBackgroundResource(R.drawable.bg_round_card)
                    setImageResource(R.drawable.ic_camera)
                    contentDescription = "${evidenceLabels[fieldKey] ?: fieldKey} photo ${idx + 1}"
                    setOnClickListener {
                        openLocalImagePreview(item.file, "${evidenceLabels[fieldKey] ?: fieldKey} #${idx + 1}")
                    }
                }
                card.layoutEvidenceGallery.addView(iv)
                val targetFile = item.file
                lifecycleScope.launch {
                    val bmp = withContext(Dispatchers.IO) {
                        try {
                            ImageCache.decodeSampledBitmap(
                                targetFile.absolutePath, EvidencePhotoSizing.THUMBNAIL_PX, EvidencePhotoSizing.THUMBNAIL_PX
                            )
                        } catch (_: Exception) {
                            null
                        } catch (_: OutOfMemoryError) {
                            null
                        }
                    }
                    if (bmp != null && capturedFiles[fieldKey]?.any { it.file == targetFile } == true) {
                        iv.setImageBitmap(bmp)
                    }
                }
            }
        } else {
            card.scrollEvidenceGallery.visibility = View.GONE
            card.layoutEvidenceGallery.removeAllViews()
        }
    }

    private fun openLocalImagePreview(file: File, title: String) {
        startActivity(Intent(this, ImageViewerActivity::class.java).apply {
            putExtra(ImageViewerActivity.EXTRA_LOCAL_PATH, file.absolutePath)
            putExtra(ImageViewerActivity.EXTRA_TITLE, title)
        })
    }

    private fun removeEvidence(fieldKey: String) {
        val list = capturedFiles[fieldKey] ?: return
        for (item in list) {
            photoQualityScores.remove(item.file.absolutePath)
            item.file.delete()
        }
        list.clear()
        saveEvidenceDraft()
        renderEvidenceCard(fieldKey)
        updateGuidedReadinessCard()
    }

    /** Deletes every captured evidence file, from memory and disk, and empties the cards. Returns how many were dropped. */
    private fun clearCapturedEvidence(): Int {
        evidenceGeneration++
        // Photos still being shrunk are deleted when they finish (the generation check). They leave the draft now, so a
        // kill before then cannot restore them onto the next return's claim.
        photosBeingSaved.clear()
        photoQualityScores.clear()
        var dropped = 0
        for (list in capturedFiles.values) {
            for (item in list) {
                try {
                    if (item.file.exists()) item.file.delete()
                } catch (_: Exception) {}
                dropped++
            }
            list.clear()
        }
        capturedFiles.clear()
        saveEvidenceDraft()
        for (fieldKey in evidenceCardBindings.keys) renderEvidenceCard(fieldKey)
        updateGuidedReadinessCard()
        return dropped
    }

    /** Saves the captured evidence, the photo being taken and the slot being filled (see [EvidenceDraft]). */
    private fun saveEvidenceDraft() {
        val files = capturedFiles.values.flatten().map { DraftFile(it.file.absolutePath, it.mimeType, it.fieldKey) }
        try {
            evidenceDraftStore.save(
                EvidenceDraft(
                    evidenceReturnKey, files, pendingPhotoFile?.absolutePath.orEmpty(), pendingFieldKey, photosBeingSaved.toList()
                )
            )
        } catch (_: Exception) {}
    }

    /**
     * Puts back the evidence saved before the app was killed (by Android while the camera was open, or force-stopped).
     * The first lookup keeps it only if it is the return it was captured for.
     */
    private fun restoreEvidenceDraft() {
        val draft = evidenceDraftStore.load() ?: return
        evidenceReturnKey = draft.returnKey
        pendingFieldKey = draft.pendingFieldKey
        val restored = draft.restorableFiles()
        for (saved in restored) {
            recordCapturedEvidence(saved.fieldKey, File(saved.path), saved.mimeType)
        }
        // Photos still being shrunk when the app was killed: shrink them again (one already shrunk is left as it is).
        val shrinking = draft.photosToShrink()
        for (saving in shrinking) acceptCameraPhoto(File(saving.path), saving.fieldKey)
        // The camera app may have saved its photo after this app was killed; that result never arrives, so take the file.
        val photo = draft.takenPendingPhoto()
        if (photo != null) {
            acceptCameraPhoto(photo, draft.pendingFieldKey)
        } else if (draft.pendingPhotoPath.isNotBlank()) {
            File(draft.pendingPhotoPath).delete()
        }
        // acceptCameraPhoto lists each photo in photosBeingSaved, so this save keeps them until they are recorded.
        saveEvidenceDraft()
        val count = restored.size + shrinking.size + (if (photo != null) 1 else 0)
        if (count > 0) showMessage("Restored $count evidence file(s) captured before the app closed.")
    }

    /** Shows the evidence uploads still queued (they run in the background) and any the server refused. */
    private fun observeQueuedUploads() {
        WorkManager.getInstance(this).getWorkInfosByTagLiveData(ClaimEvidenceUploadWorker.ALL_UPLOADS_TAG).observe(this) { infos ->
            val summary = EvidenceUploads.summarize(infos.map { ClaimEvidenceUploadWorker.uploadOf(it) })
            val notice = EvidenceUploads.pendingNotice(summary)
            binding.tvPendingUploads.text = notice.orEmpty()
            binding.tvPendingUploads.visibility = if (notice == null) View.GONE else View.VISIBLE
        }
    }

    private fun createEvidenceFile(fieldKey: String, extension: String): File {
        val dir = File(filesDir, EvidenceUploads.DIR).apply { mkdirs() }
        return File(dir, "claim-evidence-${fieldKey}-${UUID.randomUUID()}$extension")
    }

    private fun validateStep1(): Boolean {
        val isFlipkart = ClaimMarketplaceConfig.isTwoSection(selectedMarketplace)
        val subOrder = binding.etSubOrderNumber.text?.toString()?.trim().orEmpty()
        // Amazon files only on a true Order ID: the Order Item ID must never be filed as one.
        if (ClaimMarketplaceConfig.isThreeSection(selectedMarketplace) && amazonOrderId.isBlank()) {
            showMessage("Amazon Order ID is required. Look the return up again (by Order ID or AWB) before proceeding.")
            binding.etSubOrderNumber.requestFocus()
            return false
        }
        if (subOrder.isBlank()) {
            showMessage("Sub Order Number is required.")
            binding.etSubOrderNumber.requestFocus()
            return false
        }
        val awb = binding.etAwbNumber.text?.toString()?.trim().orEmpty()
        if (awb.isBlank()) {
            showMessage("AWB Number is required.")
            binding.etAwbNumber.requestFocus()
            return false
        }
        if (!isFlipkart) {
            val title = binding.etClaimTitle.text?.toString()?.trim().orEmpty()
            if (title.isBlank()) {
                showMessage("Please enter a Claim Title.")
                binding.etClaimTitle.requestFocus()
                return false
            }
            if (title.length > 200) {
                showMessage("Claim Title must be 200 characters or fewer.")
                return false
            }
        }
        val desc = binding.etClaimContent.text?.toString()?.trim().orEmpty()
        if (desc.isBlank()) {
            showMessage("Please enter a Description.")
            binding.etClaimContent.requestFocus()
            return false
        }
        if (desc.length > 2000) {
            showMessage("Description must be 2000 characters or fewer (portal limit).")
            binding.etClaimContent.requestFocus()
            return false
        }
        if (isFlipkart && selectedIssueCode == "missing_items" && selectedMissingComponents().isEmpty()) {
            showMessage("Select at least one missing component for the Flipkart claim.")
            return false
        }
        if (ClaimMarketplaceConfig.isThreeSection(selectedMarketplace) && AmazonSafeT.isDamage(selectedIssueCode)) {
            amazonSafeTProblem()?.let { showMessage(it); return false }
        }
        // The claim carries the looked-up return's details, so the form must show a return the server found. When it
        // does not (the lookup failed, or the sub order was changed), look it up now and let the operator check it.
        if (ClaimPayload.confirmedLookup(lookupData, subOrder, awb) == null) {
            showMessage("Checking Sub Order $subOrder with the server. Review the details it loads, then tap Proceed again.")
            binding.etClaimSearch.setText(subOrder)
            searchReturn(subOrder)
            return false
        }
        // Stops here, before the evidence step, so no evidence is captured for a claim that cannot be filed.
        val blocked = benchScanBlockMessage(subOrder, awb)
        if (blocked != null) {
            showMessage(blocked)
            return false
        }
        return true
    }

    /**
     * The message to show when the form's confirmed return has no saved bench scan to file the claim on
     * ([ClaimPayload.benchScanBlockMessage]); null when it has one, or when the return is not confirmed yet. A claim never
     * exists without a saved bench scan (owner decision 2026-11-20). Two cases: on a screen File Claim opened, the form
     * shows a different return from the one whose scan File Claim saved; opened from the Claims card (no EXTRA_SCAN_ID),
     * the last scanned return may never have been saved, so the operator saves it on the scanner first.
     */
    private fun benchScanBlockMessage(subOrder: String, awb: String): String? {
        val found = ClaimPayload.confirmedLookup(lookupData, subOrder, awb) ?: return null
        return ClaimPayload.benchScanBlockMessage(benchScan, found)
    }

    private fun showStep(step: Int) {
        currentStep = step
        if (step == 1) {
            binding.tvClaimScreenTitle.text = "${selectedMarketplace.displayName} · Return Details"
            binding.layoutStepReturnDetails.visibility = View.VISIBLE
            binding.layoutStepUploadImages.visibility = View.GONE
        } else {
            binding.tvClaimScreenTitle.text = "${selectedMarketplace.displayName} · Click Images"
            binding.layoutStepReturnDetails.visibility = View.GONE
            binding.layoutStepUploadImages.visibility = View.VISIBLE

            // Update Step 2 summary card from Step 1 values
            val subOrder = binding.etSubOrderNumber.text?.toString()?.trim().orEmpty()
            val awb = binding.etAwbNumber.text?.toString()?.trim().orEmpty()
            val packetId = binding.etPacketId.text?.toString()?.trim().orEmpty().ifBlank { "NA" }

            binding.ivStep2MarketplaceLogo.setImageResource(MarketplaceBrandUi.logoResFor(selectedMarketplace.displayName))
            binding.tvStep2MarketplaceName.text = "${selectedMarketplace.displayName} · Claim Image Store"
            binding.tvStep2IssueLabel.text = selectedIssueLabel
            val orderTag = if (selectedMarketplace.key == ClaimMarketplaceConfig.Key.MEESHO) "Sub Order" else "Order"
            binding.tvStep2SubOrderAwb.text = "$orderTag: $subOrder · AWB: $awb"
            if (ClaimMarketplaceConfig.isTwoSection(selectedMarketplace)) {
                binding.tvStep2PacketInfo.visibility = View.GONE
            } else if (ClaimMarketplaceConfig.isThreeSection(selectedMarketplace) || ClaimMarketplaceConfig.isMyntraSection(selectedMarketplace)) {
                // Amazon/Myntra: Packet ID only; State of the Packet is Meesho-only (control hidden above).
                binding.tvStep2PacketInfo.visibility = View.VISIBLE
                binding.tvStep2PacketInfo.text = "Packet ID: $packetId"
            } else {
                binding.tvStep2PacketInfo.visibility = View.VISIBLE
                binding.tvStep2PacketInfo.text = "State: $selectedPacketState · Packet ID: $packetId"
            }
            updateGuidedReadinessCard()
        }
    }

    private fun submitCompleteClaim() {
        if (photosBeingSaved.isNotEmpty()) {
            showMessage("A photo is still being saved. Try again in a moment.")
            return
        }
        val isFlipkart = ClaimMarketplaceConfig.isTwoSection(selectedMarketplace)
        val formOrder = binding.etSubOrderNumber.text?.toString()?.trim().orEmpty()
        val form = ClaimFormInput(
            subOrderId = formOrder,
            awb = binding.etAwbNumber.text?.toString()?.trim().orEmpty(),
            packetId = if (isFlipkart) "NA" else binding.etPacketId.text?.toString()?.trim().orEmpty().ifBlank { "NA" },
            packetState = if (isFlipkart || ClaimMarketplaceConfig.isThreeSection(selectedMarketplace) || ClaimMarketplaceConfig.isMyntraSection(selectedMarketplace)) "Unknown" else ClaimMarketplaceConfig.packetStateFor(selectedMarketplace, selectedPacketState),
            issueCode = selectedIssueCode,
            issueLabel = selectedIssueLabel,
            title = if (isFlipkart) "$selectedIssueLabel - Order $formOrder".take(200) else binding.etClaimTitle.text?.toString()?.trim().orEmpty(),
            content = binding.etClaimContent.text?.toString()?.trim().orEmpty(),
            templateId = selectedTemplate?.id
        )
        // Only a lookup that found this form's return may supply its details. Without one nothing is sent: no invented
        // return, and no customer, price, SKU or packet ID remembered from an earlier scan.
        // A screen File Claim opened files the claim on the bench scan it saved (receiptScanId), not on the lookup's scan;
        // without a saved bench scan there is no body (ClaimPayload.benchScanIdFor).
        // Flipkart missing claims require at least one fixed-component selection.
        if (isFlipkart && selectedIssueCode == "missing_items" && selectedMissingComponents().isEmpty()) {
            showStep(1)
            showMessage("Select at least one missing component for the Flipkart missing-items claim.")
            return
        }
        if (form.content.length > 2000) {
            showMessage("Description must be 2000 characters or fewer (portal limit).")
            return
        }
        amazonSafeTProblem()?.let {
            showStep(1)
            showMessage(it)
            return
        }
        val body = ClaimPayload.build(effectiveLookupForDescription(), form, benchScan)
        if (ClaimMarketplaceConfig.isThreeSection(selectedMarketplace)) {
            body?.let { AmazonSafeT.putInto(it, selectedIssueCode, amazonDamageCode(), binding.etDamageDetails.text?.toString().orEmpty()) }
        }
        if (body == null) {
            showStep(1)
            showMessage(
                benchScanBlockMessage(form.subOrderId, form.awb)
                    ?: "The return for Sub Order ${form.subOrderId} is not confirmed yet. Tap Proceed to look it up, then submit again."
            )
            return
        }

        // Validate required evidence fields from the active marketplace template (including already-saved server media)
        val missingRequired = ClaimMarketplaceConfig.missingRequiredFieldLabel(
            currentEvidenceFields,
            capturedFiles.mapValues { it.value.size },
            serverMediaCounts()
        )
        if (missingRequired != null) {
            showMessage("Please provide required evidence: $missingRequired")
            return
        }
        // A last check before anything is sent: restored evidence can exceed the maximum of the template the lookup
        // loaded, and the server would refuse the extra file, so nothing is sent until the slot is back within it.
        val overfull = EvidenceUploads.overfullSlot(capturedFiles.mapValues { it.value.size }, evidenceMaxCounts)
        if (overfull != null) {
            showMessage(
                "${evidenceLabels[overfull] ?: overfull} has ${capturedFiles[overfull]?.size ?: 0} files, more than its maximum of " +
                    "${evidenceMaxCounts[overfull]}. Remove them with the card's X and capture again."
            )
            return
        }

        binding.progressClaim.visibility = View.VISIBLE
        binding.btnSubmitClaim.isEnabled = false
        binding.btnQuickUpdateQueue.isEnabled = false

        lifecycleScope.launch {
            val createResult = api.unifiedCreateClaim(body)
            binding.progressClaim.visibility = View.GONE

            createResult.onSuccess { result ->
                val claimId = result.claimId
                // Every file becomes its own upload job straight away. WorkManager keeps the jobs through app kills and
                // network loss and retries them, and each job deletes its file once uploaded, so the screen lets go of
                // the files here without deleting them.
                val allFiles = capturedFiles.values.flatten()
                // Sized before queueing: a job deletes its file as soon as the server has it.
                val totalBytes = allFiles.sumOf { it.file.length() }
                for (cf in allFiles) {
                    ClaimEvidenceUploadWorker.enqueue(this@ClaimCaptureActivity, claimId, cf.fieldKey, cf.file, cf.mimeType)
                }
                capturedFiles.clear()
                pendingFieldKey = ""
                saveEvidenceDraft()
                if (allFiles.isEmpty()) {
                    showClaimSubmitted(
                        claimId,
                        EvidenceUploads.Summary(uploaded = 0, waiting = 0, failures = emptyList()),
                        updatedExisting = result.updated,
                        requeued = result.requeued,
                        claimStatus = result.claimStatus
                    )
                } else {
                    showUploadProgress(
                        claimId,
                        allFiles.size,
                        totalBytes,
                        updatedExisting = result.updated,
                        requeued = result.requeued,
                        claimStatus = result.claimStatus
                    )
                }
            }.onFailure { err ->
                binding.btnSubmitClaim.isEnabled = true
                binding.btnQuickUpdateQueue.isEnabled = true
                showMessage(err.message ?: "Failed to submit claim.")
            }
        }
    }

    /**
     * Shows the claim's upload jobs as they run, by bytes sent out of [expectedBytes]. Closing it leaves them running;
     * the result dialog follows either way.
     */
    private fun showUploadProgress(
        claimId: Int,
        expected: Int,
        expectedBytes: Long,
        updatedExisting: Boolean = false,
        requeued: Boolean = false,
        claimStatus: String = ""
    ) {
        val container = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            setPadding(60, 40, 60, 40)
        }
        val tvStatus = android.widget.TextView(this).apply {
            text = "Uploading evidence files (0 / $expected)..."
            textSize = 14f
            setTextColor(android.graphics.Color.parseColor("#334155"))
            setPadding(0, 0, 0, 24)
        }
        val progressBar = android.widget.ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            isIndeterminate = false
            max = 100
            progress = 0
            progressTintList = ColorStateList.valueOf(android.graphics.Color.parseColor("#059669"))
        }
        val tvPercent = android.widget.TextView(this).apply {
            text = "0%"
            textSize = 12f
            setTextColor(android.graphics.Color.parseColor("#64748b"))
            gravity = android.view.Gravity.END
            setPadding(0, 12, 0, 0)
        }
        container.addView(tvStatus)
        container.addView(progressBar)
        container.addView(tvPercent)

        val uploads = WorkManager.getInstance(this).getWorkInfosByTagLiveData(EvidenceUploads.claimTag(claimId))
        var latest = EvidenceUploads.Summary(uploaded = 0, waiting = expected, failures = emptyList())
        lateinit var progressDialog: AlertDialog
        val observer = object : Observer<List<WorkInfo>> {
            override fun onChanged(value: List<WorkInfo>) {
                latest = EvidenceUploads.summarize(value.map { ClaimEvidenceUploadWorker.uploadOf(it) })
                tvStatus.text = EvidenceUploads.progressText(latest, expected, expectedBytes)
                val pct = EvidenceUploads.percent(latest, expected, expectedBytes)
                progressBar.progress = pct
                tvPercent.text = "$pct%"
                if (EvidenceUploads.isDone(latest, expected)) {
                    uploads.removeObserver(this)
                    try { progressDialog.dismiss() } catch (_: Exception) {}
                    showClaimSubmitted(claimId, latest, updatedExisting, requeued, claimStatus)
                }
            }
        }
        progressDialog = MaterialAlertDialogBuilder(this)
            .setTitle("Uploading Claim Evidence")
            .setView(container)
            .setCancelable(false)
            .setNeutralButton("Continue in background") { _, _ ->
                uploads.removeObserver(observer)
                showClaimSubmitted(claimId, latest, updatedExisting, requeued, claimStatus)
            }
            .create()
        progressDialog.show()
        uploads.observe(this, observer)
    }

    private fun showClaimSubmitted(
        claimId: Int,
        summary: EvidenceUploads.Summary,
        updatedExisting: Boolean = false,
        requeued: Boolean = false,
        claimStatus: String = ""
    ) {
        val title = when {
            summary.failures.isNotEmpty() -> "Claim Saved: Evidence Refused"
            updatedExisting -> "Claim Updated & Queued"
            else -> "Claim Submitted Successfully"
        }
        val message = if (updatedExisting) {
            EvidenceUploads.updateResultMessage(
                claimId,
                summary,
                selectedMarketplace.displayName,
                requeued = requeued,
                claimStatus = claimStatus
            )
        } else {
            EvidenceUploads.resultMessage(claimId, summary, selectedMarketplace.displayName)
        }
        MaterialAlertDialogBuilder(this)
            .setTitle(title)
            .setMessage(message)
            .setPositiveButton("File Next Return (Start Again)") { _, _ ->
                resetFormForNextClaim()
            }
            .setNegativeButton("Done") { _, _ ->
                finish()
            }
            .setCancelable(false)
            .show()
    }

    /**
     * Opens a fresh claim screen with no extras and closes this one. Clearing this screen in place was undone whenever
     * Android recreated it from its intent (killed while the camera app was open, or a theme, font or language change):
     * the first return and its bench scan came back and the next return's evidence was deleted. The fresh screen has no
     * bench scan, so the next return files on its own saved scan, and its cards show as on first load.
     */
    /**
     * Drops the loaded return with its template and evidence, empties the return fields and goes back to step 1, so
     * nothing can be claimed against that return. Returns how many evidence files were cleared.
     */
    private fun clearLoadedReturn(productHint: String): Int {
        lookupData = null
        selectedTemplate = null
        evidenceReturnKey = ""
        val dropped = clearCapturedEvidence()
        binding.cardExistingClaim.visibility = View.GONE
        binding.btnQuickUpdateQueue.visibility = View.GONE
        binding.btnProceedToUpload.text = "Proceed to Click Claim Images  →"
        binding.btnSubmitClaim.text = "Submit Claim & Upload Images"
        binding.cardClaimTatBanner.visibility = View.GONE
        binding.tvOrderNumber.text = "—"
        binding.tvCustomerName.text = "—"
        binding.tvOrderTotalAndQty.text = "₹ 0.00 · Qty: 1"
        binding.tvProductTitle.text = productHint
        binding.tvProductSku.text = ""
        binding.ivProductThumb.setImageResource(android.R.drawable.ic_menu_gallery)
        binding.ivProductThumb.setOnClickListener(null)
        binding.etSubOrderNumber.setText("")
        binding.etAwbNumber.setText("")
        binding.etPacketId.setText("NA")
        if (currentStep == 2) showStep(1)
        return dropped
    }

    private fun resetFormForNextClaim() {
        // Submit has already handed every file to its upload job; this only drops a stray capture and the draft's return.
        evidenceReturnKey = ""
        clearCapturedEvidence()
        startActivity(Intent(this, ClaimCaptureActivity::class.java))
        finish()
    }

    private fun showInfoDialog() {
        MaterialAlertDialogBuilder(this)
            .setTitle(ClaimMarketplaceConfig.guidelinesTitle(selectedMarketplace))
            .setMessage(ClaimMarketplaceConfig.guidelinesBody(selectedMarketplace))
            .setPositiveButton("OK", null)
            .show()
    }

    private fun showMessage(msg: String) {
        binding.tvClaimMessage.text = msg
        binding.tvClaimMessage.visibility = View.VISIBLE
        Snackbar.make(binding.root, msg, Snackbar.LENGTH_LONG).show()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        packetPick?.let {
            outState.putString(STATE_PACKET_PICK, it)
            outState.putString(STATE_PACKET_PICK_RETURN, packetPickReturn)
        }
    }

    override fun onDestroy() {
        super.onDestroy()
    }

    companion object {
        const val EXTRA_TRACKING_AWB = "extra_tracking_awb"
        const val EXTRA_ORDER_ID = "extra_order_id"
        const val EXTRA_SUB_ORDER_ID = "extra_sub_order_id"
        const val EXTRA_PACKET_ID = "extra_packet_id"
        const val EXTRA_MARKETPLACE = "extra_marketplace"
        const val EXTRA_MARKETPLACE_ID = "extra_marketplace_id"
        const val EXTRA_SCAN_ID = "extra_scan_id"
        /** The expected return (the scanner's shipmentId) File Claim saved the EXTRA_SCAN_ID scan on. */
        const val EXTRA_EXPECTED_RETURN_ID = "extra_expected_return_id"
        const val EXTRA_PRODUCT_TITLE = "extra_product_title"
        const val EXTRA_PRODUCT_SKU = "extra_product_sku"
        const val EXTRA_MASTER_SKU = "extra_master_sku"
        const val EXTRA_IMAGE_URL = "extra_image_url"
        const val EXTRA_ISSUE_CODE = "extra_issue_code"

        private const val TARGET_SEARCH = 0
        private const val TARGET_PACKET_ID = 1
        private const val TARGET_AWB = 2

        /** The one key [lookupOrder] orders return lookups under. */
        private const val LOOKUP = "return_lookup"

        /** Saved-state keys of [packetPick] and [packetPickReturn]. */
        private const val STATE_PACKET_PICK = "state_packet_pick"
        private const val STATE_PACKET_PICK_RETURN = "state_packet_pick_return"

        private const val MAX_IMAGE_BYTES = 25L * 1024L * 1024L
        private const val MAX_VIDEO_BYTES = 200L * 1024L * 1024L
    }
}