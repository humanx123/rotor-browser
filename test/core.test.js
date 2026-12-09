'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseProxy, sanitize } = require('../src/main/settings');
const { TorManager } = require('../src/main/tor');
const { RotationEngine, BLACKHOLE } = require('../src/main/rotation');

test('parseProxy accepts common forms and rejects junk', () => {
  assert.deepStrictEqual(parseProxy('socks5://10.64.0.1:1080'), { scheme: 'socks5', host: '10.64.0.1', port: 1080, username: '', password: '' });
  assert.deepStrictEqual(parseProxy('http://u%40x:p@proxy.example.net:8080'), { scheme: 'http', host: 'proxy.example.net', port: 8080, username: 'u@x', password: 'p' });
  assert.strictEqual(parseProxy('host.example:3128').scheme, 'http');
  assert.strictEqual(parseProxy('socks5://h').port, 1080);
  assert.strictEqual(parseProxy('ftp://x:21'), null);
  assert.strictEqual(parseProxy('# comment'), null);
  assert.strictEqual(parseProxy(''), null);
});

test('sanitize clamps and filters values', () => {
  const s = sanitize({ mode: 'evil', rotateSeconds: 3, torSocksPorts: 99, exitCountry: 'DEU', proxies: 'socks5://a:1\nnot a proxy\n', searchUrl: 'http://x?q=%s' });
  assert.strictEqual(s.mode, 'tor');
  assert.strictEqual(s.rotateSeconds, 15);
  assert.strictEqual(s.torSocksPorts, 10);
  assert.strictEqual(s.exitCountry, '');
  assert.deepStrictEqual(s.proxies, ['socks5://a:1']);
  assert.match(s.searchUrl, /^https:\/\/duckduckgo/);
  assert.strictEqual(sanitize({ exitCountry: 'DE' }).exitCountry, 'de');
});

test('torrc contains isolated SOCKS ports, cookie auth, exit country and bridges', () => {
  const torDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotor-t-'));
  const ptDir = path.join(torDir, 'tor', 'pluggable_transports');
  fs.mkdirSync(ptDir, { recursive: true });
  fs.writeFileSync(path.join(ptDir, 'pt_config.json'), JSON.stringify({
    pluggableTransports: { lyrebird: 'ClientTransportPlugin obfs4 exec ${pt_path}lyrebird' },
    bridges: { obfs4: ['obfs4 1.2.3.4:443 ABC cert=x iat-mode=0'] }
  }));
  const tor = new TorManager({ torDir, dataDir: path.join(torDir, 'state') });
  tor.socksPorts = [9150, 9151];
  tor.controlPort = 9160;
  const rc = tor.buildTorrc({ exitCountry: 'NL', bridges: { enabled: true, type: 'obfs4' } });
  assert.match(rc, /SocksPort 127\.0\.0\.1:9150 IsolateDestAddr/);
  assert.match(rc, /SocksPort 127\.0\.0\.1:9151 IsolateDestAddr/);
  assert.match(rc, /ControlPort 127\.0\.0\.1:9160/);
  assert.match(rc, /CookieAuthentication 1/);
  assert.match(rc, /ExitNodes \{nl\}\nStrictNodes 1/);
  assert.match(rc, /UseBridges 1/);
  assert.match(rc, /ClientTransportPlugin obfs4 exec ".*lyrebird"/);
  assert.match(rc, /Bridge obfs4 1\.2\.3\.4:443/);
  assert.ok(!rc.includes('\\'), 'paths use forward slashes');
  const custom = tor.buildTorrc({ bridges: { enabled: true, type: 'custom', custom: 'Bridge obfs4 5.6.7.8:1 X\n\n' } });
  assert.match(custom, /Bridge obfs4 5\.6\.7\.8:1 X/);
  assert.ok(!tor.buildTorrc({ bridges: { enabled: false } }).includes('UseBridges'));
});

function fakeSession() {
  return {
    proxies: [],
    async setProxy(cfg) { this.proxies.push(cfg); },
    async closeAllConnections() {},
    async fetch() { return { json: async () => ({ IP: '203.0.113.9', IsTor: false }) }; }
  };
}

test('rotation is fail-closed while Tor is not ready, and cycles circuits/proxies', async () => {
  const ses = fakeSession();
  const tor = { ready: false, socksPorts: [], progress: 0, newIdentity: async () => true };
  let settings = sanitize({ mode: 'tor', rotateSeconds: 0 });
  const r = new RotationEngine({ session: ses, tor, getSettings: () => settings });
  await r.apply();
  assert.strictEqual(ses.proxies.at(-1).proxyRules, BLACKHOLE);

  tor.ready = true;
  tor.socksPorts = [1, 2, 3];
  await r.apply();
  assert.strictEqual(ses.proxies.at(-1).proxyRules, 'socks5://127.0.0.1:1');
  await r.rotate();
  assert.strictEqual(ses.proxies.at(-1).proxyRules, 'socks5://127.0.0.1:2');

  settings = sanitize({ mode: 'proxies', rotateSeconds: 0, proxies: ['socks5://a:1', 'http://b:2'] });
  await r.apply();
  assert.strictEqual(ses.proxies.at(-1).proxyRules, 'socks5://a:1');
  await r.rotate();
  assert.strictEqual(ses.proxies.at(-1).proxyRules, 'http://b:2');

  settings = sanitize({ mode: 'proxies', rotateSeconds: 0, proxies: [] });
  await r.apply();
  assert.strictEqual(ses.proxies.at(-1).proxyRules, BLACKHOLE, 'empty pool blocks instead of going direct');
  r.stop();
});
