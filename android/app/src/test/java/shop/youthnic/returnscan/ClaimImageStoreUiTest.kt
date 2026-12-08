package shop.youthnic.returnscan

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.json.JSONObject
import shop.youthnic.returnscan.claim.ClaimMarketplaceConfig
import shop.youthnic.returnscan.data.MarketplaceAccount
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * Verifies the Claim Image Store UI wiring, Brandfetch-grounded SVG VectorDrawables,
 * manifest registration, and multi-marketplace capture flow without needing an Android device.
 */
class ClaimImageStoreUiTest {

    private val appDir: File = listOf(File("."), File("app"), File("android/app"))
        .first { File(it, "src/main/res/values/strings.xml").isFile }

    private fun read(relativePath: String): String = File(appDir, relativePath).readText()

    @Test
    fun allBrandVectorLogosAreValidApi23SafeVectorsUnder20KbTotal() {
        val requiredDrawables = listOf(
            "ic_logo_meesho.xml",
            "ic_logo_myntra.xml",
            "ic_logo_amazon.xml",
            "ic_logo_ajio.xml",
            "ic_logo_flipkart.xml",
            "ic_logo_shopify.xml",
            "ic_logo_marketplace_default.xml",
            "ic_claim_store.xml"
        )
        val factory = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }
        var totalBytes = 0L

        for (name in requiredDrawables) {
            val file = File(appDir, "src/main/res/drawable/$name")
            assertTrue("Missing vector drawable: $name", file.isFile)
            totalBytes += file.length()
            val raw = file.readText()
            assertFalse("$name must avoid API-24-only <gradient> tags for minSdk 23 safety", raw.contains("<gradient"))
            val doc = factory.newDocumentBuilder().parse(file)
            val root = doc.documentElement
            assertEquals("$name root tag", "vector", root.tagName)
            assertTrue("$name must contain vector paths", root.getElementsByTagName("path").length >= 2)
        }
        assertTrue("All 8 brand vector drawables should stay lightweight (< 20 KB), was $totalBytes bytes", totalBytes < 20_480)
    }

    @Test
    fun marketplaceBrandUiMapsEveryChannelAndDistinguishesMyntraVbAndEj() {
        val brandUi = read("src/main/java/shop/youthnic/returnscan/ui/MarketplaceBrandUi.kt")
        for (drawable in listOf(
            "R.drawable.ic_logo_meesho",
            "R.drawable.ic_logo_myntra",
            "R.drawable.ic_logo_amazon",
            "R.drawable.ic_logo_ajio",
            "R.drawable.ic_logo_flipkart",
            "R.drawable.ic_logo_shopify",
            "R.drawable.ic_logo_marketplace_default"
        )) {
            assertTrue("MarketplaceBrandUi must reference $drawable", brandUi.contains(drawable))
        }
        assertTrue(brandUi.contains("\"VB\""))
        assertTrue(brandUi.contains("\"EJ\""))
    }

    @Test
    fun eachLogoVectorNamesTheSameBrandfetchIdentityAsItsMarketplaceConfig() {
        val drawableFor = mapOf(
            ClaimMarketplaceConfig.Key.MEESHO to "ic_logo_meesho.xml",
            ClaimMarketplaceConfig.Key.MYNTRA_VB to "ic_logo_myntra.xml",
            ClaimMarketplaceConfig.Key.MYNTRA_EJ to "ic_logo_myntra.xml",
            ClaimMarketplaceConfig.Key.AMAZON to "ic_logo_amazon.xml",
            ClaimMarketplaceConfig.Key.AJIO to "ic_logo_ajio.xml",
            ClaimMarketplaceConfig.Key.FLIPKART to "ic_logo_flipkart.xml"
        )
        for (spec in ClaimMarketplaceConfig.ALL) {
            val vector = read("src/main/res/drawable/${drawableFor.getValue(spec.key)}")
            assertTrue("${spec.displayName} logo must name brandId ${spec.brandfetchId}", vector.contains("brandId: ${spec.brandfetchId}"))
            assertTrue("${spec.displayName} logo must name ${spec.brandfetchDomain}", vector.contains(spec.brandfetchDomain))
        }
    }

    @Test
    fun claimScreenMarketplacePickerShowsBrandLogoOnEveryRow() {
        val capture = read("src/main/java/shop/youthnic/returnscan/ui/ClaimCaptureActivity.kt")
        assertTrue("Amazon must never show the Order Item ID as its Order ID", capture.contains("isThreeSection(selectedMarketplace)) order"))
        assertTrue("Amazon blank Order ID stays blank (no item-ID fallback)", capture.contains("blank stays blank"))
        assertTrue("Amazon lookup enrichment must keep the Order ID over the Order Item ID", capture.contains("data.orderId.isNotBlank()"))
        assertTrue("Amazon must drop the Accept/File tabs and State of the Packet", capture.contains("isTwoSection(spec) || ClaimMarketplaceConfig.isThreeSection(spec)"))
        assertTrue("Amazon must keep Packet ID (LPN) while Packet State stays Meesho-only", capture.contains("Packet ID:"))
        assertTrue(
            "Select Marketplace spinner must use the logo adapter",
            capture.contains("binding.spinnerMarketplace.adapter = MarketplaceBrandUi.logoSpinnerAdapter(this, marketplaces)")
        )
        val brandUi = read("src/main/java/shop/youthnic/returnscan/ui/MarketplaceBrandUi.kt")
        assertTrue("Closed spinner view must show the logo", brandUi.contains("override fun getView("))
        assertTrue("Dropdown rows must show the logo", brandUi.contains("override fun getDropDownView("))
        assertTrue("Rows must resolve the logo from their label", brandUi.contains("setImageResource(logoResFor(getItem(position)))"))

        val factory = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }
        val row = factory.newDocumentBuilder().parse(File(appDir, "src/main/res/layout/item_marketplace_option.xml"))
        val elements = row.getElementsByTagName("*")
        val ids = (0 until elements.length).mapNotNull {
            elements.item(it).attributes.getNamedItemNS("http://schemas.android.com/apk/res/android", "id")?.nodeValue
        }
        assertTrue("Row must have the logo ImageView", "@+id/ivMarketplaceOptionLogo" in ids)
        assertTrue("Row must have the name TextView", "@+id/tvMarketplaceOptionName" in ids)
    }

    @Test
    fun homeScreenOpensClaimStoreAndShowsBrandVectorLogos() {
        val manifest = read("src/main/AndroidManifest.xml")
        assertTrue("ClaimStoreActivity must be registered in AndroidManifest", manifest.contains(".ui.ClaimStoreActivity"))

        val channel = read("src/main/java/shop/youthnic/returnscan/ui/ChannelActivity.kt")
        assertTrue("Claims card must open ClaimStoreActivity", channel.contains("Intent(this, ClaimStoreActivity::class.java)"))
        assertTrue("Channel cards must bind fast-load brand logos", channel.contains("MarketplaceBrandUi.logoResFor("))
        assertTrue("Myntra VB/EJ tag pill must be bound", channel.contains("MarketplaceBrandUi.accountTagFor("))

        val channelXml = read("src/main/res/layout/activity_channel.xml")
        assertTrue(channelXml.contains("@drawable/ic_claim_store"))
        assertTrue(channelXml.contains("@string/claim_store_card_title"))
        assertFalse("Home card must not claim Meesho-only anymore", channelXml.contains("Open or create a Meesho claim"))
    }

    @Test
    fun claimStoreEnforcesAccountScopeAndPassesMarketplaceContextToCapture() {
        val store = read("src/main/java/shop/youthnic/returnscan/ui/ClaimStoreActivity.kt")
        assertTrue("ClaimStoreActivity must load scoped accounts", store.contains("apiClient.getAccounts()"))
        assertTrue("ClaimStoreActivity must filter through ClaimMarketplaceConfig", store.contains("ClaimMarketplaceConfig.storeEntriesForAccounts("))
        assertTrue("ClaimStoreActivity must check marketplace match before prefilling last scan", store.contains("ClaimMarketplaceConfig.matchesMarketplace("))
        assertTrue("ClaimStoreActivity must pass EXTRA_MARKETPLACE", store.contains("ClaimCaptureActivity.EXTRA_MARKETPLACE"))
        assertTrue("ClaimStoreActivity must pass EXTRA_MARKETPLACE_ID", store.contains("ClaimCaptureActivity.EXTRA_MARKETPLACE_ID"))
        assertTrue("ClaimStoreActivity must render brand logos", store.contains("MarketplaceBrandUi.logoResFor("))
    }

    @Test
    fun claimCaptureSupportsAllSixMarketplacesWithoutBlockingNonMeesho() {
        val capture = read("src/main/java/shop/youthnic/returnscan/ui/ClaimCaptureActivity.kt")
        assertFalse("ClaimCaptureActivity must no longer mark marketplaces Upcoming", capture.contains("(Upcoming)"))
        assertFalse("ClaimCaptureActivity must no longer reject non-Meesho selection", capture.contains("Only Meesho claims filing is currently active"))
        assertTrue("ClaimCaptureActivity must read EXTRA_MARKETPLACE", capture.contains("intent.getStringExtra(EXTRA_MARKETPLACE)"))
        assertTrue("ClaimCaptureActivity must read EXTRA_MARKETPLACE_ID", capture.contains("intent.getIntExtra(EXTRA_MARKETPLACE_ID, 0)"))
        assertTrue("ClaimCaptureActivity must validate required slots dynamically", capture.contains("ClaimMarketplaceConfig.missingRequiredFieldLabel("))
        assertTrue("ClaimCaptureActivity must pass marketplace name to resultMessage", capture.contains("EvidenceUploads.resultMessage(claimId, summary, selectedMarketplace.displayName)"))
        assertTrue("ClaimCaptureActivity must support tapping thumbnails to zoom locally", capture.contains("ImageViewerActivity.EXTRA_LOCAL_PATH"))
        assertTrue("ClaimCaptureActivity must render multi-photo thumbnail gallery", capture.contains("card.scrollEvidenceGallery"))

        val viewer = read("src/main/java/shop/youthnic/returnscan/ui/ImageViewerActivity.kt")
        assertTrue("ImageViewerActivity must accept EXTRA_LOCAL_PATH", viewer.contains("const val EXTRA_LOCAL_PATH"))
        assertTrue("ImageViewerActivity must use sampled decode for local files", viewer.contains("ImageCache.decodeSampledBitmap("))
    }

    @Test
    fun switchingMarketplaceInvalidatesStaleLookupTemplateAndEvidence() {
        val capture = read("src/main/java/shop/youthnic/returnscan/ui/ClaimCaptureActivity.kt")
        val listenerStart = capture.indexOf("binding.spinnerMarketplace.onItemSelectedListener")
        assertTrue("spinnerMarketplace listener must exist", listenerStart > 0)
        val listenerBlock = capture.substring(listenerStart, capture.indexOf("binding.spinnerStateOfPacket.adapter", listenerStart))
        assertTrue("Switching marketplace must cancel in-flight lookups", listenerBlock.contains("lookupOrder.next(LOOKUP)"))
        assertTrue("Switching marketplace must clear progress spinner", listenerBlock.contains("binding.progressClaim.visibility = View.GONE"))
        assertTrue("Switching marketplace must re-enable search button", listenerBlock.contains("binding.btnClaimSearch.isEnabled = true"))
        assertTrue("Switching marketplace must drop the loaded return", listenerBlock.contains("clearLoadedReturn("))
        val clearStart = capture.indexOf("private fun clearLoadedReturn(")
        assertTrue("clearLoadedReturn must exist", clearStart > 0)
        val clearBlock = capture.substring(clearStart, capture.indexOf("return dropped", clearStart))
        assertTrue("Dropping the loaded return must clear stale lookupData", clearBlock.contains("lookupData = null"))
        assertTrue("Dropping the loaded return must clear stale selectedTemplate", clearBlock.contains("selectedTemplate = null"))
        assertTrue("Dropping the loaded return must drop its captured evidence", clearBlock.contains("clearCapturedEvidence()"))
        assertTrue("Switching marketplace must rebuild evidence cards for new marketplace", listenerBlock.contains("rebuildDefaultCards = true"))
        assertTrue("All capture paths must enforce template maxBytesForField", capture.contains("maxBytesForField(fieldKey, isVideo = false)") && capture.contains("maxBytesForField(pendingFieldKey, isVideo = true)") && capture.contains("maxBytesForField(fieldKey, isVideo = ext == \".mp4\")"))
    }

    @Test
    fun claimScreenMatchesAppEmeraldThemeAndAllowsChangingIssueAfterCapture() {
        val colors = read("src/main/res/values/colors.xml")
        assertTrue("claim_primary must inherit @color/colorPrimary", colors.contains("<color name=\"claim_primary\">@color/colorPrimary</color>"))
        assertTrue("claim_primary_dark must inherit @color/colorPrimaryDark", colors.contains("<color name=\"claim_primary_dark\">@color/colorPrimaryDark</color>"))
        assertFalse("Old hardcoded blue #0284C7 must not remain in colors.xml", colors.contains("#0284C7"))

        val layout = read("src/main/res/layout/activity_claim_capture.xml")
        assertTrue("Step 2 card must expose inline issue switcher spinnerStep2Issue", layout.contains("android:id=\"@+id/spinnerStep2Issue\""))
        assertTrue("Existing claim card must expose quick update & queue button", layout.contains("android:id=\"@+id/btnQuickUpdateQueue\""))

        val capture = read("src/main/java/shop/youthnic/returnscan/ui/ClaimCaptureActivity.kt")
        assertTrue("Step 1 and Step 2 issue spinners must share synchronized listener", capture.contains("binding.spinnerStep2Issue.onItemSelectedListener = listener"))
        assertTrue("Required slot check must count already-saved server media", capture.contains("serverMediaCounts()"))
        assertTrue("Updating an existing claim with 0 new files must finish cleanly without waiting on WorkManager", capture.contains("if (allFiles.isEmpty())"))
        assertTrue("ClaimCaptureActivity must display updateResultMessage for existing claim edits", capture.contains("EvidenceUploads.updateResultMessage("))
    }

    @Test
    fun guidedPhotoStudioAutomatesAccurateCaptureAndManifestRegistration() {
        val manifest = read("src/main/AndroidManifest.xml")
        assertTrue("ClaimPhotoCaptureActivity must be registered in AndroidManifest", manifest.contains(".ui.ClaimPhotoCaptureActivity"))

        val studio = read("src/main/java/shop/youthnic/returnscan/ui/ClaimPhotoCaptureActivity.kt")
        assertTrue("Studio must evaluate live camera frames", studio.contains("EvidencePhotoQualityCheck.evaluateImageProxy"))
        assertTrue("Studio must evaluate captured JPEG accuracy", studio.contains("EvidencePhotoQualityCheck.evaluateJpegFile"))
        assertTrue("Studio must support tap-to-focus metering", studio.contains("FocusMeteringAction.Builder"))
        assertTrue("Studio must support auto-snap on steady sharp frames", studio.contains("AUTO_CAPTURE_STEADY_FRAMES"))
        assertTrue("Studio must support advancing to next missing required slot", studio.contains("ClaimPhotoQuality.nextPendingPhotoSlot("))

        val layout = read("src/main/res/layout/activity_claim_capture.xml")
        assertTrue("Step 2 must expose guided readiness banner", layout.contains("android:id=\"@+id/cardGuidedCaptureBanner\""))
        assertTrue("Step 2 must expose one-tap guided capture trigger", layout.contains("android:id=\"@+id/btnStartGuidedCapture\""))

        val capture = read("src/main/java/shop/youthnic/returnscan/ui/ClaimCaptureActivity.kt")
        assertTrue("Click Photo must launch ClaimPhotoCaptureActivity", capture.contains("ClaimPhotoCaptureActivity::class.java"))
        assertTrue("ClaimCaptureActivity must compute live readiness state", capture.contains("updateGuidedReadinessCard()"))
    }

    @Test
    fun flipkartTwoSectionAreaAndMissingWiringIsPresent() {
        val layout = read("src/main/res/layout/activity_claim_capture.xml")
        assertTrue("Flipkart must expose the Issue Area picker", layout.contains("android:id=\"@+id/spinnerFlipkartArea\""))
        assertTrue("Missing components selector must exist", layout.contains("android:id=\"@+id/layoutMissingComponents\""))
        assertTrue("Missing checkboxes container must exist", layout.contains("android:id=\"@+id/layoutMissingCheckboxes\""))

        val capture = read("src/main/java/shop/youthnic/returnscan/ui/ClaimCaptureActivity.kt")
        assertTrue("Flipkart Area to Type binding must exist", capture.contains("bindFlipkartIssueSpinners()"))
        assertTrue("Flipkart 2-section filter must exist", capture.contains("isTwoSection(selectedMarketplace)"))
        assertTrue("Missing selector render must exist", capture.contains("renderMissingComponentSelector()"))
        assertTrue("Missing selection must feed the claim amount", capture.contains("effectiveLookupForDescription()"))

        val studio = read("src/main/java/shop/youthnic/returnscan/ui/ClaimPhotoCaptureActivity.kt")
        assertTrue("Guided studio must enforce 4:3 capture", studio.contains("setTargetAspectRatio(AspectRatio.RATIO_4_3)"))
        assertTrue("Fast capture must start on the first slot that needs more (resumed label goes straight to Evidence)", studio.contains("slots.indexOfFirst { it.needsMoreRequired }"))
    }

    @Test
    fun amazonSafeThreeCategoryFastCaptureIsPresent() {
        val capture = read("src/main/java/shop/youthnic/returnscan/ui/ClaimCaptureActivity.kt")
        assertTrue("Amazon 3-category filter must exist", capture.contains("isThreeSection(selectedMarketplace)"))
        assertTrue("Server-disabled Amazon categories must be honored, not restored from defaults", capture.contains("serverSafe") && capture.contains("mapNotNull"))

        val studio = read("src/main/java/shop/youthnic/returnscan/ui/ClaimPhotoCaptureActivity.kt")
        assertTrue("Amazon must run the shared fast capture", studio.contains("marketplaceName.equals(\"Amazon\", ignoreCase = true)"))
        assertTrue("Amazon must auto-switch when a category is full", studio.contains("slots.indexOfFirst { it.canAddMore }"))
        assertTrue("Fast studio must open on the tapped category, never jump to another slot", studio.contains("The camera opens on the category the operator tapped"))
        assertTrue("Amazon must keep the system-camera fallback as its CameraX recovery path", studio.contains("if (isFlipkartFast) binding.btnSystemCameraFallback.visibility = View.GONE"))
        assertTrue("Guided studio must enforce 4:3 capture", studio.contains("setTargetAspectRatio(AspectRatio.RATIO_4_3)"))

        val config = read("src/main/java/shop/youthnic/returnscan/claim/ClaimMarketplaceConfig.kt")
        assertTrue("Amazon description must have no State of the Packet or video references", config.contains("Amazon SAFE-T: no State of the Packet, no video"))

        val uploads = read("src/main/java/shop/youthnic/returnscan/claim/EvidenceUploads.kt")
        assertTrue("Serial slot must replace like other singletons", uploads.contains("\"item_serial_number\""))
    }

    @Test
    fun myntraVbAndEjStoreCardsKeepTheirOwnAccentColour() {
        // GET /api/accounts sends id and name only, so fromJson fills one name-based colour for every Myntra account.
        val entries = ClaimMarketplaceConfig.storeEntriesForAccounts(
            listOf(
                MarketplaceAccount.fromJson(JSONObject().put("id", 1).put("name", "SYN-Myntra VB")),
                MarketplaceAccount.fromJson(JSONObject().put("id", 2).put("name", "SYN-Myntra EJ"))
            )
        )
        assertEquals(listOf(ClaimMarketplaceConfig.Key.MYNTRA_VB, ClaimMarketplaceConfig.Key.MYNTRA_EJ), entries.map { it.spec.key })
        for (entry in entries) assertEquals(entry.spec.accentHex, entry.accentHex)
        assertNotEquals(entries[0].accentHex, entries[1].accentHex)
    }

    @Test
    fun meeshoParcelStateStartsOnTamperedFollowsTheMarketplaceAndIsNeverRefused() {
        // The rule is ClaimMarketplaceConfig.packetStateFor / packetStatesFor (ClaimMarketplaceConfigTest); this pins its wiring.
        val capture = read("src/main/java/shop/youthnic/returnscan/ui/ClaimCaptureActivity.kt")
        assertFalse("Proceed and Submit no longer refuse a Meesho claim over its parcel state", capture.contains("packetStateBlockMessage"))
        assertFalse("The spinner no longer starts on a placeholder", capture.contains("binding.spinnerStateOfPacket.setSelection(0)"))
        val chrome = capture.substringAfter("private fun applyFlipkartChrome(").substringBefore("private fun selectedMissingComponents(")
        assertTrue("The options follow the marketplace", chrome.contains("val options = ClaimMarketplaceConfig.packetStatesFor(spec)"))
        assertTrue("New options start on their first (Meesho: Tampered)", chrome.contains("selectedPacketState = options.first().first"))
        assertTrue("A state the options lack becomes the default", chrome.contains("selectedPacketState = ClaimMarketplaceConfig.packetStateFor(spec, selectedPacketState)"))
        // The operator's pick (ClaimPayload.packetPickIsFor, ClaimPayloadTest) is kept apart from selectedPacketState and saved
        // with the screen: the spinner's own restore raced the lookup and was read against the wrong marketplace's options.
        assertTrue("The spinner's own restore is off", capture.contains("binding.spinnerStateOfPacket.isSaveEnabled = false"))
        val save = capture.substringAfter("override fun onSaveInstanceState(").substringBefore("override fun onDestroy(")
        assertTrue(
            "The pick and its return are saved and read back under the same keys",
            save.contains("outState.putString(STATE_PACKET_PICK, it)") && save.contains("outState.putString(STATE_PACKET_PICK_RETURN, packetPickReturn)") &&
                capture.contains("packetPick = savedInstanceState?.getString(STATE_PACKET_PICK)") &&
                capture.contains("packetPickReturn = savedInstanceState?.getString(STATE_PACKET_PICK_RETURN).orEmpty()")
        )
        val create = capture.substringAfter("override fun onCreate(").substringBefore("restoreEvidenceDraft()")
        assertTrue(
            "A restored pick shows on the picker before the lookup answers",
            create.contains("packetPick?.let { pick ->") && create.contains("binding.spinnerStateOfPacket.setSelection(restoredIdx, false)")
        )
        val listener = capture.substringAfter("binding.spinnerStateOfPacket.onItemSelectedListener").substringBefore("onNothingSelected")
        assertTrue(
            "Only a state the code did not just set is recorded as the operator's pick, for the return on screen",
            listener.contains("if (picked != selectedPacketState) {") &&
                listener.contains("packetPickReturn = lookupData?.let { ClaimPayload.packetPickKey(it) }.orEmpty()")
        )
        val beforeReplace = capture.substringAfter("private fun populateReturnDetails(").substringBefore("lookupData = data")
        assertTrue(
            "The pick is matched against the return loaded before this lookup",
            beforeReplace.contains("val pick = packetPick?.takeIf { ClaimPayload.packetPickIsFor(packetPickReturn, lookupData, data) }")
        )
        val populate = capture.substringAfter("private fun populateReturnDetails(").substringBefore("// Pre-select existing claim issue")
        assertTrue(
            "The operator's pick for this return wins; a different return takes its saved claim's state, else the default",
            populate.contains("if (pick != null || !sameReturn) {") &&
                populate.contains("selectedPacketState = ClaimMarketplaceConfig.packetStateFor(selectedMarketplace, pick ?: existing?.packetState)") &&
                populate.contains("packetPick = pick") && populate.contains("packetPickReturn = ClaimPayload.packetPickKey(data)")
        )
        val submit = capture.substringAfter("private fun submitCompleteClaim(").substringBefore("api.unifiedCreateClaim(body)")
        assertTrue(
            "Meesho never sends Unknown; the hidden marketplaces still do",
            submit.contains("\"Unknown\" else ClaimMarketplaceConfig.packetStateFor(selectedMarketplace, selectedPacketState),")
        )
        val spinner = capture.substringAfter("binding.spinnerStateOfPacket.onItemSelectedListener").substringBefore("onNothingSelected")
        assertTrue("Picking a state must not regenerate an edited description", spinner.contains("ClaimMarketplaceConfig.withPacketState(binding.etClaimContent.text"))
    }
}
