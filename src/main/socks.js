'use strict';
// Minimal SOCKS4a / SOCKS5 (RFC 1928 + RFC 1929 user/pass) and HTTP CONNECT
// client helpers. Used by the local auth relay and by the proxy-pool tester.
const net = require('node:net');

/** Reads exactly n bytes from a socket (keeps any surplus for the next read). */
function reader(socket) {
  let buf = Buffer.alloc(0);
  let waiting = null;
  let failed = null;
  const pump = () => {
    if (!waiting) return;
    if (failed) {
      const w = waiting;
      waiting = null;
      w.reject(failed);
    } else if (buf.length >= waiting.n) {
      const w = waiting;
      waiting = null;
      const out = buf.subarray(0, w.n);
      buf = buf.subarray(w.n);
      w.resolve(out);
    }
  };
  const onData = (d) => {
    buf = Buffer.concat([buf, d]);
    pump();
  };
  const onEnd = () => {
    failed = failed || new Error('connection closed by proxy');
    pump();
  };
  const onError = (e) => {
    failed = e;
    pump();
  };
  socket.on('data', onData);
  socket.on('end', onEnd);
  socket.on('close', onEnd);
  socket.on('error', onError);
  return {
    read: (n) =>
      new Promise((resolve, reject) => {
        waiting = { n, resolve, reject };
        pump();
      }),
    /** Stops listening and returns bytes already received but not consumed. */
    release() {
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('close', onEnd);
      socket.off('error', onError);
      const rest = buf;
      buf = Buffer.alloc(0);
      return rest;
    }
  };
}

function encodeAddress(host) {
  if (net.isIPv4(host)) return Buffer.from([0x01, ...host.split('.').map(Number)]);
  if (net.isIPv6(host)) throw new Error('IPv6 literal destinations are not supported');
  const name = Buffer.from(host, 'utf8');
  if (name.length > 255) throw new Error('host name too long');
  return Buffer.concat([Buffer.from([0x03, name.length]), name]);
}

/** Performs the SOCKS5 greeting (+ RFC 1929 auth when credentials are given). */
async function socks5Greet(socket, rd, { username = '', password = '' } = {}) {
  const auth = !!(username || password);
  socket.write(Buffer.from(auth ? [0x05, 0x01, 0x02] : [0x05, 0x01, 0x00]));
  const [ver, method] = await rd.read(2);
  if (ver !== 0x05) throw new Error('not a SOCKS5 proxy');
  if (method === 0xff) throw new Error('proxy rejected the authentication method');
  if (method === 0x02) {
    if (!auth) throw new Error('proxy requires a username and password');
    const u = Buffer.from(username, 'utf8');
    const p = Buffer.from(password, 'utf8');
    if (u.length > 255 || p.length > 255) throw new Error('credentials too long');
    socket.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
    const [, status] = await rd.read(2);
    if (status !== 0x00) throw new Error('proxy rejected the username/password');
  } else if (method !== 0x00) {
    throw new Error(`unsupported SOCKS5 method ${method}`);
  }
}

const SOCKS5_ERRORS = {
  1: 'general failure', 2: 'not allowed by ruleset', 3: 'network unreachable', 4: 'host unreachable',
  5: 'connection refused', 6: 'TTL expired', 7: 'command not supported', 8: 'address type not supported'
};

/** Reads a SOCKS5 CONNECT reply; returns the raw reply bytes. */
async function socks5ReadReply(rd) {
  const head = await rd.read(4);
  if (head[1] !== 0x00) throw new Error(`SOCKS5: ${SOCKS5_ERRORS[head[1]] || `error ${head[1]}`}`);
  let rest;
  if (head[3] === 0x01) rest = await rd.read(4 + 2);
  else if (head[3] === 0x04) rest = await rd.read(16 + 2);
  else if (head[3] === 0x03) {
    const len = await rd.read(1);
    rest = Buffer.concat([len, await rd.read(len[0] + 2)]);
  } else throw new Error('SOCKS5: bad reply');
  return Buffer.concat([head, rest]);
}

function connectTcp(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    const t = setTimeout(() => {
      s.destroy();
      reject(new Error(`timeout connecting to ${host}:${port}`));
    }, timeoutMs);
    s.once('connect', () => {
      clearTimeout(t);
      resolve(s);
    });
    s.once('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

/**
 * Opens a tunnel to dest through proxy. proxy = { scheme, host, port, username, password }.
 * Resolves with a connected socket whose bytes go to dest.
 */
async function openTunnel(proxy, destHost, destPort, timeoutMs = 15000) {
  const socket = await connectTcp(proxy.host, proxy.port, timeoutMs);
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error('proxy timed out')));
  const rd = reader(socket);
  try {
    if (proxy.scheme === 'socks5') {
      await socks5Greet(socket, rd, proxy);
      const port = Buffer.alloc(2);
      port.writeUInt16BE(destPort);
      socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), encodeAddress(destHost), port]));
      await socks5ReadReply(rd);
    } else if (proxy.scheme === 'socks4') {
      const port = Buffer.alloc(2);
      port.writeUInt16BE(destPort);
      // SOCKS4a: IP 0.0.0.1 + host name lets the proxy resolve DNS.
      socket.write(Buffer.concat([
        Buffer.from([0x04, 0x01]), port, Buffer.from([0, 0, 0, 1]),
        Buffer.from(proxy.username || '', 'utf8'), Buffer.from([0]), Buffer.from(destHost, 'utf8'), Buffer.from([0])
      ]));
      const reply = await rd.read(8);
      if (reply[1] !== 0x5a) throw new Error('SOCKS4 request rejected');
    } else {
      // http / https proxies: CONNECT. (https:// proxy = TLS to the proxy itself; we only test plain CONNECT for http.)
      const lines = [`CONNECT ${destHost}:${destPort} HTTP/1.1`, `Host: ${destHost}:${destPort}`];
      if (proxy.username || proxy.password) {
        lines.push(`Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')}`);
      }
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      let head = Buffer.alloc(0);
      while (!head.includes('\r\n\r\n')) {
        head = Buffer.concat([head, await rd.read(1)]);
        if (head.length > 8192) throw new Error('bad proxy response');
      }
      const status = head.toString('latin1').split('\r\n')[0];
      if (!/^HTTP\/1\.[01] 200/.test(status)) {
        throw new Error(/ 407/.test(status) ? 'proxy rejected the username/password' : `proxy said: ${status}`);
      }
    }
  } catch (e) {
    rd.release();
    socket.destroy();
    throw e;
  }
  const rest = rd.release();
  socket.setTimeout(0);
  if (rest.length) socket.unshift(rest);
  return socket;
}

module.exports = { reader, socks5Greet, socks5ReadReply, openTunnel, encodeAddress, connectTcp };
