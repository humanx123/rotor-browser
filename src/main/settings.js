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
  blockWebRTC: true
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
  const scheme = u.protocol.replace(':', '').toLowerCase();
  if (!['http', 'https', 'socks4', 'socks5'].includes(scheme)) return null;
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
  return s;
}

class SettingsStore {
  constructor(dir) {
    this.file = path.join(dir, 'settings.json');
    try {
      this.data = sanitize(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch {
      this.data = sanitize({});
    }
  }
  get() {
    return JSON.parse(JSON.stringify(this.data));
  }
  set(patch) {
    this.data = sanitize({ ...this.data, ...patch });
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
    return this.get();
  }
}

module.exports = { SettingsStore, sanitize, parseProxy, DEFAULTS };
