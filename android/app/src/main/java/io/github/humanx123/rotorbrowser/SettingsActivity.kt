package io.github.humanx123.rotorbrowser

import android.app.Activity
import android.os.Bundle
import android.widget.Button
import android.widget.EditText
import android.widget.RadioGroup
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast

@Suppress("DEPRECATION", "UseSwitchCompatOrMaterialCode")
class SettingsActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_settings)
        val s = Prefs.load(this)

        val mode = findViewById<RadioGroup>(R.id.mode)
        val rotate = findViewById<EditText>(R.id.rotateSeconds)
        val ports = findViewById<EditText>(R.id.torPorts)
        val exit = findViewById<EditText>(R.id.exitCountry)
        val proxies = findViewById<EditText>(R.id.proxies)
        val search = findViewById<EditText>(R.id.searchUrl)
        val clear = findViewById<Switch>(R.id.clearOnRotate)
        val webrtc = findViewById<Switch>(R.id.blockWebRTC)
        val js = findViewById<Switch>(R.id.javascript)

        mode.check(
            when (s.mode) {
                Mode.TOR -> R.id.modeTor
                Mode.PROXIES -> R.id.modeProxies
                Mode.DIRECT -> R.id.modeDirect
            }
        )
        rotate.setText(s.rotateSeconds.toString())
        ports.setText(s.torSocksPorts.toString())
        exit.setText(s.exitCountry.uppercase())
        proxies.setText(s.proxies.joinToString("\n"))
        search.setText(s.searchUrl)
        clear.isChecked = s.clearOnRotate
        webrtc.isChecked = s.blockWebRTC
        js.isChecked = s.javascript

        val version = packageManager.getPackageInfo(packageName, 0).versionName
        findViewById<TextView>(R.id.about).text =
            "Rotor Browser $version · embedded Tor ${org.torproject.jni.TorService.VERSION_NAME}\n" +
                "Cookies, cache and history live only until you close the app.\n" +
                "https://github.com/humanx123/rotor-browser"

        findViewById<Button>(R.id.save).setOnClickListener {
            val lines = proxies.text.toString().split('\n').map { it.trim() }.filter { it.isNotEmpty() }
            val bad = lines.filter { !it.startsWith("#") && ProxyEntry.parse(it) == null }
            val next = NetSettings(
                mode = when (mode.checkedRadioButtonId) {
                    R.id.modeProxies -> Mode.PROXIES
                    R.id.modeDirect -> Mode.DIRECT
                    else -> Mode.TOR
                },
                rotateSeconds = rotate.text.toString().toIntOrNull() ?: 0,
                torSocksPorts = ports.text.toString().toIntOrNull() ?: 5,
                exitCountry = exit.text.toString(),
                proxies = lines,
                searchUrl = search.text.toString(),
                clearOnRotate = clear.isChecked,
                blockWebRTC = webrtc.isChecked,
                javascript = js.isChecked
            )
            val saved = Prefs.save(this, next)
            if (bad.isNotEmpty()) {
                Toast.makeText(this, "Ignored ${bad.size} invalid proxy line(s)", Toast.LENGTH_LONG).show()
            }
            if (saved.mode == Mode.PROXIES && saved.proxyPool.isEmpty()) {
                Toast.makeText(this, "Proxy pool is empty — traffic stays blocked", Toast.LENGTH_LONG).show()
            }
            setResult(RESULT_OK)
            finish()
        }
    }
}
