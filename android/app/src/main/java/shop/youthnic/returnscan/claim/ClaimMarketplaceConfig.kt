package shop.youthnic.returnscan.claim

import shop.youthnic.returnscan.data.ClaimFieldTemplate
import shop.youthnic.returnscan.data.ClaimPayload
import shop.youthnic.returnscan.data.ClaimReturnLookup
import shop.youthnic.returnscan.data.MarketplaceAccount
import java.util.Locale

/**
 * Single source of truth for the six marketplaces in the Mobile Claim Image Store:
 * Meesho, Myntra VB, Myntra EJ, Amazon, Ajio, and Flipkart.
 *
 * Pure Kotlin with no Android UI classes so JVM unit tests cover every rule, label,
 * issue mapping, default slot template, required-evidence check, and account filter.
 */
object ClaimMarketplaceConfig {

    enum class Key {
        MEESHO,
        MYNTRA_VB,
        MYNTRA_EJ,
        AMAZON,
        AJIO,
        FLIPKART
    }

    data class IssueOption(
        val code: String,
        val label: String
    )

    data class MarketplaceSpec(
        val key: Key,
        val displayName: String,
        val accountBadge: String,
        val subtitle: String,
        val storeBadge: String,
        val accentHex: String,
        val softBgHex: String,
        val tatDays: Int,
        val orderFieldLabel: String,
        val orderFieldHint: String,
        val packetIdHelp: String,
        val brandfetchDomain: String,
        val brandfetchId: String,
        val supportsAutoFiling: Boolean,
        val issues: List<IssueOption>
    )

    /** One marketplace card rendered inside the Claim Image Store, bound to the user's scoped account. */
    data class StoreEntry(
        val spec: MarketplaceSpec,
        val accountId: Int,
        val accountName: String,
        val accentHex: String
    )

    data class TitleAndDescription(
        val title: String,
        val description: String
    )

    val MEESHO_ISSUES: List<IssueOption> = listOf(
        IssueOption("wrong_return", "I have received wrong return"),
        IssueOption("missing_items", "Item/s are missing in my return"),
        IssueOption("wrong_barcode_rto", "I have received a wrong barcoded package in RTO"),
        IssueOption("damaged_return", "I have received damaged return"),
        IssueOption("used_product", "I have received used product as return")
    )

    /**
     * Centralized Myntra issue config shared by VB and EJ (one list for both seller accounts).
     * Mobile labels are operator-facing; [MYNTRA_PORTAL_LABELS] maps each code to the exact Myntra SPF portal category.
     */
    val MYNTRA_ISSUES: List<IssueOption> = listOf(
        IssueOption("wrong_return_other_seller", "Wrong Product — Other Seller"),
        IssueOption("wrong_return_own_product", "Wrong Product — Own Product"),
        IssueOption("damaged_return", "Damaged Product"),
        IssueOption("stained_product", "Stained Product"),
        IssueOption("damaged_packaging", "Damaged Packaging"),
        IssueOption("shortage_in_return", "Quantity Shortage"),
        IssueOption("empty_box", "Empty Parcel"),
        IssueOption("fake_product", "Fake Product"),
        IssueOption("missing_items", "Missing Components"),
        IssueOption("used_product", "Used Product")
    )

    /** Exact Myntra SPF portal category for each mobile [MYNTRA_ISSUES] code (verified against live portal). */
    val MYNTRA_PORTAL_LABELS: Map<String, String> = mapOf(
        "wrong_return_other_seller" to "Wrong Returns-Received other seller's product",
        "wrong_return_own_product" to "Wrong Returns-Received own product",
        "damaged_return" to "Damaged Returns",
        "stained_product" to "Stained Returns",
        "damaged_packaging" to "Box Damaged",
        "shortage_in_return" to "Shortage in Return",
        "empty_box" to "Empty Box",
        "fake_product" to "Fake Returns",
        "missing_items" to "Partial Return",
        "used_product" to "Used Returns"
    )

    /** Fixed Myntra missing components (Top + Dupatta etc.) feeding the Partial Return / Shortage description. */
    val MYNTRA_MISSING_COMPONENTS: List<String> = listOf("Top", "Bottom", "Dupatta", "Blouse", "Saree", "Complete Product", "Other")

    // SPF display labels (internal codes unchanged, stored separately). Used and wrong-barcode keep their portal wording.
    val FLIPKART_ISSUES: List<IssueOption> = listOf(
        IssueOption("wrong_return", "I received a wrong product"),
        IssueOption("missing_items", "Product was missing from the received return"),
        IssueOption("damaged_return", "I received a damaged product"),
        IssueOption("used_product", "Used / Old Product Received"),
        IssueOption("wrong_barcode_rto", "Wrong Item in RTO / Courier Label Tampered")
    )

    /** Fixed Flipkart missing components. "Other" is selected with the fixed ones; the operator's note joins the description. */
    val FLIPKART_MISSING_COMPONENTS: List<String> = listOf("Top", "Bottom", "Dupatta", "Blouse", "Saree", "Complete Product", "Other")

    /** One Flipkart SPF issue area: the operator picks an area, then one of its types. Type codes stay authoritative. */
    data class IssueArea(val label: String, val typeCodes: List<String>)

    /** Flipkart SPF areas grouping the 5 desktop SPF types (desktop-agent/flipkart.ts). No new portal codes. Defaults to Main Product. */
    val FLIPKART_AREAS: List<IssueArea> = listOf(
        IssueArea("Main Product", listOf("wrong_return", "damaged_return", "used_product")),
        IssueArea("Quantity", listOf("missing_items")),
        IssueArea("Courier & Label", listOf("wrong_barcode_rto"))
    )

    /** Types in one Flipkart area, in the verified FLIPKART_ISSUES order. */
    fun flipkartTypesForArea(areaIndex: Int): List<IssueOption> {
        val codes = FLIPKART_AREAS.getOrNull(areaIndex)?.typeCodes.orEmpty().toSet()
        return FLIPKART_ISSUES.filter { it.code in codes }
    }

    /** Index of the Flipkart area holding [typeCode], or -1 when unknown. */
    fun flipkartAreaIndexForType(typeCode: String): Int =
        FLIPKART_AREAS.indexOfFirst { typeCode.trim() in it.typeCodes }

    /** Index of [typeCode] within its Flipkart area's type list, or -1 when unknown. */
    fun flipkartTypeIndexForType(typeCode: String): Int {
        val areaIndex = flipkartAreaIndexForType(typeCode)
        if (areaIndex < 0) return -1
        return flipkartTypesForArea(areaIndex).indexOfFirst { it.code == typeCode.trim() }
    }

    /** True for the Flipkart 2-section Claim Image Store (Shipping Label + Evidence Images, min 4). */
    fun isTwoSection(spec: MarketplaceSpec): Boolean = spec.key == Key.FLIPKART

    /** True for the Amazon 3-category SAFE-T Claim Image Store (Contents + Package/Label + Serial, no video). */
    fun isThreeSection(spec: MarketplaceSpec): Boolean = spec.key == Key.AMAZON

    /** True for Myntra VB/EJ (Shipping Label + Product & Outer Packing + damaged video, 10 issues). */
    fun isMyntraSection(spec: MarketplaceSpec): Boolean =
        spec.key == Key.MYNTRA_VB || spec.key == Key.MYNTRA_EJ

    /**
     * State of the Packet options (value to label) for every marketplace but Meesho. Only Ajio shows the picker; its first
     * option, "Select…", is the placeholder sent as Unknown, which the server also reads as not chosen.
     */
    val PACKET_STATES: List<Pair<String, String>> = listOf(
        "Unknown" to "Select…",
        "Intact" to "Intact",
        "Tampered" to "Tampered"
    )

    /**
     * Meesho's options: Tampered first, so the picker starts on it, and Intact for a parcel the operator saw sealed. No
     * placeholder: a Meesho claim is never sent as Unknown (owner decision 2026-12-08, "Tampered everywhere").
     */
    val MEESHO_PACKET_STATES: List<Pair<String, String>> = listOf(
        "Tampered" to "Tampered",
        "Intact" to "Intact"
    )

    fun packetStatesFor(spec: MarketplaceSpec): List<Pair<String, String>> =
        if (spec.key == Key.MEESHO) MEESHO_PACKET_STATES else PACKET_STATES

    /**
     * The option [state] names on [spec]'s picker (any case), else the picker's first option: Tampered on Meesho, Unknown
     * elsewhere. A loaded return starts on its saved claim's state, and Unknown or a blank never reaches a Meesho claim.
     */
    fun packetStateFor(spec: MarketplaceSpec, state: String?): String {
        val options = packetStatesFor(spec)
        return options.firstOrNull { it.first.equals(state?.trim(), ignoreCase = true) }?.first ?: options.first().first
    }

    /** [description] with only its "State of the packet:" line set to [packetState], or null when it has no such line. */
    fun withPacketState(description: String, packetState: String): String? {
        val line = Regex("State of the packet: \\S*")
        return if (line.containsMatchIn(description)) description.replace(line, "State of the packet: $packetState") else null
    }

    val AMAZON_ISSUES: List<IssueOption> = listOf(
        IssueOption("wrong_return", "Wrong / Different Item Returned"),
        IssueOption("missing_items", "Missing Item / Empty Package"),
        IssueOption("damaged_return", "Damaged / Defective Return"),
        IssueOption("used_product", "Used / Unsellable Item Returned"),
        IssueOption("wrong_barcode_rto", "Wrong Barcode / LPN Mismatch")
    )

    val AJIO_ISSUES: List<IssueOption> = listOf(
        IssueOption("wrong_return", "Wrong Product Received"),
        IssueOption("missing_items", "Missing Item / Empty Packet"),
        IssueOption("damaged_return", "Damaged / Defective Product"),
        IssueOption("used_product", "Used / Worn Product Received"),
        IssueOption("wrong_barcode_rto", "Wrong Barcode / RTO Mismatch")
    )

    val ALL: List<MarketplaceSpec> = listOf(
        MarketplaceSpec(
            key = Key.MEESHO,
            displayName = "Meesho",
            accountBadge = "",
            subtitle = "Auto Claim Filing & Image Store",
            storeBadge = "Auto + Store",
            accentHex = "#E01A59",
            softBgHex = "#FDF2F8",
            tatDays = 7,
            orderFieldLabel = "Sub Order Number *",
            orderFieldHint = "Sub Order Number",
            packetIdHelp = "Correct Packet ID entry is mandatory for accurate claims resolution. If you don't have Packet ID then enter NA in the above field.",
            brandfetchDomain = "meesho.com",
            brandfetchId = "idyeTDctmi",
            supportsAutoFiling = true,
            issues = MEESHO_ISSUES
        ),
        MarketplaceSpec(
            key = Key.MYNTRA_VB,
            displayName = "Myntra VB",
            accountBadge = "VB",
            subtitle = "VB Exports · SPF Claim Image Store",
            storeBadge = "Image Store",
            accentHex = "#F13AB1",
            softBgHex = "#FDF2F8",
            tatDays = 7,
            orderFieldLabel = "Order / Packet ID *",
            orderFieldHint = "Myntra VB Order or Item ID",
            packetIdHelp = "Enter the outer Myntra bag / packet barcode if visible, or leave NA.",
            brandfetchDomain = "myntra.com",
            brandfetchId = "idDW82Qwj2",
            supportsAutoFiling = false,
            issues = MYNTRA_ISSUES
        ),
        MarketplaceSpec(
            key = Key.MYNTRA_EJ,
            displayName = "Myntra EJ",
            accountBadge = "EJ",
            subtitle = "Ethnic Junction · SPF Claim Image Store",
            storeBadge = "Image Store",
            accentHex = "#C026D3",
            softBgHex = "#FAF5FF",
            tatDays = 7,
            orderFieldLabel = "Order / Packet ID *",
            orderFieldHint = "Myntra EJ Order or Item ID",
            packetIdHelp = "Enter the outer Myntra bag / packet barcode if visible, or leave NA.",
            brandfetchDomain = "myntra.com",
            brandfetchId = "idDW82Qwj2",
            supportsAutoFiling = false,
            issues = MYNTRA_ISSUES
        ),
        MarketplaceSpec(
            key = Key.AMAZON,
            displayName = "Amazon",
            accountBadge = "",
            subtitle = "SAFE-T Claim Image Store",
            storeBadge = "Image Store",
            accentHex = "#FF9900",
            softBgHex = "#FFF7ED",
            tatDays = 15,
            orderFieldLabel = "Amazon Order ID *",
            orderFieldHint = "Amazon Order ID",
            packetIdHelp = "Enter the Amazon LPN / return parcel ID if present on the label, or leave NA.",
            brandfetchDomain = "amazon.in",
            brandfetchId = "idomDO5Jzv",
            supportsAutoFiling = false,
            issues = AMAZON_ISSUES
        ),
        MarketplaceSpec(
            key = Key.AJIO,
            displayName = "Ajio",
            accountBadge = "",
            subtitle = "Ajio Return Claim Image Store",
            storeBadge = "Image Store",
            accentHex = "#2C4152",
            softBgHex = "#F1F5F9",
            tatDays = 7,
            orderFieldLabel = "Ajio Order / Return ID *",
            orderFieldHint = "Ajio Order or Return ID",
            packetIdHelp = "Enter the outer Ajio package barcode if present, or leave NA.",
            brandfetchDomain = "ajio.com",
            brandfetchId = "idr5xgDFc2",
            supportsAutoFiling = false,
            issues = AJIO_ISSUES
        ),
        MarketplaceSpec(
            key = Key.FLIPKART,
            displayName = "Flipkart",
            accountBadge = "",
            subtitle = "Flipkart SPF Claim Image Store",
            storeBadge = "Image Store",
            accentHex = "#2874F0",
            softBgHex = "#EFF6FF",
            tatDays = 14,
            orderFieldLabel = "Order Item ID *",
            orderFieldHint = "Flipkart Order Item ID",
            packetIdHelp = "Enter the Flipkart return packet / security bag ID if present, or leave NA.",
            brandfetchDomain = "flipkart.com",
            brandfetchId = "idWdImNSUt",
            supportsAutoFiling = false,
            issues = FLIPKART_ISSUES
        )
    )

    val MEESHO: MarketplaceSpec = ALL.first { it.key == Key.MEESHO }

    /** Resolves a marketplace name to one of the 6 Claim Image Store entries, or null for unsupported channels (e.g. Shopify). */
    fun resolveOrNull(raw: String?): MarketplaceSpec? {
        val norm = raw.orEmpty().trim().lowercase(Locale.US)
        if (norm.isBlank()) return null
        return when {
            norm.contains("meesho") -> ALL.first { it.key == Key.MEESHO }
            norm.contains("myntra") && (norm.contains("ej") || norm.contains("ethnic")) -> ALL.first { it.key == Key.MYNTRA_EJ }
            norm.contains("myntra") -> ALL.first { it.key == Key.MYNTRA_VB }
            norm.contains("amazon") -> ALL.first { it.key == Key.AMAZON }
            norm.contains("ajio") -> ALL.first { it.key == Key.AJIO }
            norm.contains("flipkart") -> ALL.first { it.key == Key.FLIPKART }
            else -> null
        }
    }

    /** Resolves a marketplace name, defaulting to Meesho when blank or unrecognized so legacy intents never break. */
    fun fromName(raw: String?): MarketplaceSpec = resolveOrNull(raw) ?: MEESHO

    fun indexOf(spec: MarketplaceSpec): Int = ALL.indexOfFirst { it.key == spec.key }.coerceAtLeast(0)

    /**
     * Builds the ordered Claim Image Store list restricted strictly to the signed-in user's scoped accounts
     * from GET /api/accounts (Rule 1: account scope). Non-claim marketplaces (e.g. Shopify) are excluded.
     */
    fun storeEntriesForAccounts(accounts: List<MarketplaceAccount>): List<StoreEntry> {
        val byKey = LinkedHashMap<Key, StoreEntry>()
        for (account in accounts) {
            val spec = resolveOrNull(account.name) ?: resolveOrNull(account.marketplace) ?: continue
            if (byKey.containsKey(spec.key)) continue
            byKey[spec.key] = StoreEntry(
                spec = spec,
                accountId = account.id,
                accountName = account.name.ifBlank { spec.displayName },
                // The marketplace's own accent: MarketplaceAccount.fromJson gives every Myntra account VB pink.
                accentHex = spec.accentHex
            )
        }
        return ALL.mapNotNull { byKey[it.key] }
    }

    /** True when the remembered last scanned return belongs to the tapped marketplace card. */
    fun matchesMarketplace(savedMarketplace: String?, target: MarketplaceSpec): Boolean {
        val resolved = resolveOrNull(savedMarketplace) ?: return false
        return resolved.key == target.key
    }

    /** Maps a bench-scan or server-detected issue code to the best dropdown index for [spec]. */
    fun mapDetectedIssueIndex(spec: MarketplaceSpec, issueCode: String?): Int {
        val raw = issueCode.orEmpty().trim().lowercase(Locale.US)
        if (raw.isBlank()) return 0
        // Legacy Myntra codes (wrong_return / wrong_barcode_rto / non_barcode_rto) resolve to the closest new code.
        // Non-Myntra marketplaces keep their original canonical codes.
        val canonical = when (raw) {
            "missing", "missing_items", "missing_component", "missing_product" -> "missing_items"
            "wrong", "wrong_return", "wrong_product" ->
                if (isMyntraSection(spec)) "wrong_return_other_seller" else "wrong_return"
            "sku_change", "wrong_barcode_rto" ->
                if (isMyntraSection(spec)) "wrong_return_other_seller" else "wrong_barcode_rto"
            "non_barcode_rto" ->
                if (isMyntraSection(spec)) "wrong_return_other_seller" else "non_barcode_rto"
            "damaged", "damaged_return", "damaged_product" -> "damaged_return"
            "used", "used_product" -> "used_product"
            else -> raw
        }
        val idx = spec.issues.indexOfFirst { it.code == canonical }
        if (idx >= 0) return idx
        // Fallback: legacy Myntra issue codes already saved on claims.
        if (isMyntraSection(spec)) {
            val legacy = when (raw) {
                "wrong_return", "wrong_barcode_rto", "non_barcode_rto" -> "wrong_return_other_seller"
                else -> null
            }
            if (legacy != null) {
                val legacyIdx = spec.issues.indexOfFirst { it.code == legacy }
                if (legacyIdx >= 0) return legacyIdx
            }
        }
        return 0
    }

    /**
     * Amazon SAFE-T evidence categories (portal-matched, schema-claim-automation.sql):
     * Contents of the Return (max 2) + Returned Package with Shipping Label (max 2) + Serial Number (max 1, optional).
     */
    val AMAZON_SAFE_FIELDS: List<ClaimFieldTemplate> = listOf(
        ClaimFieldTemplate(
            fieldKey = "return_contents",
            fieldLabel = "Contents of the Return",
            fieldType = "image",
            required = true,
            minCount = 1,
            maxCount = 2,
            maxFileSizeMb = 25
        ),
        ClaimFieldTemplate(
            fieldKey = "return_package_with_shipping_label",
            fieldLabel = "Returned Package with Shipping Label",
            fieldType = "image",
            required = true,
            minCount = 1,
            maxCount = 2,
            maxFileSizeMb = 25
        ),
        ClaimFieldTemplate(
            fieldKey = "item_serial_number",
            fieldLabel = "Serial Number of the Item",
            fieldType = "image",
            required = false,
            minCount = 0,
            maxCount = 1,
            maxFileSizeMb = 25
        )
    )

    /** Myntra SPF evidence: Shipping Label (1, 5 MB) + Product & Outer Packing (10, 3 MB) + damaged video (1, 200 MB). */
    val MYNTRA_EVIDENCE_FIELDS: List<ClaimFieldTemplate> = listOf(
        ClaimFieldTemplate(
            fieldKey = "shipping_label",
            fieldLabel = "Shipping Label",
            fieldType = "image",
            required = true,
            minCount = 1,
            maxCount = 1,
            maxFileSizeMb = 5
        ),
        ClaimFieldTemplate(
            fieldKey = "product_outer_packing",
            fieldLabel = "Product & Outer Packing",
            fieldType = "image",
            required = true,
            minCount = 1,
            maxCount = 10,
            maxFileSizeMb = 3
        ),
        ClaimFieldTemplate(
            fieldKey = "damaged_product_outer_packaging_video",
            fieldLabel = "Damaged Product or Outer Packaging",
            fieldType = "video",
            required = true,
            minCount = 1,
            maxCount = 1,
            maxFileSizeMb = 200
        )
    )

    /**
     * Standard evidence fields matching the server's seeded templates:
     *  - Meesho: schema-meesho-claims.sql (5 slots, 23 MB video limit: Meesho's own)
     *  - Flipkart: 2-section store — Evidence Images min 4 + Shipping Label (no video), schema-claim-automation.sql
     *  - Amazon: 3-category SAFE-T — Contents (max 2) + Package/Label (max 2) + Serial (max 1, optional, no video), schema-claim-automation.sql
     *  - Myntra VB/EJ: Shipping Label + Product & Outer Packing + damaged video (5 MB / 3 MB / 200 MB)
     *  - Ajio: schema-claim-automation.sql 5 slots (100 MB video limit)
     */
    fun defaultEvidenceFieldsFor(spec: MarketplaceSpec): List<ClaimFieldTemplate> {
        if (spec.key == Key.MEESHO) {
            return listOf(
                ClaimFieldTemplate(
                    fieldKey = "barcode_image",
                    fieldLabel = "Barcode Image",
                    fieldType = "image",
                    required = false,
                    minCount = 0,
                    maxCount = 1,
                    maxFileSizeMb = 25
                ),
                ClaimFieldTemplate(
                    fieldKey = "product_images",
                    fieldLabel = "Image of product received",
                    fieldType = "image",
                    required = true,
                    minCount = 1,
                    maxCount = 10,
                    maxFileSizeMb = 25
                ),
                ClaimFieldTemplate(
                    fieldKey = "reverse_waybill",
                    fieldLabel = "Reverse Waybill",
                    fieldType = "image",
                    required = true,
                    minCount = 1,
                    maxCount = 1,
                    maxFileSizeMb = 25
                ),
                ClaimFieldTemplate(
                    fieldKey = "unboxing_video",
                    fieldLabel = "Unpacking Video",
                    fieldType = "video",
                    required = true,
                    minCount = 1,
                    maxCount = 1,
                    maxFileSizeMb = 23
                ),
                ClaimFieldTemplate(
                    fieldKey = "attachments",
                    fieldLabel = "Attachments",
                    fieldType = "document",
                    required = false,
                    minCount = 0,
                    maxCount = 5,
                    maxFileSizeMb = 25
                )
            )
        }
        if (spec.key == Key.FLIPKART) {
            return listOf(
                ClaimFieldTemplate(
                    fieldKey = "product_images",
                    fieldLabel = "Evidence Images",
                    fieldType = "image",
                    required = true,
                    minCount = 4,
                    maxCount = 10,
                    maxFileSizeMb = 25
                ),
                ClaimFieldTemplate(
                    fieldKey = "reverse_waybill",
                    fieldLabel = "Shipping Label",
                    fieldType = "image",
                    required = true,
                    minCount = 1,
                    maxCount = 1,
                    maxFileSizeMb = 25
                )
            )
        }
        if (spec.key == Key.AMAZON) {
            return AMAZON_SAFE_FIELDS
        }
        if (isMyntraSection(spec)) {
            return MYNTRA_EVIDENCE_FIELDS
        }
        return listOf(
            ClaimFieldTemplate(
                fieldKey = "product_images",
                fieldLabel = "Image of product received",
                fieldType = "image",
                required = true,
                minCount = 1,
                maxCount = 10,
                maxFileSizeMb = 25
            ),
            ClaimFieldTemplate(
                fieldKey = "barcode_image",
                fieldLabel = "Barcode Image",
                fieldType = "image",
                required = false,
                minCount = 0,
                maxCount = 1,
                maxFileSizeMb = 25
            ),
            ClaimFieldTemplate(
                fieldKey = "reverse_waybill",
                fieldLabel = "Reverse Waybill",
                fieldType = "image",
                required = true,
                minCount = 1,
                maxCount = 1,
                maxFileSizeMb = 25
            ),
            ClaimFieldTemplate(
                fieldKey = "unboxing_video",
                fieldLabel = "Unpacking Video",
                fieldType = "video",
                required = true,
                minCount = 1,
                maxCount = 1,
                maxFileSizeMb = 100
            ),
            ClaimFieldTemplate(
                fieldKey = "attachments",
                fieldLabel = "Attachments",
                fieldType = "document",
                required = false,
                minCount = 0,
                maxCount = 5,
                maxFileSizeMb = 25
            )
        )
    }

    private val POST_SUBMISSION_STATUSES: Set<String> = setOf(
        "submitted",
        "under_review",
        "approved",
        "rejected",
        "reconciled",
        "paid"
    )

    /** True once the marketplace ticket has already been submitted/decided (cannot be silently edited without Reclaim). */
    fun isPostSubmissionStatus(status: String?): Boolean =
        status.orEmpty().trim().lowercase(Locale.US) in POST_SUBMISSION_STATUSES

    /**
     * Checks active evidence slots against captured counts (and optional stored server counts on an existing claim).
     * Returns the first missing required slot's label, or null when every required slot satisfies its minCount.
     */
    fun missingRequiredFieldLabel(
        fields: List<ClaimFieldTemplate>,
        capturedCounts: Map<String, Int>,
        serverCounts: Map<String, Int> = emptyMap()
    ): String? {
        for (field in fields) {
            if (!field.required) continue
            val minNeeded = field.minCount.coerceAtLeast(1)
            val local = capturedCounts[field.fieldKey] ?: 0
            val saved = serverCounts[field.fieldKey] ?: 0
            val effective = if (field.fieldKey in EvidenceUploads.REPLACED_SLOTS) {
                maxOf(local, saved)
            } else {
                local + saved
            }
            if (effective < minNeeded) return field.fieldLabel
        }
        return null
    }

    /** Builds the claim title and description for [spec]. Meesho wording is preserved verbatim. */
    fun buildTitleAndDescription(
        spec: MarketplaceSpec,
        issueCode: String,
        issueLabel: String,
        subOrder: String,
        awb: String,
        packetId: String,
        packetState: String,
        lookup: ClaimReturnLookup?,
        missingComponents: List<String> = emptyList(),
        damageDetails: String = "",
        obdReported: Boolean = false
    ): TitleAndDescription {
        val cleanPacketId = packetId.ifBlank { "NA" }
        val masterSku = ClaimPayload.sku(lookup)

        if (spec.key == Key.MEESHO) {
            val title = if (subOrder.isNotBlank()) "$issueLabel - Sub Order $subOrder" else issueLabel
            val desc = when (issueCode) {
                "missing_items" -> {
                    val missingDetails = if (lookup != null && lookup.missingItems.isNotEmpty()) {
                        ": " + lookup.missingItems.joinToString(", ") {
                            "${it.label} (${it.quantity} × ₹${String.format(Locale.US, "%.2f", it.amountEach)} = ₹${String.format(Locale.US, "%.2f", it.amount)})"
                        }
                    } else {
                        ""
                    }
                    val amountStr = if (lookup != null && lookup.missingAmount > 0) {
                        "Total claim amount: ₹${String.format(Locale.US, "%.2f", lookup.missingAmount)}.\n"
                    } else {
                        ""
                    }
                    "Team,\n\n" +
                        "Please Note This Sub Order ID $subOrder has item/s missing in the return package$missingDetails.\n" +
                        amountStr +
                        "Please check attached all proof and video and make sure our claim will be approved.\n\n" +
                        "Sub Order ID: $subOrder\n" +
                        "AWB Number: $awb\n" +
                        "State of the packet: $packetState\n" +
                        "Packet ID: $cleanPacketId\n\n" +
                        "Regards,\n" +
                        "Return Team Tullipprints"
                }
                "wrong_barcode_rto" -> {
                    val itemStr = if (masterSku.isNotBlank()) " ($masterSku)" else ""
                    "Team,\n\n" +
                        "Please Note This Sub Order ID $subOrder has received a wrong barcoded package in RTO instead of ordered item$itemStr. Outer package barcode label does not match our return manifest. Please check attached proof and video and make sure our claim will be approved.\n\n" +
                        "Sub Order ID: $subOrder\n" +
                        "AWB Number: $awb\n" +
                        "State of the packet: $packetState\n" +
                        "Packet ID: $cleanPacketId\n\n" +
                        "Regards,\n" +
                        "Return Team Tullipprints"
                }
                "damaged_return" -> {
                    "Team,\n\n" +
                        "Please Note This Sub Order ID $subOrder has received damaged return product. Product arrived in physically torn / damaged condition. Please check attached proof and video and make sure our claim will be approved.\n\n" +
                        "Sub Order ID: $subOrder\n" +
                        "AWB Number: $awb\n" +
                        "State of the packet: $packetState\n" +
                        "Packet ID: $cleanPacketId\n\n" +
                        "Regards,\n" +
                        "Return Team Tullipprints"
                }
                "used_product" -> {
                    "Team,\n\n" +
                        "Please Note This Sub Order ID $subOrder has received used/soiled product as return instead of fresh product. Please check attached proof and video and make sure our claim will be approved.\n\n" +
                        "Sub Order ID: $subOrder\n" +
                        "AWB Number: $awb\n" +
                        "State of the packet: $packetState\n" +
                        "Packet ID: $cleanPacketId\n\n" +
                        "Regards,\n" +
                        "Return Team Tullipprints"
                }
                else -> {
                    "Team,\n\n" +
                        "Please Note This Sub Order ID $subOrder Has received Us the wrong please check attached all the prrof and video and and make sure we claim will be approved )\n\n" +
                        "Sub Order ID: $subOrder\n" +
                        "AWB Number: $awb\n" +
                        "State of the packet: $packetState\n" +
                        "Packet ID: $cleanPacketId\n\n" +
                        "Regards,\n" +
                        "Return Team Tullipprints"
                }
            }
            return TitleAndDescription(title, desc)
        }

        val serverReason = lookup?.standardReasons?.firstOrNull { it.code.equals(issueCode, ignoreCase = true) }
        val title = serverReason?.suggestedTitle?.takeIf { it.isNotBlank() }
            ?: if (subOrder.isNotBlank()) "${spec.displayName}: $issueLabel - Order $subOrder" else "${spec.displayName}: $issueLabel"

        // Flipkart SPF templates (exact wording). Internal code + SPF label stay separate; desktop files this description.
        if (isTwoSection(spec)) {
            val orderId = subOrder.ifBlank { awb }
            val sku = masterSku.ifBlank { "NA" }
            val desc = when (issueCode) {
                "missing_items" -> {
                    val components = (if (missingComponents.isNotEmpty()) missingComponents else lookup?.missingItems?.map { it.label }.orEmpty())
                        .map { it.trim() }.filter { it.isNotEmpty() }.distinct()
                    val list = if (components.isNotEmpty()) components.joinToString(", ") else "components"
                    "Team,\n\n" +
                        "We have received an incomplete product in the return shipment. The following components are missing: $list.\n\n" +
                        "Kindly review the attached evidence, verify the issue and approve the SPF claim.\n\n" +
                        "Order ID: $orderId\n" +
                        "SKU: $sku\n\n" +
                        "Please contact us at 9662362543 / 9426279142 if you have any queries.\n\n" +
                        "Regards,\n" +
                        "Ethnic Junction Claim Team"
                }
                "damaged_return" -> {
                    val cleanDamage = damageDetails.trim()
                    val damageLine = if (cleanDamage.isNotEmpty()) "Damage details: $cleanDamage\n\n" else ""
                    "Team,\n\n" +
                        "We have received a damaged product against the below-mentioned return order.\n\n" +
                        damageLine +
                        "Kindly review the attached evidence, verify the damage and approve the SPF claim.\n\n" +
                        "Order ID: $orderId\n" +
                        "SKU: $sku\n\n" +
                        "Please contact us at 9662362543 / 9426279142 if you have any queries.\n\n" +
                        "Regards,\n" +
                        "Ethnic Junction Claim Team"
                }
                "wrong_return" -> {
                    val obd = if (obdReported) "We have also reported the issue during Open Box Delivery (OBD).\n\n" else ""
                    "Team,\n\n" +
                        "We have received an incorrect product against the below-mentioned return order. $obd" +
                        "Kindly review the attached evidence, verify the issue and approve the SPF claim.\n\n" +
                        "Order ID: $orderId\n" +
                        "SKU: $sku\n\n" +
                        "Please contact us at 9662362543 / 9426279142 if you have any queries.\n\n" +
                        "Regards,\n" +
                        "Ethnic Junction Claim Team"
                }
                else -> {
                    "Team,\n\n" +
                        "We have received an issue with the return order. Kindly review the attached evidence, verify the issue and approve the SPF claim.\n\n" +
                        "Order ID: $orderId\n" +
                        "SKU: $sku\n\n" +
                        "Please contact us at 9662362543 / 9426279142 if you have any queries.\n\n" +
                        "Regards,\n" +
                        "Ethnic Junction Claim Team"
                }
            }
            return TitleAndDescription(title, desc)
        }

        // Myntra SPF: prefilled issue, editable — description regenerates from the latest choice.
        // Shows Order Release/Line ID, tracking, Master SKU, qty. No State of the Packet (Meesho only).
        if (isMyntraSection(spec)) {
            val orderId = subOrder.ifBlank { awb }
            val sku = masterSku.ifBlank { "NA" }
            val portal = MYNTRA_PORTAL_LABELS[issueCode.trim()] ?: issueLabel
            val cleanDamage = damageDetails.trim()
            val damageLine = if (cleanDamage.isNotEmpty()) "Damage details: $cleanDamage\n" else ""
            val components = (if (missingComponents.isNotEmpty()) missingComponents else lookup?.missingItems?.map { it.label }.orEmpty())
                .map { it.trim() }.filter { it.isNotEmpty() }.distinct()
            val compLine = if (components.isNotEmpty() && (issueCode == "missing_items" || issueCode == "shortage_in_return" || issueCode == "empty_box")) {
                "Missing components: ${components.joinToString(", ")}\n"
            } else ""
            val qty = lookup?.items?.firstOrNull()?.quantity ?: 1
            val serverBodyM = serverReason?.suggestedContent?.takeIf { it.isNotBlank() }
            val descM = if (serverBodyM != null && missingComponents.isEmpty() && damageDetails.isBlank()) {
                serverBodyM
            } else {
                "Team,\n\n" +
                    "Issue: $portal ($issueLabel) for ${spec.displayName} Order $orderId$damageLine" +
                    compLine +
                    "Affected quantity: $qty. Master SKU: $sku. Tracking ID: $awb.\n\n" +
                    "Please verify the attached Shipping Label, Product & Outer Packing photos and damaged-product video and approve the SPF claim.\n\n" +
                    "Order ID: $orderId\n" +
                    "AWB Number: $awb\n" +
                    "SKU: $sku\n\n" +
                    "Regards,\n" +
                    "Return Team (${spec.displayName})"
            }
            return TitleAndDescription(title, descM)
        }

        // Amazon SAFE-T: no State of the Packet, no video — the three categorized photographs only.
        if (spec.key == Key.AMAZON) {
            val serverBody = serverReason?.suggestedContent?.takeIf { it.isNotBlank() }
            val desc = when {
                serverBody != null -> serverBody
                else -> "Team,\n\n" +
                    "${spec.displayName} SAFE-T reclaim for Order $subOrder${if (masterSku.isNotBlank()) " (SKU: $masterSku)" else ""}: $issueLabel.\n" +
                    "Please review the attached photographs of the return contents, the returned package with its shipping label, and the item serial number where applicable.\n\n" +
                    "Order ID: $subOrder\n" +
                    "AWB Number: $awb\n\n" +
                    "Regards,\n" +
                    "Return Team"
            }
            return TitleAndDescription(title, desc)
        }

        val skuStr = if (masterSku.isNotBlank()) " (SKU: $masterSku)" else ""
        val serverBody = serverReason?.suggestedContent?.takeIf { it.isNotBlank() }
        val evidenceSentence = "Please review the attached product images, reverse waybill, and unpacking video.\n\n"
        val desc = when {
            serverBody != null -> if (serverBody.contains("State of the packet:", ignoreCase = true)) serverBody else "$serverBody\nState of the packet: $packetState"
            else -> "Team,\n\n" +
                "${spec.displayName} return claim for Order $subOrder$skuStr: $issueLabel. " +
                evidenceSentence +
                "Order ID: $subOrder\n" +
                "AWB Number: $awb\n" +
                "State of the packet: $packetState\n" +
                "Packet ID: $cleanPacketId\n\n" +
                "Regards,\n" +
                "Return Team"
        }
        return TitleAndDescription(title, desc)
    }

    fun tatBannerTitle(spec: MarketplaceSpec, tatDays: Int, overdue: Boolean): String {
        val effectiveTat = if (tatDays > 0) tatDays else spec.tatDays
        return if (overdue) {
            "⚠️ ${spec.displayName} Claim TAT Overdue"
        } else {
            "⏱️ ${spec.displayName} Claim TAT: $effectiveTat Days Inclusive"
        }
    }

    fun guidelinesTitle(spec: MarketplaceSpec): String = "${spec.displayName} Claim Guidelines"

    fun guidelinesBody(spec: MarketplaceSpec): String = when (spec.key) {
        Key.MEESHO ->
            "For Meesho Support tickets:\n" +
                "• State of the packet starts on Tampered. Change it to Intact only if the parcel arrived sealed and untouched.\n" +
                "• Turnaround time (TAT) is 7 calendar days inclusive.\n" +
                "• Unpacking video must be recorded in 480p SD MP4 and under 23 MB.\n" +
                "• Images of received product and reverse waybill are mandatory."
        Key.MYNTRA_VB, Key.MYNTRA_EJ ->
            "For ${spec.displayName} SPF Claims:\n" +
                "• Capture Shipping Label (1, 5 MB) and Product & Outer Packing (up to 10, 3 MB each) in 4:3.\n" +
                "• Record the 720p 4:3 damaged-product video under 200 MB.\n" +
                "• Issue is prefilled from the scan; change it in the dropdown before submitting.\n" +
                "• Standard TAT is 7 calendar days from return receipt."
        Key.AMAZON ->
            "For Amazon SAFE-T Claims:\n" +
                "• Capture the three categorised photos: return contents, returned package with shipping label, and serial number (optional).\n" +
                "• Standard SAFE-T claim window is 15 calendar days."
        Key.AJIO ->
            "For Ajio Return Claims:\n" +
                "• Capture clear photos of the received item, hang tag, reverse waybill, and unpacking video.\n" +
                "• Standard TAT is 7 calendar days from return receipt."
        Key.FLIPKART ->
            "For Flipkart SPF Claims:\n" +
                "• Capture the Shipping Label (single) and at least 4 Evidence Images with the common capture button.\n" +
                "• Pick the Issue Area, then the matching Issue Type. Both select automatically from the scan.\n" +
                "• Standard Flipkart SPF window is 14 calendar days from return delivery."
    }
}
