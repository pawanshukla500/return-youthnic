package shop.youthnic.returnscan.ui

import android.content.Intent
import android.content.res.ColorStateList
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import androidx.work.WorkManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import shop.youthnic.returnscan.R
import shop.youthnic.returnscan.ReturnScanApp
import shop.youthnic.returnscan.claim.ClaimEvidenceUploadWorker
import shop.youthnic.returnscan.claim.ClaimMarketplaceConfig
import shop.youthnic.returnscan.claim.EvidenceUploads
import shop.youthnic.returnscan.data.AuthExpiredException
import shop.youthnic.returnscan.data.MarketplaceAccount
import shop.youthnic.returnscan.databinding.ActivityClaimStoreBinding
import shop.youthnic.returnscan.databinding.ItemClaimStoreMarketplaceBinding
import shop.youthnic.returnscan.util.Ui

/**
 * Claim Image Store hub: lets warehouse operators pick their marketplace
 * (Meesho, Myntra VB, Myntra EJ, Amazon, Ajio, Flipkart) with fast-load SVG brand logos
 * and open the dedicated Claim Capture & Image Upload workflow for that marketplace.
 *
 * Strictly scoped to the signed-in user's assigned accounts from GET /api/accounts (Rule 1).
 */
class ClaimStoreActivity : AppCompatActivity() {

    private lateinit var binding: ActivityClaimStoreBinding
    private var loading = false
    private var scopedEntries: List<ClaimMarketplaceConfig.StoreEntry> = emptyList()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityClaimStoreBinding.inflate(layoutInflater)
        setContentView(binding.root)

        binding.btnStoreBack.setOnClickListener { finish() }
        binding.btnStoreRefresh.setOnClickListener { loadMarketplaces() }

        observeQueuedUploads()
        loadMarketplaces()
    }

    override fun onResume() {
        super.onResume()
        updateQuickLastScanCard()
    }

    private fun observeQueuedUploads() {
        WorkManager.getInstance(this)
            .getWorkInfosByTagLiveData(ClaimEvidenceUploadWorker.ALL_UPLOADS_TAG)
            .observe(this) { infos ->
                val summary = EvidenceUploads.summarize(infos.map { ClaimEvidenceUploadWorker.uploadOf(it) })
                val notice = EvidenceUploads.pendingNotice(summary)
                binding.tvStorePendingUploads.text = notice.orEmpty()
                binding.tvStorePendingUploads.visibility = if (notice == null) View.GONE else View.VISIBLE
            }
    }

    private fun loadMarketplaces() {
        if (loading) return
        loading = true
        binding.progressStore.visibility = View.VISIBLE
        val apiClient = (application as ReturnScanApp).apiClient

        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) { apiClient.getAccounts() }
            loading = false
            binding.progressStore.visibility = View.INVISIBLE

            if (result.isSuccess) {
                renderStoreEntries(result.getOrNull().orEmpty())
            } else {
                val ex = result.exceptionOrNull()
                if (ex is AuthExpiredException) {
                    goToLogin()
                    return@launch
                }
                if (binding.layoutClaimMarketplaces.childCount == 0) {
                    binding.tvStoreEmpty.visibility = View.VISIBLE
                    binding.tvStoreEmpty.text = ex?.message ?: getString(R.string.claim_store_empty)
                }
            }
        }
    }

    private fun renderStoreEntries(accounts: List<MarketplaceAccount>) {
        val entries = ClaimMarketplaceConfig.storeEntriesForAccounts(accounts)
        scopedEntries = entries
        binding.layoutClaimMarketplaces.removeAllViews()

        if (entries.isEmpty()) {
            binding.tvStoreEmpty.text = getString(R.string.claim_store_empty)
            binding.tvStoreEmpty.visibility = View.VISIBLE
            binding.cardQuickLastScan.visibility = View.GONE
            return
        }
        binding.tvStoreEmpty.visibility = View.GONE

        val brandFallback = ContextCompat.getColor(this, R.color.colorPrimary)
        val inflater = LayoutInflater.from(this)
        for (entry in entries) {
            val card = ItemClaimStoreMarketplaceBinding.inflate(inflater, binding.layoutClaimMarketplaces, false)
            val spec = entry.spec
            val accentColor = Ui.parseColor(entry.accentHex, brandFallback)
            val softBgColor = Ui.parseColor(spec.softBgHex, ContextCompat.getColor(this, R.color.brand_soft))

            Ui.tint(card.viewStoreMarker, accentColor)
            card.ivStoreBrandLogo.setImageResource(MarketplaceBrandUi.logoResFor(entry.accountName))
            card.ivStoreBrandLogo.contentDescription = "${entry.accountName} logo"
            card.tvStoreMarketplaceName.text = entry.accountName
            card.tvStoreMarketplaceSubtitle.text = spec.subtitle
            card.tvStoreModeBadge.text = spec.storeBadge
            card.tvStoreModeBadge.backgroundTintList = ColorStateList.valueOf(softBgColor)
            card.tvStoreModeBadge.setTextColor(accentColor)
            card.tvStoreSlotsMeta.text = "Photos + Video · ${spec.tatDays}d TAT"

            val tag = spec.accountBadge.ifBlank { MarketplaceBrandUi.accountTagFor(entry.accountName).orEmpty() }
            if (tag.isNotBlank()) {
                card.tvStoreAccountPill.text = tag
                card.tvStoreAccountPill.backgroundTintList = ColorStateList.valueOf(softBgColor)
                card.tvStoreAccountPill.setTextColor(accentColor)
                card.tvStoreAccountPill.visibility = View.VISIBLE
            } else {
                card.tvStoreAccountPill.visibility = View.GONE
            }

            card.root.setOnClickListener {
                openClaimCaptureFor(entry)
            }
            binding.layoutClaimMarketplaces.addView(card.root)
        }

        updateQuickLastScanCard()
    }

    private fun updateQuickLastScanCard() {
        val sm = (application as ReturnScanApp).sessionManager
        val lastAwb = sm.lastScannedAwb.trim()
        val lastMkt = sm.lastScannedMarketplace.trim()
        val matchedEntry = if (lastAwb.isNotBlank()) {
            scopedEntries.firstOrNull { ClaimMarketplaceConfig.matchesMarketplace(lastMkt, it.spec) }
        } else {
            null
        }
        if (matchedEntry == null) {
            binding.cardQuickLastScan.visibility = View.GONE
            return
        }
        binding.cardQuickLastScan.visibility = View.VISIBLE
        binding.ivQuickLastLogo.setImageResource(MarketplaceBrandUi.logoResFor(matchedEntry.accountName))
        binding.tvQuickLastTitle.text = "${matchedEntry.accountName} · $lastAwb"
        val skuLine = sm.lastScannedMasterSku.ifBlank { sm.lastScannedSku }
        binding.tvQuickLastSubtitle.text = if (skuLine.isNotBlank()) {
            "$skuLine · Tap to click claim images"
        } else {
            "Tap to open claim details & click images"
        }
        binding.cardQuickLastScan.setOnClickListener {
            openClaimCaptureFor(matchedEntry, includeLastScan = true)
        }
    }

    private fun openClaimCaptureFor(entry: ClaimMarketplaceConfig.StoreEntry, includeLastScan: Boolean = false) {
        val sm = (application as ReturnScanApp).sessionManager
        val attachLastScan = includeLastScan ||
            (sm.lastScannedAwb.isNotBlank() && ClaimMarketplaceConfig.matchesMarketplace(sm.lastScannedMarketplace, entry.spec))

        val intent = Intent(this, ClaimCaptureActivity::class.java).apply {
            putExtra(ClaimCaptureActivity.EXTRA_MARKETPLACE, entry.accountName)
            putExtra(ClaimCaptureActivity.EXTRA_MARKETPLACE_ID, entry.accountId)
            if (attachLastScan && sm.lastScannedAwb.isNotBlank()) {
                putExtra(ClaimCaptureActivity.EXTRA_TRACKING_AWB, sm.lastScannedAwb)
                putExtra(ClaimCaptureActivity.EXTRA_ORDER_ID, sm.lastScannedOrderId)
                putExtra(ClaimCaptureActivity.EXTRA_SUB_ORDER_ID, sm.lastScannedSubOrderId)
                putExtra(ClaimCaptureActivity.EXTRA_PACKET_ID, sm.lastScannedFlyerId)
                putExtra(ClaimCaptureActivity.EXTRA_PRODUCT_TITLE, sm.lastScannedProductTitle)
                putExtra(ClaimCaptureActivity.EXTRA_PRODUCT_SKU, sm.lastScannedSku)
                putExtra(ClaimCaptureActivity.EXTRA_MASTER_SKU, sm.lastScannedMasterSku)
                putExtra(ClaimCaptureActivity.EXTRA_IMAGE_URL, sm.lastScannedImageUrl)
                putExtra(ClaimCaptureActivity.EXTRA_ISSUE_CODE, sm.lastScannedIssueCode)
            }
        }
        startActivity(intent)
    }

    private fun goToLogin() {
        (application as ReturnScanApp).sessionManager.clearSession()
        startActivity(Intent(this, LoginActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
        })
        finish()
    }
}
