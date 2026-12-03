package shop.youthnic.returnscan.data

import android.os.Build
import shop.youthnic.returnscan.BuildConfig

/**
 * The User-Agent on every call to the server, so an admin's Sessions list shows which app version each phone runs
 * (server/auth.ts parseDeviceName reads this exact shape).
 */
object AppUserAgent {

    /** OkHttp refuses a header value outside printable ASCII, and a custom ROM may name its release with one. */
    fun format(versionName: String, versionCode: Int, androidRelease: String?): String =
        "ReturnScan/$versionName ($versionCode; Android ${androidRelease.orEmpty()})".filter { it in ' '..'~' }

    val value: String by lazy { format(BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE, Build.VERSION.RELEASE) }
}
