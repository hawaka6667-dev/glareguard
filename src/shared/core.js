(function (root) {
  'use strict';

  const DEFAULTS = {
    enabled: true,
    style: 'warm-dim',          // 'warm-dim' (default: zero inversion) | 'soft-dark' (opt-in per site)
    policy: 'always',           // 'always' | 'system' | 'schedule'
    scheduleStart: '20:00',
    scheduleEnd: '07:00',
    threshold: 0.78,            // WCAG relative luminance (0.55..0.95)
    warmth: 12,                 // 0..100
    dim: 22,                    // 0..50 (%) unified white-page & white-patch dim strength
    contrast: 0,                // -30..40
    applyWarmthAll: false,
    autoDimWhite: true,         // gently dim blinding-white images/cards on dark pages
    protectPdf: false,
    sites: {}                   // { [host]: 'off' | 'darken' | 'dim' }
  };

  const CACHE_MAX = 2500;
  const CACHE_VERSION = 3;
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(+n) ? +n : lo));

  function hostFromUrl(url) {
    try {
      const u = new URL(url);
      if (!/^https?:$/.test(u.protocol)) return '';
      return u.hostname.replace(/^www\./i, '').toLowerCase();
    } catch (_) {
      return '';
    }
  }

  function pageKeyFromUrl(url) {
    try {
      const u = new URL(url);
      if (!/^https?:$/.test(u.protocol)) return '';
      const host = u.hostname.replace(/^www\./i, '').toLowerCase();
      let path = (u.pathname || '/').toLowerCase().replace(/\/+$/, '') || '/';
      if (path.length > 100) path = path.slice(0, 100);
      return host + path;
    } catch (_) {
      return '';
    }
  }

  function parseHHMM(s) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
    if (!m) return null;
    const h = +m[1], mi = +m[2];
    if (h > 23 || mi > 59) return null;
    return h * 60 + mi;
  }

  function inScheduleWindow(startStr, endStr, date) {
    const start = parseHHMM(startStr);
    const end = parseHHMM(endStr);
    if (start == null || end == null || start === end) return true;
    const d = date || new Date();
    const now = d.getHours() * 60 + d.getMinutes();
    return ((now - start + 1440) % 1440) < ((end - start + 1440) % 1440);
  }

  function isPolicyActive(settings, systemDark, date) {
    const s = Object.assign({}, DEFAULTS, settings || {});
    if (!s.enabled) return false;
    if (s.policy === 'system') return !!systemDark;
    if (s.policy === 'schedule') return inScheduleWindow(s.scheduleStart, s.scheduleEnd, date);
    return true;
  }

  /**
   * Parses CSS computed color strings into { r, g, b, a } with r,g,b in [0,255] and a in [0,1].
   * Handles legacy rgb()/rgba(), space-separated rgb(r g b / a), transparent, and color(srgb ...).
   */
  function parseColor(css) {
    if (!css || typeof css !== 'string') return null;
    const s = css.trim().toLowerCase();
    if (!s || s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };

    const rgb = /^rgba?\(([^)]+)\)$/.exec(s);
    if (rgb) {
      const parts = rgb[1].split(/[,\s/]+/).filter(Boolean);
      if (parts.length < 3) return null;
      const ch = (tok) => tok.endsWith('%') ? clamp(parseFloat(tok) * 2.55, 0, 255) : clamp(parseFloat(tok), 0, 255);
      const r = ch(parts[0]), g = ch(parts[1]), b = ch(parts[2]);
      let a = 1;
      if (parts.length >= 4) {
        a = parts[3].endsWith('%') ? clamp(parseFloat(parts[3]) / 100, 0, 1) : clamp(parseFloat(parts[3]), 0, 1);
      }
      if ([r, g, b, a].some((v) => !Number.isFinite(v))) return null;
      return { r, g, b, a };
    }

    const csrgb = /^color\(\s*srgb\s+([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)(?:\s*\/\s*([\d.eE+-]+)(%?))?\s*\)$/.exec(s);
    if (csrgb) {
      const r = clamp(parseFloat(csrgb[1]) * 255, 0, 255);
      const g = clamp(parseFloat(csrgb[2]) * 255, 0, 255);
      const b = clamp(parseFloat(csrgb[3]) * 255, 0, 255);
      const a = csrgb[4] != null
        ? clamp(parseFloat(csrgb[4]) * (csrgb[5] ? 0.01 : 1), 0, 1)
        : 1;
      if ([r, g, b, a].some((v) => !Number.isFinite(v))) return null;
      return { r, g, b, a };
    }

    return null;
  }

  /** Alpha-composites foreground fg over opaque or translucent background bg. */
  function compositeOver(fg, bg) {
    if (!fg) return bg || { r: 255, g: 255, b: 255, a: 1 };
    const b = bg || { r: 255, g: 255, b: 255, a: 1 };
    const outA = fg.a + b.a * (1 - fg.a);
    if (outA <= 0) return { r: 255, g: 255, b: 255, a: 0 };
    return {
      r: (fg.r * fg.a + b.r * b.a * (1 - fg.a)) / outA,
      g: (fg.g * fg.a + b.g * b.a * (1 - fg.a)) / outA,
      b: (fg.b * fg.a + b.b * b.a * (1 - fg.a)) / outA,
      a: outA
    };
  }

  function luminanceRGB(c) {
    if (!c) return null;
    const lin = (x) => {
      const v = clamp(x, 0, 255) / 255;
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  }

  /**
   * HSV saturation (chroma / max) in [0, 1].
   * Preferred over HSL saturation because HSL blows up near pure white
   * (e.g. #F8FAFC has HSL S=0.40 vs HSV S=0.016).
   */
  function saturationRGB(c) {
    if (!c) return 0;
    const r = clamp(c.r, 0, 255) / 255;
    const g = clamp(c.g, 0, 255) / 255;
    const b = clamp(c.b, 0, 255) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    return max === 0 ? 0 : (max - min) / max;
  }

  function median(nums) {
    const arr = (nums || []).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
    if (!arr.length) return null;
    const mid = arr.length >> 1;
    return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
  }

  /**
   * Checks a small RGBA pixel buffer (from canvas / ImageBitmap) to detect
   * blinding-white images, QR cards, diagrams, or light screenshots while
   * skipping transparent white-ink logos, dark images, and saturated photos.
   */
  function isBlindingWhiteImage(data, width, height, threshold) {
    if (!data || !width || !height || data.length < width * height * 4) return false;
    const th = clamp(threshold != null ? threshold : DEFAULTS.threshold, 0.55, 0.95);
    const total = width * height;
    let opaque = 0;
    let white = 0;
    let lumSum = 0;
    let borderOpaque = 0;
    let borderWhite = 0;

    for (let y = 0; y < height; y++) {
      const onBorderY = y === 0 || y === height - 1;
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const a = data[i + 3];
        if (a < 200) continue;
        opaque++;
        const c = { r: data[i], g: data[i + 1], b: data[i + 2] };
        const lum = luminanceRGB(c);
        const sat = saturationRGB(c);
        lumSum += lum;
        const isWhite = lum >= th && sat <= 0.16;
        if (isWhite) white++;
        if (onBorderY || x === 0 || x === width - 1) {
          borderOpaque++;
          if (isWhite) borderWhite++;
        }
      }
    }

    if (opaque < Math.max(16, total * 0.45)) return false;
    const whiteRatio = white / opaque;
    const avgLum = lumSum / opaque;
    const borderWhiteRatio = borderOpaque > 0 ? borderWhite / borderOpaque : 0;

    if (whiteRatio >= 0.48) return true;
    if (borderWhiteRatio >= 0.75 && whiteRatio >= 0.34 && avgLum >= 0.58) return true;
    return false;
  }

  /**
   * Returns true when a CSS gradient background consists solely of bright,
   * low-saturation opaque stops (e.g. subtle #FFFFFF -> #F5F7FA card fills).
   */
  const CSS_COLOR_TOKEN_RE = /rgba?\([^)]+\)|color\(\s*srgb\s+[^)]+\)/gi;
  function isBrightLowSatGradient(bgImage, threshold) {
    if (!bgImage || typeof bgImage !== 'string') return false;
    if (!/gradient\(/i.test(bgImage) || /url\(/i.test(bgImage)) return false;
    const tokens = bgImage.match(CSS_COLOR_TOKEN_RE);
    if (!tokens || tokens.length < 2) return false;
    const th = clamp(threshold != null ? threshold : DEFAULTS.threshold, 0.55, 0.95);
    let brightCount = 0;
    for (const tok of tokens) {
      const c = parseColor(tok);
      if (!c || c.a < 0.65) return false;
      const lum = luminanceRGB(c);
      const sat = saturationRGB(c);
      if (lum < th - 0.04 || sat > 0.16) return false;
      brightCount++;
    }
    return brightCount >= 2;
  }

  /**
   * Returns CSS brightness factor (e.g. 0.78) when auto-dimming of white patches
   * should run right now, or null when inactive.
   */
  function resolveWhiteDimFactor(settings, host, action, systemDark, date) {
    const s = Object.assign({}, DEFAULTS, settings || {});
    if (!s.enabled || !s.autoDimWhite) return null;
    const override = siteOverride(s, host);
    if (override === 'off') return null;
    if (action === 'warm-dim') return null; // Whole page is already uniformly dimmed.
    if (action === 'none' && !isPolicyActive(s, systemDark, date)) return null;
    const strength = clamp(s.dim, 0, 50);
    if (strength <= 0) return null;
    return clamp(1 - strength / 100, 0.50, 0.99);
  }

  const DARK_TOKEN_RE = /(?:^|[-_\s])(dark|darkmode|dark-mode|dark-theme|theme-dark|night|night-mode|obsidian)(?:$|[-_\s])/i;

  function hasDarkAttribute(attrs) {
    if (!attrs) return false;
    for (const [key, raw] of Object.entries(attrs)) {
      if (!raw) continue;
      const val = String(raw).trim().toLowerCase();
      if (!val || val === 'light' || val === 'auto' || val === 'normal') continue;
      if (key === 'class') {
        const tokens = val.split(/\s+/);
        if (tokens.some((t) => DARK_TOKEN_RE.test(t) && !t.startsWith('no-') && !t.startsWith('not-'))) {
          return true;
        }
      } else if (DARK_TOKEN_RE.test(val) && !/\blight\b/.test(val)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Computes a simple average color for an opaque CSS gradient (linear/radial/conic).
   * Returns null if any stop is translucent or unparseable.
   */
  function averageGradientColor(bgImage) {
    if (!bgImage || typeof bgImage !== 'string') return null;
    if (!/gradient\(/i.test(bgImage) || /url\(/i.test(bgImage)) return null;
    const tokens = bgImage.match(CSS_COLOR_TOKEN_RE);
    if (!tokens || tokens.length < 2) return null;
    let r = 0, g = 0, b = 0, n = 0;
    for (const tok of tokens) {
      const c = parseColor(tok);
      if (!c || c.a < 0.85) return null;
      r += c.r; g += c.g; b += c.b; n++;
    }
    return n >= 2 ? { r: r / n, g: g / n, b: b / n, a: 1 } : null;
  }

  function hasInvertFilter(filterStr) {
    if (!filterStr || typeof filterStr !== 'string' || filterStr === 'none') return false;
    const m = /invert\s*\(\s*([\d.]+)(%?)\s*\)/i.exec(filterStr);
    if (!m) return false;
    const val = parseFloat(m[1]) * (m[2] ? 0.01 : 1);
    return Number.isFinite(val) && val >= 0.4;
  }

  /**
   * Core fail-safe classifier:
   * Only returns verdict 'glare' when a page is genuinely a bright, low-saturation white surface
   * with dark text — never mangling already-dark, modern tinted, or media-heavy pages.
   */
  function classifySignals(sig, threshold) {
    const th = clamp(threshold != null ? threshold : DEFAULTS.threshold, 0.55, 0.95);
    const s = sig || {};

    if (s.darkLock) {
      return { verdict: 'safe', reason: 'dark-lock', label: 'Native dark opt-out' };
    }

    if (s.rootInverted) {
      return { verdict: 'safe', reason: 'already-inverted', label: 'Already inverted / dark filter' };
    }

    const bgLum = Number.isFinite(s.medianBgLum) ? s.medianBgLum : (Number.isFinite(s.rootBgLum) ? s.rootBgLum : null);
    const textLum = Number.isFinite(s.medianTextLum) ? s.medianTextLum : null;
    const declared = String(s.declaredScheme || '').toLowerCase();
    const declaresOnlyDark = /\bdark\b/.test(declared) && !/\blight\b/.test(declared);

    if (declaresOnlyDark && (bgLum === null || bgLum < 0.45)) {
      return { verdict: 'safe', reason: 'declared-dark', label: 'Native dark theme' };
    }

    if (s.hasDarkThemeAttr && (bgLum === null || bgLum < 0.45)) {
      return { verdict: 'safe', reason: 'theme-attr', label: 'Dark theme active' };
    }

    if (textLum !== null && textLum >= 0.55 && bgLum !== null && bgLum < 0.45) {
      return { verdict: 'safe', reason: 'light-text', label: 'Already dark' };
    }

    if (Number.isFinite(s.videoCoverage) && s.videoCoverage >= 0.20) {
      return { verdict: 'safe', reason: 'video-player', label: 'Video player — left alone' };
    }

    if (Number.isFinite(s.mediaCoverage) && s.mediaCoverage >= 0.55) {
      return { verdict: 'safe', reason: 'media-app', label: 'Media/canvas app' };
    }

    if (Number.isFinite(s.bgImageCoverage) && s.bgImageCoverage >= 0.50) {
      if (s.bodyBgImageIsWhite === true) {
        return { verdict: 'glare', reason: 'bright-bg-image', label: 'Bright tiled background' };
      }
      return { verdict: 'safe', reason: 'bg-media', label: 'Image backdrop — auto-dim handles bright strips' };
    }

    if (bgLum === null) {
      return { verdict: 'safe', reason: 'unknown', label: 'Uncertain — left alone' };
    }

    if (bgLum < 0.35) {
      return { verdict: 'safe', reason: 'dark-bg', label: 'Already dark' };
    }

    const brightFraction = Number.isFinite(s.brightFraction) ? s.brightFraction : (bgLum >= th ? 1 : 0);
    const lowSatFraction = Number.isFinite(s.lowSatFraction) ? s.lowSatFraction : 1;

    if (bgLum >= th && brightFraction >= 0.55) {
      if (textLum !== null && textLum >= 0.55) {
        return { verdict: 'safe', reason: 'light-text', label: 'Light text — left alone' };
      }
      if (lowSatFraction < 0.45) {
        return { verdict: 'safe', reason: 'colored-surface', label: 'Colorful surface — left alone' };
      }
      if (s.hasDarkChrome) {
        // Mixed light+dark pages (e.g. dark navbar/table header + light body) must NOT be inverted
        // with soft-dark, or dark elements flip into blinding white. Use warm-dim instead.
        return { verdict: 'mixed', reason: 'mixed-theme', label: 'Mixed light & dark — warm dim' };
      }
      return { verdict: 'glare', reason: 'legacy-glare', label: 'Blinding white glare' };
    }

    if (s.hasDarkMediaCss && s.systemDark && bgLum < th) {
      return { verdict: 'safe', reason: 'native-media-dark', label: 'Supports dark mode' };
    }

    return { verdict: 'safe', reason: 'comfortable', label: 'Low glare — left alone' };
  }

  function siteOverride(settings, host) {
    if (!host || !settings || !settings.sites) return null;
    const v = settings.sites[host];
    return (v === 'off' || v === 'darken' || v === 'dim') ? v : null;
  }

  /**
   * Resolves what rendering mode to apply right now:
   * Returns 'none' | 'soft-dark' | 'warm-dim' | 'ambient'.
   */
  function resolveAction(settings, host, verdict, systemDark, date) {
    const s = Object.assign({}, DEFAULTS, settings || {});
    if (!s.enabled) return 'none';

    const override = siteOverride(s, host);
    if (override === 'off') return 'none';
    if (override === 'darken') return 'soft-dark';
    if (override === 'dim') return 'warm-dim';

    if (!isPolicyActive(s, systemDark, date)) return 'none';

    if (verdict === 'mixed') {
      return 'warm-dim';
    }

    if (verdict === 'glare') {
      return s.style === 'warm-dim' ? 'warm-dim' : 'soft-dark';
    }

    if (s.applyWarmthAll && (s.warmth > 0 || s.dim > 0)) {
      return 'ambient';
    }
    return 'none';
  }

  /**
   * Builds pure CSS for the chosen rendering mode.
   * For 'soft-dark', html maps #FFFFFF -> ~#131313 and #000000 -> ~#DFDFDF (Material Dark),
   * while media elements receive exact invert(1) hue-rotate(180deg) so hues remain accurate.
   */
  function buildFilterValue(settings, action) {
    const s = Object.assign({}, DEFAULTS, settings || {});
    const warmth = clamp(s.warmth, 0, 100);
    const dim = clamp(s.dim, 0, 60);
    const contrast = clamp(s.contrast, -30, 40);

    const parts = [];
    if (action === 'soft-dark') {
      parts.push('invert(1)', 'hue-rotate(180deg)');
      const c = clamp(0.84 + contrast * 0.004, 0.70, 1.05);
      const b = clamp(0.95 - dim * 0.0075, 0.48, 1.02);
      parts.push(`contrast(${c.toFixed(3)})`, `brightness(${b.toFixed(3)})`);
      if (warmth > 0) {
        parts.push(`sepia(${(warmth * 0.55).toFixed(1)}%)`);
        parts.push(`hue-rotate(${(-warmth * 0.08).toFixed(2)}deg)`);
      }
      return parts.join(' ');
    }

    if (action === 'warm-dim') {
      const c = clamp(0.96 + contrast * 0.004, 0.75, 1.15);
      const b = clamp(1 - dim * 0.0085, 0.50, 1.0);
      const sep = clamp(warmth * 0.55, 0, 65);
      parts.push(`contrast(${c.toFixed(3)})`, `brightness(${b.toFixed(3)})`);
      if (sep > 0) parts.push(`sepia(${sep.toFixed(1)}%)`);
      if (warmth > 0) parts.push(`hue-rotate(${(-warmth * 0.06).toFixed(2)}deg)`);
      return parts.join(' ');
    }

    if (action === 'ambient') {
      if (contrast !== 0) parts.push(`contrast(${clamp(1 + contrast * 0.004, 0.80, 1.15).toFixed(3)})`);
      if (dim > 0) parts.push(`brightness(${clamp(1 - dim * 0.0055, 0.62, 1).toFixed(3)})`);
      if (warmth > 0) {
        parts.push(`sepia(${(warmth * 0.42).toFixed(1)}%)`);
        parts.push(`hue-rotate(${(-warmth * 0.05).toFixed(2)}deg)`);
      }
      return parts.join(' ');
    }

    return '';
  }

  const MEDIA_SEL = [
    'img', 'video', 'canvas', 'embed', 'object[data]', 'svg image', 'iframe',
    '[style*="background-image"][style*="url("]',
    '[style*="background:"][style*="url("]'
  ].join(',');

  const TOP_LAYER_SEL = ':is(:fullscreen,:modal,:popover-open):not(:root)';

  function buildStylesheet(settings, action, opts) {
    const isTop = !opts || opts.isTop !== false;
    const isPdf = !!(opts && opts.isPdf);
    const rootBgTransparent = !!(opts && opts.rootBgTransparent);
    const whiteDim = opts && Number.isFinite(opts.whiteDimFactor) ? clamp(opts.whiteDimFactor, 0.50, 0.99) : null;

    if (isPdf) {
      if (action === 'none' || !settings.protectPdf) return '';
      const pdfFilter = buildFilterValue(settings, action);
      return pdfFilter ? `html{filter:${pdfFilter} !important;color-scheme:dark !important;background-color:#ffffff !important;}` : '';
    }

    const rules = [];
    const filter = action !== 'none' ? buildFilterValue(settings, action) : '';

    if (action === 'ambient' && isTop && filter) {
      rules.push(`html{filter:${filter} !important;}`);
    } else if (action === 'warm-dim' && isTop && filter) {
      rules.push(`html{filter:${filter} !important;}`);
    } else if (action === 'soft-dark' && filter) {
      rules.push(
        `html{color-scheme:dark !important;filter:${filter} !important;${rootBgTransparent ? 'background-color:#ffffff !important;min-height:100vh !important;' : ''}}`,
        `${MEDIA_SEL}{filter:invert(1) hue-rotate(180deg) !important;}`,
        `:is(${MEDIA_SEL}) :is(${MEDIA_SEL}){filter:none !important;}`,
        `[data-gg-keep="1"]{filter:invert(1) hue-rotate(180deg) !important;}`,
        `${TOP_LAYER_SEL}:is(${MEDIA_SEL},[data-gg-keep="1"]),${TOP_LAYER_SEL} :is(${MEDIA_SEL},[data-gg-wdim="1"],[data-gg-keep="1"]){filter:none !important;}`
      );
    }

    if (whiteDim != null) {
      const f = whiteDim.toFixed(3);
      if (action === 'soft-dark') {
        // brightness() MUST precede invert(1) so parent html invert yields f*x (white dims, black stays #000).
        rules.push(
          `img[data-gg-wdim="1"],canvas[data-gg-wdim="1"],svg image[data-gg-wdim="1"],[style*="background-image"][data-gg-wdim="1"]{filter:brightness(${f}) invert(1) hue-rotate(180deg) !important;}`
        );
      } else {
        rules.push(
          `[data-gg-wdim="1"]{filter:brightness(${f}) !important;}`,
          `[data-gg-wdim="1"] [data-gg-wdim="1"]{filter:none !important;}`
        );
      }
    }

    return rules.join('\n');
  }

  function cachedVerdictFor(cache, pageKey, host) {
    const c = cache || {};
    const pages = c.pages || {};
    if (pageKey && (pages[pageKey] === 'glare' || pages[pageKey] === 'safe')) {
      return pages[pageKey];
    }
    const hosts = c.hosts || {};
    const prior = hosts[host];
    if (!prior) return null;
    const g = prior.glare || 0;
    const s = prior.safe || 0;
    // Only trust host-level prior for instant pre-paint when strongly consistent (zero conflicts).
    if (g >= 2 && s === 0) return 'glare';
    if (s >= 2 && g === 0) return 'safe';
    return null;
  }

  function recordCache(cache, pageKey, host, verdict) {
    const c = cache || {};
    const pages = Object.assign({}, c.pages);
    const hosts = Object.assign({}, c.hosts);
    if (!pageKey || !host || (verdict !== 'glare' && verdict !== 'safe')) {
      return { v: CACHE_VERSION, pages, hosts };
    }
    const prev = pages[pageKey];
    pages[pageKey] = verdict;

    const prior = Object.assign({ glare: 0, safe: 0 }, hosts[host]);
    if (prev && prev !== verdict && prior[prev] > 0) prior[prev] -= 1;
    if (!prev || prev !== verdict) prior[verdict] = (prior[verdict] || 0) + 1;
    hosts[host] = prior;

    const keys = Object.keys(pages);
    if (keys.length > CACHE_MAX) {
      const trimmed = {};
      for (const k of keys.slice(keys.length - CACHE_MAX)) trimmed[k] = pages[k];
      return { v: CACHE_VERSION, pages: trimmed, hosts };
    }
    return { v: CACHE_VERSION, pages, hosts };
  }

  root.GG = {
    DEFAULTS,
    CACHE_MAX,
    CACHE_VERSION,
    clamp,
    hostFromUrl,
    pageKeyFromUrl,
    parseHHMM,
    inScheduleWindow,
    isPolicyActive,
    parseColor,
    compositeOver,
    averageGradientColor,
    luminanceRGB,
    saturationRGB,
    median,
    hasDarkAttribute,
    hasInvertFilter,
    classifySignals,
    siteOverride,
    resolveAction,
    resolveWhiteDimFactor,
    isBlindingWhiteImage,
    isBrightLowSatGradient,
    buildFilterValue,
    buildStylesheet,
    cachedVerdictFor,
    recordCache
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
