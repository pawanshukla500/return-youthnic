package shop.youthnic.returnscan

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import shop.youthnic.returnscan.claim.ClaimMarketplaceConfig
import shop.youthnic.returnscan.claim.ClaimMarketplaceConfig.Key
import shop.youthnic.returnscan.data.ClaimFieldTemplate
import shop.youthnic.returnscan.data.ClaimProductItem
import shop.youthnic.returnscan.data.ClaimReturnLookup
import shop.youthnic.returnscan.data.ClaimStandardReason
import shop.youthnic.returnscan.data.MarketplaceAccount
import shop.youthnic.returnscan.data.MeeshoMissingItem

/**
 * Complete unit coverage for the 6-marketplace Claim Image Store configuration:
 * Meesho, Myntra VB, Myntra EJ, Amazon, Ajio, and Flipkart.
 * All test data is synthetic and prefixed with SYN-.
 */
class ClaimMarketplaceConfigTest {

    @Test
    fun allSixClaimMarketplacesExistInExpectedOrderWithBrandfetchMetadata() {
        assertEquals(
            listOf("Meesho", "Myntra VB", "Myntra EJ", "Amazon", "Ajio", "Flipkart"),
            ClaimMarketplaceConfig.ALL.map { it.displayName }
        )
        for (spec in ClaimMarketplaceConfig.ALL) {
            assertTrue("${spec.displayName} accent hex", spec.accentHex.matches(Regex("^#[0-9A-Fa-f]{6}$")))
            assertTrue("${spec.displayName} soft bg hex", spec.softBgHex.matches(Regex("^#[0-9A-Fa-f]{6}$")))
            assertTrue("${spec.displayName} brandfetch domain", spec.brandfetchDomain.contains("."))
            assertTrue("${spec.displayName} brandfetch id", spec.brandfetchId.isNotBlank())
            assertTrue("${spec.displayName} issues", spec.issues.size >= 4)
            assertTrue("${spec.displayName} tatDays", spec.tatDays in 7..15)
        }
        assertEquals(7, ClaimMarketplaceConfig.fromName("Meesho").tatDays)
        assertEquals(7, ClaimMarketplaceConfig.fromName("Myntra VB").tatDays)
        assertEquals(7, ClaimMarketplaceConfig.fromName("Myntra EJ").tatDays)
        assertEquals(15, ClaimMarketplaceConfig.fromName("Amazon").tatDays)
        assertEquals(7, ClaimMarketplaceConfig.fromName("Ajio").tatDays)
        assertEquals(14, ClaimMarketplaceConfig.fromName("Flipkart").tatDays)
        assertEquals("VB", ClaimMarketplaceConfig.fromName("Myntra VB").accountBadge)
        assertEquals("EJ", ClaimMarketplaceConfig.fromName("Myntra EJ").accountBadge)
    }

    @Test
    fun brandfetchIdentitiesMatchTheirVerifiedDomains() {
        // Checked one by one with Brandfetch brand_search on 2026-12-02: each id belongs to the domain beside it.
        // Amazon used amazon.com's id (idawOgYOsG) next to amazon.in; amazon.in's own id is idomDO5Jzv.
        val verified = mapOf(
            Key.MEESHO to ("meesho.com" to "idyeTDctmi"),
            Key.MYNTRA_VB to ("myntra.com" to "idDW82Qwj2"),
            Key.MYNTRA_EJ to ("myntra.com" to "idDW82Qwj2"),
            Key.AMAZON to ("amazon.in" to "idomDO5Jzv"),
            Key.AJIO to ("ajio.com" to "idr5xgDFc2"),
            Key.FLIPKART to ("flipkart.com" to "idWdImNSUt")
        )
        assertEquals(Key.values().toSet(), verified.keys)
        for (spec in ClaimMarketplaceConfig.ALL) {
            assertEquals("${spec.displayName} Brandfetch identity", verified[spec.key], spec.brandfetchDomain to spec.brandfetchId)
        }
    }

    @Test
    fun resolvesEveryMarketplaceNameCaseInsensitivelyAndRejectsNonClaimChannels() {
        assertEquals(Key.MEESHO, ClaimMarketplaceConfig.resolveOrNull(" meesho ")?.key)
        assertEquals(Key.MYNTRA_VB, ClaimMarketplaceConfig.resolveOrNull("Myntra VB")?.key)
        assertEquals(Key.MYNTRA_VB, ClaimMarketplaceConfig.resolveOrNull("MYNTRA")?.key)
        assertEquals(Key.MYNTRA_EJ, ClaimMarketplaceConfig.resolveOrNull("Myntra EJ")?.key)
        assertEquals(Key.MYNTRA_EJ, ClaimMarketplaceConfig.resolveOrNull("Myntra Ethnic Junction")?.key)
        assertEquals(Key.AMAZON, ClaimMarketplaceConfig.resolveOrNull("Amazon")?.key)
        assertEquals(Key.AJIO, ClaimMarketplaceConfig.resolveOrNull("AJIO")?.key)
        assertEquals(Key.FLIPKART, ClaimMarketplaceConfig.resolveOrNull("flipkart")?.key)

        assertNull(ClaimMarketplaceConfig.resolveOrNull("Shopify"))
        assertNull(ClaimMarketplaceConfig.resolveOrNull("SYN-Unknown-Channel"))
        assertNull(ClaimMarketplaceConfig.resolveOrNull(""))
        assertNull(ClaimMarketplaceConfig.resolveOrNull(null))

        // fromName defaults to Meesho for legacy intents with no marketplace extra
        assertEquals(Key.MEESHO, ClaimMarketplaceConfig.fromName(null).key)
        assertEquals(Key.MEESHO, ClaimMarketplaceConfig.fromName("").key)
        assertEquals(Key.MEESHO, ClaimMarketplaceConfig.fromName("Shopify").key)
    }

    @Test
    fun storeEntriesEnforceUserAccountScopeAndExcludeNonClaimChannels() {
        val allAccounts = listOf(
            MarketplaceAccount(id = 10, name = "Amazon", color = "#FF9900", activeRows = -1, status = "Active", marketplace = "Amazon"),
            MarketplaceAccount(id = 11, name = "Flipkart", color = "#2874F0", activeRows = -1, status = "Active", marketplace = "Flipkart"),
            MarketplaceAccount(id = 12, name = "Meesho", color = "#E01A59", activeRows = -1, status = "Active", marketplace = "Meesho"),
            MarketplaceAccount(id = 13, name = "Myntra VB", color = "#F13AB1", activeRows = -1, status = "Active", marketplace = "Myntra VB"),
            MarketplaceAccount(id = 14, name = "Myntra EJ", color = "#F13AB1", activeRows = -1, status = "Active", marketplace = "Myntra EJ"),
            MarketplaceAccount(id = 15, name = "Ajio", color = "#2C4152", activeRows = -1, status = "Active", marketplace = "Ajio"),
            MarketplaceAccount(id = 16, name = "Shopify", color = "#0E5847", activeRows = -1, status = "Active", marketplace = "Shopify")
        )
        val entries = ClaimMarketplaceConfig.storeEntriesForAccounts(allAccounts)
        assertEquals(
            listOf("Meesho", "Myntra VB", "Myntra EJ", "Amazon", "Ajio", "Flipkart"),
            entries.map { it.accountName }
        )
        assertEquals(listOf(12, 13, 14, 10, 15, 11), entries.map { it.accountId })

        // Restricted operator with only Amazon and Flipkart sees only those two
        val restricted = ClaimMarketplaceConfig.storeEntriesForAccounts(listOf(allAccounts[1], allAccounts[0]))
        assertEquals(listOf("Amazon", "Flipkart"), restricted.map { it.accountName })
        assertEquals(listOf(10, 11), restricted.map { it.accountId })

        // Empty or Shopify-only operator sees no claim store entries
        assertEquals(emptyList<ClaimMarketplaceConfig.StoreEntry>(), ClaimMarketplaceConfig.storeEntriesForAccounts(listOf(allAccounts[6])))
        assertEquals(emptyList<ClaimMarketplaceConfig.StoreEntry>(), ClaimMarketplaceConfig.storeEntriesForAccounts(emptyList()))
    }

    @Test
    fun matchesMarketplacePreventsCrossMarketplaceLastScanLeakage() {
        val meesho = ClaimMarketplaceConfig.fromName("Meesho")
        val myntraVb = ClaimMarketplaceConfig.fromName("Myntra VB")
        val myntraEj = ClaimMarketplaceConfig.fromName("Myntra EJ")
        val amazon = ClaimMarketplaceConfig.fromName("Amazon")

        assertTrue(ClaimMarketplaceConfig.matchesMarketplace("Meesho", meesho))
        assertTrue(ClaimMarketplaceConfig.matchesMarketplace("Myntra VB", myntraVb))
        assertTrue(ClaimMarketplaceConfig.matchesMarketplace("Myntra EJ", myntraEj))
        assertFalse("Myntra VB must never pre-fill Myntra EJ", ClaimMarketplaceConfig.matchesMarketplace("Myntra VB", myntraEj))
        assertFalse("Amazon must never pre-fill Meesho", ClaimMarketplaceConfig.matchesMarketplace("Amazon", meesho))
        assertFalse(ClaimMarketplaceConfig.matchesMarketplace("Shopify", amazon))
        assertFalse(ClaimMarketplaceConfig.matchesMarketplace("", amazon))
    }

    @Test
    fun detectedIssueCodesMapAccuratelyAcrossAllSixMarketplaces() {
        for (spec in ClaimMarketplaceConfig.ALL) {
            val missingIdx = ClaimMarketplaceConfig.mapDetectedIssueIndex(spec, "missing_component")
            assertEquals("${spec.displayName} missing_component", "missing_items", spec.issues[missingIdx].code)

            val wrongIdx = ClaimMarketplaceConfig.mapDetectedIssueIndex(spec, "wrong_product")
            val expectedWrong = if (ClaimMarketplaceConfig.isMyntraSection(spec)) "wrong_return_other_seller" else "wrong_return"
            assertEquals("${spec.displayName} wrong_product", expectedWrong, spec.issues[wrongIdx].code)

            val damagedIdx = ClaimMarketplaceConfig.mapDetectedIssueIndex(spec, "damaged_product")
            assertEquals("${spec.displayName} damaged_product", "damaged_return", spec.issues[damagedIdx].code)

            val rtoIdx = ClaimMarketplaceConfig.mapDetectedIssueIndex(spec, "sku_change")
            val expectedRto = when {
                ClaimMarketplaceConfig.isMyntraSection(spec) -> "wrong_return_other_seller"
                spec.key == Key.AMAZON -> "wrong_return"
                else -> "wrong_barcode_rto"
            }
            assertEquals("${spec.displayName} sku_change", expectedRto, spec.issues[rtoIdx].code)

            val usedIdx = ClaimMarketplaceConfig.mapDetectedIssueIndex(spec, "used_product")
            assertEquals("${spec.displayName} used_product", "used_product", spec.issues[usedIdx].code)

            assertEquals(0, ClaimMarketplaceConfig.mapDetectedIssueIndex(spec, "SYN-unknown-code"))
            assertEquals(0, ClaimMarketplaceConfig.mapDetectedIssueIndex(spec, null))
        }

        // Amazon has no wrong-barcode reason: a code saved by an older build resolves to Wrong Item.
        val amazon = ClaimMarketplaceConfig.fromName("Amazon")
        assertEquals(listOf("wrong_return", "missing_items", "damaged_return", "used_product"), amazon.issues.map { it.code })
        assertEquals("wrong_return", amazon.issues[ClaimMarketplaceConfig.mapDetectedIssueIndex(amazon, "wrong_barcode_rto")].code)

        // Myntra centralized 10: legacy barcode codes resolve to Wrong Other Seller on both VB and EJ.
        val vb = ClaimMarketplaceConfig.fromName("Myntra VB")
        val ej = ClaimMarketplaceConfig.fromName("Myntra EJ")
        assertEquals("wrong_return_other_seller", vb.issues[ClaimMarketplaceConfig.mapDetectedIssueIndex(vb, "non_barcode_rto")].code)
        assertEquals("wrong_return_other_seller", ej.issues[ClaimMarketplaceConfig.mapDetectedIssueIndex(ej, "non_barcode_rto")].code)
        assertEquals(10, vb.issues.size)
        assertEquals(10, ej.issues.size)
        assertEquals("Partial Return", ClaimMarketplaceConfig.MYNTRA_PORTAL_LABELS["missing_items"])
        assertEquals("Shortage in Return", ClaimMarketplaceConfig.MYNTRA_PORTAL_LABELS["shortage_in_return"])
    }

    @Test
    fun defaultEvidenceFieldsPreserveMeeshoAndProvideFiveSlotsForAllOthers() {
        val meeshoFields = ClaimMarketplaceConfig.defaultEvidenceFieldsFor(ClaimMarketplaceConfig.MEESHO)
        assertEquals(
            listOf("barcode_image", "product_images", "reverse_waybill", "unboxing_video", "attachments"),
            meeshoFields.map { it.fieldKey }
        )
        // Meesho's upload box takes 23 MB at most; the recorder stops just under this limit.
        assertEquals(23, meeshoFields.first { it.fieldKey == "unboxing_video" }.maxFileSizeMb)

        // Ajio keeps the standard 5 slots.
        val ajioFields = ClaimMarketplaceConfig.defaultEvidenceFieldsFor(ClaimMarketplaceConfig.fromName("Ajio"))
        assertEquals(
            "Ajio standard 5 slots",
            listOf("product_images", "barcode_image", "reverse_waybill", "unboxing_video", "attachments"),
            ajioFields.map { it.fieldKey }
        )
        assertTrue(ajioFields.first { it.fieldKey == "product_images" }.required)
        assertTrue(ajioFields.first { it.fieldKey == "reverse_waybill" }.required)
        assertTrue(ajioFields.first { it.fieldKey == "unboxing_video" }.required)
        assertFalse(ajioFields.first { it.fieldKey == "barcode_image" }.required)
        assertFalse(ajioFields.first { it.fieldKey == "attachments" }.required)

        // Myntra VB/EJ share one centralized SPF store: Shipping Label + Product & Outer Packing + damaged video.
        for (name in listOf("Myntra VB", "Myntra EJ")) {
            val fields = ClaimMarketplaceConfig.defaultEvidenceFieldsFor(ClaimMarketplaceConfig.fromName(name))
            assertEquals(
                "$name SPF 3 slots",
                listOf("shipping_label", "product_outer_packing", "damaged_product_outer_packaging_video"),
                fields.map { it.fieldKey }
            )
            assertTrue(fields.first { it.fieldKey == "shipping_label" }.required)
            assertTrue(fields.first { it.fieldKey == "product_outer_packing" }.required)
            assertTrue(fields.first { it.fieldKey == "damaged_product_outer_packaging_video" }.required)
            assertEquals(5, fields.first { it.fieldKey == "shipping_label" }.maxFileSizeMb)
            assertEquals(3, fields.first { it.fieldKey == "product_outer_packing" }.maxFileSizeMb)
            assertEquals(200, fields.first { it.fieldKey == "damaged_product_outer_packaging_video" }.maxFileSizeMb)
            assertEquals(1, fields.first { it.fieldKey == "shipping_label" }.maxCount)
            assertEquals(10, fields.first { it.fieldKey == "product_outer_packing" }.maxCount)
            assertTrue(ClaimMarketplaceConfig.isMyntraSection(ClaimMarketplaceConfig.fromName(name)))
        }

        val flipkartFields = ClaimMarketplaceConfig.defaultEvidenceFieldsFor(ClaimMarketplaceConfig.fromName("Flipkart"))
        assertEquals(listOf("product_images", "reverse_waybill"), flipkartFields.map { it.fieldKey })
        assertEquals(4, flipkartFields.first { it.fieldKey == "product_images" }.minCount)
        assertEquals(1, flipkartFields.first { it.fieldKey == "reverse_waybill" }.minCount)
        assertTrue(ClaimMarketplaceConfig.isTwoSection(ClaimMarketplaceConfig.fromName("Flipkart")))
        assertFalse(ClaimMarketplaceConfig.isTwoSection(ClaimMarketplaceConfig.MEESHO))
        assertFalse(ClaimMarketplaceConfig.isTwoSection(ClaimMarketplaceConfig.fromName("Amazon")))
        assertTrue(ClaimMarketplaceConfig.isThreeSection(ClaimMarketplaceConfig.fromName("Amazon")))
        assertFalse(ClaimMarketplaceConfig.isThreeSection(ClaimMarketplaceConfig.fromName("Flipkart")))

        val amazonFields = ClaimMarketplaceConfig.defaultEvidenceFieldsFor(ClaimMarketplaceConfig.fromName("Amazon"))
        assertEquals(
            listOf("return_contents", "return_package_with_shipping_label", "item_serial_number"),
            amazonFields.map { it.fieldKey }
        )
        assertEquals("Contents of the Return", amazonFields[0].fieldLabel)
        assertEquals("Returned Package with Shipping Label", amazonFields[1].fieldLabel)
        assertEquals("Serial Number of the Item", amazonFields[2].fieldLabel)
        assertTrue(amazonFields[0].required)
        assertTrue(amazonFields[1].required)
        assertFalse(amazonFields[2].required)
        assertEquals(2, amazonFields[0].maxCount)
        assertEquals(2, amazonFields[1].maxCount)
        assertEquals(1, amazonFields[2].maxCount)
        assertTrue(amazonFields.all { it.fieldType == "image" })
        assertTrue(amazonFields.none { it.fieldType == "video" })
    }

    @Test
    fun dynamicRequiredEvidenceValidationChecksActiveTemplateFields() {
        val fields = ClaimMarketplaceConfig.defaultEvidenceFieldsFor(ClaimMarketplaceConfig.fromName("Amazon"))

        assertEquals(
            "Contents of the Return",
            ClaimMarketplaceConfig.missingRequiredFieldLabel(fields, emptyMap())
        )
        assertEquals(
            "Returned Package with Shipping Label",
            ClaimMarketplaceConfig.missingRequiredFieldLabel(fields, mapOf("return_contents" to 2))
        )
        // The optional serial slot never blocks readiness.
        assertNull(
            ClaimMarketplaceConfig.missingRequiredFieldLabel(
                fields,
                mapOf("return_contents" to 1, "return_package_with_shipping_label" to 1)
            )
        )

        // Custom Admin template requiring 2 product photos and a custom tag photo
        val custom = listOf(
            ClaimFieldTemplate("product_images", "Product Photos", "image", true, 2, 10, 25),
            ClaimFieldTemplate("brand_tag", "Brand Tag Photo", "image", true, 1, 1, 25)
        )
        assertEquals("Product Photos", ClaimMarketplaceConfig.missingRequiredFieldLabel(custom, mapOf("product_images" to 1, "brand_tag" to 1)))
        assertEquals("Brand Tag Photo", ClaimMarketplaceConfig.missingRequiredFieldLabel(custom, mapOf("product_images" to 2)))
        assertNull(ClaimMarketplaceConfig.missingRequiredFieldLabel(custom, mapOf("product_images" to 2, "brand_tag" to 1)))

        // Saved server media on an existing claim satisfies required slots even with 0 newly captured files
        assertNull(
            ClaimMarketplaceConfig.missingRequiredFieldLabel(
                fields,
                emptyMap(),
                mapOf("return_contents" to 1, "return_package_with_shipping_label" to 1)
            )
        )
        assertEquals(
            "Returned Package with Shipping Label",
            ClaimMarketplaceConfig.missingRequiredFieldLabel(
                fields,
                emptyMap(),
                mapOf("return_contents" to 2)
            )
        )

        assertTrue(ClaimMarketplaceConfig.isPostSubmissionStatus("submitted"))
        assertTrue(ClaimMarketplaceConfig.isPostSubmissionStatus("approved"))
        assertFalse(ClaimMarketplaceConfig.isPostSubmissionStatus("ready_for_claim"))
        assertFalse(ClaimMarketplaceConfig.isPostSubmissionStatus("waiting_for_approval"))
        assertFalse(ClaimMarketplaceConfig.isPostSubmissionStatus("failed"))
    }

    @Test
    fun meeshoTitleAndDescriptionStayUnchangedWhileOtherMarketplacesUseTailoredText() {
        val meeshoLookup = ClaimReturnLookup(
            found = true,
            scanId = 100,
            marketplace = "Meesho",
            subOrderId = "SYN-SUB-1",
            awb = "SYN-AWB-1",
            trackingNumber = "SYN-AWB-1",
            missingAmount = 150.0,
            missingItems = listOf(MeeshoMissingItem("SYN Dupatta", 1, 150.0, 150.0)),
            items = listOf(ClaimProductItem(1, "SYN-SKU-1", "SYN-MASTER-1", "SYN Kurta", 1, ""))
        )
        val meeshoMissing = ClaimMarketplaceConfig.buildTitleAndDescription(
            spec = ClaimMarketplaceConfig.MEESHO,
            issueCode = "missing_items",
            issueLabel = "Item/s are missing in my return",
            subOrder = "SYN-SUB-1",
            awb = "SYN-AWB-1",
            packetId = "SYN-FLY-1",
            packetState = "Tampered",
            lookup = meeshoLookup
        )
        assertEquals("Item/s are missing in my return - Sub Order SYN-SUB-1", meeshoMissing.title)
        assertTrue(meeshoMissing.description.contains("Return Team Tullipprints"))
        assertTrue(meeshoMissing.description.contains("SYN Dupatta"))
        assertTrue(meeshoMissing.description.contains("Total claim amount: ₹150.00"))
        assertTrue(meeshoMissing.description.contains("State of the packet: Tampered"))

        // Server-supplied standardReason wins for Amazon verbatim (no packet-state references)
        val amazonLookup = ClaimReturnLookup(
            found = true,
            scanId = 200,
            marketplace = "Amazon",
            subOrderId = "SYN-AMZ-1",
            orderId = "SYN-AMZ-1",
            awb = "SYN-AMZ-AWB-1",
            trackingNumber = "SYN-AMZ-AWB-1",
            standardReasons = listOf(
                ClaimStandardReason(
                    code = "wrong_return",
                    label = "Wrong / Different Item Returned",
                    suggestedTitle = "Amazon SAFE-T: Wrong Item Returned - Order SYN-AMZ-1",
                    suggestedContent = "SYN server SAFE-T body for Order SYN-AMZ-1"
                )
            )
        )
        val amazonText = ClaimMarketplaceConfig.buildTitleAndDescription(
            spec = ClaimMarketplaceConfig.fromName("Amazon"),
            issueCode = "wrong_return",
            issueLabel = "Wrong / Different Item Returned",
            subOrder = "SYN-AMZ-1",
            awb = "SYN-AMZ-AWB-1",
            packetId = "NA",
            packetState = "Intact",
            lookup = amazonLookup
        )
        assertEquals("Amazon SAFE-T: Wrong Item Returned - Order SYN-AMZ-1", amazonText.title)
        assertTrue(amazonText.description.contains("SYN server SAFE-T body"))
        assertFalse("Amazon SAFE-T text carries no packet condition", amazonText.description.contains("State of the packet"))
        assertFalse("Amazon SAFE-T text carries no video reference", amazonText.description.contains("unpacking video"))

        // Offline local fallback for Flipkart without server lookup (SPF template, no packet refs)
        val flipkartFallback = ClaimMarketplaceConfig.buildTitleAndDescription(
            spec = ClaimMarketplaceConfig.fromName("Flipkart"),
            issueCode = "damaged_return",
            issueLabel = "I received a damaged product",
            subOrder = "SYN-FK-1",
            awb = "SYN-FK-AWB-1",
            packetId = "SYN-PKT-1",
            packetState = "Tampered",
            lookup = null
        )
        assertEquals("Flipkart: I received a damaged product - Order SYN-FK-1", flipkartFallback.title)
        assertTrue(flipkartFallback.description.contains("We have received a damaged product"))
        assertTrue(flipkartFallback.description.contains("Order ID: SYN-FK-1"))
        assertTrue(flipkartFallback.description.contains("Ethnic Junction Claim Team"))
        assertFalse(flipkartFallback.description.contains("State of the packet"))
        assertFalse(flipkartFallback.description.contains("Packet ID"))
    }

    @Test
    fun flipkartAreasGroupTheFiveSpfTypesExactlyOnce() {
        assertEquals(
            listOf("Main Product", "Quantity", "Courier & Label"),
            ClaimMarketplaceConfig.FLIPKART_AREAS.map { it.label }
        )
        assertEquals(
            listOf("Top", "Bottom", "Dupatta", "Blouse", "Saree", "Complete Product", "Other"),
            ClaimMarketplaceConfig.FLIPKART_MISSING_COMPONENTS
        )
        assertEquals("I received a wrong product", ClaimMarketplaceConfig.FLIPKART_ISSUES[0].label)
        assertEquals("Product was missing from the received return", ClaimMarketplaceConfig.FLIPKART_ISSUES[1].label)
        assertEquals("I received a damaged product", ClaimMarketplaceConfig.FLIPKART_ISSUES[2].label)
        val allTypeCodes = ClaimMarketplaceConfig.FLIPKART_AREAS.flatMap { it.typeCodes }
        assertEquals(5, allTypeCodes.size)
        assertEquals(allTypeCodes.toSet().size, allTypeCodes.size)
        assertEquals(
            ClaimMarketplaceConfig.FLIPKART_ISSUES.map { it.code }.toSet(),
            allTypeCodes.toSet()
        )
        assertEquals(0, ClaimMarketplaceConfig.flipkartAreaIndexForType("wrong_return"))
        assertEquals(1, ClaimMarketplaceConfig.flipkartAreaIndexForType("missing_items"))
        assertEquals(2, ClaimMarketplaceConfig.flipkartAreaIndexForType("wrong_barcode_rto"))
        assertEquals(-1, ClaimMarketplaceConfig.flipkartAreaIndexForType("unknown_code"))
        assertEquals(
            listOf("wrong_return", "damaged_return", "used_product"),
            ClaimMarketplaceConfig.flipkartTypesForArea(0).map { it.code }
        )
        assertEquals(
            listOf("missing_items"),
            ClaimMarketplaceConfig.flipkartTypesForArea(1).map { it.code }
        )
        assertEquals(0, ClaimMarketplaceConfig.flipkartTypeIndexForType("wrong_return"))
        assertEquals(1, ClaimMarketplaceConfig.flipkartTypeIndexForType("damaged_return"))
        assertEquals(0, ClaimMarketplaceConfig.flipkartTypeIndexForType("missing_items"))
        assertEquals(-1, ClaimMarketplaceConfig.flipkartTypeIndexForType("unknown_code"))
        assertTrue(ClaimMarketplaceConfig.flipkartTypesForArea(99).isEmpty())
    }

    @Test
    fun flipkartDamagedTemplateHasNoPacketRefs() {
        val spec = ClaimMarketplaceConfig.fromName("Flipkart")
        val text = ClaimMarketplaceConfig.buildTitleAndDescription(
            spec = spec,
            issueCode = "damaged_return",
            issueLabel = "I received a damaged product",
            subOrder = "SYN-FK-2",
            awb = "SYN-FK-AWB-2",
            packetId = "SYN-PKT-2",
            packetState = "Tampered",
            lookup = null,
            damageDetails = "Torn sleeve"
        )
        assertTrue(text.description.contains("Order ID: SYN-FK-2"))
        assertTrue(text.description.contains("Damage details: Torn sleeve"))
        assertFalse(text.description.contains("AWB"))
        assertFalse(text.description.contains("Packet"))
        assertFalse(text.description.contains("video"))
        assertTrue(text.description.contains("9662362543"))
        assertTrue(text.description.contains("Ethnic Junction Claim Team"))
    }

    @Test
    fun flipkartMissingDescriptionListsCheckedComponents() {
        val spec = ClaimMarketplaceConfig.fromName("Flipkart")
        val lookup = ClaimReturnLookup(
            missingItems = listOf(
                MeeshoMissingItem("Dupatta", 1, 199.0, 199.0),
                MeeshoMissingItem("Bottom", 1, 299.0, 299.0)
            ),
            missingAmount = 498.0,
            standardReasons = listOf(
                ClaimStandardReason("missing_items", "Product was missing from the received return", "SYN title", "SYN server body without selection")
            )
        )
        val text = ClaimMarketplaceConfig.buildTitleAndDescription(
            spec = spec,
            issueCode = "missing_items",
            issueLabel = "Product was missing from the received return",
            subOrder = "SYN-FK-3",
            awb = "SYN-FK-AWB-3",
            packetId = "NA",
            packetState = "Tampered",
            lookup = lookup,
            missingComponents = listOf("Top", "Dupatta")
        )
        assertTrue(text.description.contains("Top"))
        assertTrue(text.description.contains("Dupatta"))
        assertFalse(text.description.contains("Bottom"))
        assertTrue(text.description.contains("Order ID: SYN-FK-3"))
        assertTrue(text.description.contains("9662362543"))
        assertFalse(text.description.contains("Packet"))
        assertFalse(text.description.contains("video"))
    }

    @Test
    fun flipkartWrongTemplateIncludesObdOnlyWhenConfirmed() {
        val spec = ClaimMarketplaceConfig.fromName("Flipkart")
        val withoutObd = ClaimMarketplaceConfig.buildTitleAndDescription(
            spec = spec,
            issueCode = "wrong_return",
            issueLabel = "I received a wrong product",
            subOrder = "SYN-FK-4",
            awb = "SYN-FK-AWB-4",
            packetId = "NA",
            packetState = "Tampered",
            lookup = null,
            obdReported = false
        )
        assertTrue(withoutObd.description.contains("incorrect product"))
        assertFalse(withoutObd.description.contains("Open Box Delivery"))
        val withObd = ClaimMarketplaceConfig.buildTitleAndDescription(
            spec = spec,
            issueCode = "wrong_return",
            issueLabel = "I received a wrong product",
            subOrder = "SYN-FK-4",
            awb = "SYN-FK-AWB-4",
            packetId = "NA",
            packetState = "Tampered",
            lookup = null,
            obdReported = true
        )
        assertTrue(withObd.description.contains("Open Box Delivery (OBD)"))
    }

    @Test
    fun flipkartTwoSectionValidationNeedsFourEvidenceImages() {
        val fields = ClaimMarketplaceConfig.defaultEvidenceFieldsFor(ClaimMarketplaceConfig.fromName("Flipkart"))
        assertEquals("Evidence Images", ClaimMarketplaceConfig.missingRequiredFieldLabel(fields, emptyMap()))
        assertEquals(
            "Evidence Images",
            ClaimMarketplaceConfig.missingRequiredFieldLabel(fields, mapOf("product_images" to 3, "reverse_waybill" to 1))
        )
        assertNull(
            ClaimMarketplaceConfig.missingRequiredFieldLabel(
                fields,
                mapOf("product_images" to 4, "reverse_waybill" to 1)
            )
        )
        assertNull(
            ClaimMarketplaceConfig.missingRequiredFieldLabel(
                fields,
                mapOf("product_images" to 6, "reverse_waybill" to 1)
            )
        )
    }

    @Test
    fun tatBannerAndGuidelinesNameEachMarketplaceAccurately() {
        for (spec in ClaimMarketplaceConfig.ALL) {
            val onTime = ClaimMarketplaceConfig.tatBannerTitle(spec, spec.tatDays, overdue = false)
            val overdue = ClaimMarketplaceConfig.tatBannerTitle(spec, spec.tatDays, overdue = true)
            assertTrue(onTime.contains(spec.displayName))
            assertTrue(onTime.contains("${spec.tatDays} Days Inclusive"))
            assertTrue(overdue.contains(spec.displayName))
            assertTrue(overdue.contains("Overdue"))

            assertEquals("${spec.displayName} Claim Guidelines", ClaimMarketplaceConfig.guidelinesTitle(spec))
            assertNotNull(ClaimMarketplaceConfig.guidelinesBody(spec).takeIf { it.contains(spec.displayName) })
        }
    }

    @Test
    fun meeshoStartsOnTamperedOffersOnlyIntactAndTamperedAndNeverSendsUnknown() {
        // Owner decision 2026-12-08, "Tampered everywhere": no placeholder, Tampered first so the picker starts on it.
        val meesho = ClaimMarketplaceConfig.fromName("Meesho")
        assertEquals(listOf("Tampered", "Intact"), ClaimMarketplaceConfig.packetStatesFor(meesho).map { it.first })
        assertEquals(listOf("Tampered", "Intact"), ClaimMarketplaceConfig.packetStatesFor(meesho).map { it.second })

        // Nothing saved, a blank, Unknown (claims saved before this change) or junk: Tampered, never Unknown.
        for (state in listOf(null, "", "  ", "Unknown", "unknown", "SYN-not-a-state")) {
            assertEquals("'$state'", "Tampered", ClaimMarketplaceConfig.packetStateFor(meesho, state))
        }
        // A saved claim's state, or the operator's pick, wins in any case.
        assertEquals("Intact", ClaimMarketplaceConfig.packetStateFor(meesho, "Intact"))
        assertEquals("Intact", ClaimMarketplaceConfig.packetStateFor(meesho, " intact "))
        assertEquals("Tampered", ClaimMarketplaceConfig.packetStateFor(meesho, "TAMPERED"))

        // The others keep Select… sent as Unknown: only Ajio shows the picker; the rest send a hidden Unknown.
        for (spec in ClaimMarketplaceConfig.ALL.filter { it.key != Key.MEESHO }) {
            val options = ClaimMarketplaceConfig.packetStatesFor(spec)
            assertEquals(spec.displayName, listOf("Unknown", "Intact", "Tampered"), options.map { it.first })
            assertEquals(spec.displayName, "Select…", options.first().second)
            assertEquals(spec.displayName, "Unknown", ClaimMarketplaceConfig.packetStateFor(spec, null))
            assertEquals(spec.displayName, "Unknown", ClaimMarketplaceConfig.packetStateFor(spec, "SYN-not-a-state"))
            assertEquals(spec.displayName, "Intact", ClaimMarketplaceConfig.packetStateFor(spec, "Intact"))
        }

        // The default lands in the Meesho description, and switching to Intact changes only that line.
        val description = ClaimMarketplaceConfig.buildTitleAndDescription(
            spec = meesho,
            issueCode = "wrong_return",
            issueLabel = "I have received wrong return",
            subOrder = "SYN-SUB-7",
            awb = "SYN-AWB-7",
            packetId = "SYN-FLY-7",
            packetState = ClaimMarketplaceConfig.packetStateFor(meesho, null),
            lookup = null
        ).description
        assertTrue(description.contains("State of the packet: Tampered"))
        val intact = ClaimMarketplaceConfig.withPacketState(description, "Intact")
        assertEquals(description.replace("State of the packet: Tampered", "State of the packet: Intact"), intact)
        assertTrue(ClaimMarketplaceConfig.guidelinesBody(meesho).contains("starts on Tampered"))
    }

    @Test
    fun pickingTheParcelStateChangesOnlyTheStateLineOfAnEditedDescription() {
        val edited = "SYN-edited opening by the operator\nState of the packet: Tampered\nPacket ID: SYN-PKT-1\nSYN-own closing"
        assertEquals(
            "SYN-edited opening by the operator\nState of the packet: Intact\nPacket ID: SYN-PKT-1\nSYN-own closing",
            ClaimMarketplaceConfig.withPacketState(edited, "Intact")
        )
        // No state line (empty field, or the operator deleted it): the caller rebuilds from the template instead.
        assertNull(ClaimMarketplaceConfig.withPacketState("", "Intact"))
        assertNull(ClaimMarketplaceConfig.withPacketState("SYN-text without the line", "Tampered"))
    }
}
