importScripts('shared/core.js');

const COLOR_DARK = '#CEB06B';
const COLOR_DIM = '#C98A4B';
const COLOR_OFF = '#5B6068';

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const merged = Object.assign({}, GG.DEFAULTS, settings || {});
  merged.sites = Object.assign({}, (settings && settings.sites) || {});
  return merged;
}

async function setBadge(tabId, action, override) {
  if (!tabId) return;
  let text = '';
  let color = COLOR_OFF;
  if (override === 'off') {
    text = 'off';
    color = COLOR_OFF;
  } else if (action === 'soft-dark') {
    text = '●';
    color = COLOR_DARK;
  } else if (action === 'warm-dim') {
    text = '◐';
    color = COLOR_DIM;
  }
  try {
    await chrome.action.setBadgeText({ tabId, text });
    await chrome.action.setBadgeBackgroundColor({ tabId, color });
  } catch (_) {}
}

chrome.runtime.onInstalled.addListener(async () => {
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings) {
    await chrome.storage.local.set({ settings: GG.DEFAULTS, cache: { pages: {}, hosts: {} } });
  }
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.type === 'gg:state' && sender.tab) {
    setBadge(sender.tab.id, msg.action, msg.override);
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const host = GG.hostFromUrl(tab && tab.url);
  const s = await getSettings();

  if (command === 'toggle-enabled') {
    s.enabled = !s.enabled;
  } else if (command === 'cycle-site' && host) {
    const cur = GG.siteOverride(s, host);
    // Auto -> Off -> Darken -> Auto
    if (!cur) s.sites[host] = 'off';
    else if (cur === 'off') s.sites[host] = 'darken';
    else delete s.sites[host];
  } else if (command === 'toggle-style') {
    s.style = s.style === 'soft-dark' ? 'warm-dim' : 'soft-dark';
  } else {
    return;
  }

  await chrome.storage.local.set({ settings: s });
});
