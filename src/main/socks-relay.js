'use strict';
// Loopback SOCKS5 server (no auth) that forwards every connection through one
// upstream proxy of any kind (SOCKS5/SOCKS4/HTTP, with or without password).
// Used for (1) Chromium, which cannot log in to SOCKS5 proxies, and (2) Tor in
// "Tor over VPN" mode, so VPN passwords never have to be written into torrc.
// Destination host names are passed on unresolved (no local DNS leak).
const net = require('node:net');
const { reader, openTunnel } = require('./socks');

async function readClientRequest(rd) {
  const [ver, nmethods] = await rd.read(2);
  if (ver !== 0x05) throw new Error('client is not SOCKS5');
  await rd.read(nmethods);
  return null;
}

class SocksAuthRelay {
  constructor(upstream) {
    this.upstream = { scheme: 'socks5', ...upstream }; // { scheme, host, port, username, password }
    this.server = null;
    this.port = 0;
    this.sockets = new Set();
  }

  start() {
    if (this.server) return Promise.resolve(this.port);
    this.server = net.createServer((client) => this.handle(client));
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      // Loopback only: never reachable from the LAN.
      this.server.listen(0, '127.0.0.1', () => {
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  async handle(client) {
    this.sockets.add(client);
    client.on('close', () => this.sockets.delete(client));
    client.on('error', () => {});
    const rd = reader(client);
    let upstream;
    try {
      await readClientRequest(rd);
      client.write(Buffer.from([0x05, 0x00])); // no auth towards the browser
      const head = await rd.read(4);
      if (head[1] !== 0x01) throw new Error('only CONNECT is supported');
      let addr;
      if (head[3] === 0x01) addr = await rd.read(4);
      else if (head[3] === 0x04) addr = await rd.read(16);
      else if (head[3] === 0x03) {
        const len = await rd.read(1);
        addr = Buffer.concat([len, await rd.read(len[0])]);
      } else throw new Error('bad address type');
      const portBuf = await rd.read(2);
      const destPort = portBuf.readUInt16BE(0);
      let destHost;
      if (head[3] === 0x01) destHost = [...addr].join('.');
      else if (head[3] === 0x03) destHost = addr.subarray(1).toString('utf8');
      else destHost = (addr.toString('hex').match(/.{4}/g) || []).join(':');

      // openTunnel speaks SOCKS5 / SOCKS4a / HTTP CONNECT (with or without a
      // password) to the real upstream. Host names are passed through unresolved.
      upstream = await openTunnel(this.upstream, destHost, destPort, 15000);
      this.sockets.add(upstream);
      upstream.on('close', () => this.sockets.delete(upstream));
      client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      const pending = rd.release();
      if (pending.length) upstream.write(pending);
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
      client.pipe(upstream);
      upstream.pipe(client);
    } catch {
      // SOCKS5 "general failure" so Chromium shows a proxy error instead of hanging.
      if (!client.destroyed) client.end(Buffer.from([0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      upstream?.destroy();
    }
  }

  stop() {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.server?.close();
    this.server = null;
  }
}

/** Keeps one relay per upstream (host:port:user). */
class RelayPool {
  constructor() {
    this.relays = new Map();
  }
  key(p) {
    return `${p.host}:${p.port}:${p.username}`;
  }
  async portFor(p) {
    const k = this.key(p);
    let r = this.relays.get(k);
    if (!r || r.upstream.password !== p.password) {
      r?.stop();
      r = new SocksAuthRelay(p);
      this.relays.set(k, r);
    }
    return r.start();
  }
  /** Stops relays whose upstream is no longer in the pool. */
  prune(keep) {
    const wanted = new Set(keep.map((p) => this.key(p)));
    for (const [k, r] of this.relays) {
      if (!wanted.has(k)) {
        r.stop();
        this.relays.delete(k);
      }
    }
  }
  stopAll() {
    for (const r of this.relays.values()) r.stop();
    this.relays.clear();
  }
}

/** True when Chromium needs the relay to use this proxy. */
const needsRelay = (p) => p.scheme === 'socks5' && !!(p.username || p.password);

module.exports = { SocksAuthRelay, RelayPool, needsRelay };
