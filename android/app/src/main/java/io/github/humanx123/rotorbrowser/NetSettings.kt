package io.github.humanx123.rotorbrowser

import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder

/** One entry of the user's VPN/proxy pool. */
data class ProxyEntry(
    val scheme: String,
    val host: String,
    val port: Int,
    val username: String = "",
    val password: String = ""
) {
    /** Rule for androidx.webkit ProxyConfig. Chromium cannot authenticate to SOCKS. */
    val rule: String get() = "$scheme://$host:$port"
    val isSocks: Boolean get() = scheme.startsWith("socks")

    companion object {
        private val SCHEMES = setOf("http", "https", "socks4", "socks5")

        /** Same rules as the desktop parser (src/main/settings.js). */
        fun parse(line: String?): ProxyEntry? {
            val s = line?.trim().orEmpty()
            if (s.isEmpty() || s.startsWith("#")) return null
            val uri = try {
                URI(if (s.contains("://")) s else "http://$s")
            } catch (e: Exception) {
                return null
            }
            val scheme = uri.scheme?.lowercase() ?: return null
            if (scheme !in SCHEMES) return null
            val host = uri.host ?: return null
            // Without a scheme ("junk") we need an explicit host:port to call it a proxy.
            if (!s.contains("://") && uri.port <= 0) return null
            val port = if (uri.port > 0) uri.port else when {
                scheme == "https" -> 443
                scheme.startsWith("socks") -> 1080
                else -> 80
            }
            if (port !in 1..65535) return null
            val info = uri.rawUserInfo.orEmpty()
            val user = info.substringBefore(':')
            val pass = if (info.contains(':')) info.substringAfter(':') else ""
            return ProxyEntry(scheme, host, port, decode(user), decode(pass))
        }

        private fun decode(s: String) = try {
            URLDecoder.decode(s, "UTF-8")
        } catch (e: Exception) {
            s
        }
    }
}

enum class Mode { TOR, PROXIES, DIRECT }

data class NetSettings(
    val mode: Mode = Mode.TOR,
    /** 0 = manual rotation only. */
    val rotateSeconds: Int = 300,
    val torSocksPorts: Int = 5,
    /** ISO-3166 alpha-2, empty = any exit. */
    val exitCountry: String = "",
    val proxies: List<String> = emptyList(),
    val searchUrl: String = DEFAULT_SEARCH,
    val clearOnRotate: Boolean = false,
    val blockWebRTC: Boolean = true,
    val javascript: Boolean = true
) {
    val proxyPool: List<ProxyEntry> get() = proxies.mapNotNull(ProxyEntry::parse)

    /** Clamps every value to the same ranges the desktop build uses. */
    fun sanitized(): NetSettings {
        var r = rotateSeconds.coerceIn(0, 86400)
        if (r in 1..14) r = 15
        return copy(
            rotateSeconds = r,
            torSocksPorts = torSocksPorts.coerceIn(1, 10),
            exitCountry = exitCountry.trim().lowercase().takeIf { Regex("^[a-z]{2}$").matches(it) } ?: "",
            proxies = proxies.map { it.trim() }.filter { ProxyEntry.parse(it) != null },
            searchUrl = searchUrl.trim().takeIf { Regex("^https://.+%s").containsMatchIn(it) } ?: DEFAULT_SEARCH
        )
    }

    companion object {
        const val DEFAULT_SEARCH = "https://duckduckgo.com/?q=%s"
    }
}

/** Address-bar input → URL (same heuristics as desktop toUrl). */
fun toUrl(input: String, searchUrl: String): String {
    val s = input.trim()
    if (Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(s)) return s
    if (!s.contains(' ') && Regex("^[\\w-]+(\\.[\\w-]+)+(:\\d+)?(/.*)?$").matches(s)) return "https://$s"
    return searchUrl.replace("%s", URLEncoder.encode(s, "UTF-8"))
}

/** Parses GETINFO net/listeners/socks → ports. Example: "127.0.0.1:9050" "127.0.0.1:41233" */
fun parseSocksListeners(info: String?): List<Int> =
    Regex(":(\\d{1,5})\\b").findAll(info.orEmpty())
        .map { it.groupValues[1].toInt() }
        .filter { it in 1..65535 }
        .distinct()
        .toList()

/** Parses GETINFO status/bootstrap-phase → (progress, summary). */
fun parseBootstrap(info: String?): Pair<Int, String>? {
    val s = info ?: return null
    val p = Regex("PROGRESS=(\\d+)").find(s)?.groupValues?.get(1)?.toIntOrNull() ?: return null
    val summary = Regex("SUMMARY=\"([^\"]*)\"").find(s)?.groupValues?.get(1) ?: ""
    return p to summary
}

/** Extra torrc lines written before Tor starts. */
fun buildTorrc(s: NetSettings): String = buildString {
    repeat(s.torSocksPorts) { append("SocksPort auto IsolateDestAddr\n") }
    append("AvoidDiskWrites 1\n")
    append("ClientOnly 1\n")
    if (s.exitCountry.isNotEmpty()) append("ExitNodes {${s.exitCountry}}\nStrictNodes 1\n")
}
