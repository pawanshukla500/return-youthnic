package shop.youthnic.returnscan.claim

import org.json.JSONObject
import shop.youthnic.returnscan.data.SafetMissing

/**
 * What the desktop needs to file a damaged, used or missing-part Amazon SAFE-T claim (owner's document "Amazon SAFE-T
 * Claim Coding Agent Prompt" §3-4, 2026-12-12). A damaged or used return records one of Amazon's six damage options and
 * the observed condition here; a missing-part return files the bench scan's parts at their Admin prices, which the
 * server computes (server/amazon-safet.ts) and the return lookup shows. Pure Kotlin so JVM unit tests cover every rule.
 */
object AmazonSafeT {

    /** Amazon's six damage options under "I received damaged/ used item" (live values, read on 2026-12-12). */
    val DAMAGE_OPTIONS: List<Pair<String, String>> = listOf(
        "ADMGD-a" to "Product heavily damaged",
        "ADMGD-b" to "Product with minor damaged/dents/scratches",
        "ADMGD-c" to "Only product packaging damaged",
        "ADMGD-d" to "Item received with open seal",
        "ADMGD-e" to "Mildly used product received",
        "ADMGD-f" to "Heavily used product received"
    )
    const val DAMAGE_PROMPT = "Choose the damage option *"
    const val CONDITION_LIMIT = 300

    private val DAMAGE_ISSUES = setOf("damaged_return", "used_product")

    fun isDamage(issueCode: String): Boolean = issueCode in DAMAGE_ISSUES
    fun isMissing(issueCode: String): Boolean = issueCode == "missing_items"

    /** Why the camera cannot open yet for a damaged or used return, or null when both are recorded. */
    fun damageProblem(subReason: String, condition: String): String? = when {
        DAMAGE_OPTIONS.none { it.first == subReason } -> "Choose one of Amazon's six damage options before taking photos."
        condition.isBlank() -> "Describe the observed condition (for example: torn seam, stain on the front) before taking photos."
        condition.trim().length > CONDITION_LIMIT -> "Describe the observed condition in $CONDITION_LIMIT characters or fewer."
        else -> null
    }

    /** The missing parts and amount the claim is filed with, as the form shows them (two decimals, Admin price per part). */
    fun missingSummary(missing: SafetMissing?): String {
        if (missing == null || missing.parts.isEmpty()) return "Missing parts: none recorded on the bench scan."
        val lines = missing.parts.joinToString("\n") { "• ${it.part} x${it.quantity}: ${if (it.amount.isBlank()) "no Admin price" else "INR ${it.amount}"}" }
        val total = if (missing.amount.isBlank()) "Total: not set" else "Total: INR ${missing.amount} (Admin price per part)"
        return "Missing parts from the bench scan:\n$lines\n$total"
    }

    /** Why a missing-part claim cannot be queued yet, or null when every part has its Admin price. */
    fun missingProblem(missing: SafetMissing?): String? = when {
        missing == null -> "Search the return again: the server did not send its missing parts."
        missing.problem.isNotBlank() -> "${missing.problem} Fix it, then search the return again."
        missing.parts.isEmpty() || missing.amount.isBlank() -> "Record the missing parts on the bench scan, then search the return again."
        else -> null
    }

    /** Adds a damaged or used return's option and condition to the unified-create body; other issues send none. */
    fun putInto(body: JSONObject, issueCode: String, subReason: String, condition: String) {
        if (!isDamage(issueCode)) return
        body.put("safetSubReason", subReason)
        body.put("observedCondition", condition.trim())
    }
}
