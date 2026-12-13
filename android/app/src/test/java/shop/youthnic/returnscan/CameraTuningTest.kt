package shop.youthnic.returnscan

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import shop.youthnic.returnscan.util.CameraTuning

class CameraTuningTest {

    @Test
    fun testResolutions() {
        assertEquals(1280 to 720, CameraTuning.HD)
        assertEquals(1920 to 1080, CameraTuning.FULL_HD)
        assertEquals(CameraTuning.HD, CameraTuning.PREVIEW)
        assertEquals(CameraTuning.HD, CameraTuning.analysisSize(sharp = false))
        assertEquals(CameraTuning.FULL_HD, CameraTuning.analysisSize(sharp = true))
    }

    @Test
    fun testPickFpsRange() {
        val ranges = listOf(
            15 to 15,
            15 to 24,
            15 to 30,
            30 to 30
        )
        val picked = CameraTuning.pickFpsRange(ranges)
        assertNotNull(picked)
        assertEquals(15 to 24, picked)
    }

    @Test
    fun testPickFpsRangeWhenNoMatchingUpper() {
        val ranges = listOf(
            30 to 30,
            60 to 60
        )
        val picked = CameraTuning.pickFpsRange(ranges)
        assertNull(picked)
    }

    @Test
    fun steadyVideoFpsPrefersAFixed30() {
        // The API 30 emulator's list; a LEGACY camera's quirk would otherwise pick 5-30.
        assertEquals(30 to 30, CameraTuning.steadyVideoFpsRange(listOf(15 to 15, 5 to 30, 15 to 30, 30 to 30)))
        assertEquals(30 to 30, CameraTuning.steadyVideoFpsRange(listOf(7 to 30, 30 to 30, 60 to 60)))
    }

    @Test
    fun steadyVideoFpsTakesTheHighestFloorWithoutAFixed30() {
        assertEquals(24 to 24, CameraTuning.steadyVideoFpsRange(listOf(7 to 30, 15 to 30, 24 to 24)))
        assertEquals(15 to 30, CameraTuning.steadyVideoFpsRange(listOf(7 to 30, 15 to 30)))
    }

    @Test
    fun steadyVideoFpsKeepsTheCameraOwnUnits() {
        // Some LEGACY cameras list fps x1000; the request must use the camera's own numbers.
        assertEquals(30000 to 30000, CameraTuning.steadyVideoFpsRange(listOf(7000 to 30000, 30000 to 30000)))
    }

    @Test
    fun steadyVideoFpsLeavesCameraXChoiceWhenNothingFits() {
        assertNull(CameraTuning.steadyVideoFpsRange(listOf(60 to 60, 30 to 60)))
        assertNull(CameraTuning.steadyVideoFpsRange(emptyList()))
    }

    @Test
    fun testDescribe() {
        val text = CameraTuning.describe(1280, 720, 15 to 24)
        assertEquals("1280×720 · up to 24 fps", text)

        val textNoFps = CameraTuning.describe(1280, 720, null)
        assertEquals("1280×720", textNoFps)
    }
}
