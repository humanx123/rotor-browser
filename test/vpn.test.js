'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SocksAuthRelay } = require('../src/main/socks-relay');
const { openTunnel } = require('../src/main/socks');
const { buildPool, providerList } = require('../src/main/vpn');
const { parseProxy, SettingsStore } = require('../src/main/settings');
const { RotationEngine } = require('../src/main/rotation');
const { sanitize } = require('../src/main/settings');

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

/** Fake VPN SOCKS5 server: requires user/pass, records the requested host, then echoes. */
function fakeUpstream({ user, pass }) {
  const seen = { hosts: [], authFailures: 0 };
  const srv = net.createServer((c) => {
    let stage = 0;
    let buf = Buffer.alloc(0);
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (stage === 0 && buf.length >= 2 && buf.length >= 2 + buf[1]) {
          const methods = [...buf.subarray(2, 2 + buf[1])];
          buf = buf.subarray(2 + buf[1]);
          if (!methods.includes(2)) return c.end(Buffer.from([5, 0xff]));
          c.write(Buffer.from([5, 2]));
          stage = 1;
        } else if (stage === 1 && buf.length >= 2 && buf.length >= 3 + buf[1] && buf.length >= 3 + buf[1] + buf[2 + buf[1]]) {
          const ul = buf[1];
          const u = buf.subarray(2, 2 + ul).toString();
          const pl = buf[2 + ul];
          const p = buf.subarray(3 + ul, 3 + ul + pl).toString();
          buf = buf.subarray(3 + ul + pl);
          if (u !== user || p !== pass) {
            seen.authFailures++;
            return c.end(Buffer.from([1, 1]));
          }
          c.write(Buffer.from([1, 0]));
          stage = 2;
        } else if (stage === 2 && buf.length >= 5 && buf[3] === 3 && buf.length >= 5 + buf[4] + 2) {
          seen.hosts.push(buf.subarray(5, 5 + buf[4]).toString());
          buf = buf.subarray(5 + buf[4] + 2);
          c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          stage = 3;
        } else if (stage === 3 && buf.length) {
          c.write(Buffer.concat([Buffer.from('echo:'), buf]));
          buf = Buffer.alloc(0);
        } else return;
      }
    });
    c.on('error', () => {});
  });
  return { srv, seen };
}

test('auth relay lets a no-auth SOCKS5 client use a password-protected upstream (remote DNS)', async () => {
  const { srv, seen } = fakeUpstream({ user: 'svc user', pass: 'p@ss:wörd' });
  const upPort = await listen(srv);
  const relay = new SocksAuthRelay({ host: '127.0.0.1', port: upPort, username: 'svc user', password: 'p@ss:wörd' });
  const port = await relay.start();
  // Talk to the relay exactly like Chromium does: SOCKS5 without auth.
  const sock = await openTunnel({ scheme: 'socks5', host: '127.0.0.1', port }, 'example.onion-free.test', 443);
  sock.write('hello');
  const reply = await new Promise((r) => sock.once('data', (d) => r(d.toString())));
  assert.strictEqual(reply, 'echo:hello');
  assert.deepStrictEqual(seen.hosts, ['example.onion-free.test'], 'host name reaches the upstream unresolved');
  sock.destroy();

  // Wrong password → the browser gets a SOCKS failure, not a hang.
  const bad = new SocksAuthRelay({ host: '127.0.0.1', port: upPort, username: 'svc user', password: 'nope' });
  const badPort = await bad.start();
  await assert.rejects(openTunnel({ scheme: 'socks5', host: '127.0.0.1', port: badPort }, 'x.test', 80, 3000), /SOCKS5: general failure/);
  assert.strictEqual(seen.authFailures, 1);
  relay.stop();
  bad.stop();
  srv.close();
});

test('rotation routes authenticated SOCKS5 through the relay and fails over on dead servers', async () => {
  const { srv, seen } = fakeUpstream({ user: 'u', pass: 'p' });
  const upPort = await listen(srv);
  let ok = false; // first IP check fails → failover to the next server
  const ses = {
    proxies: [],
    async setProxy(cfg) { this.proxies.push(cfg); },
    async closeAllConnections() {},
    async fetch() {
      if (!ok) { ok = true; throw new Error('dead'); }
      return { json: async () => ({ IP: '198.51.100.7', IsTor: false }) };
    }
  };
  const tor = { ready: false, socksPorts: [], progress: 0 };
  const settings = sanitize({ mode: 'proxies', rotateSeconds: 0, proxies: [`socks5://u:p@127.0.0.1:${upPort}`, 'http://b.example:8080'] });
  const r = new RotationEngine({ session: ses, tor, getSettings: () => settings });
  await r.apply();
  assert.match(ses.proxies[0].proxyRules, /^socks5:\/\/127\.0\.0\.1:\d+$/);
  assert.notStrictEqual(ses.proxies[0].proxyRules, `socks5://127.0.0.1:${upPort}`, 'goes via relay, not straight to upstream');
  // Wait for the async failover.
  for (let i = 0; i < 50 && ses.proxies.length < 2; i++) await new Promise((res) => setTimeout(res, 10));
  assert.strictEqual(ses.proxies.at(-1).proxyRules, 'http://b.example:8080');
  for (let i = 0; i < 50 && !r.ip?.address; i++) await new Promise((res) => setTimeout(res, 10));
  assert.strictEqual(r.ip.address, '198.51.100.7');
  assert.strictEqual(r.failovers, 0);
  assert.deepStrictEqual(seen.hosts, []);
  r.stop();
  srv.close();
});

test('VPN assistant builds provider pools and validates input', () => {
  const ids = providerList().map((p) => p.id);
  assert.deepStrictEqual(ids, ['nordvpn', 'pia', 'mullvad']);
  const nord = buildPool({ provider: 'nordvpn', servers: ['nl', 'us'], username: 'a@b', password: 'x:y' });
  assert.deepStrictEqual(nord, ['socks5://a%40b:x%3Ay@nl.socks.nordhold.net:1080', 'socks5://a%40b:x%3Ay@us.socks.nordhold.net:1080']);
  assert.deepStrictEqual(parseProxy(nord[0]), { scheme: 'socks5', host: 'nl.socks.nordhold.net', port: 1080, username: 'a@b', password: 'x:y' });
  assert.deepStrictEqual(buildPool({ provider: 'mullvad', servers: ['local'] }), ['socks5://10.64.0.1:1080']);
  assert.throws(() => buildPool({ provider: 'pia', servers: ['nl'] }), /username and password/);
  assert.throws(() => buildPool({ provider: 'nordvpn', servers: [], username: 'a', password: 'b' }), /at least one/);
  assert.strictEqual(parseProxy('socks5h://h:1080').scheme, 'socks5');
  assert.strictEqual(parseProxy('junk'), null);
});

test('settings store keeps the proxy pool encrypted on disk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotor-'));
  const crypto = {
    encrypt: async (s) => Buffer.from(s).toString('base64').split('').reverse().join(''),
    decrypt: async (s) => Buffer.from(s.split('').reverse().join(''), 'base64').toString()
  };
  const a = await new SettingsStore(dir, crypto).init();
  await a.set({ proxies: ['socks5://user:secret@nl.socks.nordhold.net:1080'] });
  const disk = fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');
  assert.ok(!disk.includes('secret'), 'password not stored in clear text');
  const b = await new SettingsStore(dir, crypto).init();
  assert.deepStrictEqual(b.get().proxies, ['socks5://user:secret@nl.socks.nordhold.net:1080']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Tor over VPN: torrc points Tor at the loopback relay, never at the VPN password', () => {
  const { TorManager } = require('../src/main/tor');
  const t = Object.create(TorManager.prototype);
  Object.assign(t, { dataDir: '/d', torDir: '/t', socksPorts: [9050], controlPort: 9051, bridgeConfig: () => [] });
  const rc = t.buildTorrc({ upstreamProxy: { host: '127.0.0.1', port: 40123 } });
  assert.match(rc, /^Socks5Proxy 127\.0\.0\.1:40123$/m);
  assert.doesNotMatch(rc, /Socks5ProxyPassword/);
  assert.doesNotMatch(t.buildTorrc({}), /Socks5Proxy/);
  assert.strictEqual(sanitize({ torViaVpn: 1 }).torViaVpn, true);
  assert.strictEqual(sanitize({}).torViaVpn, false);
});
