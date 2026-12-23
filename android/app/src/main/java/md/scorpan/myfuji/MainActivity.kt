package md.scorpan.myfuji

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.WebViewAssetLoader

class MainActivity : AppCompatActivity() {

    lateinit var web: WebView
    private lateinit var usb: UsbBridge
    private lateinit var net: NetBridge
    private lateinit var updater: Updater
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    private val pickFile = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val cb = fileCallback ?: return@registerForActivityResult
        fileCallback = null
        val d = r.data
        val uris = mutableListOf<Uri>()
        val clip = d?.clipData
        if (clip != null) for (i in 0 until clip.itemCount) uris.add(clip.getItemAt(i).uri)
        else d?.data?.let { uris.add(it) }
        cb.onReceiveValue(if (r.resultCode == RESULT_OK && uris.isNotEmpty()) uris.toTypedArray() else null)
    }

    private var folderCallback: ((Uri?) -> Unit)? = null
    private val pickTree = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        val cb = folderCallback; folderCallback = null
        cb?.invoke(uri)
    }

    /** Lets the user choose a folder (Storage Access Framework). */
    fun pickFolder(cb: (Uri?) -> Unit) = runOnUiThread {
        folderCallback = cb
        try { pickTree.launch(null) } catch (e: Exception) { folderCallback = null; cb(null) }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        web = WebView(this)
        setContentView(web)

        // Pages are served from https://appassets.androidplatform.net so the app is a secure context
        // and localStorage / IndexedDB keep the user's presets between launches.
        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = false
            mediaPlaybackRequiresUserGesture = false
        }
        web.setBackgroundColor(0xFF0F0F11.toInt())

        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url
                if (u.host == "appassets.androidplatform.net") return false
                startActivity(Intent(Intent.ACTION_VIEW, u))
                return true
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, cb: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = cb
                val accept = params.acceptTypes.flatMap { it.split(",") }.map { it.trim() }.filter { it.isNotEmpty() }
                val mimes = accept.filter { it.contains("/") }
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    // Extensions such as .raf or .cube have no reliable MIME type on Android: show all files then.
                    if (mimes.isNotEmpty() && mimes.size == accept.size) {
                        type = if (mimes.size == 1) mimes[0] else "*/*"
                        if (mimes.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, mimes.toTypedArray())
                    } else type = "*/*"
                    if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                return try { pickFile.launch(intent); true } catch (e: Exception) { fileCallback = null; false }
            }
        }

        usb = UsbBridge(this)
        updater = Updater(this)
        net = NetBridge(this)
        web.addJavascriptInterface(usb, "MyFujiUSB")
        web.addJavascriptInterface(net, "MyFujiNetNative")
        web.addJavascriptInterface(AppBridge(this, updater), "MyFujiApp")

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (web.canGoBack()) web.goBack() else finish()
            }
        })

        if (savedInstanceState == null) web.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")
        else web.restoreState(savedInstanceState)

        updater.check(silent = true)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onDestroy() {
        usb.release()
        net.release()
        super.onDestroy()
    }

    /** Runs a JS snippet on the page from any thread. */
    fun js(code: String) = runOnUiThread { web.evaluateJavascript(code, null) }
}
