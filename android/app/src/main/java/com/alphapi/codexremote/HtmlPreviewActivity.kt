package com.alphapi.codexremote

import android.annotation.SuppressLint
import android.content.Context
import android.os.Bundle
import android.view.ViewGroup.LayoutParams
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.viewinterop.AndroidView
import java.io.File

class HtmlPreviewActivity : ComponentActivity() {
    companion object {
        const val FILE_NAME = "preview_name"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val name = intent.getStringExtra(FILE_NAME).orEmpty()
        val directory = File(cacheDir, "remote_files")
        val file = File(directory, name)
        if (file.canonicalFile.parentFile != directory.canonicalFile ||
            file.extension.lowercase() !in setOf("htm", "html") || !file.isFile
        ) {
            finish()
            return
        }
        setContent {
            MaterialTheme {
                Column(Modifier.fillMaxSize().safeDrawingPadding()) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        TextButton(onClick = { finish() }) { Text("返回对话") }
                        Text(name.substringAfter('-'), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    AndroidView(
                        factory = { createHtmlPreview(it, file) },
                        modifier = Modifier.fillMaxSize(),
                        onRelease = { it.stopLoading(); it.destroy() },
                    )
                }
            }
        }
    }
}

private const val PREVIEW_URL = "https://preview.invalid/index.html"
private const val PREVIEW_POLICY = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; " +
    "style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; " +
    "base-uri 'none'; form-action 'none'"

// Only an explicit tap opens an interactive document. Serve the single downloaded
// file as a stream, with an opaque origin and no access to the Bridge or local files.
@SuppressLint("SetJavaScriptEnabled")
internal fun createHtmlPreview(context: Context, file: File): WebView = WebView(context).apply {
    // WebView treats WRAP_CONTENT as an unbounded page even when Compose
    // measures it at full size. That makes CSS viewport heights (svh) zero.
    layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
    settings.apply {
        allowFileAccess = false
        allowContentAccess = false
        blockNetworkLoads = true
        domStorageEnabled = false
        javaScriptCanOpenWindowsAutomatically = false
        javaScriptEnabled = true
        setSupportZoom(true)
        builtInZoomControls = true
        displayZoomControls = false
        useWideViewPort = true
        loadWithOverviewMode = true
    }
    setDownloadListener { _, _, _, _, _ -> }
    webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
            if (request.isForMainFrame && request.method == "GET" && request.url.toString() == PREVIEW_URL) {
                val stream = runCatching { file.inputStream() }.getOrNull()
                if (stream != null) return WebResourceResponse(
                    "text/html", "UTF-8", 200, "OK",
                    mapOf("Content-Security-Policy" to PREVIEW_POLICY, "Cache-Control" to "no-store"),
                    stream,
                )
            }
            return WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", emptyMap(), null)
        }
    }
    loadUrl(PREVIEW_URL)
}
