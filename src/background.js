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
  const { settings, cache } = await chrome.storage.local.get(['settings', 'cache']);
  const patch = {};
  if (!settings) {
    patch.settings = GG.DEFAULTS;
  } else if (settings.style !== 'warm-dim') {
    // v2.0.0: Auto is strictly non-inverting warm-dim; Dark is explicit per-site.
    patch.settings = Object.assign({}, GG.DEFAULTS, settings, { style: 'warm-dim', policy: 'always' });
  }
  if (!cache || cache.v !== GG.CACHE_VERSION) {
    patch.cache = { v: GG.CACHE_VERSION, pages: {}, hosts: {} };
  }
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;
  if (msg.type === 'gg:state' && sender.tab) {
    setBadge(sender.tab.id, msg.action, msg.override);
    return false;
  }
  if (msg.type === 'gg:sampleImg' && typeof msg.url === 'string') {
    const threshold = Number.isFinite(+msg.threshold) ? +msg.threshold : GG.DEFAULTS.threshold;
    sampleRemoteImageWhite(msg.url, sender.tab && sender.tab.url, threshold)
      .then((isWhite) => sendResponse({ isWhite }))
      .catch(() => sendResponse({ isWhite: null }));
    return true;
  }
  return false;
});

const whiteImgCache = new Map();
const WHITE_IMG_CACHE_MAX = 400;
const WHITE_SAMPLE_DIM = 32;
const WHITE_IMG_MAX_BYTES = 2.5 * 1024 * 1024;
let sampleActive = 0;
const sampleQueue = [];

function isSafeImageUrl(url, pageUrl) {
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(url)) return url.length <= 2 * 1024 * 1024;
  let u;
  try { u = new URL(url); } catch (_) { return false; }
  if (!/^https?:$/.test(u.protocol)) return false;
  if (u.protocol === 'http:' && /^https:/i.test(pageUrl || '')) return false;
  const h = u.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return false;
  if (!h.includes('.') || h.includes(':')) return false;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.)/.test(h)) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return false;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return false;
  if (/\.svg(\?|$)/i.test(u.pathname)) return false;
  return true;
}

async function readBodyCapped(res, maxBytes) {
  const reader = res.body && res.body.getReader();
  if (!reader) return null;
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch (_) {}
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

async function acquireSampleSlot() {
  if (sampleActive < 3) { sampleActive++; return true; }
  if (sampleQueue.length >= 100) return false;
  await new Promise((resolve) => sampleQueue.push(resolve));
  sampleActive++;
  return true;
}

function releaseSampleSlot() {
  sampleActive--;
  const next = sampleQueue.shift();
  if (next) next();
}

async function sampleRemoteImageWhite(url, pageUrl, threshold) {
  if (!isSafeImageUrl(url, pageUrl)) return null;
  const th = GG.clamp(threshold, 0.55, 0.95);
  const key = `${th.toFixed(2)}|${url}`;
  if (whiteImgCache.has(key)) return whiteImgCache.get(key);

  const task = (async () => {
    if (!(await acquireSampleSlot())) return null;
    try {
      let bytes = null;
      if (/^data:/i.test(url)) {
        const res = await fetch(url);
        bytes = await readBodyCapped(res, WHITE_IMG_MAX_BYTES);
      } else {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 6000);
        try {
          const res = await fetch(url, {
            credentials: 'omit',
            cache: 'force-cache',
            referrerPolicy: 'no-referrer',
            redirect: 'error',
            signal: ctl.signal
          });
          const ct = res.headers.get('content-type') || '';
          const len = +(res.headers.get('content-length') || 0);
          if (!res.ok || !/^image\/(png|jpeg|webp|gif|apng|bmp)\b/i.test(ct) || len > WHITE_IMG_MAX_BYTES) {
            try { await res.body?.cancel(); } catch (_) {}
            return null;
          }
          bytes = await readBodyCapped(res, WHITE_IMG_MAX_BYTES);
        } finally {
          clearTimeout(timer);
        }
      }
      if (!bytes || !bytes.length) return null;
      const bmp = await createImageBitmap(new Blob([bytes]));
      try {
        if (bmp.width < 32 || bmp.height < 32) return false;
        const scale = Math.min(1, WHITE_SAMPLE_DIM / Math.max(bmp.width, bmp.height));
        const w = Math.max(1, Math.round(bmp.width * scale));
        const h = Math.max(1, Math.round(bmp.height * scale));
        const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
        if (!ctx) return null;
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(bmp, 0, 0, w, h);
        return GG.isBlindingWhiteImage(ctx.getImageData(0, 0, w, h).data, w, h, th);
      } finally {
        bmp.close();
      }
    } finally {
      releaseSampleSlot();
    }
  })().catch(() => null);

  whiteImgCache.set(key, task);
  if (whiteImgCache.size > WHITE_IMG_CACHE_MAX) {
    whiteImgCache.delete(whiteImgCache.keys().next().value);
  }
  return task;
}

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
