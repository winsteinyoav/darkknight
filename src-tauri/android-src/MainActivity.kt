package com.darkknight.app

import android.annotation.SuppressLint
import android.graphics.Color
import android.os.Bundle
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import kotlin.math.roundToInt

class MainActivity : TauriActivity() {
    private lateinit var galleryBridge: AndroidGalleryBridge
    private var attachedWebView: WebView? = null
    private var lastInsetsDp = IntArray(4)

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )

        val permissionLauncher = registerForActivityResult(
            ActivityResultContracts.RequestMultiplePermissions()
        ) { results ->
            galleryBridge.onPermissionsResult(results)
        }

        val openDocsLauncher = registerForActivityResult(
            ActivityResultContracts.StartActivityForResult()
        ) { result ->
            galleryBridge.onOpenDocsResult(result.resultCode, result.data)
        }

        val openTreeLauncher = registerForActivityResult(
            ActivityResultContracts.StartActivityForResult()
        ) { result ->
            galleryBridge.onOpenTreeResult(result.resultCode, result.data)
        }

        val trashSenderLauncher = registerForActivityResult(
            ActivityResultContracts.StartIntentSenderForResult()
        ) { result ->
            galleryBridge.onTrashSenderResult(result.resultCode)
        }

        galleryBridge = AndroidGalleryBridge(
            activity = this,
            permissionLauncher = permissionLauncher,
            openDocsLauncher = openDocsLauncher,
            openTreeLauncher = openTreeLauncher,
            trashSenderLauncher = trashSenderLauncher,
        )

        super.onCreate(savedInstanceState)

        // Wire Android hardware / gesture Back button cleanly into DarkKnight React navigation
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val wv = attachedWebView
                if (wv == null) {
                    moveTaskToBack(true)
                    return
                }
                wv.evaluateJavascript(
                    "(function(){ try { return window.__DK_ANDROID_ON_BACK__ ? String(window.__DK_ANDROID_ON_BACK__()) : 'exit'; } catch(e) { return 'exit'; } })()"
                ) { raw ->
                    val cleaned = raw?.trim()?.trim('"') ?: "exit"
                    if (cleaned != "consumed") {
                        moveTaskToBack(true)
                    }
                }
            }
        })

        // Capture edge-to-edge system bar & display cutout insets so CSS --sat/--sab/--sal/--sar stay exact
        ViewCompat.setOnApplyWindowInsetsListener(window.decorView) { _, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            lastInsetsDp = intArrayOf(
                (bars.top / density).roundToInt(),
                (bars.bottom / density).roundToInt(),
                (bars.left / density).roundToInt(),
                (bars.right / density).roundToInt(),
            )
            pushSafeAreaInsetsToWebView()
            insets
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        attachedWebView = webView
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        webView.settings.domStorageEnabled = true
        webView.settings.allowFileAccess = true
        galleryBridge.attachWebView(webView)
        webView.addJavascriptInterface(galleryBridge, "DarkKnightAndroid")
        // Re-apply safe-area CSS vars after initial load and layout settling
        webView.post { pushSafeAreaInsetsToWebView() }
        webView.postDelayed({ pushSafeAreaInsetsToWebView() }, 450)
        webView.postDelayed({ pushSafeAreaInsetsToWebView() }, 1500)
    }

    private fun pushSafeAreaInsetsToWebView() {
        val wv = attachedWebView ?: return
        val top = lastInsetsDp[0]
        val bottom = lastInsetsDp[1]
        val left = lastInsetsDp[2]
        val right = lastInsetsDp[3]
        val js = """
            (function(){
              var r = document.documentElement;
              if (!r) return;
              r.style.setProperty('--sat', '${top}px');
              r.style.setProperty('--sab', '${bottom}px');
              r.style.setProperty('--sal', '${left}px');
              r.style.setProperty('--sar', '${right}px');
              r.setAttribute('data-android-native', '1');
            })();
        """.trimIndent()
        runOnUiThread {
            try {
                wv.evaluateJavascript(js, null)
            } catch (_: Exception) {
            }
        }
    }
}
