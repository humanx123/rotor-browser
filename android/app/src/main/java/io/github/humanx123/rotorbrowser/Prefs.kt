package io.github.humanx123.rotorbrowser

import android.content.Context

/** NetSettings persisted in SharedPreferences (no browsing data is ever stored). */
object Prefs {
    private const val FILE = "rotor"

    fun load(ctx: Context): NetSettings {
        val p = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE)
        val d = NetSettings()
        return NetSettings(
            mode = runCatching { Mode.valueOf(p.getString("mode", d.mode.name)!!) }.getOrDefault(d.mode),
            rotateSeconds = p.getInt("rotateSeconds", d.rotateSeconds),
            torSocksPorts = p.getInt("torSocksPorts", d.torSocksPorts),
            exitCountry = p.getString("exitCountry", d.exitCountry)!!,
            proxies = p.getString("proxies", "")!!.split('\n').filter { it.isNotBlank() },
            searchUrl = p.getString("searchUrl", d.searchUrl)!!,
            clearOnRotate = p.getBoolean("clearOnRotate", d.clearOnRotate),
            blockWebRTC = p.getBoolean("blockWebRTC", d.blockWebRTC),
            javascript = p.getBoolean("javascript", d.javascript)
        ).sanitized()
    }

    fun save(ctx: Context, s: NetSettings): NetSettings {
        val v = s.sanitized()
        ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit()
            .putString("mode", v.mode.name)
            .putInt("rotateSeconds", v.rotateSeconds)
            .putInt("torSocksPorts", v.torSocksPorts)
            .putString("exitCountry", v.exitCountry)
            .putString("proxies", v.proxies.joinToString("\n"))
            .putString("searchUrl", v.searchUrl)
            .putBoolean("clearOnRotate", v.clearOnRotate)
            .putBoolean("blockWebRTC", v.blockWebRTC)
            .putBoolean("javascript", v.javascript)
            .apply()
        return v
    }
}
