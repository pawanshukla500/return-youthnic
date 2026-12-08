package shop.youthnic.returnscan

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Rect
import android.media.MediaMetadataRetriever
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.ImageView
import android.widget.Spinner
import android.widget.TextView
import androidx.annotation.DrawableRes
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import shop.youthnic.returnscan.claim.ClaimMarketplaceConfig
import shop.youthnic.returnscan.claim.EvidenceUploads
import shop.youthnic.returnscan.ui.ChannelActivity
import shop.youthnic.returnscan.ui.ClaimCaptureActivity
import shop.youthnic.returnscan.ui.ClaimPhotoCaptureActivity
import shop.youthnic.returnscan.ui.ClaimStoreActivity
import shop.youthnic.returnscan.ui.ClaimVideoCaptureActivity
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Runs the Claim Image Store on a real Android runtime (the CI emulator, return-scan-apk.yml job "ui-test") the way an
 * operator does: home Claims card -> store with one card and bundled brand logo per marketplace -> each card's claim
 * screen (logo in the header and in Select Marketplace) -> search the return -> Proceed -> Click Images -> its guided
 * camera. Every logo is compared pixel for pixel with the marketplace's own vector drawable.
 * The app's API calls go to a local MockWebServer that answers GET /api/accounts and GET /api/claims/return-lookup with
 * synthetic SYN- data; the job builds with API_URL on a closed local port, so none reaches production. Firebase Analytics
 * may still record the emulator session. Screenshots go to [SHOT_DIR] for the workflow to upload.
 */
@RunWith(AndroidJUnit4::class)
class ClaimImageStoreFlowTest {

    @get:Rule
    val cameraPermission: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.CAMERA)

    private data class SynAccount(val id: Int, val name: String, @DrawableRes val logo: Int) {
        val spec: ClaimMarketplaceConfig.MarketplaceSpec get() = ClaimMarketplaceConfig.fromName(name)
        val slug: String get() = spec.displayName.lowercase().replace(' ', '-')
        val subOrder: String get() = "SYN-SUB-$id"
        val awb: String get() = "SYN-AWB-$id"
    }

    // In the store's order (ClaimMarketplaceConfig.ALL).
    private val sixMarketplaces = listOf(
        SynAccount(9101, "SYN-Meesho", R.drawable.ic_logo_meesho),
        SynAccount(9102, "SYN-Myntra VB", R.drawable.ic_logo_myntra),
        SynAccount(9103, "SYN-Myntra EJ", R.drawable.ic_logo_myntra),
        SynAccount(9104, "SYN-Amazon", R.drawable.ic_logo_amazon),
        SynAccount(9105, "SYN-Ajio", R.drawable.ic_logo_ajio),
        SynAccount(9106, "SYN-Flipkart", R.drawable.ic_logo_flipkart)
    )

    // An account the user can see whose marketplace has no claim flow.
    private val shopifyAccount = SynAccount(9301, "SYN-Shopify", R.drawable.ic_logo_shopify)

    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val app: ReturnScanApp get() = instrumentation.targetContext.applicationContext as ReturnScanApp
    private val server = MockWebServer()
    private val accountRequestAuth = CopyOnWriteArrayList<String>()

    // (marketplaceId query parameter, Authorization header) of each GET /api/claims/return-lookup
    private val lookupRequests = CopyOnWriteArrayList<Pair<String?, String?>>()

    @Volatile
    private var accountsBody = "{\"accounts\":[]}"

    private var savedServerUrl = ""
    private var savedAuthToken: String? = null

    @Before
    fun setUp() {
        // The test points the app at the mock server; tearDown gives a reused device back its own server and session.
        savedServerUrl = app.sessionManager.serverUrl
        savedAuthToken = app.sessionManager.authToken
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val url = request.requestUrl
                return when {
                    request.method == "GET" && url?.encodedPath == "/api/accounts" -> {
                        accountRequestAuth += request.getHeader("Authorization").orEmpty()
                        jsonResponse(accountsBody)
                    }
                    request.method == "GET" && url?.encodedPath == "/api/claims/return-lookup" -> {
                        val scopedTo = url?.queryParameter("marketplaceId")
                        lookupRequests += Pair(scopedTo, request.getHeader("Authorization"))
                        // Like the server: a lookup scoped to another account finds nothing.
                        val account = (sixMarketplaces + shopifyAccount).firstOrNull { it.subOrder == url?.queryParameter("query") || "SYN-ORD-${it.id}" == url?.queryParameter("query") }
                        val found = account != null && (scopedTo == null || scopedTo == account.id.toString())
                        jsonResponse(if (found) lookupJson(account!!) else "{\"found\":false}")
                    }
                    else -> MockResponse().setResponseCode(404).setBody("{\"error\":\"SYN-not-mocked\"}")
                }
            }
        }
        server.start()
        app.sessionManager.serverUrl = server.url("/").toString()
        app.sessionManager.authToken = TOKEN
        shell("mkdir -p $SHOT_DIR")
    }

    @After
    fun tearDown() {
        app.sessionManager.serverUrl = savedServerUrl
        app.sessionManager.authToken = savedAuthToken
        server.shutdown()
    }

    @Test
    fun homeCardOpensStoreWhereEachMarketplaceOpensItsClaimScreenAndCamera() {
        accountsBody = accountsJson(sixMarketplaces)
        val home = ActivityScenario.launch(ChannelActivity::class.java)
        val store = startAndWait<ClaimStoreActivity> {
            home.onActivity { it.findViewById<View>(R.id.cardClaims).performClick() }
        }
        val cards = onMain { store.findViewById<ViewGroup>(R.id.layoutClaimMarketplaces) }
        waitUntil("six marketplace cards") { cards.childCount == sixMarketplaces.size }
        screenshot("01-claim-image-store")

        sixMarketplaces.forEachIndexed { index, account ->
            val card = onMain { cards.getChildAt(index) }
            onMain {
                card.requestRectangleOnScreen(Rect(0, 0, card.width, card.height), true)
                assertEquals(account.name, card.findViewById<TextView>(R.id.tvStoreMarketplaceName).text.toString())
                val pill = card.findViewById<TextView>(R.id.tvStoreAccountPill)
                if (account.spec.accountBadge.isNotBlank()) {
                    assertEquals("${account.name} account pill", View.VISIBLE, pill.visibility)
                    assertEquals(account.spec.accountBadge, pill.text.toString())
                }
            }
            assertLogo(account.logo, onMain { card.findViewById<ImageView>(R.id.ivStoreBrandLogo) }, "${account.name} store card")

            val capture = startAndWait<ClaimCaptureActivity> { onMain { card.performClick() } }
            assertEquals(account.name, capture.intent.getStringExtra(ClaimCaptureActivity.EXTRA_MARKETPLACE))
            assertEquals(account.id, capture.intent.getIntExtra(ClaimCaptureActivity.EXTRA_MARKETPLACE_ID, 0))
            assertLogo(account.logo, onMain { capture.findViewById<ImageView>(R.id.ivClaimMarketplaceLogo) }, "${account.name} claim header")
            val spinner = onMain { capture.findViewById<Spinner>(R.id.spinnerMarketplace) }
            waitUntil("${account.name} Select Marketplace row") { spinner.selectedView != null }
            assertEquals(ClaimMarketplaceConfig.indexOf(account.spec), onMain { spinner.selectedItemPosition })
            assertLogo(
                account.logo,
                onMain { spinner.selectedView.findViewById<ImageView>(R.id.ivMarketplaceOptionLogo) },
                "${account.name} Select Marketplace"
            )

            // Step 1 as an operator does it: search the return, check the details it loads, then Proceed.
            // Amazon has no sub-orders: the operator searches by Order ID and the form shows the Order ID.
            val searchedFor = if (account.name == "SYN-Amazon") "SYN-ORD-${account.id}" else account.subOrder
            onMain {
                capture.findViewById<EditText>(R.id.etClaimSearch).setText(searchedFor)
                capture.findViewById<View>(R.id.btnClaimSearch).performClick()
            }
            val subOrderField = onMain { capture.findViewById<EditText>(R.id.etSubOrderNumber) }
            waitUntil("${account.name} return lookup") { subOrderField.text.toString() == searchedFor }
            assertEquals(account.awb, onMain { capture.findViewById<EditText>(R.id.etAwbNumber).text.toString() })
            screenshot("%02d-claim-details-%s".format(index * 3 + 2, account.slug))

            val guided = onMain { capture.findViewById<View>(R.id.btnStartGuidedCapture) }
            val isFlipkart = account.name == "SYN-Flipkart"
            if (isFlipkart) {
                waitUntil("Flipkart File a Claim auto-opens") { guided.isShown }
            } else {
                assertFalse("${account.name} Click Images must stay hidden until Proceed", onMain { guided.isShown })
                chooseParcelState(capture, account)
                onMain { capture.findViewById<View>(R.id.btnProceedToUpload).performClick() }
            }
            waitUntil("${account.name} Click Images step") { guided.isShown }
            assertLogo(account.logo, onMain { capture.findViewById<ImageView>(R.id.ivStep2MarketplaceLogo) }, "${account.name} Click Images")
            screenshot("%02d-click-images-%s".format(index * 3 + 3, account.slug))

            val camera = startAndWait<ClaimPhotoCaptureActivity> { onMain { guided.performClick() } }
            assertEquals(account.spec.displayName, camera.intent.getStringExtra(ClaimPhotoCaptureActivity.EXTRA_MARKETPLACE))
            assertEquals(searchedFor, camera.intent.getStringExtra(ClaimPhotoCaptureActivity.EXTRA_SUB_ORDER))
            assertLogo(account.logo, onMain { camera.findViewById<ImageView>(R.id.ivPhotoMarketplaceLogo) }, "${account.name} camera")
            val header = onMain { camera.findViewById<TextView>(R.id.tvPhotoMarketplace).text.toString() }
            assertTrue("Camera header '$header' must name ${account.spec.displayName}", header.startsWith(account.spec.displayName))
            screenshot("%02d-camera-%s".format(index * 3 + 4, account.slug))

            onMain { camera.findViewById<View>(R.id.btnPhotoClose).performClick() }
            waitUntil("${account.name} camera to close") { camera.isDestroyed }
            onMain { capture.finish() }
            waitUntil("${account.name} claim screen to close") { capture.isDestroyed }
        }

        assertTrue("The store must load its marketplaces from GET /api/accounts", accountRequestAuth.isNotEmpty())
        assertTrue("Every GET /api/accounts must carry the session token", accountRequestAuth.all { it == "Bearer $TOKEN" })
        for (account in sixMarketplaces) {
            assertTrue(
                "${account.name} lookup must be scoped to its account and carry the session token",
                Pair(account.id.toString(), "Bearer $TOKEN") in lookupRequests
            )
        }
        // Each scoped lookup finds its own return, so none may fall back to the unscoped search, which can find any account's.
        assertTrue("No marketplace lookup may fall back to an unscoped search", lookupRequests.none { it.first == null })
        onMain { store.finish() }
        home.close()
    }

    @Test
    fun storeShowsOnlyTheMarketplacesOfTheSignedInUsersAccounts() {
        accountsBody = accountsJson(
            listOf(
                SynAccount(9201, "SYN-Flipkart", R.drawable.ic_logo_flipkart),
                SynAccount(9202, "SYN-Shopify", R.drawable.ic_logo_shopify),
                SynAccount(9203, "SYN-Meesho", R.drawable.ic_logo_meesho)
            )
        )
        val scenario = ActivityScenario.launch(ClaimStoreActivity::class.java)
        lateinit var cards: ViewGroup
        scenario.onActivity { cards = it.findViewById<ViewGroup>(R.id.layoutClaimMarketplaces) }
        waitUntil("the scoped store cards") { cards.childCount > 0 }
        val names = onMain {
            (0 until cards.childCount).map {
                cards.getChildAt(it).findViewById<TextView>(R.id.tvStoreMarketplaceName).text.toString()
            }
        }
        // Store order, and Shopify has no claim marketplace.
        assertEquals(listOf("SYN-Meesho", "SYN-Flipkart"), names)
        screenshot("20-claim-image-store-scoped")
        scenario.close()
    }

    @Test
    fun claimScreenRefusesAReturnOnAMarketplaceWithNoClaimFlow() {
        val meesho = sixMarketplaces.first()
        val scenario = ActivityScenario.launch<ClaimCaptureActivity>(
            Intent(app, ClaimCaptureActivity::class.java)
                .putExtra(ClaimCaptureActivity.EXTRA_MARKETPLACE, meesho.name)
                .putExtra(ClaimCaptureActivity.EXTRA_MARKETPLACE_ID, meesho.id)
        )
        lateinit var message: TextView
        lateinit var subOrderField: EditText
        lateinit var awbField: EditText
        lateinit var search: EditText
        lateinit var searchButton: View
        scenario.onActivity {
            message = it.findViewById<TextView>(R.id.tvClaimMessage)
            subOrderField = it.findViewById<EditText>(R.id.etSubOrderNumber)
            awbField = it.findViewById<EditText>(R.id.etAwbNumber)
            search = it.findViewById<EditText>(R.id.etClaimSearch)
            searchButton = it.findViewById<View>(R.id.btnClaimSearch)
        }
        // The operator loads a Meesho return first, then searches a Shopify one.
        onMain {
            search.setText(meesho.subOrder)
            searchButton.performClick()
        }
        waitUntil("the Meesho return to load") { subOrderField.text.toString() == meesho.subOrder }
        onMain {
            search.setText(shopifyAccount.subOrder)
            searchButton.performClick()
        }
        waitUntil("the Shopify return to be refused") {
            message.visibility == View.VISIBLE && message.text.contains(shopifyAccount.name)
        }
        // The Meesho return is dropped too, or Submit would file it while the operator is on the Shopify parcel.
        assertEquals("A refused return must leave no return to claim", "", onMain { subOrderField.text.toString() })
        assertEquals("A refused return must leave no AWB to claim", "", onMain { awbField.text.toString() })
        assertTrue(
            "The Meesho-scoped lookup finds nothing, so the app retries unscoped",
            Pair(null, "Bearer $TOKEN") in lookupRequests
        )
        screenshot("21-claim-refuses-shopify-return")
        scenario.close()
    }

    /**
     * Each marketplace's evidence the way an operator captures it: one photo through the guided camera, and a recorded
     * video where the marketplace asks for one (Meesho, Myntra VB/EJ, Ajio; Amazon and Flipkart are photos only). The
     * video must land in its slot with the claim screen still open: Myntra's 4:3 setting once crashed the app here and
     * sent the operator back to the start page. Myntra's video must come out HD.
     */
    @Test
    fun everyMarketplaceCapturesItsPhotoAndVideoMarketplacesRecordTheirVideo() {
        val videoMarketplaces = setOf("SYN-Meesho", "SYN-Myntra VB", "SYN-Myntra EJ", "SYN-Ajio")
        // A reused device may hold an operator's unsent evidence: set it aside for the test and give it back after.
        val evidence = listOf(EvidenceUploads.DIR, EvidenceUploads.DRAFT_FILE).map { File(app.filesDir, it) }
        val kept = evidence.map { File(it.path + ".syn-kept") }
        evidence.zip(kept).forEach { (live, aside) -> if (live.exists()) live.renameTo(aside) }
        try {
            sixMarketplaces.forEachIndexed { index, account ->
                val scenario = ActivityScenario.launch<ClaimCaptureActivity>(
                    Intent(app, ClaimCaptureActivity::class.java)
                        .putExtra(ClaimCaptureActivity.EXTRA_MARKETPLACE, account.name)
                        .putExtra(ClaimCaptureActivity.EXTRA_MARKETPLACE_ID, account.id)
                )
                lateinit var capture: ClaimCaptureActivity
                scenario.onActivity { capture = it }
                val searchedFor = if (account.name == "SYN-Amazon") "SYN-ORD-${account.id}" else account.subOrder
                onMain {
                    capture.findViewById<EditText>(R.id.etClaimSearch).setText(searchedFor)
                    capture.findViewById<View>(R.id.btnClaimSearch).performClick()
                }
                val subOrderField = onMain { capture.findViewById<EditText>(R.id.etSubOrderNumber) }
                waitUntil("${account.name} return lookup") { subOrderField.text.toString() == searchedFor }
                val guided = onMain { capture.findViewById<View>(R.id.btnStartGuidedCapture) }
                if (account.name != "SYN-Flipkart") {
                    chooseParcelState(capture, account)
                    onMain { capture.findViewById<View>(R.id.btnProceedToUpload).performClick() }
                }
                waitUntil("${account.name} Click Images step") { guided.isShown }

                val camera = startAndWait<ClaimPhotoCaptureActivity> { onMain { guided.performClick() } }
                takeOnePhoto(camera, account.name)
                waitUntil("${account.name} photo in its slot") { evidenceCards(capture).any { capturedCount(it) >= 1 } }

                val videoField = ClaimMarketplaceConfig.defaultEvidenceFieldsFor(account.spec).firstOrNull { it.fieldType == "video" }
                assertEquals("${account.name} asks for a video", account.name in videoMarketplaces, videoField != null)
                if (videoField != null) {
                    val card = onMain { evidenceCards(capture).first { it.cardLabel().startsWith(videoField.fieldLabel) } }
                    val recorder = startAndWait<ClaimVideoCaptureActivity> {
                        onMain { card.findViewById<View>(R.id.btnCapturePrimary).performClick() }
                    }
                    val stop = onMain { recorder.findViewById<View>(R.id.btnStopVideo) }
                    waitUntil("${account.name} recording to start") { stop.isEnabled }
                    screenshot("%02d-recording-%s".format(30 + index * 2, account.slug))
                    SystemClock.sleep(RECORD_MS)
                    onMain { stop.performClick() }
                    waitUntil("${account.name} recorder to close") { recorder.isDestroyed }
                    waitUntil("${account.name} video in its slot") { capturedCount(card) == 1 }
                    assertFalse("${account.name} claim screen must stay open after the video", onMain { capture.isDestroyed })
                    val name = onMain { card.findViewById<TextView>(R.id.tvEvidenceFileName).text.toString() }
                    val video = File(File(app.filesDir, EvidenceUploads.DIR), name)
                    assertTrue("${account.name} video $name must be a saved MP4", video.isFile && video.length() > 0)
                    assertTrue("${account.name} video $name must be named for its slot", name.startsWith("claim-${videoField.fieldKey}-"))
                    if (ClaimMarketplaceConfig.isMyntraSection(account.spec)) {
                        // 4:3 where the camera has a 4:3 HD size; the emulator has only 1280x720, so HD is what is checked.
                        val (width, height) = videoSize(video)
                        assertTrue("${account.name} video must be HD (720p), was ${width}x$height", minOf(width, height) >= 720)
                    }
                }
                screenshot("%02d-evidence-%s".format(31 + index * 2, account.slug))
                scenario.close()
                // Each marketplace starts with no saved evidence, so no check can pass on the previous one's files.
                clearSavedEvidence()
            }
        } finally {
            clearSavedEvidence()
            kept.zip(evidence).forEach { (aside, live) -> if (aside.exists()) aside.renameTo(live) }
        }
    }

    /**
     * Meesho stays on step 1 until the operator picks what the parcel looked like (owner decision 2026-12-08): checks that
     * Proceed refuses on the Select… placeholder, then picks Intact. Other marketplaces send a hidden default.
     */
    private fun chooseParcelState(capture: ClaimCaptureActivity, account: SynAccount) {
        if (account.spec.key != ClaimMarketplaceConfig.Key.MEESHO) return
        val spinner = onMain { capture.findViewById<Spinner>(R.id.spinnerStateOfPacket) }
        assertEquals("${account.name} parcel state starts on the placeholder", "Select…", onMain { spinner.selectedItem as String })
        onMain { capture.findViewById<View>(R.id.btnProceedToUpload).performClick() }
        assertTrue(
            "${account.name} Proceed must ask for the State of the packet",
            onMain { capture.findViewById<TextView>(R.id.tvClaimMessage).text.contains("State of the packet") }
        )
        assertFalse("${account.name} must stay on step 1", onMain { capture.findViewById<View>(R.id.btnStartGuidedCapture).isShown })
        onMain { spinner.setSelection(ClaimMarketplaceConfig.PACKET_STATES.indexOfFirst { it.first == "Intact" }) }
        val description = onMain { capture.findViewById<EditText>(R.id.etClaimContent) }
        waitUntil("${account.name} parcel state Intact") { description.text.contains("State of the packet: Intact") }
    }

    private fun clearSavedEvidence() {
        File(app.filesDir, EvidenceUploads.DIR).deleteRecursively()
        File(app.filesDir, EvidenceUploads.DRAFT_FILE).delete()
    }

    /** Presses the shutter until the camera takes a photo, keeps it, and closes the guided camera. */
    private fun takeOnePhoto(camera: ClaimPhotoCaptureActivity, what: String) {
        val shutter = onMain { camera.findViewById<View>(R.id.btnCapturePhoto) }
        val done = onMain { camera.findViewById<TextView>(R.id.btnFinishCapture) }
        val review = onMain { camera.findViewById<View>(R.id.cardReviewOverlay) }
        // The shutter does nothing until the camera is bound, so keep pressing until a photo is under review or kept.
        waitUntil("$what photo") {
            val kept = Regex("""\((\d+)\)""").find(done.text)?.groupValues?.get(1)?.toInt() ?: 0
            (review.isShown || kept > 0).also { taken -> if (!taken && shutter.isEnabled) shutter.performClick() }
        }
        onMain {
            if (review.isShown) {
                listOf(R.id.btnReviewAcceptNext, R.id.btnReviewUseAnyway)
                    .map { camera.findViewById<View>(it) }.first { it.isShown }.performClick()
            }
            if (!camera.isFinishing) camera.findViewById<View>(R.id.btnPhotoClose).performClick()
        }
        waitUntil("$what camera to close") { camera.isDestroyed }
    }

    private fun evidenceCards(capture: ClaimCaptureActivity): List<View> {
        val cards = capture.findViewById<ViewGroup>(R.id.layoutDynamicEvidenceCards)
        return (0 until cards.childCount).map { cards.getChildAt(it) }
    }

    private fun View.cardLabel(): String = findViewById<TextView>(R.id.tvEvidenceLabel).text.toString()

    /** The N of an evidence card's "N / max" count. */
    private fun capturedCount(card: View): Int =
        card.findViewById<TextView>(R.id.tvEvidenceCount).text.toString().substringBefore('/').trim().toIntOrNull() ?: 0

    private fun videoSize(file: File): Pair<Int, Int> {
        val retriever = MediaMetadataRetriever()
        try {
            retriever.setDataSource(file.absolutePath)
            val width = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 0
            val height = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 0
            return Pair(width, height)
        } finally {
            retriever.release()
        }
    }

    private fun accountsJson(accounts: List<SynAccount>): String =
        JSONObject().put("accounts", JSONArray(accounts.map { JSONObject().put("id", it.id).put("name", it.name) })).toString()

    /** A return found in [account], with a saved bench scan (scanId), as GET /api/claims/return-lookup sends it. */
    private fun lookupJson(account: SynAccount): String = JSONObject()
        .put("found", true)
        .put("scanId", account.id + 80_000)
        .put("marketplace", account.name)
        .put("marketplaceId", account.id)
        .put("subOrderId", account.subOrder)
        .put("orderId", "SYN-ORD-${account.id}")
        .put("awb", account.awb)
        .put("trackingNumber", account.awb)
        .put("customerName", "SYN-Customer")
        .toString()

    private fun jsonResponse(body: String): MockResponse =
        MockResponse().setHeader("Content-Type", "application/json").setBody(body)

    /**
     * Waits until [view] is laid out on screen, then checks that what the view draws is pixel for pixel what a plain
     * fit-center ImageView of the same size draws for the [expected] vector logo: the right logo, whole, not tinted,
     * cropped or stretched.
     */
    private fun assertLogo(@DrawableRes expected: Int, view: ImageView, what: String) {
        waitUntil("$what logo on screen") { view.isShown && view.width > 0 && view.height > 0 }
        onMain {
            assertNotNull("$what has no logo", view.drawable)
            val shown = draw(view)
            assertTrue("$what logo draws nothing", hasInk(shown))
            val reference = ImageView(view.context).apply {
                scaleType = ImageView.ScaleType.FIT_CENTER
                setImageResource(expected)
                measure(
                    View.MeasureSpec.makeMeasureSpec(view.width, View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(view.height, View.MeasureSpec.EXACTLY)
                )
                layout(0, 0, view.width, view.height)
            }
            assertTrue("$what does not draw the expected logo, whole and untinted", shown.sameAs(draw(reference)))
        }
    }

    private fun draw(view: View): Bitmap =
        Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888).also { view.draw(Canvas(it)) }

    private fun hasInk(bitmap: Bitmap): Boolean {
        val pixels = IntArray(bitmap.width * bitmap.height)
        bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
        return pixels.any { Color.alpha(it) != 0 }
    }

    private inline fun <reified T : Activity> startAndWait(action: () -> Unit): T {
        val monitor = instrumentation.addMonitor(T::class.java.name, null, false)
        try {
            action()
            val activity = instrumentation.waitForMonitorWithTimeout(monitor, TIMEOUT_MS)
            assertNotNull("${T::class.java.simpleName} did not open", activity)
            return activity as T
        } finally {
            instrumentation.removeMonitor(monitor)
        }
    }

    private fun <T> onMain(block: () -> T): T {
        var result: Result<T>? = null
        instrumentation.runOnMainSync { result = runCatching(block) }
        return result!!.getOrThrow()
    }

    private fun waitUntil(what: String, condition: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + TIMEOUT_MS
        while (!onMain(condition)) {
            if (SystemClock.uptimeMillis() > deadline) {
                screenshot("zz-timeout-" + what.replace(Regex("[^A-Za-z0-9]+"), "-"))
                fail("Timed out after $TIMEOUT_MS ms waiting for $what")
            }
            SystemClock.sleep(100)
        }
    }

    /** screencap runs as the shell user, so the file outlives the app's uninstall at the end of the test run. */
    private fun screenshot(name: String) {
        instrumentation.waitForIdleSync()
        SystemClock.sleep(SETTLE_MS)
        shell("screencap -p $SHOT_DIR/$name.png")
    }

    private fun shell(command: String) {
        ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(command)).use { it.readBytes() }
    }

    private companion object {
        const val TOKEN = "SYN-instrumented-session-token"
        const val SHOT_DIR = "/data/local/tmp/claim-image-store"
        const val TIMEOUT_MS = 20_000L
        const val SETTLE_MS = 500L
        const val RECORD_MS = 2_000L
    }
}
