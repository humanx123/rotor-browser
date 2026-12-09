'use strict';
const { app, BrowserWindow, WebContentsView, ipcMain, session, Menu, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { TorManager } = require('./tor');
const { RotationEngine } = require('./rotation');
const { SettingsStore } = require('./settings');

// ---- Chromium hardening (must run before 'ready') --------------------------
app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'disable_non_proxied_udp');
app.commandLine.appendSwitch('webrtc-ip-handling-policy', 'disable_non_proxied_udp');
app.commandLine.appendSwitch('disable-quic'); // QUIC is UDP and would bypass SOCKS
app.commandLine.appendSwitch('dns-prefetch-disable');
app.commandLine.appendSwitch('disable-features', 'DnsOverHttps,AsyncDns,NetworkPrediction,InterestFeedContentSuggestions');
app.commandLine.appendSwitch('disable-background-networking');

if (!app.requestSingleInstanceLock()) app.quit();

const PARTITION = 'rotor-ephemeral'; // no "persist:" prefix → in-memory only
const CHROME_HEIGHT = 86;
const NEWTAB = 'rotor://newtab';
const ROOT = path.join(__dirname, '..');

let win;
let ses;
let tor;
let rotation;
let settings;
const tabs = new Map(); // id -> { view, id }
let activeId = null;
let nextId = 1;
let overlayOpen = false;

function torDir() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'tor');
  const osName = { win32: 'win', darwin: 'mac', linux: 'linux' }[process.platform];
  return path.join(ROOT, '..', 'vendor', 'tor', `${osName}-${process.arch}`);
}

function userAgent() {
  const major = process.versions.chrome.split('.')[0];
  const platform = {
    win32: 'Windows NT 10.0; Win64; x64',
    darwin: 'Macintosh; Intel Mac OS X 10_15_7',
    linux: 'X11; Linux x86_64'
  }[process.platform];
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

const send = (ch, payload) => win && !win.isDestroyed() && win.webContents.send(ch, payload);

// ---- Tabs ------------------------------------------------------------------
function tabInfo(t) {
  const wc = t.view.webContents;
  const url = wc.getURL();
  return {
    id: t.id,
    title: wc.getTitle() || 'New tab',
    url: url.startsWith('file:') && url.includes('newtab.html') ? '' : url,
    loading: wc.isLoading(),
    canGoBack: wc.navigationHistory.canGoBack(),
    canGoForward: wc.navigationHistory.canGoForward(),
    active: t.id === activeId
  };
}
const pushTabs = () => send('tabs', [...tabs.values()].map(tabInfo));

function layout() {
  if (!win) return;
  const [w, h] = win.getContentSize();
  for (const t of tabs.values()) {
    const visible = t.id === activeId && !overlayOpen;
    t.view.setVisible(visible);
    if (visible) t.view.setBounds({ x: 0, y: CHROME_HEIGHT, width: w, height: Math.max(0, h - CHROME_HEIGHT) });
  }
}

function toUrl(input) {
  const s = String(input || '').trim();
  if (!s || s === NEWTAB) return 'file://' + path.join(ROOT, 'renderer', 'newtab.html').replace(/\\/g, '/');
  if (/^(https?|file):\/\//i.test(s)) return s;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/.test(s) && !/\s/.test(s)) return `https://${s}`;
  return settings.get().searchUrl.replace('%s', encodeURIComponent(s));
}

function createTab(url = NEWTAB, activate = true) {
  const id = nextId++;
  const view = new WebContentsView({
    webPreferences: {
      session: ses,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      safeDialogs: true
    }
  });
  view.setBackgroundColor('#ffffff');
  const wc = view.webContents;
  wc.setWebRTCIPHandlingPolicy(settings.get().blockWebRTC ? 'disable_non_proxied_udp' : 'default_public_interface_only');
  wc.setWindowOpenHandler(({ url: u }) => {
    if (/^https?:/i.test(u)) createTab(u, true);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, u) => {
    if (!/^(https?|file|about|data|blob):/i.test(u)) e.preventDefault();
  });
  for (const ev of ['page-title-updated', 'did-navigate', 'did-navigate-in-page', 'did-start-loading', 'did-stop-loading']) {
    wc.on(ev, pushTabs);
  }
  wc.on('page-favicon-updated', (_e, favicons) => send('favicon', { id, favicon: favicons[0] || null }));
  wc.on('did-fail-load', (_e, code, desc, failedUrl, isMain) => {
    if (isMain && code !== -3) send('load-error', { id, code, desc, url: failedUrl });
  });
  wc.on('before-input-event', (e, input) => handleShortcut(e, input));
  win.contentView.addChildView(view);
  tabs.set(id, { id, view });
  wc.loadURL(toUrl(url));
  if (activate) activate_(id);
  else pushTabs();
  return id;
}

function activate_(id) {
  if (!tabs.has(id)) return;
  activeId = id;
  layout();
  pushTabs();
}

function closeTab(id) {
  const t = tabs.get(id);
  if (!t) return;
  win.contentView.removeChildView(t.view);
  t.view.webContents.close();
  tabs.delete(id);
  if (activeId === id) {
    const rest = [...tabs.keys()];
    if (rest.length) activate_(rest[rest.length - 1]);
    else createTab();
  } else pushTabs();
}

const activeWc = () => tabs.get(activeId)?.view.webContents;

function handleShortcut(e, input) {
  if (input.type !== 'keyDown') return;
  const mod = process.platform === 'darwin' ? input.meta : input.control;
  const k = input.key.toLowerCase();
  if (mod && k === 't') { e.preventDefault(); createTab(); }
  else if (mod && k === 'w') { e.preventDefault(); closeTab(activeId); }
  else if (mod && k === 'r') { e.preventDefault(); activeWc()?.reload(); }
  else if (mod && k === 'l') { e.preventDefault(); win.webContents.focus(); send('focus-address'); }
  else if (mod && input.shift && k === 'u') { e.preventDefault(); newIdentity(); }
  else if (k === 'f5') { e.preventDefault(); activeWc()?.reload(); }
  else if (input.alt && k === 'arrowleft') activeWc()?.navigationHistory.goBack();
  else if (input.alt && k === 'arrowright') activeWc()?.navigationHistory.goForward();
}

// ---- Network stack ---------------------------------------------------------
async function startNetwork() {
  const s = settings.get();
  if (s.mode === 'tor') {
    if (!tor.isAvailable()) {
      send('tor-progress', { progress: 0, summary: 'Tor binary missing — run "npm run fetch-tor"', error: true });
      await rotation.apply();
      return;
    }
    await rotation.apply(); // blackhole until bootstrapped
    await tor.start({ socksCount: s.torSocksPorts, bridges: s.bridges, exitCountry: s.exitCountry });
  } else {
    await tor.stop();
    await rotation.apply();
  }
}

async function newIdentity() {
  await ses.clearStorageData();
  await ses.clearCache();
  await ses.clearAuthCache();
  for (const id of [...tabs.keys()]) {
    const t = tabs.get(id);
    win.contentView.removeChildView(t.view);
    t.view.webContents.close();
    tabs.delete(id);
  }
  await rotation.rotate('new identity');
  createTab();
}

// ---- IPC -------------------------------------------------------------------
function registerIpc() {
  ipcMain.handle('tab:new', (_e, url) => createTab(url || NEWTAB));
  ipcMain.handle('tab:close', (_e, id) => closeTab(id));
  ipcMain.handle('tab:activate', (_e, id) => activate_(id));
  ipcMain.handle('nav:go', (_e, input) => activeWc()?.loadURL(toUrl(input)));
  ipcMain.handle('nav:back', () => activeWc()?.navigationHistory.goBack());
  ipcMain.handle('nav:forward', () => activeWc()?.navigationHistory.goForward());
  ipcMain.handle('nav:reload', () => activeWc()?.reload());
  ipcMain.handle('nav:stop', () => activeWc()?.stop());
  ipcMain.handle('net:rotate', () => rotation.rotate('manual'));
  ipcMain.handle('net:new-identity', () => newIdentity());
  ipcMain.handle('net:status', () => rotation.status());
  ipcMain.handle('net:check-ip', () => rotation.checkIp());
  ipcMain.handle('overlay', (_e, open) => {
    overlayOpen = !!open;
    layout();
  });
  ipcMain.handle('settings:get', () => ({ ...settings.get(), torAvailable: tor.isAvailable(), version: app.getVersion() }));
  ipcMain.handle('settings:set', async (_e, patch) => {
    const before = settings.get();
    const after = settings.set(patch);
    const torChanged =
      before.mode !== after.mode ||
      before.exitCountry !== after.exitCountry ||
      before.torSocksPorts !== after.torSocksPorts ||
      JSON.stringify(before.bridges) !== JSON.stringify(after.bridges);
    if (torChanged) await startNetwork();
    else await rotation.apply();
    for (const t of tabs.values()) {
      t.view.webContents.setWebRTCIPHandlingPolicy(after.blockWebRTC ? 'disable_non_proxied_udp' : 'default_public_interface_only');
    }
    return after;
  });
  ipcMain.handle('open-external', (_e, url) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
  });
}

// ---- App lifecycle ---------------------------------------------------------
app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  settings = new SettingsStore(app.getPath('userData'));
  ses = session.fromPartition(PARTITION);
  ses.setUserAgent(userAgent());
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(['fullscreen', 'clipboard-sanitized-write'].includes(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => ['fullscreen', 'clipboard-sanitized-write'].includes(permission));
  ses.webRequest.onBeforeSendHeaders((details, cb) => {
    const h = details.requestHeaders;
    h['DNT'] = '1';
    h['Sec-GPC'] = '1';
    cb({ requestHeaders: h });
  });
  ses.on('will-download', (_e, item) => {
    item.setSaveDialogOptions({ title: 'Save download' });
  });

  tor = new TorManager({ torDir: torDir(), dataDir: path.join(app.getPath('userData'), 'tor') });
  rotation = new RotationEngine({ session: ses, tor, getSettings: () => settings.get() });

  tor.on('progress', (p) => send('tor-progress', p));
  tor.on('ready', () => rotation.apply());
  tor.on('exit', (code) => {
    send('tor-progress', { progress: 0, summary: `Tor stopped (code ${code}) — traffic blocked`, error: true });
    rotation.apply();
  });
  tor.on('error', (err) => send('tor-progress', { progress: 0, summary: err.message, error: true }));
  rotation.on('changed', (st) => send('net-status', st));

  // Proxy-pool HTTP auth (http://user:pass@host:port entries).
  app.on('login', (event, _wc, _details, authInfo, cb) => {
    if (!authInfo.isProxy) return;
    const p = rotation.activeProxy();
    if (p && p.username && p.host === authInfo.host) {
      event.preventDefault();
      cb(p.username, p.password);
    }
  });

  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 480,
    backgroundColor: '#0f1115',
    title: 'Rotor Browser',
    icon: path.join(ROOT, 'renderer', 'icon.png'),
    webPreferences: {
      preload: path.join(ROOT, 'preload', 'chrome-preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  });
  win.webContents.on('before-input-event', (e, input) => handleShortcut(e, input));
  win.on('resize', layout);
  registerIpc();
  await win.loadFile(path.join(ROOT, 'renderer', 'index.html'));
  createTab();
  startNetwork().catch((e) => send('tor-progress', { progress: 0, summary: e.message, error: true }));

  if (process.env.ROTOR_SELFTEST) selfTest();
});

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  rotation?.stop();
  tor?.stop();
});

// Headless verification used by CI/dev: waits for Tor, checks IP, rotates, checks again.
async function selfTest() {
  const out = (m) => process.stdout.write(`[selftest] ${m}\n`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const result = { ok: false };
  try {
    const t0 = Date.now();
    while (!tor.ready && Date.now() - t0 < 180000) await wait(1000);
    if (!tor.ready) throw new Error('Tor did not bootstrap in 180 s');
    out(`tor ready in ${Math.round((Date.now() - t0) / 1000)} s, ports ${tor.socksPorts.join(',')}`);
    await rotation.checkIp();
    result.first = rotation.ip;
    out(`ip #1 ${JSON.stringify(rotation.ip)}`);
    await rotation.rotate('selftest');
    await rotation.checkIp();
    result.second = rotation.ip;
    out(`ip #2 ${JSON.stringify(rotation.ip)}`);
    result.ok = !!(result.first?.isTor && result.second?.isTor);
  } catch (e) {
    result.error = e.message;
  }
  out(JSON.stringify(result));
  if (process.env.ROTOR_SELFTEST_SHOT) {
    try {
      const shot = process.env.ROTOR_SELFTEST_SHOT;
      await wait(1500);
      fs.writeFileSync(shot, (await win.capturePage()).toPNG());
      const wc = activeWc();
      fs.writeFileSync(shot.replace(/\.png$/, '-newtab.png'), (await wc.capturePage()).toPNG());
      const url = process.env.ROTOR_SELFTEST_URL || 'https://check.torproject.org/';
      await wc.loadURL(url).catch((e) => out(`load error ${e.message}`));
      await wait(2500);
      out(`page title: ${wc.getTitle()}`);
      fs.writeFileSync(shot.replace(/\.png$/, '-page.png'), (await wc.capturePage()).toPNG());
    } catch (e) {
      out(`screenshot failed: ${e.message}`);
    }
  }
  if (process.env.ROTOR_SELFTEST === 'exit') app.exit(result.ok ? 0 : 1);
}

