'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = Object.freeze({
  mode: 'tor', // 'tor' | 'proxies' (your VPN provider's proxy pool) | 'direct'
  rotateSeconds: 300, // 0 = manual only
  torSocksPorts: 5,
  exitCountry: '', // ISO-3166 alpha-2, e.g. 'de'
  bridges: { enabled: false, type: 'obfs4', custom: '' },
  proxies: [], // ['socks5://host:port', 'http://user:pass@host:port', ...]
  searchUrl: 'https://duckduckgo.com/?q=%s',
  clearOnRotate: false,
  blockWebRTC: true,
  torViaVpn: false // Tor over VPN: Tor reaches its network through the proxy pool
});

const MODES = new Set(['tor', 'proxies', 'direct']);

/** Parses one proxy line into { scheme, host, port, username, password }. */
function parseProxy(line) {
  const s = String(line || '').trim();
  if (!s || s.startsWith('#')) return null;
  let u;
  try {
    u = new URL(s.includes('://') ? s : `http://${s}`);
  } catch {
    return null;
  }
  let scheme = u.protocol.replace(':', '').toLowerCase();
  if (scheme === 'socks5h') scheme = 'socks5'; // Chromium's socks5 already resolves DNS remotely
  if (!['http', 'https', 'socks4', 'socks5'].includes(scheme)) return null;
  // Without a scheme ("junk") require an explicit host:port, like the Android parser.
  if (!s.includes('://') && !u.port) return null;
  const port = Number(u.port || (scheme === 'https' ? 443 : scheme.startsWith('socks') ? 1080 : 80));
  if (!u.hostname || !(port > 0 && port < 65536)) return null;
  return {
    scheme,
    host: u.hostname,
    port,
    username: decodeURIComponent(u.username || ''),
    password: decodeURIComponent(u.password || '')
  };
}

function sanitize(input) {
  const s = { ...DEFAULTS, ...(input || {}) };
  if (!MODES.has(s.mode)) s.mode = DEFAULTS.mode;
  s.rotateSeconds = Math.max(0, Math.min(86400, Number(s.rotateSeconds) || 0));
  if (s.rotateSeconds > 0 && s.rotateSeconds < 15) s.rotateSeconds = 15;
  s.torSocksPorts = Math.max(1, Math.min(10, Number(s.torSocksPorts) || 5));
  s.exitCountry = /^[a-z]{2}$/i.test(s.exitCountry || '') ? s.exitCountry.toLowerCase() : '';
  s.bridges = { ...DEFAULTS.bridges, ...(s.bridges || {}) };
  if (!['obfs4', 'snowflake', 'meek', 'webtunnel', 'custom'].includes(s.bridges.type)) s.bridges.type = 'obfs4';
  s.bridges.enabled = !!s.bridges.enabled;
  s.proxies = (Array.isArray(s.proxies) ? s.proxies : String(s.proxies || '').split(/\r?\n/))
    .map((p) => String(p).trim())
    .filter((p) => parseProxy(p));
  if (typeof s.searchUrl !== 'string' || !/^https:\/\/.+%s/.test(s.searchUrl)) s.searchUrl = DEFAULTS.searchUrl;
  s.clearOnRotate = !!s.clearOnRotate;
  s.blockWebRTC = s.blockWebRTC !== false;
  s.torViaVpn = !!s.torViaVpn;
  return s;
}

/**
 * crypto (optional) = { async encrypt(string) -> base64, async decrypt(base64) -> string }.
 * When given, the proxy pool (which holds VPN passwords) is stored encrypted.
 * Call `await store.init()` once before use to decrypt it.
 */
class SettingsStore {
  constructor(dir, crypto = null) {
    this.file = path.join(dir, 'settings.json');
    this.crypto = crypto;
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      raw = {};
    }
    this.encrypted = raw.proxiesEnc || null;
    delete raw.proxiesEnc;
    this.data = sanitize(raw);
  }
  async init() {
    if (this.encrypted && this.crypto) {
      try {
        this.data = sanitize({ ...this.data, proxies: JSON.parse(await this.crypto.decrypt(this.encrypted)) });
      } catch {
        // Keystore changed (other user/machine): the pool can't be recovered.
      }
    }
    this.encrypted = null;
    return this;
  }
  get() {
    return JSON.parse(JSON.stringify(this.data));
  }
  async set(patch) {
    this.data = sanitize({ ...this.data, ...patch });
    const out = { ...this.data };
    if (this.crypto && out.proxies.length) {
      out.proxiesEnc = await this.crypto.encrypt(JSON.stringify(out.proxies));
      out.proxies = [];
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(out, null, 2));
    return this.get();
  }
}

module.exports = { SettingsStore, sanitize, parseProxy, DEFAULTS };
