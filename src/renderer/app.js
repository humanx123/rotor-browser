'use strict';
const $ = (id) => document.getElementById(id);
const api = window.rotor;
let tabs = [];
const favicons = new Map();
let editingAddress = false;
let netStatus = null;

function toast(msg, ms = 2500) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), ms);
}

// ---- Tabs ------------------------------------------------------------------
function renderTabs() {
  const box = $('tabs');
  box.replaceChildren(
    ...tabs.map((t) => {
      const el = document.createElement('div');
      el.className = `tab${t.active ? ' active' : ''}${t.loading ? ' loading' : ''}`;
      el.setAttribute('role', 'tab');
      el.setAttribute('aria-selected', String(t.active));
      el.title = t.title;
      const fav = favicons.get(t.id);
      let icon;
      if (fav && !t.loading) {
        icon = document.createElement('img');
        icon.src = fav;
        icon.alt = '';
        icon.onerror = () => icon.replaceWith(Object.assign(document.createElement('span'), { className: 'ph' }));
      } else {
        icon = Object.assign(document.createElement('span'), { className: 'ph' });
      }
      const title = Object.assign(document.createElement('span'), { className: 'title', textContent: t.title });
      const x = Object.assign(document.createElement('button'), { className: 'x', textContent: '✕', title: 'Close tab (Ctrl+W)' });
      x.setAttribute('aria-label', 'Close tab');
      x.onclick = (e) => {
        e.stopPropagation();
        api.closeTab(t.id);
      };
      el.append(icon, title, x);
      el.onclick = () => api.activateTab(t.id);
      el.onauxclick = (e) => e.button === 1 && api.closeTab(t.id);
      return el;
    })
  );
  const active = tabs.find((t) => t.active);
  if (active) {
    $('back').disabled = !active.canGoBack;
    $('forward').disabled = !active.canGoForward;
    $('reload').innerHTML = active.loading ? '&#10005;' : '&#8635;';
    if (!editingAddress) $('address').value = active.url;
    const lock = $('lock');
    lock.className = active.url.startsWith('https://') ? 'secure' : active.url.startsWith('http://') ? 'insecure' : '';
    document.title = `${active.title} — Rotor Browser`;
  }
}

api.onTabs((list) => {
  tabs = list;
  renderTabs();
});
api.onFavicon(({ id, favicon }) => {
  if (favicon && /^(https?|data):/.test(favicon)) favicons.set(id, favicon);
  renderTabs();
});
api.onLoadError(({ desc }) => toast(`Could not load page: ${desc}`, 4000));
api.onFocusAddress(() => {
  $('address').focus();
  $('address').select();
});

$('newtab').onclick = () => api.newTab();
$('back').onclick = () => api.back();
$('forward').onclick = () => api.forward();
$('reload').onclick = () => (tabs.find((t) => t.active)?.loading ? api.stop() : api.reload());
$('address').addEventListener('focus', () => {
  editingAddress = true;
  $('address').select();
});
$('address').addEventListener('blur', () => {
  editingAddress = false;
  renderTabs();
});
$('addressForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('address').value.trim();
  if (!v) return;
  api.go(v);
  $('address').blur();
});

// ---- Network status --------------------------------------------------------
function fmtCountdown(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.round((ts - Date.now()) / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}` : `${s}s`;
}

function renderNet() {
  const st = netStatus;
  if (!st) return;
  const pill = $('netpill');
  pill.className = `pill ${st.mode}`;
  $('netlabel').textContent = st.label;
  let ip = '';
  if (st.ip?.address) ip = `· ${st.ip.address}${st.ip.isTor ? ' (Tor)' : ''}`;
  else if (st.ip?.error) ip = '· IP check failed';
  else if (st.mode !== 'none') ip = '· checking…';
  if (st.nextRotation) ip += ` · ⟳ ${fmtCountdown(st.nextRotation)}`;
  $('netip').textContent = ip;
  pill.title = `Exit IP: ${st.ip?.address || 'unknown'}\nClick to re-check`;
}
setInterval(renderNet, 1000);

api.onNetStatus((st) => {
  const prevIp = netStatus?.ip?.address;
  netStatus = st;
  renderNet();
  if (st.ip?.address && prevIp && st.ip.address !== prevIp) toast(`New exit IP: ${st.ip.address}`);
});

api.onTorProgress(({ progress, summary, error }) => {
  const bar = $('progressBar');
  bar.classList.toggle('error', !!error);
  bar.style.width = progress >= 100 ? '0' : `${progress}%`;
  if (error) toast(summary, 6000);
  else if (progress < 100) {
    $('netlabel').textContent = `Tor ${progress}% · ${summary}`;
  }
});

$('netpill').onclick = () => api.checkIp();
$('rotate').onclick = async () => {
  toast('Rotating route…');
  await api.rotate();
};
$('identity').onclick = async () => {
  toast('New identity: wiping session…');
  favicons.clear();
  await api.newIdentity();
};
api.status().then((st) => {
  netStatus = st;
  renderNet();
});

// ---- Settings --------------------------------------------------------------
async function openSettings() {
  const s = await api.getSettings();
  const uiMode = s.mode === 'tor' && s.torViaVpn ? 'torvpn' : s.mode;
  document.querySelectorAll('input[name=mode]').forEach((r) => (r.checked = r.value === uiMode));
  $('rotateSeconds').value = String(s.rotateSeconds);
  if (![...$('rotateSeconds').options].some((o) => o.value === String(s.rotateSeconds))) {
    $('rotateSeconds').add(new Option(`${s.rotateSeconds} s`, String(s.rotateSeconds), true, true));
  }
  $('clearOnRotate').checked = s.clearOnRotate;
  $('blockWebRTC').checked = s.blockWebRTC;
  $('torSocksPorts').value = s.torSocksPorts;
  $('exitCountry').value = s.exitCountry;
  $('bridgesEnabled').checked = s.bridges.enabled;
  $('bridgeType').value = s.bridges.type;
  $('bridgeCustom').value = s.bridges.custom;
  $('proxies').value = s.proxies.join('\n');
  $('searchUrl').value = s.searchUrl;
  $('settingsMsg').textContent = s.torAvailable ? `v${s.version}` : 'Tor binary missing — run "npm run fetch-tor"';
  syncSettingsVisibility();
  $('settings').hidden = false;
  await api.setOverlay(true);
}
async function closeSettings() {
  $('settings').hidden = true;
  await api.setOverlay(false);
}
function syncSettingsVisibility() {
  const mode = document.querySelector('input[name=mode]:checked')?.value;
  document.querySelectorAll('fieldset[data-for]').forEach((f) => (f.style.display = f.dataset.for.split(' ').includes(mode) ? '' : 'none'));
  $('bridgeCustom').style.display = $('bridgeType').value === 'custom' ? '' : 'none';
}
document.querySelectorAll('input[name=mode]').forEach((r) => r.addEventListener('change', syncSettingsVisibility));
$('bridgeType').addEventListener('change', syncSettingsVisibility);
$('settingsBtn').onclick = () => ($('settings').hidden ? openSettings() : closeSettings());
$('closeSettings').onclick = closeSettings;
document.addEventListener('keydown', (e) => e.key === 'Escape' && !$('settings').hidden && closeSettings());

$('saveSettings').onclick = async () => {
  const uiMode = document.querySelector('input[name=mode]:checked')?.value;
  const patch = {
    mode: uiMode === 'torvpn' ? 'tor' : uiMode,
    torViaVpn: uiMode === 'torvpn',
    rotateSeconds: Number($('rotateSeconds').value),
    clearOnRotate: $('clearOnRotate').checked,
    blockWebRTC: $('blockWebRTC').checked,
    torSocksPorts: Number($('torSocksPorts').value),
    exitCountry: $('exitCountry').value.trim(),
    bridges: { enabled: $('bridgesEnabled').checked, type: $('bridgeType').value, custom: $('bridgeCustom').value },
    proxies: $('proxies').value.split('\n'),
    searchUrl: $('searchUrl').value
  };
  $('settingsMsg').textContent = 'Applying…';
  try {
    const saved = await api.setSettings(patch);
    const dropped = patch.proxies.filter((p) => p.trim()).length - saved.proxies.length;
    $('settingsMsg').textContent = dropped > 0 ? `Saved. ${dropped} invalid proxy line(s) ignored.` : 'Saved.';
    if (patch.mode === 'direct') toast('Direct mode: your real IP is exposed', 5000);
    setTimeout(closeSettings, 600);
  } catch (e) {
    $('settingsMsg').textContent = `Error: ${e.message}`;
  }
};

// ---- VPN assistant ----------------------------------------------------------
let vpnProviders = [];
let lastTest = [];
const ipcError = (e) => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

function renderVpnProvider() {
  const p = vpnProviders.find((x) => x.id === $('vpnProvider').value);
  if (!p) return;
  $('vpnServers').replaceChildren(
    ...p.servers.map((s, i) => {
      const l = document.createElement('label');
      const cb = Object.assign(document.createElement('input'), { type: 'checkbox', value: s.id, checked: i < 3 });
      l.append(cb, document.createTextNode(s.label));
      return l;
    })
  );
  $('vpnCreds').hidden = !p.needsAuth;
  $('vpnHelp').textContent = p.credentialsHelp;
}

async function initVpn() {
  vpnProviders = await api.vpnProviders();
  $('vpnProvider').replaceChildren(...vpnProviders.map((p) => new Option(p.name, p.id)));
  renderVpnProvider();
}
$('vpnProvider').addEventListener('change', renderVpnProvider);
$('vpnHelpLink').onclick = () => {
  const p = vpnProviders.find((x) => x.id === $('vpnProvider').value);
  if (p) api.openExternal(p.helpUrl);
};

function renderResults(results) {
  lastTest = results;
  $('vpnResults').replaceChildren(
    ...results.map((r) => {
      const li = document.createElement('li');
      li.className = r.ok === true ? 'ok' : r.ok === null ? 'skip' : 'bad';
      li.textContent =
        r.ok === true
          ? `✓ ${r.host} → exit IP ${r.ip} · ${r.ms} ms`
          : `${r.ok === null ? '•' : '✗'} ${r.host || '(invalid line)'} — ${r.error}`;
      return li;
    })
  );
  $('vpnPrune').hidden = !results.some((r) => r.ok === false);
}

async function runTest(lines) {
  $('vpnResults').replaceChildren(Object.assign(document.createElement('li'), { textContent: `Testing ${lines.length} server(s)…` }));
  const results = await api.vpnTest(lines);
  renderResults(results);
  return results;
}

function setBusy(busy) {
  for (const id of ['vpnAuto', 'vpnTest', 'vpnPrune', 'saveSettings']) $(id).disabled = busy;
}

$('vpnTest').onclick = async () => {
  const lines = $('proxies').value.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return toast('The pool is empty');
  setBusy(true);
  try {
    await runTest(lines);
  } finally {
    setBusy(false);
  }
};

$('vpnPrune').onclick = () => {
  const dead = new Set(lastTest.filter((r) => r.ok === false).map((r) => r.line));
  $('proxies').value = $('proxies').value.split('\n').filter((l) => !dead.has(l.trim())).join('\n');
  renderResults(lastTest.filter((r) => r.ok !== false));
};

$('vpnAuto').onclick = async () => {
  const servers = [...$('vpnServers').querySelectorAll('input:checked')].map((c) => c.value);
  setBusy(true);
  $('settingsMsg').textContent = 'Setting up VPN…';
  try {
    const lines = await api.vpnBuild({
      provider: $('vpnProvider').value,
      servers,
      username: $('vpnUser').value,
      password: $('vpnPass').value
    });
    const results = await runTest(lines);
    const good = results.filter((r) => r.ok === true).map((r) => r.line);
    if (!good.length) {
      $('settingsMsg').textContent = 'No server answered. Check the credentials (or connect the Mullvad app) and try again.';
      return;
    }
    $('vpnPass').value = '';
    $('proxies').value = good.join('\n');
    // Keep "Tor + VPN" if chosen; otherwise switch to the VPN pool.
    const keep = document.querySelector('input[name=mode]:checked')?.value === 'torvpn';
    document.querySelectorAll('input[name=mode]').forEach((r) => (r.checked = r.value === (keep ? 'torvpn' : 'proxies')));
    syncSettingsVisibility();
    setBusy(false);
    await $('saveSettings').onclick();
    toast(`VPN ready: ${good.length} server(s) in rotation`, 4000);
  } catch (e) {
    $('settingsMsg').textContent = ipcError(e);
  } finally {
    setBusy(false);
  }
};

initVpn();
