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
  document.querySelectorAll('input[name=mode]').forEach((r) => (r.checked = r.value === s.mode));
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
  document.querySelectorAll('fieldset[data-for]').forEach((f) => (f.style.display = f.dataset.for === mode ? '' : 'none'));
  $('bridgeCustom').style.display = $('bridgeType').value === 'custom' ? '' : 'none';
}
document.querySelectorAll('input[name=mode]').forEach((r) => r.addEventListener('change', syncSettingsVisibility));
$('bridgeType').addEventListener('change', syncSettingsVisibility);
$('settingsBtn').onclick = () => ($('settings').hidden ? openSettings() : closeSettings());
$('closeSettings').onclick = closeSettings;
document.addEventListener('keydown', (e) => e.key === 'Escape' && !$('settings').hidden && closeSettings());

$('saveSettings').onclick = async () => {
  const patch = {
    mode: document.querySelector('input[name=mode]:checked')?.value,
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
