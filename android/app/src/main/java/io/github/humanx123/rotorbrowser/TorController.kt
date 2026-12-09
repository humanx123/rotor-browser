package io.github.humanx123.rotorbrowser

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import org.torproject.jni.TorService
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Runs the embedded Tor (Guardian Project tor-android, libtor.so in-process)
 * and talks to it over its control socket. Like the desktop build it opens N
 * isolated SOCKS ports so the browser can hop between circuits instantly.
 */
class TorController(private val ctx: Context, private val listener: Listener) {

    interface Listener {
        fun onTorProgress(progress: Int, summary: String)
        fun onTorReady(ports: List<Int>)
        fun onTorLost(reason: String)
    }

    @Volatile var ready = false
        private set
    @Volatile var progress = 0
        private set
    @Volatile var socksPorts: List<Int> = emptyList()
        private set

    private val exec = Executors.newSingleThreadScheduledExecutor()
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var service: TorService? = null
    private var bound = false
    private var poll: ScheduledFuture<*>? = null
    private var lastNewnym = 0L
    private var failures = 0
    private var restarts = 0
    private var boundAt = 0L
    private var lastSettings: NetSettings? = null

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            service = (binder as? TorService.LocalBinder)?.service
            startPolling()
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            service = null
            markLost("Tor service stopped")
        }
    }

    fun start(settings: NetSettings, keepRestarts: Boolean = false) {
        if (bound) return
        if (!keepRestarts) restarts = 0
        lastSettings = settings
        boundAt = System.currentTimeMillis()
        try {
            TorService.getTorrc(ctx).writeText(buildTorrc(settings))
        } catch (e: Exception) {
            Log.w(TAG, "torrc write failed", e)
        }
        progress = 0
        ready = false
        listener.onTorProgress(0, "Starting Tor")
        bound = ctx.bindService(Intent(ctx, TorService::class.java), connection, Context.BIND_AUTO_CREATE)
        if (!bound) listener.onTorLost("Could not start Tor service")
    }

    fun stop() {
        poll?.cancel(false)
        poll = null
        if (bound) {
            try {
                ctx.unbindService(connection)
            } catch (_: Exception) {
            }
            bound = false
        }
        service = null
        ready = false
        socksPorts = emptyList()
    }

    /** Applies exit country / circuit count to a running Tor without restarting it. */
    fun reconfigure(settings: NetSettings, done: () -> Unit) {
        TorService.getTorrc(ctx).writeText(buildTorrc(settings))
        val svc = service
        if (svc == null || !ready) {
            main.post(done)
            return
        }
        exec.execute {
            try {
                val c = svc.torControlConnection
                c.setConf(List(settings.torSocksPorts) { "SocksPort auto IsolateDestAddr" })
                if (settings.exitCountry.isNotEmpty()) {
                    c.setConf(listOf("ExitNodes {${settings.exitCountry}}", "StrictNodes 1"))
                } else {
                    c.resetConf(listOf("ExitNodes", "StrictNodes"))
                }
                val ports = parseSocksListeners(svc.getInfo("net/listeners/socks"))
                if (ports.isNotEmpty()) socksPorts = ports
                c.signal("NEWNYM")
            } catch (e: Exception) {
                Log.w(TAG, "reconfigure failed", e)
            }
            main.post(done)
        }
    }

    /** New circuits for every new connection. Tor rate-limits NEWNYM to ~10 s. */
    fun newIdentity(done: (Boolean) -> Unit) {
        val svc = service
        val now = System.currentTimeMillis()
        if (svc == null || !ready || now - lastNewnym < 10_000) {
            main.post { done(false) }
            return
        }
        lastNewnym = now
        exec.execute {
            val ok = try {
                svc.torControlConnection.signal("NEWNYM")
                true
            } catch (e: Exception) {
                Log.w(TAG, "NEWNYM failed", e)
                false
            }
            main.post { done(ok) }
        }
    }

    private fun startPolling() {
        poll?.cancel(false)
        failures = 0
        poll = exec.scheduleWithFixedDelay({ tick() }, 300, 800, TimeUnit.MILLISECONDS)
    }

    private fun tick() {
        val svc = service ?: return
        // tor-android connects to its ControlSocket once; if that races Tor's
        // listen() it never retries. Restart the service when that happens.
        if (!ready && svc.torControlConnection == null &&
            System.currentTimeMillis() - boundAt > 12_000 && restarts < 5
        ) {
            restarts++
            Log.w(TAG, "control connection missing, restarting Tor (attempt $restarts)")
            val s = lastSettings
            main.post {
                stop()
                if (s != null) start(s, keepRestarts = true)
            }
            return
        }
        val phase = try {
            svc.getInfo("status/bootstrap-phase")
        } catch (e: Exception) {
            null
        }
        if (phase == null) {
            // Control socket not up yet while starting; after "ready" it means Tor died.
            if (ready && ++failures >= 4) markLost("Tor stopped — traffic blocked")
            return
        }
        failures = 0
        val (p, summary) = parseBootstrap(phase) ?: return
        if (p != progress && !ready) {
            progress = p
            main.post { listener.onTorProgress(p, summary) }
        }
        if (p >= 100 && !ready) {
            val ports = try {
                parseSocksListeners(svc.getInfo("net/listeners/socks"))
            } catch (e: Exception) {
                emptyList()
            }
            if (ports.isNotEmpty()) {
                socksPorts = ports
                ready = true
                progress = 100
                main.post { listener.onTorReady(ports) }
            }
        }
    }

    private fun markLost(reason: String) {
        if (!ready && service == null && !bound) return
        ready = false
        main.post { listener.onTorLost(reason) }
    }

    companion object {
        private const val TAG = "RotorTor"
    }
}
