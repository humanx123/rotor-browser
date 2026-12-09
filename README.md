# Rotor Browser

A Chromium-based privacy browser with **built-in Tor**, **automatic exit-IP rotation** and **rotating VPN/proxy pools**, for Windows, Linux, macOS and Android.

> Navegador basado en Chromium con Tor integrado, rotación automática de IP y pools de VPN/proxy rotativos. Windows, Linux, macOS y Android.

**Download:** [latest release](https://github.com/humanx123/rotor-browser/releases/latest) · **Site:** https://humanx123.github.io/rotor-browser/

| Platform | File | Engine |
|---|---|---|
| Windows 10/11 x64 | `RotorBrowser-<v>-win-x64.exe` (installer) | Electron (Chromium) + Tor Expert Bundle |
| Linux x64 | `.AppImage` / `.deb` | Electron (Chromium) + Tor Expert Bundle |
| macOS (Intel + Apple Silicon) | `.dmg` (unsigned — right-click → Open the first time) | Electron (Chromium) + Tor Expert Bundle |
| Android 7+ | `RotorBrowser-<v>-android.apk` | Android System WebView (Chromium) + tor-android |

## What it does

- **Tor built in.** The official Tor binary ships inside the app (Expert Bundle on desktop, Guardian Project `tor-android` on Android). No Orbot or separate Tor install needed.
- **Rotating exit IP.** Tor runs N isolated SOCKS ports (`IsolateDestAddr`). Rotation jumps to the next circuit and sends `NEWNYM`, on a timer (default 5 min) or with the **New IP** button.
- **VPN assistant (desktop).** Settings ⚙ → *VPN / proxy pool*: pick NordVPN, Private Internet Access or Mullvad, tick servers, paste the provider's *service credentials* and press **Set up automatically**. Rotor builds the pool, tests every server through `check.torproject.org`, keeps the ones that answer and switches to VPN mode. Any provider with SOCKS5/HTTP endpoints also works by pasting `socks5://user:pass@host:port` lines.
- **Password SOCKS5 support.** Chromium can't log in to SOCKS5, so authenticated servers go through a loopback relay (127.0.0.1 only) that does the RFC 1929 login; host names still resolve at the VPN (no DNS leak). VPN passwords are stored encrypted with the OS keystore (DPAPI / Keychain / libsecret). Dead servers are skipped automatically (failover).
- **Tor + VPN (Tor over VPN).** Tor connects to its network *through* your VPN server: your ISP only sees the VPN, Tor's entry guard never sees your real IP, sites see a Tor exit. Rotor picks the fastest answering VPN server; if none answers, traffic stays blocked (no silent direct Tor).
- **Fail-closed kill switch.** While the chosen tunnel is not ready, every request goes to a dead proxy (`127.0.0.1:1`). There is no silent fallback to your real connection.
- **Leak protection.** WebRTC is disabled (desktop: `disable_non_proxied_udp`; Android: the RTC APIs are removed before page scripts run), QUIC is off, DNS resolves at the exit (SOCKS5 remote DNS), Safe Browsing and WebView metrics (which talk to Google outside the proxy) are off, the user agent hides device model.
- **Nothing kept.** Cookies, cache and history live in memory / are wiped when the app closes. **New identity** wipes everything mid-session and switches exit.
- Exit-country selection, Tor bridges (desktop: obfs4/snowflake/meek/webtunnel), tabs, downloads through the tunnel.

## Verified

- Desktop self-test (`ROTOR_SELFTEST=exit npx electron .`): Tor bootstraps, `check.torproject.org` reports `IsTor: true`, rotation changes the exit IP.
- Android: tested on an Android 15 emulator — Tor bootstraps, `check.torproject.org` reports "Congratulations. This browser is configured to use Tor", **New IP** changes the exit.

## Build from source

Desktop (Node 22):

```bash
npm ci
npm run fetch-tor        # downloads and SHA-256-verifies the Tor Expert Bundle
npm start                # run
npm test                 # unit tests
npm run dist:win         # or dist:linux / dist:mac
```

Android (JDK 17, Android SDK platform 37.2):

```bash
cd android
./gradlew testDebugUnitTest assembleRelease
```

Release signing reads `keystore.properties` from `$ROTOR_KEYS_DIR` (default `~/.rotor-keys`), outside the repository. Without it Gradle produces an unsigned release APK.

Linux and macOS packages are built by GitHub Actions (`.github/workflows/release.yml`) when a `v*` tag is pushed.

## Limits — read before relying on it

- Rotor is **not the Tor Browser**. It routes traffic through Tor, but Chromium has a larger fingerprint than Tor Browser's hardened Firefox. For high-risk use, use the official Tor Browser.
- VPN mode uses your provider's proxy (SOCKS5/HTTP) servers, not a system-wide WireGuard/OpenVPN tunnel: only the browser's traffic is protected.
- Android needs a current *Android System WebView* (proxy override support). If it is missing, Rotor stays blocked instead of browsing unprotected.
- Bridges are not yet available on Android (they need pluggable-transport binaries).

## License

MIT. Tor is © The Tor Project (3-clause BSD); `tor-android` is © Guardian Project.
