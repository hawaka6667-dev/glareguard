(function () {
  'use strict';

  if (window.__glareGuardLoaded) return;
  window.__glareGuardLoaded = true;

  const STYLE_ID = 'glareguard-style';
  const TOP = window === window.top;
  const ROOT_THEME_ATTRS = ['class', 'style', 'data-theme', 'data-color-mode', 'data-mode', 'data-bs-theme', 'data-color-scheme'];

  let host = '';
  let pageKey = '';
  try {
    host = GG.hostFromUrl(location.href);
    pageKey = GG.pageKeyFromUrl(location.href);
  } catch (_) {
    return;
  }
  const isLocalFile = !host && /^file:\/\//.test(location.href);
  if (!host && !isLocalFile) return;

  const darkQuery = typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;
  let systemDark = !!(darkQuery && darkQuery.matches);

  let settings = Object.assign({}, GG.DEFAULTS);
  let cache = { pages: {}, hosts: {} };
  let lastResult = { verdict: 'unknown', reason: 'pending', label: 'Analyzing…' };
  let lastSignals = null;
  let lastAction = 'none';
  let rootBgTransparent = true;

  const isPdf = () =>
    document.contentType === 'application/pdf' ||
    !!document.querySelector('embed[type="application/pdf"]');

  function ensureStyle() {
    let el = document.getElementById(STYLE_ID);
    if (!el) {
      el = document.createElement('style');
      el.id = STYLE_ID;
      el.setAttribute('data-glareguard', '1');
      (document.head || document.documentElement).appendChild(el);
    }
    return el;
  }

  function clearStyle() {
    const el = document.getElementById(STYLE_ID);
    if (el && el.textContent) el.textContent = '';
  }

  function applyAction(action) {
    lastAction = action;
    if (action === 'none') {
      clearStyle();
      reportState();
      return;
    }
    const css = GG.buildStylesheet(settings, action, {
      isTop: TOP,
      isPdf: isPdf(),
      rootBgTransparent
    });
    if (!css) {
      clearStyle();
    } else {
      ensureStyle().textContent = css;
      if (action === 'soft-dark') markAlreadyDarkCodeBlocks();
    }
    reportState();
  }

  function reportState() {
    if (!TOP) return;
    try {
      const p = chrome.runtime.sendMessage({
        type: 'gg:state',
        host,
        action: lastAction,
        override: GG.siteOverride(settings, host)
      });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) {}
  }

  function readEffectiveBgAt(x, y) {
    let el;
    try { el = document.elementFromPoint(x, y); } catch (_) { return null; }
    const layers = [];
    while (el) {
      try {
        const c = GG.parseColor(getComputedStyle(el).backgroundColor);
        if (c && c.a > 0.02) {
          layers.push(c);
          if (c.a >= 0.98) break;
        }
      } catch (_) {}
      el = el.parentElement;
    }
    let acc = { r: 255, g: 255, b: 255, a: 1 }; // Default browser canvas is white.
    for (let i = layers.length - 1; i >= 0; i--) {
      acc = GG.compositeOver(layers[i], acc);
    }
    return acc;
  }

  function readRootEffectiveBg() {
    const layers = [];
    for (const el of [document.body, document.documentElement]) {
      if (!el) continue;
      // Ignore our own injected white fallback on <html> so re-probes stay flash-free.
      if (el === document.documentElement && rootBgTransparent && lastAction === 'soft-dark') continue;
      try {
        const c = GG.parseColor(getComputedStyle(el).backgroundColor);
        if (c && c.a > 0.02) {
          layers.push(c);
          if (c.a >= 0.98) break;
        }
      } catch (_) {}
    }
    const htmlTransparent = (() => {
      if (!document.documentElement) return true;
      try {
        const c = GG.parseColor(getComputedStyle(document.documentElement).backgroundColor);
        return !c || c.a < 0.05;
      } catch (_) { return true; }
    })();
    let acc = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) {
      acc = GG.compositeOver(layers[i], acc);
    }
    return { color: acc, lum: GG.luminanceRGB(acc), htmlTransparent: (lastAction === 'soft-dark') ? rootBgTransparent : htmlTransparent };
  }

  function sampleTextLuminance() {
    if (!document.body) return null;
    const lums = [];
    let checked = 0;
    try {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode()) && checked < 80 && lums.length < 24) {
        if (!node.nodeValue || node.nodeValue.trim().length < 3) continue;
        const el = node.parentElement;
        if (!el) continue;
        const tag = el.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEXTAREA') continue;
        checked++;
        const rect = el.getBoundingClientRect();
        if (rect.width < 10 || rect.height < 8) continue;
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity < 0.25) continue;
        const c = GG.parseColor(cs.color);
        if (c && c.a > 0.3) lums.push(GG.luminanceRGB(c));
      }
    } catch (_) {}
    return GG.median(lums);
  }

  function measureMediaCoverage() {
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    const viewArea = vw * vh;
    if (viewArea <= 0) return 0;
    let total = 0;
    let nodes;
    try { nodes = document.querySelectorAll('video, canvas, embed, object[data]'); } catch (_) { return 0; }
    for (let i = 0; i < Math.min(nodes.length, 40); i++) {
      const el = nodes[i];
      try {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity < 0.1) continue;
        const r = el.getBoundingClientRect();
        const ix = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
        const iy = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
        total += ix * iy;
      } catch (_) {}
    }
    return Math.min(1, total / viewArea);
  }

  function hasDarkMediaStylesheet() {
    try {
      for (const sheet of document.styleSheets) {
        let rules;
        try { rules = sheet.cssRules; } catch (_) { continue; } // Skip cross-origin sheets safely.
        if (!rules) continue;
        for (let i = 0; i < Math.min(rules.length, 300); i++) {
          const rule = rules[i];
          if (rule.type === 4 && /prefers-color-scheme\s*:\s*dark/i.test(rule.conditionText || '')) {
            return true;
          }
        }
      }
    } catch (_) {}
    return false;
  }

  function declaredScheme() {
    let cs = '';
    try { cs = getComputedStyle(document.documentElement).colorScheme || ''; } catch (_) {}
    if (cs && cs !== 'normal') return cs;
    const meta = document.querySelector('meta[name="color-scheme"]');
    return (meta && meta.content) || '';
  }

  function collectSignals() {
    const html = document.documentElement;
    const body = document.body;
    const darkLock = !!document.querySelector('meta[name="darkreader-lock"]');
    const rootBg = readRootEffectiveBg();
    rootBgTransparent = rootBg.htmlTransparent;

    const attrs = {};
    for (const el of [html, body]) {
      if (!el) continue;
      for (const a of ROOT_THEME_ATTRS) {
        if (a === 'style') continue;
        const v = el.getAttribute(a);
        if (v) attrs[a] = attrs[a] ? attrs[a] + ' ' + v : v;
      }
    }
    const hasDarkThemeAttr = GG.hasDarkAttribute(attrs);

    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    const xs = [0.1, 0.3, 0.5, 0.7, 0.9];
    const ys = [0.22, 0.5, 0.78];
    const sampleLums = [];
    const brightColors = [];
    const th = GG.clamp(settings.threshold, 0.55, 0.95);

    if (vw > 0 && vh > 0) {
      for (const fx of xs) {
        for (const fy of ys) {
          const c = readEffectiveBgAt(Math.round(vw * fx), Math.round(vh * fy));
          if (!c) continue;
          const lum = GG.luminanceRGB(c);
          sampleLums.push(lum);
          if (lum >= th) brightColors.push(c);
        }
      }
    }

    const medianBgLum = GG.median(sampleLums);
    const brightFraction = sampleLums.length ? brightColors.length / sampleLums.length : 0;
    const lowSatCount = brightColors.filter((c) => GG.saturationRGB(c) <= 0.28).length;
    const lowSatFraction = brightColors.length ? lowSatCount / brightColors.length : 1;

    return {
      darkLock,
      declaredScheme: declaredScheme(),
      hasDarkThemeAttr,
      hasDarkMediaCss: hasDarkMediaStylesheet(),
      systemDark,
      rootBgLum: rootBg.lum,
      medianBgLum,
      brightFraction,
      lowSatFraction,
      medianTextLum: sampleTextLuminance(),
      mediaCoverage: measureMediaCoverage()
    };
  }

  function markAlreadyDarkCodeBlocks() {
    if (!document.body) return;
    let nodes;
    try { nodes = document.querySelectorAll('pre, code, kbd, samp'); } catch (_) { return; }
    for (let i = 0; i < Math.min(nodes.length, 200); i++) {
      const el = nodes[i];
      if (el.parentElement && el.parentElement.closest('[data-gg-keep="1"]')) continue;
      try {
        const c = GG.parseColor(getComputedStyle(el).backgroundColor);
        if (c && c.a > 0.5 && GG.luminanceRGB(c) < 0.22) {
          el.setAttribute('data-gg-keep', '1');
        } else {
          el.removeAttribute('data-gg-keep');
        }
      } catch (_) {}
    }
  }

  function detectAndApply(persist) {
    if (!document.body) return;

    const override = GG.siteOverride(settings, host);
    if (isPdf()) {
      lastResult = { verdict: 'glare', reason: 'pdf', label: settings.protectPdf ? 'PDF protected' : 'PDF untouched' };
      const act = override === 'off' ? 'none' : (settings.protectPdf ? (settings.style === 'warm-dim' ? 'warm-dim' : 'soft-dark') : 'none');
      applyAction(act);
      return;
    }

    const signals = collectSignals();
    lastSignals = signals;
    const res = GG.classifySignals(signals, settings.threshold);
    lastResult = res;

    if (persist && host && (res.verdict === 'glare' || res.verdict === 'safe')) {
      const prev = cache.pages && cache.pages[pageKey];
      if (prev !== res.verdict) {
        cache = GG.recordCache(cache, pageKey, host, res.verdict);
        chrome.storage.local.set({ cache }).catch(() => {});
      }
    }

    const action = GG.resolveAction(settings, host, res.verdict, systemDark, new Date());
    applyAction(action);
  }

  function prePaint() {
    const override = GG.siteOverride(settings, host);
    if (override === 'off') {
      lastResult = { verdict: 'safe', reason: 'pinned-off', label: 'Pinned: Off' };
      applyAction('none');
      return;
    }
    if (override === 'darken' || override === 'dim') {
      lastResult = { verdict: 'glare', reason: 'pinned-' + override, label: override === 'darken' ? 'Pinned: Darken' : 'Pinned: Warm Dim' };
      applyAction(GG.resolveAction(settings, host, 'glare', systemDark, new Date()));
      return;
    }
    const cached = GG.cachedVerdictFor(cache, pageKey, host);
    if (cached === 'glare') {
      lastResult = { verdict: 'glare', reason: 'cached-glare', label: 'Blinding white glare (cached)' };
      applyAction(GG.resolveAction(settings, host, 'glare', systemDark, new Date()));
    } else if (cached === 'safe') {
      lastResult = { verdict: 'safe', reason: 'cached-safe', label: 'Safe (cached)' };
      applyAction(GG.resolveAction(settings, host, 'safe', systemDark, new Date()));
    }
  }

  function scheduleMeasure() {
    const run = () => requestAnimationFrame(() => detectAndApply(true));
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', run, { once: true });
    } else {
      run();
    }
    if (document.readyState !== 'complete') {
      window.addEventListener('load', () => setTimeout(() => detectAndApply(true), 120), { once: true });
    } else {
      setTimeout(() => detectAndApply(true), 250);
    }
  }

  // Lightweight observer ONLY on <html> theme attributes (never subtree:true on body).
  let attrTimer = null;
  function watchThemeAttrs() {
    if (!TOP || typeof MutationObserver !== 'function') return;
    const debounced = () => {
      clearTimeout(attrTimer);
      attrTimer = setTimeout(() => detectAndApply(true), 180);
    };
    try {
      new MutationObserver(debounced).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ROOT_THEME_ATTRS
      });
    } catch (_) {}
    window.addEventListener('popstate', () => {
      pageKey = GG.pageKeyFromUrl(location.href) || pageKey;
      debounced();
    });
    window.addEventListener('hashchange', () => {
      pageKey = GG.pageKeyFromUrl(location.href) || pageKey;
      debounced();
    });
  }

  // Boot at document_start: fast cache pre-paint, then accurate measurement.
  chrome.storage.local.get(['settings', 'cache'], (got) => {
    settings = Object.assign({}, GG.DEFAULTS, got.settings || {});
    settings.sites = Object.assign({}, (got.settings && got.settings.sites) || {});
    cache = (got.cache && typeof got.cache === 'object') ? got.cache : { pages: {}, hosts: {} };
    prePaint();
    scheduleMeasure();
    watchThemeAttrs();
  });

  if (darkQuery) {
    const onChange = (e) => {
      systemDark = !!e.matches;
      if (TOP) chrome.storage.local.set({ systemDark }).catch(() => {});
      detectAndApply(false);
    };
    if (darkQuery.addEventListener) darkQuery.addEventListener('change', onChange);
    else if (darkQuery.addListener) darkQuery.addListener(onChange);
    if (TOP) chrome.storage.local.set({ systemDark }).catch(() => {});
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.settings) {
      settings = Object.assign({}, GG.DEFAULTS, changes.settings.newValue || {});
      settings.sites = Object.assign({}, settings.sites || {});
    }
    if (changes.cache) {
      cache = (changes.cache.newValue && typeof changes.cache.newValue === 'object')
        ? changes.cache.newValue
        : { pages: {}, hosts: {} };
    }
    if (document.body) {
      const override = GG.siteOverride(settings, host);
      if (override) {
        lastResult = {
          verdict: override === 'off' ? 'safe' : 'glare',
          reason: 'pinned-' + override,
          label: override === 'off' ? 'Pinned: Off' : override === 'darken' ? 'Pinned: Darken' : 'Pinned: Warm Dim'
        };
        applyAction(GG.resolveAction(settings, host, lastResult.verdict, systemDark, new Date()));
      } else {
        detectAndApply(false);
      }
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return false;
    if (msg.type === 'gg:diagnose') {
      sendResponse({
        ok: true,
        host,
        pageKey,
        override: GG.siteOverride(settings, host),
        action: lastAction,
        result: lastResult,
        signals: lastSignals,
        isPdf: isPdf()
      });
      return true;
    }
    if (msg.type === 'gg:remeasure') {
      detectAndApply(true);
      sendResponse({
        ok: true,
        action: lastAction,
        result: lastResult,
        signals: lastSignals
      });
      return true;
    }
    return false;
  });
})();
