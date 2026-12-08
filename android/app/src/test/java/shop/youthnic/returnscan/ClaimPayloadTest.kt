package shop.youthnic.returnscan

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import shop.youthnic.returnscan.data.BenchScan
import shop.youthnic.returnscan.data.ClaimFormInput
import shop.youthnic.returnscan.data.ClaimPayload
import shop.youthnic.returnscan.data.ClaimProductItem
import shop.youthnic.returnscan.data.ClaimReturnLookup
import java.io.File

/**
 * The body of POST /api/claims/unified-create (server/claim-automation-routes.ts). When the return lookup failed, the
 * app used to send an invented lookup with a remembered customer, price and SKU, and that reached the Meesho ticket.
 * Now a claim is sent only with a lookup that found the form's return. Test data is synthetic: every ID, name and SKU
 * starts with SYN-; issue codes, labels and packet states are the protocol values the app and server use.
 */
class ClaimPayloadTest {

    private val form = ClaimFormInput(
        subOrderId = "SYN-SUB-1",
        awb = "SYN-AWB-0001",
        packetId = "SYN-FLYER-1",
        packetState = "Intact",
        issueCode = "missing_items",
        issueLabel = "Item/s are missing in my return",
        title = "SYN claim title",
        content = "SYN claim content",
        templateId = 7
    )

    private val item = ClaimProductItem(
        itemId = 41,
        sku = "SYN-LISTING-1",
        masterSku = "SYN-MASTER-1",
        title = "SYN Cotton Kurta",
        quantity = 1,
        imageUrl = ""
    )

    private val lookup = ClaimReturnLookup(
        found = true,
        scanId = 900,
        expectedReturnId = 501,
        marketplace = "SYN-Meesho",
        subOrderId = "SYN-SUB-1",
        orderId = "SYN-ORDER-1",
        trackingNumber = "SYN-AWB-0001",
        awb = "SYN-AWB-0001",
        packetId = "SYN-FLYER-1",
        customerName = "SYN-Customer",
        totalPrice = 349.0,
        shippedDate = "2026-11-01",
        missingAmount = 120.0,
        items = listOf(item)
    )

    private val appDir: File = listOf(File("."), File("app"), File("android/app"))
        .first { File(it, "src/main/res/values/strings.xml").isFile }

    @Test
    fun aFailedLookupBlocksTheClaim() {
        // No body means no customer, price, SKU or packet ID can be sent, cached or otherwise.
        assertNull(ClaimPayload.build(null, form))
    }

    @Test
    fun aSearchThatFoundNothingBlocksTheClaim() {
        assertNull(ClaimPayload.build(lookup.copy(found = false), form))
    }

    @Test
    fun aLookupForAnotherSubOrderBlocksTheClaim() {
        // The operator changed the sub order after the lookup: that return's scan, customer, price and SKU are not this claim's.
        assertNull(ClaimPayload.build(lookup, form.copy(subOrderId = "SYN-SUB-2")))
        assertNull(ClaimPayload.confirmedLookup(lookup, "SYN-SUB-2", "SYN-AWB-0001"))
    }

    @Test
    fun aConfirmedLookupSuppliesTheReturnAndTheFormSuppliesWhatTheOperatorEntered() {
        val body = requireNotNull(ClaimPayload.build(lookup, form)) { "a confirmed lookup must build a body" }

        assertEquals(900, body.getInt("receiptScanId"))
        assertEquals(501, body.getInt("expectedReturnId"))
        assertEquals("SYN-Customer", body.getString("customerName"))
        assertEquals(349.0, body.getDouble("totalPrice"), 0.0)
        assertEquals("2026-11-01", body.getString("shippedDate"))
        assertEquals("SYN-MASTER-1", body.getString("sku"))
        assertEquals(120.0, body.getDouble("missingAmount"), 0.0)

        assertEquals("SYN-SUB-1", body.getString("subOrderId"))
        assertEquals("SYN-AWB-0001", body.getString("awb"))
        assertEquals("SYN-FLYER-1", body.getString("packetId"))
        assertEquals("Intact", body.getString("packetState"))
        assertEquals("missing_items", body.getString("marketplaceIssueCode"))
        assertEquals("Item/s are missing in my return", body.getString("claimReason"))
        assertEquals("SYN claim title", body.getString("claimTitle"))
        assertEquals("SYN claim content", body.getString("claimDescription"))
        assertEquals("SYN claim content", body.getString("claimContent"))
        assertEquals(7, body.getInt("claimTemplateId"))
    }

    @Test
    fun anAwbScannedOverTheLookedUpOneBlocksTheClaim() {
        // The lookup filled SYN-SUB-1 and SYN-AWB-0001; the operator then scanned another label into the AWB field. The
        // sub order still matches, but SYN-AWB-0002 was never checked against the return, so nothing is sent with it.
        assertNull(ClaimPayload.confirmedLookup(lookup, "SYN-SUB-1", "SYN-AWB-0002"))
        assertNull(ClaimPayload.build(lookup, form.copy(awb = "SYN-AWB-0002")))
        assertNull(ClaimPayload.build(lookup, form.copy(awb = "SYN-AWB-0002"), bench))
        assertNull(ClaimPayload.build(lookup, form.copy(awb = "")))
        // Either of the lookup's AWB fields is the return's AWB, ignoring case and spaces.
        val twoLegs = lookup.copy(awb = "SYN-AWB-RET", trackingNumber = "SYN-AWB-FWD")
        assertNotNull(ClaimPayload.confirmedLookup(twoLegs, "SYN-SUB-1", " syn-awb-ret "))
        assertNotNull(ClaimPayload.confirmedLookup(twoLegs, "SYN-SUB-1", "SYN-AWB-FWD"))
        // A lookup with no AWB has nothing to check the form's against.
        assertNotNull(ClaimPayload.confirmedLookup(lookup.copy(awb = "", trackingNumber = ""), "SYN-SUB-1", "SYN-AWB-0002"))
    }

    @Test
    fun theFormMatchesItsLookupIgnoringCaseAndSpaces() {
        assertNotNull(ClaimPayload.confirmedLookup(lookup, " syn-sub-1 ", "SYN-AWB-0001"))
    }

    @Test
    fun withoutASubOrderTheAwbIdentifiesTheReturn() {
        val noSubOrder = lookup.copy(subOrderId = "", orderId = "")
        assertNotNull(ClaimPayload.confirmedLookup(noSubOrder, "", "SYN-AWB-0001"))
        assertNull(ClaimPayload.confirmedLookup(noSubOrder, "", "SYN-AWB-0002"))
        assertNull(ClaimPayload.confirmedLookup(noSubOrder, "", ""))
    }

    @Test
    fun theSkuComesOnlyFromTheLookedUpItem() {
        assertEquals("SYN-MASTER-1", ClaimPayload.sku(lookup))
        assertEquals("SYN-LISTING-1", ClaimPayload.sku(lookup.copy(items = listOf(item.copy(masterSku = "")))))
        assertEquals("", ClaimPayload.sku(lookup.copy(items = emptyList())))
        assertEquals("", ClaimPayload.sku(null))
        assertEquals("", ClaimPayload.build(lookup.copy(items = emptyList()), form)!!.getString("sku"))
    }

    @Test
    fun noExpectedReturnOrTemplateIdIsSentWhenThereIsNone() {
        val body = ClaimPayload.build(lookup.copy(expectedReturnId = 0), form.copy(templateId = null))!!
        assertEquals(900, body.getInt("receiptScanId"))
        assertFalse(body.has("expectedReturnId"))
        assertFalse(body.has("claimTemplateId"))
    }

    // Owner decision (2026-11-20): a claim never exists without a saved bench scan. The Claims card opens the claim screen
    // with the last scanned return and no EXTRA_SCAN_ID; benchScanIdFor decides whether that return has a saved scan.

    @Test
    fun theSavedBenchScanWinsOverTheLookupsScan() {
        assertEquals(1234, ClaimPayload.benchScanIdFor(bench, lookup))
        assertEquals(1234, ClaimPayload.benchScanIdFor(bench, lookup.copy(scanId = null)))
    }

    @Test
    fun withoutASavedBenchScanTheLookupsScanIsUsed() {
        // The Claims card on a return that was saved: the lookup names its register row, and the claim files on it.
        assertEquals(900, ClaimPayload.benchScanIdFor(null, lookup))
        assertEquals(900, ClaimPayload.build(lookup, form)!!.getInt("receiptScanId"))
    }

    @Test
    fun withNeitherThereIsNoScanAndTheClaimIsBlocked() {
        // The Claims card on a return that was never saved: no scan, so no body (today's server would make a Draft scan).
        assertNull(ClaimPayload.benchScanIdFor(null, lookup.copy(scanId = null)))
        assertNull(ClaimPayload.build(lookup.copy(scanId = null), form))
        assertNull(ClaimPayload.build(lookup.copy(scanId = null, expectedReturnId = 0), form.copy(templateId = null)))
    }

    @Test
    fun aZeroOrNegativeScanIdIsNoScan() {
        assertNull(ClaimPayload.benchScanIdFor(null, lookup.copy(scanId = 0)))
        assertNull(ClaimPayload.benchScanIdFor(null, lookup.copy(scanId = -5)))
        assertNull(ClaimPayload.build(lookup.copy(scanId = 0), form))
        assertNull(ClaimPayload.benchScanIdFor(bench.copy(scanId = 0), lookup.copy(scanId = null)))
        assertNull(ClaimPayload.benchScanIdFor(bench.copy(scanId = -1), lookup.copy(scanId = null)))
    }

    @Test
    fun aBenchScanSavedForAnotherReturnIsNoScanForThisOne() {
        val other = lookup.copy(scanId = 77, subOrderId = "SYN-SUB-2", orderId = "SYN-ORDER-2", awb = "SYN-AWB-0002", trackingNumber = "SYN-AWB-0002")
        assertNull(ClaimPayload.benchScanIdFor(bench, other))
        assertEquals(77, ClaimPayload.benchScanIdFor(null, other))
    }

    // File Claim on the bench saves the scan first and opens the claim screen with that scan's id (EXTRA_SCAN_ID).
    private val bench = BenchScan(scanId = 1234, subOrderId = "SYN-SUB-1", awb = "SYN-AWB-0001")

    @Test
    fun fileClaimsBenchScanIsTheClaimsScanEvenWhenTheLookupNamesAnother() {
        // The lookup can name another scan of the same return (an older one); the claim goes on the scan just saved.
        val body = requireNotNull(ClaimPayload.build(lookup, form, bench))
        assertEquals(1234, body.getInt("receiptScanId"))
        assertEquals(501, body.getInt("expectedReturnId"))
        assertEquals("SYN-Customer", body.getString("customerName"))
    }

    @Test
    fun fileClaimsBenchScanIsSentWhenTheLookupHasNoScan() {
        // Before the server lookup sees the new register row it may answer with no scan: the bench id is still sent, so
        // the server never makes a Draft scan for a claim filed from the bench.
        val body = requireNotNull(ClaimPayload.build(lookup.copy(scanId = null), form, bench))
        assertEquals(1234, body.getInt("receiptScanId"))
    }

    @Test
    fun theBenchPathNeverBuildsABodyWithoutAScanId() {
        assertNull(ClaimPayload.build(lookup, form, bench.copy(scanId = 0)))
        assertNull(ClaimPayload.build(lookup.copy(scanId = null), form, bench.copy(scanId = -1)))
        // Still no body without a confirmed lookup: the bench scan id alone does not make up the return's details.
        assertNull(ClaimPayload.build(null, form, bench))
        assertNull(ClaimPayload.build(lookup.copy(found = false), form, bench))
    }

    @Test
    fun aBenchScanIsNeverPutOnAnotherReturnsClaim() {
        // The form now shows another return (searched on the claim screen): the bench scan is not that return's scan.
        val other = lookup.copy(scanId = 77, subOrderId = "SYN-SUB-2", orderId = "SYN-ORDER-2", awb = "SYN-AWB-0002", trackingNumber = "SYN-AWB-0002")
        val otherForm = form.copy(subOrderId = "SYN-SUB-2", awb = "SYN-AWB-0002")
        assertNull(ClaimPayload.build(other, otherForm, bench))
        // Opened another way (no bench scan), the same form files on the lookup's own scan, as before.
        assertEquals(77, ClaimPayload.build(other, otherForm)!!.getInt("receiptScanId"))
    }

    @Test
    fun theBenchScanMatchesItsReturnBySubOrderOrAwb() {
        assertTrue(bench.isFor(lookup))
        // By sub order alone (the bench AWB left out), ignoring case and spaces.
        assertTrue(bench.copy(awb = "").isFor(lookup.copy(subOrderId = " syn-sub-1 ")))
        // The scanner had the order ID (no order item ID): the lookup's sub order falls back to its order the same way.
        assertTrue(bench.copy(subOrderId = "SYN-ORDER-1", awb = "").isFor(lookup.copy(subOrderId = "")))
        // The AWB decides only when one side has no sub order, either AWB field.
        assertTrue(bench.copy(subOrderId = "").isFor(lookup.copy(subOrderId = "SYN-SUB-1-X")))
        assertTrue(bench.isFor(lookup.copy(subOrderId = "", orderId = "", awb = "")))
        assertFalse(bench.isFor(lookup.copy(subOrderId = "SYN-SUB-2", awb = "SYN-AWB-0002", trackingNumber = "SYN-AWB-0002")))
        // Blank values never match anything.
        assertFalse(BenchScan(1234, "", "").isFor(lookup.copy(subOrderId = "", orderId = "", awb = "", trackingNumber = "")))
    }

    // One parcel (AWB SYN-AWB-X) holds two returns: the scanner's "choose" list. The claim lookup gives both the parcel AWB.
    private val parcelFirst = lookup.copy(expectedReturnId = 501, subOrderId = "SYN-SUB-1", awb = "SYN-AWB-X", trackingNumber = "SYN-AWB-X")
    private val parcelSecond = lookup.copy(
        scanId = null, expectedReturnId = 502, subOrderId = "SYN-SUB-2", orderId = "SYN-ORDER-2", awb = "SYN-AWB-X", trackingNumber = "SYN-AWB-X"
    )

    @Test
    fun aBenchScanIsNeverPutOnTheOtherReturnInTheSameParcel() {
        // File Claim saved scan 1234 for SYN-SUB-1; the operator then searched SYN-SUB-2 on the claim screen.
        val fileClaim = BenchScan(1234, "SYN-SUB-1", "SYN-AWB-X", expectedReturnId = 501)
        assertTrue(fileClaim.isFor(parcelFirst))
        assertFalse(fileClaim.isFor(parcelSecond))
        assertNull(ClaimPayload.benchScanIdFor(fileClaim, parcelSecond))
        assertNull(ClaimPayload.build(parcelSecond, form.copy(subOrderId = "SYN-SUB-2", awb = "SYN-AWB-X"), fileClaim))
        assertEquals(1234, ClaimPayload.build(parcelFirst, form.copy(awb = "SYN-AWB-X"), fileClaim)!!.getInt("receiptScanId"))
        // Without the expected return id (an older intent), the sub orders still tell the two returns apart.
        val noId = fileClaim.copy(expectedReturnId = 0)
        assertTrue(noId.isFor(parcelFirst))
        assertFalse(noId.isFor(parcelSecond))
    }

    @Test
    fun theExpectedReturnIdDecidesWhenBothSidesHaveOne() {
        val fileClaim = BenchScan(1234, "SYN-SUB-1", "SYN-AWB-X", expectedReturnId = 501)
        // The server spells the sub order differently, but it is the same expected return.
        assertTrue(fileClaim.isFor(parcelFirst.copy(subOrderId = "SYN-SUB-1-X")))
        // Same sub order and AWB, another expected return: not this scan's return.
        assertFalse(fileClaim.isFor(parcelFirst.copy(expectedReturnId = 777)))
    }

    @Test
    fun theBlockMessageSaysWhyAndNamesAWayThatWorks() {
        // A return with a saved scan, or File Claim's own return, is not blocked.
        assertNull(ClaimPayload.benchScanBlockMessage(null, lookup))
        assertNull(ClaimPayload.benchScanBlockMessage(bench, lookup))
        // The Claims card on a return that was never saved.
        assertEquals(
            "This return has no saved bench scan. Save it on the scanner first (Save or File Claim), then file the claim.",
            ClaimPayload.benchScanBlockMessage(null, lookup.copy(scanId = null))
        )
        // File Claim's screen showing another return: a saved return gets no File Claim again (a rescan is a duplicate),
        // so the message sends the operator to the Claims card instead.
        val other = lookup.copy(scanId = 77, expectedReturnId = 502, subOrderId = "SYN-SUB-2", orderId = "SYN-ORDER-2")
        val message = requireNotNull(ClaimPayload.benchScanBlockMessage(bench, other))
        assertTrue(message.contains("File Claim saved the bench scan for SYN-SUB-1"))
        assertTrue(message.contains("Search SYN-SUB-1 again"))
        assertTrue(message.contains("open the Claims card and search it there"))
        assertFalse(message.contains("tap File Claim on the other return"))
    }

    @Test
    fun evidenceStaysOnlyWhenTheNewLookupIsTheSameReturn() {
        // Evidence is captured for the confirmed lookup. Looking that return up again keeps it; any other return drops it,
        // so one package's photos and video are never uploaded with another package's claim.
        assertTrue(ClaimPayload.sameReturn(lookup, lookup.copy(customerName = "SYN-Customer-2")))
        assertTrue(ClaimPayload.sameReturn(lookup, lookup.copy(subOrderId = " syn-sub-1 ")))
        assertFalse(ClaimPayload.sameReturn(lookup, lookup.copy(subOrderId = "SYN-SUB-2")))
        assertFalse(ClaimPayload.sameReturn(null, lookup))
    }

    @Test
    fun withoutASubOrderTheAwbDecidesWhetherEvidenceStays() {
        val noSubOrder = lookup.copy(subOrderId = "", orderId = "")
        assertTrue(ClaimPayload.sameReturn(noSubOrder, noSubOrder))
        assertFalse(ClaimPayload.sameReturn(noSubOrder, noSubOrder.copy(awb = "SYN-AWB-0002", trackingNumber = "SYN-AWB-0002")))
        val noKey = noSubOrder.copy(awb = "", trackingNumber = "")
        assertFalse(ClaimPayload.sameReturn(noKey, noKey))
    }

    @Test
    fun theOperatorsParcelStatePickStaysOnlyOnTheReturnItWasPickedFor() {
        val other = lookup.copy(subOrderId = "SYN-SUB-2", awb = "SYN-AWB-0002", trackingNumber = "SYN-AWB-0002")
        val key = ClaimPayload.packetPickKey(lookup)
        // Picked for this return: kept when it loads again, also on a recreated screen where nothing is loaded yet.
        assertTrue(ClaimPayload.packetPickIsFor(key, lookup, lookup))
        assertTrue(ClaimPayload.packetPickIsFor(key, null, lookup))
        assertTrue(ClaimPayload.packetPickIsFor(key, null, lookup.copy(subOrderId = " syn-sub-1 ")))
        // Never carried to another return, loaded over it or onto a recreated screen.
        assertFalse(ClaimPayload.packetPickIsFor(key, lookup, other))
        assertFalse(ClaimPayload.packetPickIsFor(key, null, other))
        // Picked before any return was loaded: it is for the first return that loads, never for one loaded later.
        assertTrue(ClaimPayload.packetPickIsFor("", null, lookup))
        assertFalse(ClaimPayload.packetPickIsFor("", other, lookup))
        // Two returns sharing one AWB with no sub order are told apart by their expected return id.
        val awbOnly = lookup.copy(subOrderId = "", orderId = "", expectedReturnId = 101)
        val sibling = awbOnly.copy(expectedReturnId = 102)
        assertTrue(ClaimPayload.packetPickIsFor(ClaimPayload.packetPickKey(awbOnly), null, awbOnly))
        assertFalse(ClaimPayload.packetPickIsFor(ClaimPayload.packetPickKey(awbOnly), null, sibling))
    }

    @Test
    fun theClaimScreenDropsEvidenceWhenALookupLoadsAnotherReturn() {
        // The screen cannot be inflated in a unit test, so read its source: before a lookup replaces lookupData, the
        // evidence captured for the old return is checked and, for another return, deleted.
        val source = File(appDir, "src/main/java/shop/youthnic/returnscan/ui/ClaimCaptureActivity.kt").readText()
        val beforeReplace = source.substringAfter("private fun populateReturnDetails(").substringBefore("lookupData = data")
        assertTrue("populateReturnDetails must compare the returns first", beforeReplace.contains("ClaimPayload.sameReturn(lookupData, data)"))
        assertTrue("populateReturnDetails must drop another return's evidence", beforeReplace.contains("clearCapturedEvidence()"))
    }

    @Test
    fun theClaimScreenNeverFillsAClaimFromARememberedScan() {
        // The screen cannot be inflated in a unit test, so read its source: no remembered last-scanned value is read
        // (they used to fill blanks in the form, the description and the submit), and no lookup is invented.
        val source = File(appDir, "src/main/java/shop/youthnic/returnscan/ui/ClaimCaptureActivity.kt").readText()
        val reads = Regex("""\blastScanned[A-Z]\w*""").findAll(source).map { it.value }.toList()
        assertEquals("ClaimCaptureActivity reads remembered values: $reads", emptyList<String>(), reads)
        assertFalse("ClaimCaptureActivity builds its own ClaimReturnLookup", source.contains("ClaimReturnLookup("))
    }

    @Test
    fun amazonConfirmationKeysOnTheOrderIdNeverTheOrderItemId() {
        val amazonLookup = lookup.copy(marketplace = "Amazon", orderId = "SYN-ORD-101", subOrderId = "SYN-ITEM-101")
        // The form now carries the Order ID: confirmation must accept it and reject the Order Item ID.
        assertNotNull(ClaimPayload.confirmedLookup(amazonLookup, "SYN-ORD-101", "SYN-AWB-0001"))
        assertNull(ClaimPayload.confirmedLookup(amazonLookup, "SYN-ITEM-101", "SYN-AWB-0001"))
        val bench = BenchScan(scanId = 300, subOrderId = "SYN-ORD-101", awb = "SYN-AWB-0001", expectedReturnId = 0)
        assertTrue(bench.isFor(amazonLookup))
        assertFalse(BenchScan(scanId = 300, subOrderId = "SYN-ITEM-101", awb = "SYN-AWB-0001", expectedReturnId = 0).isFor(amazonLookup))
        // A blank Order ID never resolves to the Order Item ID (only the AWB leg can still match).
        val noOrder = amazonLookup.copy(orderId = "")
        assertNull(ClaimPayload.confirmedLookup(noOrder, "SYN-ITEM-101", "SYN-AWB-0001"))
        assertNotNull(ClaimPayload.confirmedLookup(noOrder, "", "SYN-AWB-0001"))
    }
}
