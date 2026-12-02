package shop.youthnic.returnscan.ui

import androidx.annotation.DrawableRes
import shop.youthnic.returnscan.R
import java.util.Locale

/**
 * Resolves any marketplace/account name to its fast-load bundled SVG VectorDrawable logo
 * (grounded via Brandfetch MCP verified domains & brand identities) so every screen renders
 * crisp logos in < 1 ms offline with zero network flash.
 */
object MarketplaceBrandUi {

    @DrawableRes
    fun logoResFor(marketplaceName: String?): Int {
        val norm = marketplaceName.orEmpty().trim().lowercase(Locale.US)
        return when {
            norm.contains("meesho") -> R.drawable.ic_logo_meesho
            norm.contains("myntra") -> R.drawable.ic_logo_myntra
            norm.contains("amazon") -> R.drawable.ic_logo_amazon
            norm.contains("ajio") -> R.drawable.ic_logo_ajio
            norm.contains("flipkart") -> R.drawable.ic_logo_flipkart
            norm.contains("shopify") -> R.drawable.ic_logo_shopify
            else -> R.drawable.ic_logo_marketplace_default
        }
    }

    /** Short pill distinguishing Myntra VB vs Myntra EJ at a glance; null for single-account channels. */
    fun accountTagFor(marketplaceName: String?): String? {
        val norm = marketplaceName.orEmpty().trim().lowercase(Locale.US)
        return when {
            norm.contains("myntra") && (norm.contains("ej") || norm.contains("ethnic")) -> "EJ"
            norm.contains("myntra") && norm.contains("vb") -> "VB"
            else -> null
        }
    }
}
