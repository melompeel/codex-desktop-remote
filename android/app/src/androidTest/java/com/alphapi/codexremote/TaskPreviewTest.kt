package com.alphapi.codexremote

import android.util.Base64
import android.webkit.WebView
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import androidx.activity.ComponentActivity
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import java.io.File
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class TaskPreviewTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun largeStandaloneHtmlRunsInlineControlsWithoutNetworkOrFileAccess() {
        val file = File.createTempFile("day-cycle", ".html", compose.activity.cacheDir)
        file.writeText(
            "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>" +
                "<!--" + "a".repeat(2_500_000) + "-->" +
                "<canvas width=786 height=1704 style='height:61svh;width:auto;display:block'></canvas>" +
                "<button onclick=\"document.title='播放'\">play</button>" +
                "<script>document.title='ready'</script>",
        )
        lateinit var web: WebView
        try {
            compose.setContent {
                AndroidView(
                    factory = { createHtmlPreview(it, file).also { view -> web = view } },
                    modifier = Modifier.fillMaxSize(),
                    onRelease = { it.destroy() },
                )
            }
            compose.waitUntil(12_000) { compose.runOnIdle { web.title == "ready" } }
            val results = LinkedBlockingQueue<String>()
            compose.runOnIdle {
                assertTrue(web.settings.blockNetworkLoads)
                assertFalse(web.settings.allowFileAccess)
                assertFalse(web.settings.allowContentAccess)
                web.evaluateJavascript("document.querySelector('button').click(); document.title") {
                    results.offer(it)
                }
            }
            assertEquals("\"播放\"", results.poll(3, TimeUnit.SECONDS))
            // The canvas backing store can be full size while the CSS box is 0 x 0.
            compose.runOnIdle {
                web.evaluateJavascript(
                    """(() => {
                        const rect = document.querySelector('canvas').getBoundingClientRect();
                        return innerHeight > 0 && rect.width > 0 &&
                            Math.abs(rect.height - innerHeight * 0.61) < 2;
                    })()""",
                ) { results.offer(it) }
            }
            assertEquals("Canvas must occupy 61% of the visible viewport", "true", results.poll(3, TimeUnit.SECONDS))
        } finally {
            file.delete()
        }
    }

    @Test
    fun cachedGifChangesFramesInlineAndInFullscreen() {
        val file = File.createTempFile("preview", ".image", compose.activity.cacheDir)
        // Two solid frames, blue then red. Disk cache names have no GIF suffix.
        file.writeBytes(Base64.decode(
            "R0lGODlhBAAEAIEAAAAA/wAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAGAAAACwAAAAABAAEAAAICQABCBxIsCCAgAAh+QQBGAABACwAAAAABAAEAIH/AAAAAAAAAAAAAAAICQABCBxIsCCAgAA7",
            Base64.DEFAULT,
        ))
        try {
            compose.setContent {
                TimelineImage(TimelineMediaDto("gif", "pillow.gif", "image/gif"), file, false, false, {})
            }
            assertPlaying("timelineImage:gif")
            compose.onNodeWithTag("timelineImage:gif").performClick()
            assertPlaying("expandedImage:gif")
        } finally {
            file.delete()
        }
    }

    private fun assertPlaying(tag: String) {
        compose.waitUntil(5_000) { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }
        val colors = mutableSetOf<String>()
        compose.waitUntil(4_000) {
            val pixels = compose.onNodeWithTag(tag).captureToImage().toPixelMap()
            val center = pixels[pixels.width / 2, pixels.height / 2]
            if (center.blue > .8f && center.red < .2f) colors.add("blue")
            if (center.red > .8f && center.blue < .2f) colors.add("red")
            colors.size == 2
        }
    }
}
