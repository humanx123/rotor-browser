package io.github.humanx123.rotorbrowser

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NetSettingsTest {

    @Test
    fun parseProxyAcceptsCommonFormsAndRejectsJunk() {
        assertEquals(ProxyEntry("socks5", "10.0.0.2", 1080), ProxyEntry.parse("socks5://10.0.0.2"))
        assertEquals(ProxyEntry("http", "vpn.example.net", 8080, "me", "p@ss"), ProxyEntry.parse("http://me:p%40ss@vpn.example.net:8080"))
        assertEquals(ProxyEntry("http", "1.2.3.4", 3128), ProxyEntry.parse("1.2.3.4:3128"))
        assertEquals(443, ProxyEntry.parse("https://proxy.example")!!.port)
        assertNull(ProxyEntry.parse("ftp://x.y:21"))
        assertNull(ProxyEntry.parse("# comment"))
        assertNull(ProxyEntry.parse(""))
        assertNull(ProxyEntry.parse("not a proxy at all"))
    }

    @Test
    fun sanitizeClampsValues() {
        val s = NetSettings(rotateSeconds = 3, torSocksPorts = 40, exitCountry = " DE ", proxies = listOf("junk", "socks5://a.b:1"), searchUrl = "http://evil/?q=%s").sanitized()
        assertEquals(15, s.rotateSeconds)
        assertEquals(10, s.torSocksPorts)
        assertEquals("de", s.exitCountry)
        assertEquals(listOf("socks5://a.b:1"), s.proxies)
        assertEquals(NetSettings.DEFAULT_SEARCH, s.searchUrl)
        assertEquals(0, NetSettings(rotateSeconds = 0).sanitized().rotateSeconds)
        assertEquals("", NetSettings(exitCountry = "usa").sanitized().exitCountry)
    }

    @Test
    fun torrcHasIsolatedPortsAndExitCountry() {
        val rc = buildTorrc(NetSettings(torSocksPorts = 3, exitCountry = "nl"))
        assertEquals(3, Regex("SocksPort auto IsolateDestAddr").findAll(rc).count())
        assertTrue(rc.contains("ExitNodes {nl}"))
        assertTrue(rc.contains("StrictNodes 1"))
        assertTrue(!buildTorrc(NetSettings()).contains("ExitNodes"))
    }

    @Test
    fun parsesControlPortReplies() {
        assertEquals(listOf(9050, 41233), parseSocksListeners("\"127.0.0.1:9050\" \"127.0.0.1:41233\""))
        assertEquals(emptyList<Int>(), parseSocksListeners(null))
        assertEquals(45 to "Loading relay descriptors", parseBootstrap("NOTICE BOOTSTRAP PROGRESS=45 TAG=requesting_descriptors SUMMARY=\"Loading relay descriptors\""))
        assertNull(parseBootstrap("garbage"))
    }

    @Test
    fun addressBarHeuristics() {
        assertEquals("https://example.com", toUrl("example.com", NetSettings.DEFAULT_SEARCH))
        assertEquals("http://x.org/a", toUrl("http://x.org/a", NetSettings.DEFAULT_SEARCH))
        assertEquals("https://duckduckgo.com/?q=tor+browser", toUrl("tor browser", NetSettings.DEFAULT_SEARCH))
    }

    @Test
    fun userAgentHidesDeviceAndWebViewMarker() {
        val ua = MainActivity.genericUserAgent("Mozilla/5.0 (Linux; Android 15; Pixel 9; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.39 Mobile Safari/537.36")
        assertTrue(ua.contains("Chrome/131.0.0.0"))
        assertTrue(!ua.contains("wv") && !ua.contains("Pixel"))
    }
}
