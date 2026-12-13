package shop.youthnic.returnscan

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import shop.youthnic.returnscan.claim.AmazonSafeT
import shop.youthnic.returnscan.data.ClaimReturnLookup
import shop.youthnic.returnscan.data.SafetMissing
import shop.youthnic.returnscan.data.SafetPart

/**
 * The Amazon SAFE-T details the phone records or shows before a damaged, used or missing-part return is queued (owner's
 * document §3-4; missing parts at Admin prices, owner 2026-12-12). The server (server/amazon-safet.ts) reads the same
 * keys. Test data is synthetic.
 */
class AmazonSafeTTest {

    @Test
    fun theSixDamageOptionsAreAmazonsLiveValues() {
        assertEquals(listOf("ADMGD-a", "ADMGD-b", "ADMGD-c", "ADMGD-d", "ADMGD-e", "ADMGD-f"), AmazonSafeT.DAMAGE_OPTIONS.map { it.first })
        assertTrue(AmazonSafeT.isDamage("damaged_return"))
        assertTrue(AmazonSafeT.isDamage("used_product"))
        assertFalse(AmazonSafeT.isDamage("wrong_return"))
        assertTrue(AmazonSafeT.isMissing("missing_items"))
    }

    @Test
    fun theCameraWaitsForTheDamageOptionAndTheCondition() {
        assertNotNull(AmazonSafeT.damageProblem("", "SYN torn seam"))
        assertNotNull(AmazonSafeT.damageProblem("MSNG-a", "SYN torn seam"))
        assertNotNull(AmazonSafeT.damageProblem("ADMGD-b", "  "))
        assertNotNull(AmazonSafeT.damageProblem("ADMGD-b", "x".repeat(301)))
        assertNull(AmazonSafeT.damageProblem("ADMGD-b", "SYN torn seam"))
    }

    @Test
    fun onlyADamagedOrUsedReturnSendsItsOptionAndCondition() {
        val damage = JSONObject()
        AmazonSafeT.putInto(damage, "used_product", "ADMGD-e", " SYN worn sole ")
        assertEquals("ADMGD-e", damage.getString("safetSubReason"))
        assertEquals("SYN worn sole", damage.getString("observedCondition"))
        val missing = JSONObject()
        AmazonSafeT.putInto(missing, "missing_items", "ADMGD-a", "SYN")
        assertEquals(0, missing.length())
    }

    @Test
    fun theLookupsMissingPartsAreShownAndAPartWithoutAnAdminPriceBlocksQueueing() {
        val lookup = ClaimReturnLookup.fromJson(JSONObject(
            """{"found":true,"marketplace":"Amazon","safetMissing":{"parts":[{"part":"SYN-Dupatta","quantity":1,"amount":"350.00"},""" +
                """{"part":"SYN-Belt","quantity":2,"amount":"241.00"}],"amount":"591.00","problem":""}}"""
        ))
        val missing = lookup.safetMissing
        assertEquals(SafetMissing(listOf(SafetPart("SYN-Dupatta", 1, "350.00"), SafetPart("SYN-Belt", 2, "241.00")), "591.00", ""), missing)
        assertNull(AmazonSafeT.missingProblem(missing))
        assertEquals(
            "Missing parts from the bench scan:\n• SYN-Dupatta x1: INR 350.00\n• SYN-Belt x2: INR 241.00\nTotal: INR 591.00 (Admin price per part)",
            AmazonSafeT.missingSummary(missing)
        )

        val unpriced = SafetMissing(listOf(SafetPart("SYN-Belt", 1, "")), "", "No price is set for \"SYN-Belt\" (Admin → Missing-item sub-issues).")
        assertTrue(AmazonSafeT.missingProblem(unpriced)!!.startsWith("No price is set for \"SYN-Belt\""))
        assertTrue(AmazonSafeT.missingSummary(unpriced).contains("SYN-Belt x1: no Admin price"))
        assertNotNull("an older server sends no parts", AmazonSafeT.missingProblem(null))
        assertNull("other marketplaces carry none", ClaimReturnLookup.fromJson(JSONObject("""{"found":true,"marketplace":"Meesho"}""")).safetMissing)
    }
}
