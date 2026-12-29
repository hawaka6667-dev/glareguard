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

  function paintDiag() {
    const badge = $('stateBadge');
    const badgeText = $('badgeText');
    const line = $('verdictLine');
    const metrics = $('metricsBox');

    badge.className = 'badge';
    if (!host) {
      badge.classList.add('off');
      badgeText.textContent = 'System';
      line.textContent = 'Browser internal page — untouched.';
      metrics.hidden = true;
      return;
    }

    if (!settings.enabled) {
      badge.classList.add('off');
      badgeText.textContent = 'Paused';
      line.textContent = 'GlareGuard is turned off globally.';
      metrics.hidden = true;
      return;
    }

    if (!diag) {
      badge.classList.add('off');
      badgeText.textContent = 'N/A';
      line.textContent = 'Extension does not run on this tab.';
      metrics.hidden = true;
      return;
    }

    const act = diag.action;
    const dimmed = Number(diag.dimmedCount || 0);
    if (act === 'soft-dark') {
      badge.classList.add('active');
      badgeText.textContent = 'Soft Dark';
    } else if (act === 'warm-dim') {
      badge.classList.add('active');
      badgeText.textContent = 'Warm Dim';
    } else if (diag.override === 'off') {
      badge.classList.add('off');
      badgeText.textContent = 'Off';
    } else if (dimmed > 0 && diag.whiteDimActive) {
      badge.classList.add('active');
      badgeText.textContent = `White Dim · ${dimmed}`;
    } else if (act === 'ambient') {
      badge.classList.add('safe');
      badgeText.textContent = 'Ambient';
    } else {
      badge.classList.add('safe');
      badgeText.textContent = 'Untouched';
    }

    const res = diag.result || {};
    line.innerHTML = '';
    const b = document.createElement('b');
    b.textContent = res.label || 'Ready';
    line.appendChild(b);
    if (res.reason && res.reason !== 'pending') {
      const tag = document.createElement('span');
      tag.textContent = ` · ${res.reason}`;
      line.appendChild(tag);
    }

    const sig = diag.signals;
    if (sig) {
      metrics.hidden = false;
      const fmt = (n) => Number.isFinite(n) ? n.toFixed(2) : '—';
      const pct = (n) => Number.isFinite(n) ? `${Math.round(n * 100)}%` : '—';
      metrics.innerHTML = '';
      const rows = [
        ['Bg lum', fmt(sig.medianBgLum)],
        ['Text lum', fmt(sig.medianTextLum)],
        ['Bright', pct(sig.brightFraction)],
        ['Low-sat', pct(sig.lowSatFraction)],
        ['Media', pct(sig.mediaCoverage)],
        ['White dimmed', String(dimmed)]
      ];
      for (const [k, v] of rows) {
        const span = document.createElement('span');
        span.textContent = `${k}: `;
        const val = document.createElement('b');
        val.textContent = v;
        span.appendChild(val);
        metrics.appendChild(span);
      }
    } else {
      metrics.hidden = true;
    }
  }

  function paint() {
    $('master').checked = !!settings.enabled;
    $('body').classList.toggle('disabled', !settings.enabled);
    $('host').textContent = host || 'not a web page';
    $('statusSub').textContent = settings.enabled
      ? 'Anti-glare for legacy white sites'
      : 'Disabled globally';

    const curOverride = GG.siteOverride(settings, host) || 'auto';
    paintSeg('siteSeg', curOverride);
    [...$('siteSeg').children].forEach((b) => { b.disabled = !host; });
    $('remeasure').disabled = !host;

    paintSeg('styleSeg', settings.style);
    paintSeg('policySeg', settings.policy);
    $('schedRow').hidden = settings.policy !== 'schedule';
    $('schedStart').value = settings.scheduleStart || '20:00';
    $('schedEnd').value = settings.scheduleEnd || '07:00';

    setSlider('threshold', settings.threshold, 0.55, 0.95, (v) => Number(v).toFixed(2));
    setSlider('warmth', settings.warmth, 0, 100);
    setSlider('dim', settings.dim, 0, 60);
    setSlider('contrast', settings.contrast, -30, 40, (v) => (v > 0 ? `+${v}` : String(v)));
    setSlider('whiteDimStrength', settings.whiteDimStrength, 0, 50, (v) => `${Math.round(v)}%`);

    $('autoDimWhite').checked = settings.autoDimWhite !== false;
    $('whiteDimWrap').hidden = settings.autoDimWhite === false;
    $('applyWarmthAll').checked = !!settings.applyWarmthAll;
    $('protectPdf').checked = !!settings.protectPdf;

    paintDiag();
  }

  async function ask(type) {
    if (tabId == null) return null;
    try {
      return await chrome.tabs.sendMessage(tabId, { type });
    } catch (_) {
      return null;
    }
  }

  async function loadDiag() {
    diag = await ask('gg:diagnose');
    paintDiag();
  }

  // Event bindings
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

  $('styleSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]');
    if (!b) return;
    settings.style = b.dataset.v;
    save();
  });

  $('policySeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]');
    if (!b) return;
    settings.policy = b.dataset.v;
    save();
  });

  $('schedStart').addEventListener('change', (e) => {
    if (e.target.value) {
      settings.scheduleStart = e.target.value;
      save();
    }
  });

  $('schedEnd').addEventListener('change', (e) => {
    if (e.target.value) {
      settings.scheduleEnd = e.target.value;
      save();
    }
  });

  ['threshold', 'warmth', 'dim', 'contrast', 'whiteDimStrength'].forEach((k) => {
    $(k).addEventListener('input', (e) => {
      settings[k] = Number(e.target.value);
      save();
    });
  });

  $('autoDimWhite').addEventListener('change', (e) => {
    settings.autoDimWhite = e.target.checked;
    save();
  });

  $('applyWarmthAll').addEventListener('change', (e) => {
    settings.applyWarmthAll = e.target.checked;
    save();
  });

  $('protectPdf').addEventListener('change', (e) => {
    settings.protectPdf = e.target.checked;
    save();
  });

  $('remeasure').addEventListener('click', async () => {
    const res = await ask('gg:remeasure');
    if (res && res.ok) {
      diag = Object.assign({}, diag, res);
      paintDiag();
    } else {
      await loadDiag();
    }
  });

  $('clearCache').addEventListener('click', async () => {
    await chrome.storage.local.set({ cache: { v: GG.CACHE_VERSION, pages: {}, hosts: {} } });
    const btn = $('clearCache');
    btn.textContent = 'Cleared';
    setTimeout(() => { btn.textContent = 'Clear cache'; }, 1100);
    await ask('gg:remeasure');
    setTimeout(loadDiag, 90);
  });

  (async function init() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab ? tab.id : null;
    host = GG.hostFromUrl(tab && tab.url);

    const got = await chrome.storage.local.get('settings');
    settings = Object.assign({}, GG.DEFAULTS, got.settings || {});
    settings.sites = Object.assign({}, (got.settings && got.settings.sites) || {});

    $('version').textContent = 'v' + chrome.runtime.getManifest().version;
    paint();
    loadDiag();
  })();
})();
