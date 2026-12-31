(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  let settings = Object.assign({}, GG.DEFAULTS);
  let host = '';
  let tabId = null;
  let diag = null;

  async function save() {
    await chrome.storage.local.set({ settings });
    paint();
    setTimeout(loadDiag, 90);
  }

  function setSlider(id, value, min, max, fmt) {
    const el = $(id);
    el.value = String(value);
    const pct = ((value - min) / (max - min)) * 100;
    el.style.setProperty('--pct', `${pct.toFixed(1)}%`);
    $(id + 'Val').textContent = fmt ? fmt(value) : String(value);
  }

  function paintSeg(id, activeVal) {
    [...$(id).children].forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.v === activeVal));
    });
  }

  function paintBadge() {
    const badge = $('stateBadge');
    const text = $('badgeText');
    badge.className = 'badge';

    if (!host) { text.textContent = 'System'; return; }
    if (!settings.enabled) { text.textContent = 'Paused'; return; }
    if (!diag) { text.textContent = 'N/A'; return; }

    const dimmed = Number(diag.dimmedCount || 0);
    if (diag.override === 'off') {
      text.textContent = 'Off';
    } else if (diag.action === 'soft-dark') {
      badge.classList.add('active');
      text.textContent = 'Dark';
    } else if (diag.action === 'warm-dim') {
      badge.classList.add('active');
      text.textContent = 'Dimmed';
    } else if (dimmed > 0 && diag.whiteDimActive) {
      badge.classList.add('active');
      text.textContent = `Patches · ${dimmed}`;
    } else {
      badge.classList.add('safe');
      text.textContent = 'OK';
    }
  }

  function paint() {
    $('master').checked = !!settings.enabled;
    $('body').classList.toggle('disabled', !settings.enabled);
    $('host').textContent = host || 'not a web page';

    const curOverride = GG.siteOverride(settings, host) || 'auto';
    paintSeg('siteSeg', curOverride === 'dim' ? 'auto' : curOverride);
    [...$('siteSeg').children].forEach((b) => { b.disabled = !host; });
    $('remeasure').disabled = !host;

    setSlider('dim', GG.clamp(settings.dim, 0, 50), 0, 50, (v) => `${Math.round(v)}%`);
    setSlider('warmth', GG.clamp(settings.warmth, 0, 100), 0, 100);
    $('autoDimWhite').checked = settings.autoDimWhite !== false;

    paintBadge();
  }

  async function ask(type) {
    if (tabId == null) return null;
    try { return await chrome.tabs.sendMessage(tabId, { type }); } catch (_) { return null; }
  }

  async function loadDiag() {
    diag = await ask('gg:diagnose');
    paintBadge();
  }

  $('master').addEventListener('change', (e) => {
    settings.enabled = e.target.checked;
    save();
  });

  $('siteSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]');
    if (!b || b.disabled || !host) return;
    settings.sites = Object.assign({}, settings.sites);
    if (b.dataset.v === 'auto') delete settings.sites[host];
    else settings.sites[host] = b.dataset.v;
    save();
  });

  ['dim', 'warmth'].forEach((k) => {
    $(k).addEventListener('input', (e) => {
      settings[k] = Number(e.target.value);
      save();
    });
  });

  $('autoDimWhite').addEventListener('change', (e) => {
    settings.autoDimWhite = e.target.checked;
    save();
  });

  $('remeasure').addEventListener('click', async () => {
    const res = await ask('gg:remeasure');
    if (res && res.ok) {
      diag = Object.assign({}, diag, res);
      paintBadge();
    } else {
      await loadDiag();
    }
  });

  (async function init() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab ? tab.id : null;
    host = GG.hostFromUrl(tab && tab.url);

    const got = await chrome.storage.local.get('settings');
    settings = Object.assign({}, GG.DEFAULTS, got.settings || {});
    settings.sites = Object.assign({}, (got.settings && got.settings.sites) || {});
    // Keep Auto strictly non-inverting (warm-dim); Dark is explicit per-site.
    settings.style = 'warm-dim';

    $('version').textContent = 'v' + chrome.runtime.getManifest().version;
    paint();
    loadDiag();
  })();
})();
