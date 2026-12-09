'use strict';
// Dev tool: a local SOCKS5 server that REQUIRES username/password (RFC 1929),
// like NordVPN/PIA endpoints. Lets you test Rotor's VPN mode and auth relay
// without a real VPN account.
//
//   node scripts/fake-vpn.js            # listens on 127.0.0.1:18080, user "demo", pass "s3cret"
//   pool line: socks5://demo:s3cret@127.0.0.1:18080
const net = require('node:net');

const PORT = Number(process.env.PORT || 18080);
const USER = process.env.VPN_USER || 'demo';
const PASS = process.env.VPN_PASS || 's3cret';
let ok = 0;
let bad = 0;

net
  .createServer((c) => {
    let st = 0;
    let buf = Buffer.alloc(0);
    c.on('error', () => {});
    c.on('data', function onData(d) {
      buf = Buffer.concat([buf, d]);
      if (st === 0 && buf.length >= 2 && buf.length >= 2 + buf[1]) {
        const methods = [...buf.subarray(2, 2 + buf[1])];
        buf = buf.subarray(2 + buf[1]);
        if (!methods.includes(2)) {
          bad++;
          console.log(`client without credentials rejected (rejected=${bad})`);
          return c.end(Buffer.from([5, 0xff]));
        }
        c.write(Buffer.from([5, 2]));
        st = 1;
      }
      if (st === 1 && buf.length >= 2 && buf.length >= 3 + buf[1] && buf.length >= 3 + buf[1] + buf[2 + buf[1]]) {
        const ul = buf[1];
        const u = buf.subarray(2, 2 + ul).toString();
        const pl = buf[2 + ul];
        const p = buf.subarray(3 + ul, 3 + ul + pl).toString();
        buf = buf.subarray(3 + ul + pl);
        if (u !== USER || p !== PASS) {
          bad++;
          console.log(`wrong username/password (rejected=${bad})`);
          return c.end(Buffer.from([1, 1]));
        }
        ok++;
        c.write(Buffer.from([1, 0]));
        st = 2;
      }
      if (st === 2 && buf.length >= 5) {
        let host;
        let off;
        if (buf[3] === 1) {
          if (buf.length < 10) return;
          host = [...buf.subarray(4, 8)].join('.');
          off = 8;
        } else if (buf[3] === 3) {
          if (buf.length < 7 + buf[4]) return;
          host = buf.subarray(5, 5 + buf[4]).toString();
          off = 5 + buf[4];
        } else return c.destroy();
        const port = buf.readUInt16BE(off);
        buf = buf.subarray(off + 2);
        st = 3;
        c.off('data', onData);
        c.pause();
        console.log(`auth ok #${ok} CONNECT ${host}:${port}`);
        const up = net.connect(port, host, () => {
          c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          if (buf.length) up.write(buf);
          c.pipe(up);
          up.pipe(c);
          c.resume();
        });
        up.on('error', () => c.end(Buffer.from([5, 1, 0, 1, 0, 0, 0, 0, 0, 0])));
      }
    });
  })
  .listen(PORT, '127.0.0.1', () => console.log(`fake VPN (SOCKS5 + auth) on 127.0.0.1:${PORT}`));
