'use strict';
// VPN assistant: provider presets, pool generation and pool testing.
const tls = require('node:tls');
const { openTunnel } = require('./socks');
const { parseProxy } = require('./settings');

// Only endpoints documented by each provider. Users can still add any server by hand.
const PROVIDERS = {
  nordvpn: {
    name: 'NordVPN',
    needsAuth: true,
    credentialsHelp: 'Nord Account → NordVPN → Set up NordVPN manually → Service credentials (not your login email).',
    helpUrl: 'https://support.nordvpn.com/hc/en-us/articles/20195967385745',
    servers: [
      { id: 'nl', label: 'Netherlands', host: 'nl.socks.nordhold.net' },
      { id: 'se', label: 'Sweden', host: 'se.socks.nordhold.net' },
      { id: 'us', label: 'United States', host: 'us.socks.nordhold.net' },
      { id: 'amsterdam', label: 'Amsterdam (NL)', host: 'amsterdam.nl.socks.nordhold.net' },
      { id: 'stockholm', label: 'Stockholm (SE)', host: 'stockholm.se.socks.nordhold.net' },
      { id: 'dallas', label: 'Dallas (US)', host: 'dallas.us.socks.nordhold.net' }
    ],
    port: 1080,
    scheme: 'socks5'
  },
  pia: {
    name: 'Private Internet Access',
    needsAuth: true,
    credentialsHelp: 'PIA Client Control Panel → Generate SOCKS password (x-username, not your p-login).',
    helpUrl: 'https://helpdesk.privateinternetaccess.com/kb/articles/do-you-offer-a-socks5-proxy',
    servers: [{ id: 'nl', label: 'Netherlands', host: 'proxy-nl.privateinternetaccess.com' }],
    port: 1080,
    scheme: 'socks5'
  },
  mullvad: {
    name: 'Mullvad (app connected)',
    needsAuth: false,
    credentialsHelp: 'Connect the Mullvad app first. The proxy only exists inside the Mullvad tunnel.',
    helpUrl: 'https://mullvad.net/en/help/socks5-proxy',
    servers: [{ id: 'local', label: 'Current Mullvad server', host: '10.64.0.1' }],
    port: 1080,
    scheme: 'socks5'
  }
};

/** Public view for the UI (no functions). */
function providerList() {
  return Object.entries(PROVIDERS).map(([id, p]) => ({
    id,
    name: p.name,
    needsAuth: p.needsAuth,
    credentialsHelp: p.credentialsHelp,
    helpUrl: p.helpUrl,
    servers: p.servers.map(({ id: sid, label }) => ({ id: sid, label }))
  }));
}

/** Builds proxy lines for a provider. Throws on bad input. */
function buildPool({ provider, servers, username = '', password = '' }) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error('Unknown provider');
  const chosen = p.servers.filter((s) => (servers || []).includes(s.id));
  if (!chosen.length) throw new Error('Pick at least one server');
  const user = String(username).trim();
  const pass = String(password);
  if (p.needsAuth && (!user || !pass)) throw new Error(`${p.name} needs its service username and password`);
  const auth = p.needsAuth ? `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@` : '';
  return chosen.map((s) => `${p.scheme}://${auth}${s.host}:${p.port}`);
}

const CHECK_HOST = 'check.torproject.org';

/** Connects through one proxy and asks check.torproject.org for the exit IP. */
async function testProxy(line, timeoutMs = 15000) {
  const p = parseProxy(line);
  if (!p) return { line, ok: false, error: 'invalid line' };
  if (p.scheme === 'https') {
    return { line, host: p.host, ok: null, error: 'HTTPS proxies are not tested here (they still work in the browser)' };
  }
  const t0 = Date.now();
  let raw;
  try {
    raw = await openTunnel(p, CHECK_HOST, 443, timeoutMs);
    const body = await new Promise((resolve, reject) => {
      const s = tls.connect({ socket: raw, servername: CHECK_HOST });
      const timer = setTimeout(() => s.destroy(new Error('timeout')), timeoutMs);
      let data = '';
      s.setEncoding('utf8');
      s.on('secureConnect', () => {
        s.write(`GET /api/ip HTTP/1.1\r\nHost: ${CHECK_HOST}\r\nUser-Agent: Mozilla/5.0\r\nAccept: application/json\r\nConnection: close\r\n\r\n`);
      });
      s.on('data', (d) => (data += d));
      s.on('end', () => {
        clearTimeout(timer);
        resolve(data);
      });
      s.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    const json = body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1);
    const info = JSON.parse(json);
    return { line, host: p.host, ok: true, ip: info.IP, isTor: !!info.IsTor, ms: Date.now() - t0 };
  } catch (e) {
    raw?.destroy();
    return { line, host: p.host, ok: false, error: e.message || String(e) };
  }
}

/** Tests every line, a few at a time. */
async function testPool(lines, { concurrency = 4, timeoutMs } = {}) {
  const list = lines.map((l) => String(l).trim()).filter(Boolean);
  const results = new Array(list.length);
  let i = 0;
  const worker = async () => {
    while (i < list.length) {
      const n = i++;
      results[n] = await testProxy(list[n], timeoutMs);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
  return results;
}

module.exports = { PROVIDERS, providerList, buildPool, testProxy, testPool };
