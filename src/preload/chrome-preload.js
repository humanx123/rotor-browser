'use strict';
// Narrow, explicit bridge for the browser chrome UI. Web pages never get this.
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (ch) => (...args) => ipcRenderer.invoke(ch, ...args);
const on = (ch) => (fn) => {
  const h = (_e, payload) => fn(payload);
  ipcRenderer.on(ch, h);
  return () => ipcRenderer.removeListener(ch, h);
};

contextBridge.exposeInMainWorld('rotor', {
  newTab: invoke('tab:new'),
  closeTab: invoke('tab:close'),
  activateTab: invoke('tab:activate'),
  go: invoke('nav:go'),
  back: invoke('nav:back'),
  forward: invoke('nav:forward'),
  reload: invoke('nav:reload'),
  stop: invoke('nav:stop'),
  rotate: invoke('net:rotate'),
  newIdentity: invoke('net:new-identity'),
  status: invoke('net:status'),
  checkIp: invoke('net:check-ip'),
  setOverlay: invoke('overlay'),
  getSettings: invoke('settings:get'),
  setSettings: invoke('settings:set'),
  openExternal: invoke('open-external'),
  vpnProviders: invoke('vpn:providers'),
  vpnBuild: invoke('vpn:build'),
  vpnTest: invoke('vpn:test'),
  onTabs: on('tabs'),
  onFavicon: on('favicon'),
  onLoadError: on('load-error'),
  onNetStatus: on('net-status'),
  onTorProgress: on('tor-progress'),
  onFocusAddress: on('focus-address')
});
