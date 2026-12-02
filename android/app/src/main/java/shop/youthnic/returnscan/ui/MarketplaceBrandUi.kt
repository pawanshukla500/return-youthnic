package shop.youthnic.returnscan.ui

import android.content.Context
import android.view.View
import android.view.ViewGroup
import android.widget.ArrayAdapter
import android.widget.ImageView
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

    /**
     * Spinner adapter whose closed view and dropdown rows show each label's bundled vector logo beside it,
     * so operators pick the right marketplace at a glance. Each label must name its marketplace ([logoResFor]).
     */
    fun logoSpinnerAdapter(context: Context, labels: List<String>): ArrayAdapter<String> =
        object : ArrayAdapter<String>(context, R.layout.item_marketplace_option, R.id.tvMarketplaceOptionName, labels) {
            override fun getView(position: Int, convertView: View?, parent: ViewGroup): View =
                withLogo(super.getView(position, convertView, parent), position)

            override fun getDropDownView(position: Int, convertView: View?, parent: ViewGroup): View =
                withLogo(super.getDropDownView(position, convertView, parent), position)

            private fun withLogo(row: View, position: Int): View = row.apply {
                findViewById<ImageView>(R.id.ivMarketplaceOptionLogo).setImageResource(logoResFor(getItem(position)))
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
