package io.github.humanx123.rotorbrowser

import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.net.Authenticator
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.PasswordAuthentication
import java.net.Proxy
import java.net.URL
import java.util.concurrent.Executor
import kotlin.concurrent.thread

data class RouteStatus(
    val mode: String,
    val label: String,
    val ip: String? = null,
    val isTor: Boolean? = null,
    val ipError: String? = null,
    val checking: Boolean = false,
    val nextRotation: Long? = null
)

/**
 * Decides which upstream the WebView uses (process-wide proxy override) and
 * rotates it on a timer. Fail-closed: whenever the chosen upstream is not
 * ready, traffic goes to a dead proxy instead of a direct connection.
 */
class RouteManager(
    private val tor: TorController,
    private val settings: () -> NetSettings,
    private val onChange: (RouteStatus) -> Unit,
    private val onClearData: () -> Unit
) {
    private data class Route(val mode: String, val label: String, val rule: String?, val proxy: ProxyEntry? = null, val torPort: Int = 0)

    private val main = Handler(Looper.getMainLooper())
    private val mainExec = Executor { main.post(it) }
    private var torIndex = 0
    private var proxyIndex = 0
    private var current = Route(MODE_BLOCKED, "Blocked", BLACKHOLE)
    private var status = RouteStatus(MODE_BLOCKED, "Blocked")
    private var nextRotation: Long? = null
    private var ipToken = 0
    private val rotateTask = Runnable { rotate("timer") }

    val supported: Boolean get() = WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)
    val isBlocked: Boolean get() = current.mode == MODE_BLOCKED
    val activeProxy: ProxyEntry? get() = current.proxy

    init {
        // Lets java.net (IP check, downloads) authenticate to HTTP proxies of the pool.
        Authenticator.setDefault(object : Authenticator() {
            override fun getPasswordAuthentication(): PasswordAuthentication? {
                val p = current.proxy ?: return null
                if (requestorType != RequestorType.PROXY || p.username.isEmpty()) return null
                return PasswordAuthentication(p.username, p.password.toCharArray())
            }
        })
    }

    private fun routeFor(s: NetSettings): Route = when (s.mode) {
        Mode.DIRECT -> Route(MODE_DIRECT, "Direct — no protection", null)
        Mode.PROXIES -> {
            val pool = s.proxyPool
            if (pool.isEmpty()) {
                Route(MODE_BLOCKED, "No proxies configured — blocked", BLACKHOLE)
            } else {
                val i = proxyIndex % pool.size
                val p = pool[i]
                Route(MODE_PROXIES, "VPN proxy ${i + 1}/${pool.size} · ${p.host}", p.rule, proxy = p)
            }
        }
        Mode.TOR -> {
            val ports = tor.socksPorts
            if (!tor.ready || ports.isEmpty()) {
                Route(MODE_BLOCKED, "Waiting for Tor — blocked", BLACKHOLE)
            } else {
                val i = torIndex % ports.size
                Route(MODE_TOR, "Tor circuit ${i + 1}/${ports.size}", "socks5://127.0.0.1:${ports[i]}", torPort = ports[i])
            }
        }
    }

    /** Points every WebView at the current upstream. */
    fun apply(done: (() -> Unit)? = null) {
        val next = routeFor(settings())
        if (!supported) {
            current = Route(MODE_BLOCKED, "WebView too old for proxying — update Android System WebView", BLACKHOLE)
            publish(RouteStatus(current.mode, current.label))
            done?.invoke()
            return
        }
        val after = Runnable {
            current = next
            ipToken++
            reschedule()
            publish(RouteStatus(next.mode, next.label, nextRotation = nextRotation))
            if (next.mode != MODE_BLOCKED) checkIp()
            done?.invoke()
        }
        val pc = ProxyController.getInstance()
        if (next.rule == null) {
            pc.clearProxyOverride(mainExec, after)
            return
        }
        try {
            pc.setProxyOverride(config(next.rule), mainExec, after)
        } catch (e: IllegalArgumentException) {
            // Some WebView builds only accept "socks://" (Chromium maps it to SOCKS5).
            Log.w(TAG, "proxy rule rejected: ${next.rule}", e)
            try {
                pc.setProxyOverride(config(next.rule.replace(Regex("^socks5://"), "socks://")), mainExec, after)
            } catch (e2: Exception) {
                pc.setProxyOverride(config(BLACKHOLE_FALLBACK), mainExec) {
                    current = Route(MODE_BLOCKED, "Proxy rule rejected — blocked", BLACKHOLE_FALLBACK)
                    publish(RouteStatus(current.mode, current.label))
                    done?.invoke()
                }
            }
        }
    }

    private fun config(rule: String) = ProxyConfig.Builder()
        .addProxyRule(rule)
        .build()

    fun rotate(reason: String) {
        val s = settings()
        Log.i(TAG, "rotate ($reason)")
        when {
            s.mode == Mode.TOR && tor.ready -> {
                torIndex++
                tor.newIdentity { }
            }
            s.mode == Mode.PROXIES -> proxyIndex++
        }
        if (s.clearOnRotate) onClearData()
        apply()
    }

    private fun reschedule() {
        main.removeCallbacks(rotateTask)
        val s = settings()
        if (s.rotateSeconds > 0 && s.mode != Mode.DIRECT) {
            main.postDelayed(rotateTask, s.rotateSeconds * 1000L)
            nextRotation = System.currentTimeMillis() + s.rotateSeconds * 1000L
        } else {
            nextRotation = null
        }
    }

    /** java.net proxy matching the WebView route; null while blocked. */
    fun javaProxy(): Proxy? {
        val r = current
        return when (r.mode) {
            MODE_DIRECT -> Proxy.NO_PROXY
            MODE_TOR -> Proxy(Proxy.Type.SOCKS, InetSocketAddress("127.0.0.1", r.torPort))
            MODE_PROXIES -> r.proxy?.let {
                Proxy(if (it.isSocks) Proxy.Type.SOCKS else Proxy.Type.HTTP, InetSocketAddress(it.host, it.port))
            }
            else -> null
        }
    }

    fun checkIp() {
        val proxy = javaProxy() ?: return
        val token = ++ipToken
        publish(status.copy(checking = true, ip = null, isTor = null, ipError = null))
        thread(name = "rotor-ipcheck") {
            var ip: String? = null
            var isTor: Boolean? = null
            var err: String? = null
            try {
                val c = URL(IP_API).openConnection(proxy) as HttpURLConnection
                c.connectTimeout = 30_000
                c.readTimeout = 30_000
                c.useCaches = false
                val body = c.inputStream.bufferedReader().use { it.readText() }
                val j = JSONObject(body)
                ip = j.optString("IP")
                isTor = j.optBoolean("IsTor")
            } catch (e: Exception) {
                err = e.message ?: e.javaClass.simpleName
            }
            main.post {
                if (token == ipToken) publish(status.copy(checking = false, ip = ip, isTor = isTor, ipError = err))
            }
        }
    }

    private fun publish(s: RouteStatus) {
        status = s.copy(nextRotation = nextRotation)
        onChange(status)
    }

    fun stop() {
        main.removeCallbacks(rotateTask)
    }

    companion object {
        private const val TAG = "RotorRoute"
        const val MODE_TOR = "tor"
        const val MODE_PROXIES = "proxies"
        const val MODE_DIRECT = "direct"
        const val MODE_BLOCKED = "none"
        const val BLACKHOLE = "socks5://127.0.0.1:1"
        const val BLACKHOLE_FALLBACK = "http://127.0.0.1:1"
        const val IP_API = "https://check.torproject.org/api/ip"
    }
}
