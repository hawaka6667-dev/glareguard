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
  let lastWhiteDimFactor = null;
  let rootBgTransparent = true;

  const WDIM_ATTR = 'data-gg-wdim';
  const WDIM_SAMPLE_DIM = 32;
  const WDIM_MEDIA_SEL = 'img,video,canvas,embed,object[data],svg image,iframe,[style*="background-image"][style*="url("],[style*="background:"][style*="url("]';
  const WDIM_CONTAINER_SEL = 'div,section,aside,article,main,figure,table,td,th,form,pre,code,blockquote,ul,ol,dialog,header,footer,nav,svg,[role="dialog"],[role="region"],[class*="card" i],[class*="qr" i],[class*="modal" i],[class*="box" i],[class*="panel" i],[class*="banner" i]';
  let sampledImgSrc = new WeakMap();
  let sampledBgUrl = new WeakMap();
  let boxCheckedTag = new WeakMap();
  const remoteWaiters = new Map();
  let sampleCanvas = null;
  let whiteDimObserver = null;
  let bodyNodeObserver = null;
  let whiteScanTimer = null;
  let remoteImgBudget = 40;
  let lastThresholdUsed = GG.DEFAULTS.threshold;
  let bodyBgUrlProbed = '';
  let bodyBgImageIsWhite = null;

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
    const whiteDimFactor = (isPdf() || (lastSignals && lastSignals.rootInverted))
      ? null
      : GG.resolveWhiteDimFactor(settings, host, action, systemDark, new Date());
    lastWhiteDimFactor = whiteDimFactor;

    if (action === 'none' && whiteDimFactor == null) {
      clearStyle();
      stopWhiteDimWatchers();
      clearWhiteDimMarks();
      reportState();
      return;
    }

    const css = GG.buildStylesheet(settings, action, {
      isTop: TOP,
      isPdf: isPdf(),
      rootBgTransparent,
      whiteDimFactor
    });
    if (!css) {
      clearStyle();
    } else {
      ensureStyle().textContent = css;
      if (action === 'soft-dark') markAlreadyDarkCodeBlocks();
    }

    if (whiteDimFactor != null) {
      const thNow = GG.clamp(settings.threshold, 0.55, 0.95);
      if (Math.abs(thNow - lastThresholdUsed) > 0.005) {
        lastThresholdUsed = thNow;
        clearWhiteDimMarks();
      }
      if (action === 'soft-dark') {
        // Soft-dark already inverts CSS backgrounds; only dim bright media items.
        clearContainerWhiteMarks();
      }
      scheduleWhiteDimScan(80);
      startWhiteDimWatchers();
    } else {
      stopWhiteDimWatchers();
      clearWhiteDimMarks();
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

  function normalizeCache(raw) {
    if (raw && typeof raw === 'object' && raw.v === GG.CACHE_VERSION) {
      return { v: GG.CACHE_VERSION, pages: raw.pages || {}, hosts: raw.hosts || {} };
    }
    return { v: GG.CACHE_VERSION, pages: {}, hosts: {} };
  }

  function readEffectiveBgAt(x, y) {
    let el;
    try { el = document.elementFromPoint(x, y); } catch (_) { return null; }
    const layers = [];
    while (el) {
      try {
        const cs = getComputedStyle(el);
        const bgImg = cs.backgroundImage || 'none';
        if (bgImg !== 'none') {
          if (/url\(/i.test(bgImg)) {
            // Do not see through photo/artwork background layers into a hidden white <body>.
            return { kind: 'bg-image' };
          }
          const grad = GG.averageGradientColor(bgImg);
          if (grad) {
            layers.push(grad);
            break;
          }
        }
        const c = GG.parseColor(cs.backgroundColor);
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
    return { kind: 'color', color: acc };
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
    if (viewArea <= 0) return { mediaCoverage: 0, videoCoverage: 0 };
    let total = 0;
    let videoTotal = 0;
    let nodes;
    try { nodes = document.querySelectorAll('video, canvas, embed, object[data]'); } catch (_) { return { mediaCoverage: 0, videoCoverage: 0 }; }
    for (let i = 0; i < Math.min(nodes.length, 40); i++) {
      const el = nodes[i];
      try {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity < 0.1) continue;
        const r = el.getBoundingClientRect();
        const ix = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
        const iy = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
        const area = ix * iy;
        total += area;
        if (el.tagName === 'VIDEO') videoTotal += area;
      } catch (_) {}
    }
    return {
      mediaCoverage: Math.min(1, total / viewArea),
      videoCoverage: Math.min(1, videoTotal / viewArea)
    };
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

  function measureDarkChrome() {
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    const viewArea = vw * vh;
    if (viewArea <= 0 || !document.body) return false;
    const SEL = 'header,nav,footer,aside,thead,th,[role="banner"],[role="navigation"],[role="toolbar"],[class*="header" i],[class*="navbar" i],[class*="topbar" i],[class*="sidebar" i],[class*="player" i]';
    let nodes;
    try { nodes = document.querySelectorAll(SEL); } catch (_) { return false; }
    let darkArea = 0;
    const limit = Math.min(nodes.length, 200);
    for (let i = 0; i < limit; i++) {
      const el = nodes[i];
      if (el === document.body || el === document.documentElement) continue;
      let r;
      try { r = el.getBoundingClientRect(); } catch (_) { continue; }
      if (r.width < 120 || r.height < 28 || r.width * r.height < 6000) continue;
      const ix = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
      const iy = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
      if (ix * iy <= 0) continue;
      try {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity < 0.25) continue;
        const bg = GG.parseColor(cs.backgroundColor);
        if (bg && bg.a >= 0.75 && GG.luminanceRGB(bg) <= 0.22) {
          darkArea += ix * iy;
          if (darkArea >= viewArea * 0.04) return true;
        }
      } catch (_) {}
    }
    return false;
  }

  function declaredScheme() {
    // Avoid reading GlareGuard's own injected `html { color-scheme: dark !important }` during soft-dark.
    if (lastAction !== 'soft-dark') {
      let cs = '';
      try { cs = getComputedStyle(document.documentElement).colorScheme || ''; } catch (_) {}
      if (cs && cs !== 'normal') return cs;
    }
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
    let bgImageHits = 0;
    let totalPoints = 0;
    const th = GG.clamp(settings.threshold, 0.55, 0.95);

    if (vw > 0 && vh > 0) {
      for (const fx of xs) {
        for (const fy of ys) {
          totalPoints++;
          const sample = readEffectiveBgAt(Math.round(vw * fx), Math.round(vh * fy));
          if (!sample) continue;
          if (sample.kind === 'bg-image') {
            bgImageHits++;
            continue;
          }
          const c = sample.color;
          const lum = GG.luminanceRGB(c);
          sampleLums.push(lum);
          if (lum >= th) brightColors.push(c);
        }
      }
    }

    const medianBgLum = GG.median(sampleLums);
    const bgImageCoverage = totalPoints > 0 ? bgImageHits / totalPoints : 0;
    const brightFraction = sampleLums.length ? brightColors.length / sampleLums.length : 0;
    const lowSatCount = brightColors.filter((c) => GG.saturationRGB(c) <= 0.18).length;
    const lowSatFraction = brightColors.length ? lowSatCount / brightColors.length : 1;

    const htmlFilter = (lastAction !== 'soft-dark' && html) ? (getComputedStyle(html).filter || '') : '';
    const bodyFilter = body ? (getComputedStyle(body).filter || '') : '';
    const rootInverted = GG.hasInvertFilter(htmlFilter) || GG.hasInvertFilter(bodyFilter);

    const mediaStats = measureMediaCoverage();

    return {
      darkLock,
      rootInverted,
      declaredScheme: declaredScheme(),
      hasDarkThemeAttr,
      hasDarkMediaCss: hasDarkMediaStylesheet(),
      systemDark,
      rootBgLum: (sampleLums.length === 0 && bgImageHits > 0) ? null : rootBg.lum,
      medianBgLum,
      bgImageCoverage,
      brightFraction,
      lowSatFraction,
      medianTextLum: sampleTextLuminance(),
      mediaCoverage: mediaStats.mediaCoverage,
      videoCoverage: mediaStats.videoCoverage,
      hasDarkChrome: measureDarkChrome(),
      bodyBgImageIsWhite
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

  function clearWhiteDimMarks() {
    try {
      for (const el of document.querySelectorAll(`[${WDIM_ATTR}]`)) {
        el.removeAttribute(WDIM_ATTR);
        el.removeAttribute('data-gg-wdim-kind');
      }
    } catch (_) {}
  }

  function clearContainerWhiteMarks() {
    try {
      for (const el of document.querySelectorAll('[data-gg-wdim-kind="box"]')) {
        el.removeAttribute(WDIM_ATTR);
        el.removeAttribute('data-gg-wdim-kind');
      }
    } catch (_) {}
  }

  function resetWhiteDimCaches() {
    clearWhiteDimMarks();
    remoteWaiters.clear();
    sampledImgSrc = new WeakMap();
    sampledBgUrl = new WeakMap();
    boxCheckedTag = new WeakMap();
    bodyBgUrlProbed = '';
    bodyBgImageIsWhite = null;
    remoteImgBudget = 40;
  }

  function countDimmedWhite() {
    try { return document.querySelectorAll(`[${WDIM_ATTR}="1"]`).length; } catch (_) { return 0; }
  }

  function hasFixedDescendant(el) {
    let n = 0;
    try {
      for (const d of el.querySelectorAll('*')) {
        if (++n > 120) return true;
        if (getComputedStyle(d).position === 'fixed') return true;
      }
    } catch (_) {
      return true;
    }
    return false;
  }

  function isLargeEnoughForDim(rect) {
    if (!rect || rect.width < 44 || rect.height < 36) return false;
    return rect.width * rect.height >= 4000;
  }

  function sampleDrawableWhite(drawable, w, h, th) {
    if (!w || !h || w < 32 || h < 32) return false;
    try {
      const scale = Math.min(1, WDIM_SAMPLE_DIM / Math.max(w, h));
      const cw = Math.max(1, Math.round(w * scale));
      const ch = Math.max(1, Math.round(h * scale));
      sampleCanvas = sampleCanvas || document.createElement('canvas');
      sampleCanvas.width = cw;
      sampleCanvas.height = ch;
      const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.clearRect(0, 0, cw, ch);
      ctx.drawImage(drawable, 0, 0, cw, ch);
      return GG.isBlindingWhiteImage(ctx.getImageData(0, 0, cw, ch).data, cw, ch, th);
    } catch (e) {
      if (e && e.name === 'SecurityError') return 'tainted';
      return null;
    }
  }

  function hasAncestorInvertFilter(el) {
    let cur = el ? el.parentElement : null;
    while (cur) {
      // In soft-dark mode, <html> carries GlareGuard's own invert filter; skip it there.
      if (lastAction === 'soft-dark' && cur === document.documentElement) break;
      try {
        if (GG.hasInvertFilter(getComputedStyle(cur).filter)) return true;
      } catch (_) {}
      cur = cur.parentElement;
    }
    return false;
  }

  function hasNonTrivialFilter(el) {
    try {
      const f = getComputedStyle(el).filter;
      return !!(f && f !== 'none');
    } catch (_) {
      return true;
    }
  }

  function applyWhiteMark(el, kind, isWhite) {
    if (!el || !el.isConnected) return;
    if (isWhite) {
      if (el.parentElement && el.parentElement.closest(`[${WDIM_ATTR}="1"]`)) return;
      if (lastAction === 'soft-dark' && kind === 'box') return;
      // Never clobber an element's own CSS filter (e.g. invert(1) dark mode) or dim inside an inverted ancestor.
      if (lastAction !== 'soft-dark' && hasNonTrivialFilter(el)) return;
      if (hasAncestorInvertFilter(el)) return;
      el.setAttribute(WDIM_ATTR, '1');
      el.setAttribute('data-gg-wdim-kind', kind);
    } else {
      el.removeAttribute(WDIM_ATTR);
      el.removeAttribute('data-gg-wdim-kind');
    }
  }

  function requestRemoteWhiteCheck(url, targetEl, kind, th) {
    if (!url || /\.svg(\?|$)/i.test(url)) return;
    const reqKey = `${th.toFixed(2)}|${url}`;
    const existing = remoteWaiters.get(reqKey);
    if (existing) {
      existing.push({ el: targetEl, kind, url });
      return;
    }
    if (remoteImgBudget <= 0) return;
    remoteWaiters.set(reqKey, [{ el: targetEl, kind, url }]);
    remoteImgBudget--;
    try {
      chrome.runtime.sendMessage({ type: 'gg:sampleImg', url, threshold: th })
        .catch(() => null)
        .then((res) => {
          const waiters = remoteWaiters.get(reqKey) || [];
          remoteWaiters.delete(reqKey);
          if (!res || res.isWhite == null || lastWhiteDimFactor == null) return;
          if (Math.abs(th - GG.clamp(settings.threshold, 0.55, 0.95)) > 0.005) return;
          for (const w of waiters) {
            if (w.kind === 'img' && (w.el.currentSrc || w.el.src) !== w.url) continue;
            applyWhiteMark(w.el, w.kind, res.isWhite);
          }
        })
        .catch(() => { remoteWaiters.delete(reqKey); });
    } catch (_) {
      remoteWaiters.delete(reqKey);
    }
  }

  function checkImageWhite(img, th) {
    if (!img || !img.isConnected || lastWhiteDimFactor == null) return;
    if (img.parentElement && img.parentElement.closest(`[${WDIM_ATTR}="1"]`)) return;
    if (lastAction === 'soft-dark') {
      if (img.parentElement && (img.parentElement.closest(WDIM_MEDIA_SEL) || img.parentElement.closest('[data-gg-keep="1"]'))) return;
    }
    const r = img.getBoundingClientRect();
    if (!isLargeEnoughForDim(r)) return;
    if (!img.complete || !img.naturalWidth) {
      img.addEventListener('load', () => checkImageWhite(img, GG.clamp(settings.threshold, 0.55, 0.95)), { once: true });
      return;
    }
    const src = img.currentSrc || img.src || '';
    if (!src) return;
    const tag = `${th.toFixed(2)}|${src}`;
    if (sampledImgSrc.get(img) === tag) return;
    sampledImgSrc.set(img, tag);

    const verdict = sampleDrawableWhite(img, img.naturalWidth, img.naturalHeight, th);
    if (verdict === 'tainted') {
      requestRemoteWhiteCheck(src, img, 'img', th);
      return;
    }
    if (verdict !== null) applyWhiteMark(img, 'img', verdict);
  }

  function checkBgUrlWhite(el, bgImage, th) {
    if (!bgImage || (bgImage.match(/url\(/gi) || []).length !== 1) return;
    const m = /url\(["']?([^"')]+)["']?\)/i.exec(bgImage);
    if (!m) return;
    let url = '';
    try { url = new URL(m[1], location.href).href; } catch (_) { return; }
    const tag = `${th.toFixed(2)}|${url}`;
    if (sampledBgUrl.get(el) === tag) return;
    sampledBgUrl.set(el, tag);
    const kind = lastAction === 'soft-dark' ? 'img' : 'box';
    const probe = new Image();
    probe.onload = () => {
      if (!el.isConnected || lastWhiteDimFactor == null) return;
      const verdict = sampleDrawableWhite(probe, probe.naturalWidth, probe.naturalHeight, th);
      if (verdict === 'tainted') {
        requestRemoteWhiteCheck(url, el, kind, th);
        return;
      }
      if (verdict === true) applyWhiteMark(el, kind, true);
    };
    probe.src = url;
  }

  function checkBoxWhite(el, th, viewArea, force) {
    if (!el || !el.isConnected || lastWhiteDimFactor == null || lastAction === 'soft-dark') return;
    if (el === document.body || el === document.documentElement) return;
    if (el.parentElement && el.parentElement.closest(`[${WDIM_ATTR}="1"]`)) return;
    const thKey = th.toFixed(2);
    if (!force && boxCheckedTag.get(el) === thKey) return;
    const r = el.getBoundingClientRect();
    if (!isLargeEnoughForDim(r)) return;
    // Skip giant page wrappers; full-page white is handled by classifySignals().
    if (viewArea > 0 && r.width * r.height > viewArea * 0.72) return;
    let cs;
    try { cs = getComputedStyle(el); } catch (_) { return; }
    if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity < 0.15) return;
    // Never overwrite an element's own filter (especially filter:invert(1)) or re-dim inside an inverted container.
    if (cs.filter && cs.filter !== 'none') return;
    if (hasAncestorInvertFilter(el)) return;
    boxCheckedTag.set(el, thKey);

    const bg = GG.parseColor(cs.backgroundColor);
    const bgImg = cs.backgroundImage || 'none';
    const hasBgUrl = bgImg !== 'none' && /url\(/i.test(bgImg);
    const opaqueWhiteBg = bg && bg.a >= 0.85 && GG.luminanceRGB(bg) >= th && GG.saturationRGB(bg) <= 0.16;
    const brightGradient = !opaqueWhiteBg && bgImg !== 'none' && GG.isBrightLowSatGradient(bgImg, th);

    if (opaqueWhiteBg || brightGradient) {
      if (hasFixedDescendant(el)) return;
      for (const child of el.querySelectorAll(`[${WDIM_ATTR}="1"]`)) {
        child.removeAttribute(WDIM_ATTR);
        child.removeAttribute('data-gg-wdim-kind');
      }
      applyWhiteMark(el, 'box', true);
      return;
    }

    if (hasBgUrl && !hasFixedDescendant(el)) {
      checkBgUrlWhite(el, bgImg, th);
    }
  }

  function probeBodyBgImageWhite(th) {
    if (!TOP || !document.body) return;
    let bgImg = 'none';
    try { bgImg = getComputedStyle(document.body).backgroundImage || 'none'; } catch (_) { return; }
    if (!bgImg || bgImg === 'none' || (bgImg.match(/url\(/gi) || []).length !== 1) return;
    const m = /url\(["']?([^"')]+)["']?\)/i.exec(bgImg);
    if (!m) return;
    let url = '';
    try { url = new URL(m[1], location.href).href; } catch (_) { return; }
    if (/\.svg(\?|$)/i.test(url)) return;
    const tag = `${th.toFixed(2)}|${url}`;
    if (bodyBgUrlProbed === tag) return;
    bodyBgUrlProbed = tag;

    const finish = (isWhite) => {
      if (bodyBgUrlProbed !== tag || isWhite == null) return;
      if (bodyBgImageIsWhite === isWhite) return;
      bodyBgImageIsWhite = isWhite;
      if (isWhite) detectAndApply(false);
    };

    const probe = new Image();
    probe.onload = () => {
      const v = sampleDrawableWhite(probe, probe.naturalWidth, probe.naturalHeight, th);
      if (v === 'tainted') {
        try {
          chrome.runtime.sendMessage({ type: 'gg:sampleImg', url, threshold: th })
            .catch(() => null)
            .then((res) => { if (res && res.isWhite != null) finish(res.isWhite); })
            .catch(() => {});
        } catch (_) {}
        return;
      }
      finish(v);
    };
    probe.src = url;
  }

  function scanWhitePatches(force) {
    if (!document.body || lastWhiteDimFactor == null) return;
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    const viewArea = vw * vh;
    const th = GG.clamp(settings.threshold, 0.55, 0.95);

    // 0. Check tiled background-image on <body> (e.g. legacy Discuz!/cream paper tiles).
    probeBodyBgImageWhite(th);

    // 1. Scan bright-white CSS containers first (tree order) on non-soft-dark pages.
    if (lastAction !== 'soft-dark') {
      let boxes;
      try { boxes = document.querySelectorAll(WDIM_CONTAINER_SEL); } catch (_) { boxes = []; }
      const limit = Math.min(boxes.length, 600);
      for (let i = 0; i < limit; i++) {
        checkBoxWhite(boxes[i], th, viewArea, force);
      }
    }

    // 2. Scan visible or near-viewport images (skip any inside an already-dimmed white box).
    let imgs;
    try { imgs = document.querySelectorAll('img'); } catch (_) { imgs = []; }
    for (let i = 0; i < Math.min(imgs.length, 200); i++) {
      const img = imgs[i];
      if (whiteDimObserver) whiteDimObserver.observe(img);
      const r = img.getBoundingClientRect();
      if (r.bottom < -250 || r.top > vh + 400) continue;
      checkImageWhite(img, th);
    }

    // 3. In soft-dark mode, also check inline style background-image URLs.
    if (lastAction === 'soft-dark') {
      let bgs;
      try { bgs = document.querySelectorAll('[style*="background-image"][style*="url("]'); } catch (_) { bgs = []; }
      for (let i = 0; i < Math.min(bgs.length, 80); i++) {
        const el = bgs[i];
        if (el.parentElement && (el.parentElement.closest(WDIM_MEDIA_SEL) || el.parentElement.closest('[data-gg-keep="1"]'))) continue;
        const r = el.getBoundingClientRect();
        if (!isLargeEnoughForDim(r)) continue;
        checkBgUrlWhite(el, getComputedStyle(el).backgroundImage, th);
      }
    }
  }

  function scheduleWhiteDimScan(ms, force) {
    clearTimeout(whiteScanTimer);
    whiteScanTimer = setTimeout(() => scanWhitePatches(!!force), ms);
  }

  function startWhiteDimWatchers() {
    if (!document.body) return;
    if (!whiteDimObserver && typeof IntersectionObserver === 'function') {
      whiteDimObserver = new IntersectionObserver((entries) => {
        if (lastWhiteDimFactor == null) return;
        const th = GG.clamp(settings.threshold, 0.55, 0.95);
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const t = entry.target;
          if (t.tagName === 'IMG') checkImageWhite(t, th);
        }
      }, { rootMargin: '200px 0px' });
    }
    if (!bodyNodeObserver && typeof MutationObserver === 'function') {
      bodyNodeObserver = new MutationObserver((records) => {
        if (lastWhiteDimFactor == null) return;
        let hasNew = false;
        for (const rec of records) {
          if (rec.addedNodes && rec.addedNodes.length) {
            for (const n of rec.addedNodes) {
              if (n.nodeType === 1) { hasNew = true; break; }
            }
          }
          if (hasNew) break;
        }
        if (hasNew) scheduleWhiteDimScan(600, false);
      });
      try {
        bodyNodeObserver.observe(document.body, { childList: true, subtree: true });
      } catch (_) {}
    }
  }

  function stopWhiteDimWatchers() {
    clearTimeout(whiteScanTimer);
    if (whiteDimObserver) { whiteDimObserver.disconnect(); whiteDimObserver = null; }
    if (bodyNodeObserver) { bodyNodeObserver.disconnect(); bodyNodeObserver = null; }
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

    const persistNow = persist && (document.readyState === 'complete' || signals.medianTextLum !== null);
    if (persistNow && host && (res.verdict === 'glare' || res.verdict === 'safe' || res.verdict === 'mixed')) {
      const prev = cache.pages && cache.pages[pageKey];
      const cacheVerdict = res.verdict === 'mixed' ? 'safe' : res.verdict;
      if (prev !== cacheVerdict) {
        cache = GG.recordCache(cache, pageKey, host, cacheVerdict);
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
      bodyBgUrlProbed = '';
    bodyBgImageIsWhite = null;
    remoteImgBudget = 40;
      debounced();
    });
    window.addEventListener('hashchange', () => {
      pageKey = GG.pageKeyFromUrl(location.href) || pageKey;
      bodyBgUrlProbed = '';
    bodyBgImageIsWhite = null;
    remoteImgBudget = 40;
      debounced();
    });
  }

  // Boot at document_start: fast cache pre-paint, then accurate measurement.
  chrome.storage.local.get(['settings', 'cache'], (got) => {
    settings = Object.assign({}, GG.DEFAULTS, got.settings || {});
    settings.sites = Object.assign({}, (got.settings && got.settings.sites) || {});
    cache = normalizeCache(got.cache);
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
      cache = normalizeCache(changes.cache.newValue);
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
        isPdf: isPdf(),
        whiteDimActive: lastWhiteDimFactor != null,
        dimmedCount: countDimmedWhite()
      });
      return true;
    }
    if (msg.type === 'gg:remeasure') {
      resetWhiteDimCaches();
      detectAndApply(true);
      scheduleWhiteDimScan(40, true);
      sendResponse({
        ok: true,
        action: lastAction,
        result: lastResult,
        signals: lastSignals,
        whiteDimActive: lastWhiteDimFactor != null,
        dimmedCount: countDimmedWhite()
      });
      return true;
    }
    return false;
  });
})();
