package shop.youthnic.returnscan

import org.junit.Assert.assertEquals
import org.junit.Test
import shop.youthnic.returnscan.data.AppUserAgent

/** The server reads the app version from this User-Agent (server/auth.ts parseDeviceName), so its shape is a contract. */
class AppUserAgentTest {

    @Test
    fun namesTheAppVersionAndAndroidRelease() {
        assertEquals("ReturnScan/1.0.100 (10100; Android 14)", AppUserAgent.format("1.0.100", 10100, "14"))
    }

    @Test
    fun dropsCharactersOkHttpWouldRejectInAHeader() {
        assertEquals("ReturnScan/1.0.100 (10100; Android 14)", AppUserAgent.format("1.0.100", 10100, "14é\n"))
        assertEquals("ReturnScan/1.0.100 (10100; Android )", AppUserAgent.format("1.0.100", 10100, null))
    }
}
