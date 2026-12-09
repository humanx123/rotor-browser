package io.github.humanx123.rotorbrowser

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.provider.MediaStore
import android.text.TextUtils
import android.util.Log
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.HttpAuthHandler
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebViewDatabase
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.PopupMenu
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

@Suppress("DEPRECATION")
class MainActivity : Activity(), TorController.Listener {

    private class Tab(val id: Int, val web: WebView) {
        var title = "New tab"
        var progress = 100
        var failed = false
    }

    private lateinit var settings: NetSettings
    private lateinit var tor: TorController
    private lateinit var route: RouteManager

    private lateinit var address: EditText
    private lateinit var pageProgress: ProgressBar
    private lateinit var statusDot: View
    private lateinit var statusText: TextView
    private lateinit var btnTabs: TextView
    private lateinit var container: FrameLayout
    private lateinit var overlay: View
    private lateinit var overlayTitle: TextView
    private lateinit var overlayText: TextView
    private lateinit var overlayProgress: ProgressBar

    private val tabs = mutableListOf<Tab>()
    private var active: Tab? = null
    private var nextId = 1
    private var status = RouteStatus(RouteManager.MODE_BLOCKED, "Starting…")
    private var pendingUrl: String? = null
    private val ui = Handler(Looper.getMainLooper())
    private val ticker = object : Runnable {
        override fun run() {
            renderStatus()
            ui.postDelayed(this, 1000)
        }
    }

    // ---- lifecycle --------------------------------------------------------

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        bindViews()
        settings = Prefs.load(this)
        tor = TorController(applicationContext, this)
        route = RouteManager(tor, { settings }, { st ->
            status = st
            renderStatus()
        }, { clearBrowsingData(false) })

        wipeLeftovers()
        pendingUrl = intent?.takeIf { it.action == Intent.ACTION_VIEW }?.dataString

        // Fail-closed: the blackhole proxy is in place before any WebView exists.
        route.apply {
            if (!route.supported && settings.mode != Mode.DIRECT) {
                AlertDialog.Builder(this)
                    .setTitle("WebView update needed")
                    .setMessage("This device's Android System WebView cannot be forced through a proxy, so browsing stays blocked to protect your IP. Update \"Android System WebView\" from the Play Store and reopen Rotor.")
                    .setPositiveButton("OK", null)
                    .show()
            }
            createTab(null)
            startNetwork()
        }
        ui.post(ticker)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val url = intent.takeIf { it.action == Intent.ACTION_VIEW }?.dataString ?: return
        if (isUsable()) createTab(url) else pendingUrl = url
    }

    override fun onDestroy() {
        ui.removeCallbacksAndMessages(null)
        route.stop()
        tor.stop()
        for (t in tabs) {
            container.removeView(t.web)
            t.web.destroy()
        }
        tabs.clear()
        clearBrowsingData(true)
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_SETTINGS) applySettings(Prefs.load(this))
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val w = active?.web
        when {
            address.hasFocus() -> {
                address.clearFocus()
                hideKeyboard()
                renderAddress()
            }
            w != null && w.canGoBack() -> w.goBack()
            tabs.size > 1 -> closeTab(active!!)
            else -> super.onBackPressed()
        }
    }

    // ---- network ----------------------------------------------------------

    private fun startNetwork() {
        if (settings.mode == Mode.TOR) {
            showOverlay(true, 0, "Starting Tor")
            tor.start(settings)
        } else {
            tor.stop()
            showOverlay(false)
            route.apply { reloadFailed() }
        }
    }

    private fun applySettings(next: NetSettings) {
        val before = settings
        settings = next
        val modeChanged = before.mode != next.mode
        val torConfChanged = before.exitCountry != next.exitCountry || before.torSocksPorts != next.torSocksPorts
        tabs.forEach { configureSettings(it.web.settings) }
        when {
            modeChanged -> {
                if (next.mode == Mode.TOR) {
                    route.apply { startNetwork() } // blocks first, then boots Tor
                } else {
                    startNetwork()
                }
            }
            next.mode == Mode.TOR && torConfChanged -> {
                route.apply()
                tor.reconfigure(next) { route.apply { reloadFailed() } }
            }
            else -> route.apply()
        }
        if (before.blockWebRTC != next.blockWebRTC) {
            toast("WebRTC setting applies to new tabs")
        }
    }

    override fun onTorProgress(progress: Int, summary: String) {
        if (settings.mode == Mode.TOR && !tor.ready) showOverlay(true, progress, summary)
        renderStatus()
    }

    override fun onTorReady(ports: List<Int>) {
        Log.i(TAG, "Tor ready, SOCKS ports $ports")
        showOverlay(false)
        route.apply {
            pendingUrl?.let {
                pendingUrl = null
                createTab(it)
            }
            reloadFailed()
        }
    }

    override fun onTorLost(reason: String) {
        if (settings.mode != Mode.TOR) return
        route.apply()
        showOverlay(true, 0, reason)
        overlayTitle.text = "Tor disconnected"
    }

    private fun isUsable() = !route.isBlocked

    private fun reloadFailed() {
        tabs.filter { it.failed }.forEach {
            it.failed = false
            it.web.reload()
        }
    }

    // ---- tabs -------------------------------------------------------------

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureSettings(ws: WebSettings) {
        ws.javaScriptEnabled = settings.javascript
        ws.domStorageEnabled = true
        ws.allowFileAccess = false
        ws.allowContentAccess = false
        ws.setGeolocationEnabled(false)
        ws.saveFormData = false
        ws.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        ws.setSupportMultipleWindows(true)
        ws.javaScriptCanOpenWindowsAutomatically = false
        ws.builtInZoomControls = true
        ws.displayZoomControls = false
        ws.loadWithOverviewMode = true
        ws.useWideViewPort = true
        ws.mediaPlaybackRequiresUserGesture = true
        ws.userAgentString = genericUserAgent(ws.userAgentString)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ws.safeBrowsingEnabled = false
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun createTab(url: String?, activate: Boolean = true): Tab {
        val web = WebView(this)
        val tab = Tab(nextId++, web)
        web.setBackgroundColor(getColor(R.color.bg))
        configureSettings(web.settings)
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false)

        if (settings.blockWebRTC && WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(web, BLOCK_WEBRTC_JS, setOf("*"))
        }

        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val scheme = request.url.scheme?.lowercase()
                if (scheme == "http" || scheme == "https" || scheme == "about" || scheme == "data" || scheme == "blob") return false
                // intent:, market:, tel: … would hand off to apps that do not use the tunnel.
                toast("Blocked external link ($scheme:) to protect your IP")
                return true
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                tab.failed = false
                tab.progress = 0
                if (tab === active) renderTabChrome()
            }

            override fun onPageFinished(view: WebView, url: String?) {
                tab.progress = 100
                if (tab === active) renderTabChrome()
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: android.webkit.WebResourceError) {
                if (request.isForMainFrame) tab.failed = true
            }

            override fun onReceivedHttpAuthRequest(view: WebView, handler: HttpAuthHandler, host: String?, realm: String?) {
                val p = route.activeProxy
                if (p != null && p.username.isNotEmpty() && p.host.equals(host, true)) {
                    handler.proceed(p.username, p.password)
                } else {
                    askHttpAuth(handler, host, realm)
                }
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                if (tab === active) renderTabChrome()
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                tab.progress = newProgress
                if (tab === active) renderTabChrome()
            }

            override fun onReceivedTitle(view: WebView, title: String?) {
                tab.title = title?.takeIf { it.isNotBlank() } ?: "Untitled"
                if (tab === active) renderTabChrome()
            }

            override fun onPermissionRequest(request: PermissionRequest) = request.deny()

            override fun onGeolocationPermissionsShowPrompt(origin: String?, callback: GeolocationPermissions.Callback) {
                callback.invoke(origin, false, false)
            }

            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
                if (!isUserGesture) return false
                val child = createTab(BLANK)
                (resultMsg.obj as WebView.WebViewTransport).webView = child.web
                resultMsg.sendToTarget()
                return true
            }

            override fun onCloseWindow(window: WebView) {
                tabs.firstOrNull { it.web === window }?.let { closeTab(it) }
            }
        }

        web.setDownloadListener { dlUrl, ua, contentDisposition, mime, _ ->
            download(dlUrl, ua, contentDisposition, mime)
        }

        web.layoutParams = FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        web.visibility = View.GONE
        container.addView(web)
        tabs.add(tab)
        when (url) {
            BLANK -> Unit
            null -> loadNewTab(web)
            else -> web.loadUrl(url, EXTRA_HEADERS)
        }
        if (activate) activate(tab) else renderTabChrome()
        return tab
    }

    private fun loadNewTab(web: WebView) {
        web.loadDataWithBaseURL(null, newTabHtml(), "text/html", "utf-8", null)
    }

    private fun activate(tab: Tab) {
        active = tab
        for (t in tabs) t.web.visibility = if (t === tab) View.VISIBLE else View.GONE
        renderTabChrome()
    }

    private fun closeTab(tab: Tab) {
        val i = tabs.indexOf(tab)
        if (i < 0) return
        tabs.removeAt(i)
        container.removeView(tab.web)
        tab.web.destroy()
        if (tabs.isEmpty()) createTab(null)
        else if (active === tab) activate(tabs[(i - 1).coerceAtLeast(0)])
        else renderTabChrome()
    }

    private fun showTabs() {
        val list = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(8), dp(8), dp(8), dp(8))
        }
        val dialog = AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_NoActionBar)
            .setTitle("Tabs (${tabs.size})")
            .setView(ScrollView(this).apply { addView(list) })
            .setPositiveButton("New tab") { _, _ -> createTab(null) }
            .setNegativeButton("Close", null)
            .create()
        for (t in tabs.toList()) {
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(12), dp(10), dp(4), dp(10))
                if (t === active) setBackgroundColor(getColor(R.color.panel))
            }
            val label = TextView(this).apply {
                val u = displayUrl(t.web.url)
                text = if (u.isEmpty()) t.title else "${t.title}\n$u"
                setTextColor(getColor(R.color.text))
                textSize = 14f
                maxLines = 2
                ellipsize = TextUtils.TruncateAt.END
                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                setOnClickListener {
                    activate(t)
                    dialog.dismiss()
                }
            }
            val close = TextView(this).apply {
                text = "✕"
                textSize = 18f
                setTextColor(getColor(R.color.muted))
                setPadding(dp(14), dp(4), dp(14), dp(4))
                contentDescription = "Close tab"
                setOnClickListener {
                    closeTab(t)
                    list.removeView(row)
                    dialog.setTitle("Tabs (${tabs.size})")
                }
            }
            row.addView(label)
            row.addView(close)
            list.addView(row)
        }
        dialog.show()
    }

    // ---- actions ----------------------------------------------------------

    private fun bindViews() {
        address = findViewById(R.id.address)
        pageProgress = findViewById(R.id.pageProgress)
        statusDot = findViewById(R.id.statusDot)
        statusText = findViewById(R.id.statusText)
        btnTabs = findViewById(R.id.btnTabs)
        container = findViewById(R.id.webContainer)
        overlay = findViewById(R.id.overlay)
        overlayTitle = findViewById(R.id.overlayTitle)
        overlayText = findViewById(R.id.overlayText)
        overlayProgress = findViewById(R.id.overlayProgress)

        findViewById<View>(R.id.btnBack).setOnClickListener { active?.web?.takeIf { it.canGoBack() }?.goBack() }
        findViewById<View>(R.id.btnForward).setOnClickListener { active?.web?.takeIf { it.canGoForward() }?.goForward() }
        findViewById<View>(R.id.btnReload).setOnClickListener {
            val w = active?.web ?: return@setOnClickListener
            if ((active?.progress ?: 100) < 100) w.stopLoading() else w.reload()
        }
        btnTabs.setOnClickListener { showTabs() }
        findViewById<View>(R.id.btnMenu).setOnClickListener { showMenu(it) }
        findViewById<View>(R.id.btnRotate).setOnClickListener { rotateNow() }
        findViewById<View>(R.id.statusBar).setOnClickListener { route.checkIp() }

        address.setOnEditorActionListener { _, actionId, event ->
            val enter = event?.keyCode == KeyEvent.KEYCODE_ENTER && event.action == KeyEvent.ACTION_DOWN
            if (actionId == EditorInfo.IME_ACTION_GO || enter) {
                go(address.text.toString())
                true
            } else false
        }
        address.setOnFocusChangeListener { _, has -> if (!has) renderAddress() }
    }

    private fun go(input: String) {
        val s = input.trim()
        if (s.isEmpty()) return
        val w = active?.web ?: createTab(null).web
        w.loadUrl(toUrl(s, settings.searchUrl), EXTRA_HEADERS)
        address.clearFocus()
        hideKeyboard()
        w.requestFocus()
    }

    private fun rotateNow() {
        if (settings.mode == Mode.DIRECT) {
            toast("Direct mode has no exit to rotate")
            return
        }
        if (route.isBlocked) {
            toast("Tunnel not ready yet")
            return
        }
        route.rotate("manual")
        toast(if (settings.mode == Mode.TOR) "Switched to a new Tor circuit" else "Switched to the next proxy")
    }

    private fun newIdentity() {
        for (t in tabs) {
            container.removeView(t.web)
            t.web.destroy()
        }
        tabs.clear()
        active = null
        clearBrowsingData(true)
        route.rotate("new identity")
        createTab(null)
        toast("New identity: data wiped, new exit")
    }

    private fun showMenu(anchor: View) {
        val m = PopupMenu(this, anchor)
        m.menu.add(0, 1, 0, "New tab")
        m.menu.add(0, 2, 0, "New identity (wipe everything)")
        m.menu.add(0, 3, 0, "New IP now")
        m.menu.add(0, 4, 0, "Check my IP")
        m.menu.add(0, 5, 0, "Open check.torproject.org")
        m.menu.add(0, 6, 0, "Share page link")
        m.menu.add(0, 7, 0, "Settings")
        m.menu.add(0, 8, 0, "Close and wipe")
        m.setOnMenuItemClickListener {
            when (it.itemId) {
                1 -> createTab(null)
                2 -> newIdentity()
                3 -> rotateNow()
                4 -> route.checkIp()
                5 -> createTab("https://check.torproject.org/")
                6 -> active?.web?.url?.takeIf { u -> u.startsWith("http") }?.let { u ->
                    startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, u), "Share link"))
                }
                7 -> startActivityForResult(Intent(this, SettingsActivity::class.java), REQ_SETTINGS)
                8 -> finishAndRemoveTask()
            }
            true
        }
        m.show()
    }

    private fun askHttpAuth(handler: HttpAuthHandler, host: String?, realm: String?) {
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(8), dp(20), 0)
        }
        val user = EditText(this).apply { hint = "Username" }
        val pass = EditText(this).apply {
            hint = "Password"
            inputType = EditorInfo.TYPE_CLASS_TEXT or EditorInfo.TYPE_TEXT_VARIATION_PASSWORD
        }
        box.addView(user)
        box.addView(pass)
        AlertDialog.Builder(this)
            .setTitle("Sign in to $host")
            .setMessage(realm)
            .setView(box)
            .setPositiveButton("Sign in") { _, _ -> handler.proceed(user.text.toString(), pass.text.toString()) }
            .setNegativeButton("Cancel") { _, _ -> handler.cancel() }
            .setOnCancelListener { handler.cancel() }
            .show()
    }

    // ---- downloads (always through the tunnel, never DownloadManager) ------

    private fun download(url: String, ua: String?, contentDisposition: String?, mime: String?) {
        if (!url.startsWith("http")) {
            toast("This download type is not supported")
            return
        }
        val proxy = route.javaProxy()
        if (proxy == null) {
            toast("Tunnel not ready — download blocked")
            return
        }
        val name = URLUtil.guessFileName(url, contentDisposition, mime)
        val cookie = CookieManager.getInstance().getCookie(url)
        toast("Downloading $name through the tunnel…")
        thread(name = "rotor-download") {
            val result = try {
                val c = URL(url).openConnection(proxy) as HttpURLConnection
                c.connectTimeout = 60_000
                c.readTimeout = 60_000
                ua?.let { c.setRequestProperty("User-Agent", genericUserAgent(it)) }
                cookie?.let { c.setRequestProperty("Cookie", it) }
                if (c.responseCode !in 200..299) throw IllegalStateException("HTTP ${c.responseCode}")
                val type = mime?.takeIf { it.isNotBlank() } ?: c.contentType ?: "application/octet-stream"
                val (out, where) = openDownload(name, type)
                c.inputStream.use { input -> out.use { input.copyTo(it) } }
                "Saved to $where"
            } catch (e: Exception) {
                "Download failed: ${e.message}"
            }
            ui.post { toast(result) }
        }
    }

    private fun openDownload(name: String, mime: String): Pair<OutputStream, String> {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, mime)
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Rotor")
            }
            val uri: Uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("cannot create file")
            return contentResolver.openOutputStream(uri)!! to "Downloads/Rotor/$name"
        }
        val dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: filesDir
        val f = File(dir, name)
        return FileOutputStream(f) to f.absolutePath
    }

    // ---- data wiping --------------------------------------------------------

    private fun clearBrowsingData(everything: Boolean) {
        CookieManager.getInstance().removeAllCookies(null)
        CookieManager.getInstance().flush()
        WebStorage.getInstance().deleteAllData()
        WebViewDatabase.getInstance(this).clearHttpAuthUsernamePassword()
        for (t in tabs) {
            t.web.clearCache(true)
            t.web.clearFormData()
        }
        if (everything) {
            File(cacheDir, "WebView").deleteRecursively()
            File(cacheDir, "org.chromium.android_webview").deleteRecursively()
        }
    }

    /** Removes anything a previous crash may have left behind. */
    private fun wipeLeftovers() {
        clearBrowsingData(true)
    }

    // ---- rendering ----------------------------------------------------------

    private fun renderTabChrome() {
        btnTabs.text = tabs.size.toString()
        val t = active ?: return
        pageProgress.visibility = if (t.progress in 0..99) View.VISIBLE else View.INVISIBLE
        pageProgress.progress = t.progress
        findViewById<TextView>(R.id.btnReload).text = if (t.progress in 0..99) "✕" else "↻"
        if (!address.hasFocus()) renderAddress()
    }

    private fun renderAddress() {
        address.setText(displayUrl(active?.web?.url))
    }

    private fun displayUrl(url: String?): String {
        if (url == null || url == "about:blank" || url.startsWith("data:")) return ""
        return url
    }

    private fun renderStatus() {
        val st = status
        val (color, text) = when {
            settings.mode == Mode.TOR && !tor.ready -> R.color.warn to "Connecting to Tor… ${tor.progress}% · traffic blocked"
            st.mode == RouteManager.MODE_BLOCKED -> R.color.bad to st.label
            st.mode == RouteManager.MODE_DIRECT -> R.color.bad to st.label + ipSuffix(st)
            else -> R.color.ok to st.label + ipSuffix(st) + countdown(st)
        }
        statusDot.backgroundTintList = ColorStateList.valueOf(getColor(color))
        statusText.text = text
    }

    private fun ipSuffix(st: RouteStatus): String = when {
        st.checking -> " · checking IP…"
        st.ip != null && st.ip.isNotEmpty() -> " · ${st.ip}" + if (st.isTor == true) " ✓Tor" else ""
        st.ipError != null -> " · IP check failed"
        else -> ""
    }

    private fun countdown(st: RouteStatus): String {
        val next = st.nextRotation ?: return ""
        val s = ((next - System.currentTimeMillis()) / 1000).coerceAtLeast(0)
        return " · ↻ %d:%02d".format(s / 60, s % 60)
    }

    private fun showOverlay(show: Boolean, progress: Int = 0, summary: String = "") {
        overlay.visibility = if (show) View.VISIBLE else View.GONE
        if (show) {
            overlayTitle.text = "Connecting to Tor"
            overlayProgress.progress = progress
            overlayText.text = "$progress% · $summary"
        }
    }

    // ---- helpers ------------------------------------------------------------

    private fun newTabHtml(): String {
        val search = settings.searchUrl.replace("\\", "\\\\").replace("'", "\\'")
        return NEWTAB_HTML.replace("__SEARCH__", search)
    }

    private fun hideKeyboard() {
        (getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).hideSoftInputFromWindow(address.windowToken, 0)
    }

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    companion object {
        private const val TAG = "Rotor"
        private const val REQ_SETTINGS = 7
        private const val BLANK = "about:blank#popup"
        private val EXTRA_HEADERS = mapOf("DNT" to "1", "Sec-GPC" to "1")

        /** Chrome's reduced UA: hides the device model and the "wv" WebView marker. */
        fun genericUserAgent(current: String): String {
            val major = Regex("Chrome/(\\d+)").find(current)?.groupValues?.get(1) ?: "130"
            return "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/$major.0.0.0 Mobile Safari/537.36"
        }

        /** Runs before any page script: removes the APIs that can reveal the real IP over UDP. */
        private const val BLOCK_WEBRTC_JS = """
(function () {
  var names = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceCandidate', 'RTCSessionDescription', 'RTCRtpSender', 'RTCRtpReceiver'];
  for (var i = 0; i < names.length; i++) {
    try { Object.defineProperty(window, names[i], { value: undefined, writable: false, configurable: false }); } catch (e) {}
  }
  try { if (navigator.mediaDevices) Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: false }); } catch (e) {}
})();
"""

        private const val NEWTAB_HTML = """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>New tab</title>
<style>
html,body{margin:0;min-height:100%;background:#0f1115;color:#e6e9ef;font-family:system-ui,Roboto,sans-serif}
main{min-height:100vh;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;gap:18px;padding:0 22px;box-sizing:border-box}
.logo{width:72px;height:72px;border-radius:20px;background:linear-gradient(135deg,#7c5cff,#2dd4bf);display:grid;place-items:center;font-size:38px;font-weight:800;color:#fff}
h1{margin:0;font-size:27px;letter-spacing:-.5px}
p{margin:0;color:#8b93a3;max-width:480px;line-height:1.5;font-size:14px}
form{display:flex;width:100%;max-width:520px;background:#161a21;border:1px solid #2b3240;border-radius:24px;overflow:hidden}
form:focus-within{border-color:#7c5cff}
input{flex:1;min-width:0;background:none;border:0;color:inherit;font:inherit;font-size:16px;padding:13px 18px;outline:none}
button{background:#7c5cff;color:#fff;border:0;font:inherit;font-weight:600;padding:0 18px}
ul{list-style:none;padding:0;margin:0;display:flex;gap:8px;justify-content:center;flex-wrap:wrap}
li{background:#161a21;border:1px solid #2b3240;border-radius:999px;padding:6px 11px;font-size:12px;color:#b8bfcc}
</style></head>
<body><main>
<div class="logo">R</div>
<h1>Rotor Browser</h1>
<p>Your traffic leaves through Tor or your VPN pool, and the exit IP rotates automatically. Cookies, cache and history are wiped when you close the app.</p>
<form id="f"><input id="q" placeholder="Search privately" aria-label="Search" autocomplete="off"><button type="submit">Search</button></form>
<ul><li>WebRTC leak protection</li><li>Remote DNS through the tunnel</li><li>Fail-closed kill switch</li><li>No Safe Browsing pings</li></ul>
</main>
<script>
document.getElementById('f').addEventListener('submit', function (e) {
  e.preventDefault();
  var v = document.getElementById('q').value.trim();
  if (v) location.href = '__SEARCH__'.replace('%s', encodeURIComponent(v));
});
</script>
</body></html>"""
    }
}
