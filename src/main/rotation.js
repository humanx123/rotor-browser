'use strict';
// Decides which upstream the browser session uses and rotates it on a timer.
// Fail-closed: whenever the chosen upstream is not ready, traffic is sent to a
// dead proxy instead of falling back to a direct connection.
const { EventEmitter } = require('node:events');
const { parseProxy } = require('./settings');

const BLACKHOLE = 'socks5://127.0.0.1:1';

/** Builds a Chromium proxy rule. Chromium cannot authenticate to SOCKS proxies. */
function proxyRule(p) {
  return `${p.scheme}://${p.host}:${p.port}`;
}

class RotationEngine extends EventEmitter {
  constructor({ session, tor, getSettings }) {
    super();
    this.session = session;
    this.tor = tor;
    this.getSettings = getSettings;
    this.torIndex = 0;
    this.proxyIndex = 0;
    this.timer = null;
    this.current = { mode: 'none', label: 'Blocked', rule: BLACKHOLE };
    this.ip = null;
  }

  activeProxy() {
    if (this.current.mode !== 'proxies') return null;
    const list = this.getSettings().proxies.map(parseProxy).filter(Boolean);
    return list.length ? list[this.proxyIndex % list.length] : null;
  }

  ruleFor(settings) {
    if (settings.mode === 'direct') return { mode: 'direct', label: 'Direct (no protection)', rule: 'direct://' };
    if (settings.mode === 'proxies') {
      const list = settings.proxies.map(parseProxy).filter(Boolean);
      if (!list.length) return { mode: 'none', label: 'No proxies configured — blocked', rule: BLACKHOLE };
      const p = list[this.proxyIndex % list.length];
      return { mode: 'proxies', label: `Proxy ${(this.proxyIndex % list.length) + 1}/${list.length} · ${p.host}`, rule: proxyRule(p) };
    }
    if (!this.tor.ready || !this.tor.socksPorts.length) {
      return { mode: 'none', label: 'Waiting for Tor — blocked', rule: BLACKHOLE };
    }
    const n = this.tor.socksPorts.length;
    const port = this.tor.socksPorts[this.torIndex % n];
    return { mode: 'tor', label: `Tor circuit ${(this.torIndex % n) + 1}/${n}`, rule: `socks5://127.0.0.1:${port}` };
  }

  async apply() {
    const settings = this.getSettings();
    const next = this.ruleFor(settings);
    await this.session.setProxy({
      mode: next.rule === 'direct://' ? 'direct' : 'fixed_servers',
      proxyRules: next.rule === 'direct://' ? undefined : next.rule,
      // Never bypass the proxy, not even for local names (prevents LAN probing leaks).
      proxyBypassRules: '<-loopback>'
    });
    // Drop keep-alive sockets so open pages really switch to the new route.
    await this.session.closeAllConnections();
    this.current = next;
    this.ip = null;
    this.emit('changed', this.status());
    this.reschedule();
    if (next.mode !== 'none') this.checkIp();
  }

  async rotate(reason = 'manual') {
    const settings = this.getSettings();
    if (settings.mode === 'tor' && this.tor.ready) {
      this.torIndex++;
      try {
        await this.tor.newIdentity();
      } catch (e) {
        this.emit('log', `NEWNYM failed: ${e.message}`);
      }
    } else if (settings.mode === 'proxies') {
      this.proxyIndex++;
    }
    if (settings.clearOnRotate) {
      await this.session.clearStorageData();
      await this.session.clearCache();
    }
    this.emit('log', `Rotated (${reason})`);
    await this.apply();
  }

  reschedule() {
    clearTimeout(this.timer);
    const { rotateSeconds, mode } = this.getSettings();
    if (rotateSeconds > 0 && mode !== 'direct') {
      this.timer = setTimeout(() => this.rotate('timer').catch((e) => this.emit('log', e.message)), rotateSeconds * 1000);
      this.nextRotation = Date.now() + rotateSeconds * 1000;
    } else {
      this.nextRotation = null;
    }
  }

  async checkIp() {
    const token = Symbol('ip');
    this.ipToken = token;
    try {
      const res = await this.session.fetch('https://check.torproject.org/api/ip', { cache: 'no-store' });
      const data = await res.json();
      if (this.ipToken !== token) return;
      this.ip = { address: data.IP, isTor: !!data.IsTor };
    } catch (e) {
      if (this.ipToken !== token) return;
      this.ip = { address: null, error: e.message };
    }
    this.emit('changed', this.status());
  }

  status() {
    return {
      mode: this.current.mode,
      label: this.current.label,
      ip: this.ip,
      nextRotation: this.nextRotation || null,
      torProgress: this.tor.progress,
      torReady: this.tor.ready
    };
  }

  stop() {
    clearTimeout(this.timer);
  }
}

module.exports = { RotationEngine, BLACKHOLE, proxyRule };
