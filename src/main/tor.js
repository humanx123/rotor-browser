'use strict';
// Runs the bundled Tor Expert Bundle as a child process and talks to it over
// the control port (cookie auth). Exposes N isolated SOCKS ports so the
// browser can hop between circuits instantly.
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// torrc values: forward slashes and quotes so Windows paths with spaces work.
const q = (p) => `"${p.replace(/\\/g, '/')}"`;

class TorManager extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.torDir    folder with tor/ and data/ from the expert bundle
   * @param {string} o.dataDir   writable folder for Tor state
   */
  constructor({ torDir, dataDir }) {
    super();
    this.torDir = torDir;
    this.dataDir = dataDir;
    this.proc = null;
    this.socksPorts = [];
    this.controlPort = 0;
    this.progress = 0;
    this.ready = false;
    this.lastNewnym = 0;
  }

  get binary() {
    return path.join(this.torDir, 'tor', process.platform === 'win32' ? 'tor.exe' : 'tor');
  }

  isAvailable() {
    return fs.existsSync(this.binary);
  }

  buildTorrc({ bridges, exitCountry, upstreamProxy }) {
    const lines = [
      `DataDirectory ${q(path.join(this.dataDir, 'data'))}`,
      ...this.socksPorts.map((p) => `SocksPort 127.0.0.1:${p} IsolateDestAddr`),
      `ControlPort 127.0.0.1:${this.controlPort}`,
      'CookieAuthentication 1',
      `CookieAuthFile ${q(path.join(this.dataDir, 'control_auth_cookie'))}`,
      `GeoIPFile ${q(path.join(this.torDir, 'data', 'geoip'))}`,
      `GeoIPv6File ${q(path.join(this.torDir, 'data', 'geoip6'))}`,
      'ClientOnly 1',
      'AvoidDiskWrites 1',
      // Tor exits by itself if the browser process dies.
      `__OwningControllerProcess ${process.pid}`
    ];
    if (exitCountry && /^[a-z]{2}$/i.test(exitCountry)) {
      lines.push(`ExitNodes {${exitCountry.toLowerCase()}}`, 'StrictNodes 1');
    }
    if (upstreamProxy && upstreamProxy.port) {
      // Tor over VPN. Always a loopback relay without password, so no VPN secret lands in torrc.
      lines.push(`Socks5Proxy ${upstreamProxy.host}:${upstreamProxy.port}`);
    }
    lines.push(...this.bridgeConfig(bridges));
    return lines.join('\n') + '\n';
  }

  /** Reads pt_config.json shipped with the bundle (official built-in bridges). */
  bridgeConfig(bridges) {
    if (!bridges || !bridges.enabled) return [];
    const ptDir = path.join(this.torDir, 'tor', 'pluggable_transports');
    let cfg;
    try {
      cfg = JSON.parse(fs.readFileSync(path.join(ptDir, 'pt_config.json'), 'utf8'));
    } catch {
      return [];
    }
    const ptPath = ptDir.replace(/\\/g, '/') + '/';
    const plugins = Object.values(cfg.pluggableTransports || {}).map((l) =>
      l.replace('${pt_path}', ptPath).replace(/exec (\S+)/, (_m, exe) => `exec ${q(exe)}`)
    );
    let list;
    if (bridges.type === 'custom') {
      list = String(bridges.custom || '')
        .split(/\r?\n/)
        .map((s) => s.trim().replace(/^Bridge\s+/i, ''))
        .filter(Boolean);
    } else {
      list = (cfg.bridges && cfg.bridges[bridges.type]) || [];
    }
    if (!list.length) return [];
    return ['UseBridges 1', ...plugins, ...list.map((b) => `Bridge ${b}`)];
  }

  async start(opts) {
    await this.stop();
    if (!this.isAvailable()) throw new Error(`Tor binary not found at ${this.binary}`);
    fs.mkdirSync(path.join(this.dataDir, 'data'), { recursive: true });
    const count = Math.max(1, Math.min(10, opts.socksCount || 5));
    this.socksPorts = [];
    for (let i = 0; i < count; i++) this.socksPorts.push(await freePort());
    this.controlPort = await freePort();
    const torrc = path.join(this.dataDir, 'torrc');
    fs.writeFileSync(torrc, this.buildTorrc(opts));

    const libDir = path.join(this.torDir, 'tor');
    const env = { ...process.env };
    if (process.platform === 'linux') env.LD_LIBRARY_PATH = [libDir, env.LD_LIBRARY_PATH].filter(Boolean).join(':');
    if (process.platform === 'darwin') env.DYLD_LIBRARY_PATH = libDir;

    this.progress = 0;
    this.ready = false;
    this.emit('progress', { progress: 0, summary: 'Starting Tor' });
    const proc = spawn(this.binary, ['-f', torrc, '--defaults-torrc', path.join(this.torDir, 'data', 'torrc-defaults'), '--ignore-missing-torrc'], {
      cwd: libDir,
      env,
      windowsHide: true
    });
    this.proc = proc;
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        this.emit('log', line);
        const m = line.match(/Bootstrapped (\d+)%[^:]*: (.*)$/);
        if (m) {
          this.progress = Number(m[1]);
          this.emit('progress', { progress: this.progress, summary: m[2] });
          if (this.progress === 100 && !this.ready) {
            this.ready = true;
            this.emit('ready');
          }
        }
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', (code) => {
      if (this.proc === proc) {
        this.proc = null;
        this.ready = false;
        this.emit('exit', code);
      }
    });
    proc.on('error', (err) => this.emit('error', err));
  }

  async stop() {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    this.ready = false;
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 3000);
      proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      try {
        proc.kill();
      } catch {
        resolve();
      }
    });
  }

  /** Sends one control-port command after cookie authentication. */
  control(command) {
    return new Promise((resolve, reject) => {
      let cookie;
      try {
        cookie = fs.readFileSync(path.join(this.dataDir, 'control_auth_cookie')).toString('hex');
      } catch (e) {
        reject(new Error('Tor control cookie not available yet'));
        return;
      }
      const sock = net.connect(this.controlPort, '127.0.0.1');
      const replies = [];
      let buf = '';
      sock.setTimeout(8000, () => sock.destroy(new Error('Tor control timeout')));
      sock.on('error', reject);
      sock.on('connect', () => {
        sock.write(`AUTHENTICATE ${cookie}\r\n${command}\r\nQUIT\r\n`);
      });
      sock.on('data', (d) => {
        buf += d.toString();
        let idx;
        while ((idx = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (/^\d{3} /.test(line)) replies.push(line);
        }
      });
      sock.on('close', () => {
        const [auth, res] = replies;
        if (!auth || !auth.startsWith('250')) return reject(new Error(`Tor auth failed: ${auth || 'no reply'}`));
        if (!res || !res.startsWith('250')) return reject(new Error(`Tor command failed: ${res || 'no reply'}`));
        resolve(res);
      });
    });
  }

  /** New circuits for every new connection. Tor rate-limits this to ~10s. */
  async newIdentity() {
    const now = Date.now();
    if (now - this.lastNewnym < 10000) return false;
    this.lastNewnym = now;
    await this.control('SIGNAL NEWNYM');
    return true;
  }
}

module.exports = { TorManager, freePort };
