'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');

// Load src/shared/core.js the same way Chrome content scripts do (globalThis.GG)
const corePath = path.join(__dirname, '..', 'src', 'shared', 'core.js');
const coreCode = fs.readFileSync(corePath, 'utf8');
const ctx = { globalThis: {}, self: {}, URL, Date, Math, Object, Number, String, RegExp, isFinite };
ctx.globalThis = ctx;
ctx.self = ctx;
vm.runInNewContext(coreCode, ctx, { filename: corePath });
const GG = ctx.GG;

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
}

const plain = (x) => (x && typeof x === 'object' ? Object.assign({}, x) : x);

// 1. parseColor
test('parseColor handles legacy rgb/rgba, modern slash syntax, transparent, srgb', () => {
  assert.deepEqual(plain(GG.parseColor('transparent')), { r: 0, g: 0, b: 0, a: 0 });
  assert.deepEqual(plain(GG.parseColor('rgb(255, 255, 255)')), { r: 255, g: 255, b: 255, a: 1 });
  assert.deepEqual(plain(GG.parseColor('rgba(10, 20, 30, 0.5)')), { r: 10, g: 20, b: 30, a: 0.5 });
  assert.deepEqual(plain(GG.parseColor('rgb(255 0 128 / 50%)')), { r: 255, g: 0, b: 128, a: 0.5 });
  const srgb = GG.parseColor('color(srgb 1 0.5 0 / 0.8)');
  assert.ok(srgb && Math.abs(srgb.r - 255) < 0.01 && Math.abs(srgb.g - 127.5) < 0.01 && srgb.b === 0 && srgb.a === 0.8);
  assert.equal(GG.parseColor('not-a-color'), null);
});

// 2. compositeOver
test('compositeOver blends semi-transparent overlays properly', () => {
  const white = { r: 255, g: 255, b: 255, a: 1 };
  const blackHalf = { r: 0, g: 0, b: 0, a: 0.5 };
  const out = GG.compositeOver(blackHalf, white);
  assert.ok(Math.abs(out.r - 127.5) < 0.01 && out.a === 1);
});

// 3. luminanceRGB & saturationRGB
test('luminanceRGB & saturationRGB match WCAG and HSV reference points', () => {
  assert.ok(Math.abs(GG.luminanceRGB({ r: 255, g: 255, b: 255 }) - 1) < 0.001);
  assert.equal(GG.luminanceRGB({ r: 0, g: 0, b: 0 }), 0);
  assert.equal(GG.saturationRGB({ r: 245, g: 245, b: 245 }), 0);
  assert.ok(GG.saturationRGB({ r: 242, g: 244, b: 247 }) < 0.03); // Cool near-white must stay low-sat!
  assert.ok(GG.saturationRGB({ r: 255, g: 120, b: 120 }) > 0.5);
});

// 4. hasDarkAttribute
test('hasDarkAttribute recognizes dark theme tokens and ignores negations', () => {
  assert.equal(GG.hasDarkAttribute({ class: 'foo theme-dark bar' }), true);
  assert.equal(GG.hasDarkAttribute({ 'data-theme': 'dark' }), true);
  assert.equal(GG.hasDarkAttribute({ 'data-color-mode': 'obsidian' }), true);
  assert.equal(GG.hasDarkAttribute({ class: 'no-dark light' }), false);
  assert.equal(GG.hasDarkAttribute({ 'data-theme': 'light' }), false);
  assert.equal(GG.hasDarkAttribute({ 'data-color-mode': 'auto' }), false);
});

// 5. classifySignals
test('classifySignals flags legacy blinding white pages as glare', () => {
  const res = GG.classifySignals({
    darkLock: false,
    declaredScheme: '',
    hasDarkThemeAttr: false,
    hasDarkMediaCss: false,
    systemDark: true,
    medianBgLum: 1.0,
    brightFraction: 0.93,
    lowSatFraction: 1.0,
    medianTextLum: 0.02,
    mediaCoverage: 0.05
  }, 0.78);
  assert.equal(res.verdict, 'glare');
  assert.equal(res.reason, 'legacy-glare');
});

test('classifySignals treats dual-scheme white page as glare when still blinding white', () => {
  const res = GG.classifySignals({
    declaredScheme: 'light dark',
    medianBgLum: 0.96,
    brightFraction: 0.87,
    lowSatFraction: 0.95,
    medianTextLum: 0.05,
    mediaCoverage: 0.0
  }, 0.78);
  assert.equal(res.verdict, 'glare');
});

test('classifySignals leaves modern dark, locked, soft-gray, colorful, media, and unknown pages alone', () => {
  assert.equal(GG.classifySignals({ darkLock: true, medianBgLum: 1.0 }).verdict, 'safe');
  assert.equal(GG.classifySignals({ declaredScheme: 'dark', medianBgLum: 0.12 }).verdict, 'safe');
  assert.equal(GG.classifySignals({ hasDarkThemeAttr: true, medianBgLum: 0.10 }).verdict, 'safe');
  // Stray dark class on a blinding white page must NOT bypass protection
  assert.equal(GG.classifySignals({
    hasDarkThemeAttr: true, medianBgLum: 0.98, brightFraction: 0.9, lowSatFraction: 1, medianTextLum: 0.02
  }, 0.78).verdict, 'glare');
  // Comfortable warm paper gray (#dedbd4, lum ~0.71) < 0.78 threshold
  assert.equal(GG.classifySignals({
    medianBgLum: 0.71, brightFraction: 0.2, lowSatFraction: 1, medianTextLum: 0.04
  }, 0.78).verdict, 'safe');
  // Saturated pastel surface
  const pastel = GG.classifySignals({
    medianBgLum: 0.85, brightFraction: 0.8, lowSatFraction: 0.2, medianTextLum: 0.05
  }, 0.78);
  assert.equal(pastel.verdict, 'safe');
  assert.equal(pastel.reason, 'colored-surface');
  // Media/canvas app
  assert.equal(GG.classifySignals({
    medianBgLum: 0.95, brightFraction: 0.8, lowSatFraction: 1, mediaCoverage: 0.65
  }, 0.78).reason, 'media-app');
  // Unknown / missing luminance fails safe
  assert.equal(GG.classifySignals({}, 0.78).verdict, 'safe');
  // Already dark
  assert.equal(GG.classifySignals({ medianBgLum: 0.08, medianTextLum: 0.8 }).verdict, 'safe');
});

// 6. schedule & resolveAction
test('inScheduleWindow handles overnight windows accurately', () => {
  const late = new Date(2026, 11, 29, 23, 30);
  const early = new Date(2026, 11, 29, 6, 15);
  const noon = new Date(2026, 11, 29, 12, 0);
  assert.equal(GG.inScheduleWindow('20:00', '07:00', late), true);
  assert.equal(GG.inScheduleWindow('20:00', '07:00', early), true);
  assert.equal(GG.inScheduleWindow('20:00', '07:00', noon), false);
});

test('resolveAction defaults to non-inverting warm-dim and respects site overrides', () => {
  const base = Object.assign({}, GG.DEFAULTS, {
    policy: 'system',
    sites: { 'off.example': 'off', 'force.example': 'darken', 'dim.example': 'dim' }
  });
  assert.equal(GG.DEFAULTS.style, 'warm-dim');
  assert.equal(GG.resolveAction(base, 'off.example', 'glare', true), 'none');
  assert.equal(GG.resolveAction(base, 'force.example', 'safe', false), 'soft-dark');
  assert.equal(GG.resolveAction(base, 'dim.example', 'safe', false), 'warm-dim');
  assert.equal(GG.resolveAction(base, 'normal.example', 'glare', false), 'none');
  assert.equal(GG.resolveAction(base, 'normal.example', 'glare', true), 'warm-dim');
  assert.equal(GG.resolveAction(base, 'normal.example', 'safe', true), 'none');
  assert.equal(GG.resolveAction(Object.assign({}, base, { applyWarmthAll: true }), 'normal.example', 'safe', true), 'ambient');
});

// 7. buildStylesheet
test('buildStylesheet emits color-scheme:dark and exact media/iframe restoration for soft-dark', () => {
  const css = GG.buildStylesheet(GG.DEFAULTS, 'soft-dark', { isTop: true, rootBgTransparent: true });
  assert.match(css, /color-scheme:dark !important/);
  assert.match(css, /invert\(1\) hue-rotate\(180deg\)/);
  assert.match(css, /iframe/);
  assert.match(css, /background-color:#ffffff !important/);
  assert.match(css, /data-gg-keep="1"/);

  const dimCss = GG.buildStylesheet(GG.DEFAULTS, 'warm-dim', { isTop: true });
  assert.doesNotMatch(dimCss, /invert\(/);
  assert.equal(GG.buildStylesheet(GG.DEFAULTS, 'warm-dim', { isTop: false }), '');
  assert.equal(GG.buildStylesheet(GG.DEFAULTS, 'none', { isTop: true }), '');
});

// 8. cache
test('cachedVerdictFor trusts consistent priors (>=2, zero conflicts) and rejects mixed hosts', () => {
  let cache = { pages: {}, hosts: {} };
  cache = GG.recordCache(cache, 'old.edu/a', 'old.edu', 'glare');
  assert.equal(GG.cachedVerdictFor(cache, 'old.edu/b', 'old.edu'), null); // only 1 sample
  cache = GG.recordCache(cache, 'old.edu/b', 'old.edu', 'glare');
  assert.equal(GG.cachedVerdictFor(cache, 'old.edu/c', 'old.edu'), 'glare'); // 2 consistent
  cache = GG.recordCache(cache, 'old.edu/c', 'old.edu', 'safe');
  assert.equal(GG.cachedVerdictFor(cache, 'old.edu/d', 'old.edu'), null); // mixed host -> safe fallback
  assert.equal(GG.cachedVerdictFor(cache, 'old.edu/c', 'old.edu'), 'safe'); // exact page hit still works
});

// 9. URL helpers
test('hostFromUrl and pageKeyFromUrl reject non-http schemes and strip www', () => {
  assert.equal(GG.hostFromUrl('https://www.Example.com/foo/bar'), 'example.com');
  assert.equal(GG.pageKeyFromUrl('https://www.Example.com/Foo/'), 'example.com/foo');
  assert.equal(GG.hostFromUrl('chrome://extensions'), '');
});

function makeBuffer(w, h, fillFn) {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = fillFn(x, y, w, h);
      const i = (y * w + x) * 4;
      buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a;
    }
  }
  return buf;
}

// 10. isBlindingWhiteImage
test('isBlindingWhiteImage flags white diagrams/QR cards and skips dark, colorful, and transparent logos', () => {
  // White box with a yellow ring in the middle (~70% white, white border)
  const yellowOnWhite = makeBuffer(16, 16, (x, y) => {
    const dx = x - 7.5, dy = y - 7.5;
    const dist = Math.hypot(dx, dy);
    if (dist > 3.5 && dist < 5.5) return [250, 220, 60, 255];
    return [255, 255, 255, 255];
  });
  assert.equal(GG.isBlindingWhiteImage(yellowOnWhite, 16, 16, 0.78), true);

  // QR-like white border with dense dark center (~50% white border)
  const qrCard = makeBuffer(16, 16, (x, y) => {
    if (x < 3 || x > 12 || y < 3 || y > 12) return [255, 255, 255, 255];
    return (x + y) % 2 === 0 ? [20, 20, 20, 255] : [255, 255, 255, 255];
  });
  assert.equal(GG.isBlindingWhiteImage(qrCard, 16, 16, 0.78), true);

  // Dark UI screenshot
  const darkImg = makeBuffer(16, 16, () => [28, 30, 36, 255]);
  assert.equal(GG.isBlindingWhiteImage(darkImg, 16, 16, 0.78), false);

  // Bright saturated blue sky photo
  const blueSky = makeBuffer(16, 16, () => [120, 190, 255, 255]);
  assert.equal(GG.isBlindingWhiteImage(blueSky, 16, 16, 0.78), false);

  // Transparent white-ink logo (mostly alpha 0)
  const transparentLogo = makeBuffer(16, 16, (x, y) => (x > 6 && x < 10 && y > 6 && y < 10 ? [255, 255, 255, 255] : [0, 0, 0, 0]));
  assert.equal(GG.isBlindingWhiteImage(transparentLogo, 16, 16, 0.78), false);
});

// 11. isBrightLowSatGradient
test('isBrightLowSatGradient catches subtle white-to-gray card gradients only', () => {
  assert.equal(GG.isBrightLowSatGradient('linear-gradient(rgb(255, 255, 255), rgb(242, 244, 247))', 0.78), true);
  assert.equal(GG.isBrightLowSatGradient('linear-gradient(rgb(30, 32, 38), rgb(18, 20, 24))', 0.78), false);
  assert.equal(GG.isBrightLowSatGradient('linear-gradient(rgb(255, 180, 180), rgb(255, 240, 240))', 0.78), false);
  assert.equal(GG.isBrightLowSatGradient('linear-gradient(rgba(255, 255, 255, 0.2), rgb(255, 255, 255))', 0.78), false);
});

// 12. resolveWhiteDimFactor & buildStylesheet white-dim rules
test('resolveWhiteDimFactor and buildStylesheet handle white-patch dimming safely', () => {
  assert.ok(Math.abs(GG.resolveWhiteDimFactor(GG.DEFAULTS, 'a.com', 'none', true) - 0.78) < 0.001);
  assert.equal(GG.resolveWhiteDimFactor(Object.assign({}, GG.DEFAULTS, { autoDimWhite: false }), 'a.com', 'none', true), null);
  assert.equal(GG.resolveWhiteDimFactor(Object.assign({}, GG.DEFAULTS, { sites: { 'a.com': 'off' } }), 'a.com', 'none', true), null);
  assert.equal(GG.resolveWhiteDimFactor(GG.DEFAULTS, 'a.com', 'warm-dim', true), null);
  assert.equal(GG.resolveWhiteDimFactor(Object.assign({}, GG.DEFAULTS, { policy: 'system' }), 'a.com', 'none', false), null);
  assert.ok(Math.abs(GG.resolveWhiteDimFactor(Object.assign({}, GG.DEFAULTS, { policy: 'system', sites: { 'a.com': 'darken' } }), 'a.com', 'soft-dark', false) - 0.78) < 0.001);

  const noneCss = GG.buildStylesheet(GG.DEFAULTS, 'none', { isTop: true, whiteDimFactor: 0.78 });
  assert.match(noneCss, /\[data-gg-wdim="1"\]\{filter:brightness\(0\.780\) !important;\}/);
  assert.doesNotMatch(noneCss, /invert\(/);

  // CRITICAL: in soft-dark, brightness(f) MUST precede invert(1) so white dims and black stays #000!
  const darkCss = GG.buildStylesheet(GG.DEFAULTS, 'soft-dark', { isTop: true, whiteDimFactor: 0.78 });
  assert.match(darkCss, /filter:brightness\(0\.780\) invert\(1\) hue-rotate\(180deg\) !important;/);

  // PDFs must not emit white-dim rules when protectPdf is false
  assert.equal(GG.buildStylesheet(GG.DEFAULTS, 'none', { isPdf: true, whiteDimFactor: 0.78 }), '');
});

// 13. averageGradientColor, bgImageCoverage, and cache version
test('averageGradientColor and bgImageCoverage protect photo/gallery sites with white body fallback', () => {
  const avg = plain(GG.averageGradientColor('linear-gradient(rgb(20, 20, 20), rgb(40, 40, 40))'));
  assert.deepEqual(avg, { r: 30, g: 30, b: 30, a: 1 });
  assert.equal(GG.averageGradientColor('linear-gradient(rgba(255, 255, 255, 0.4), rgb(0, 0, 0))'), null);

  // Dark gallery page whose hidden <body> is white, viewport covered 73% by background-image URLs
  const gallery = GG.classifySignals({
    rootBgLum: 1.0,
    medianBgLum: null,
    bgImageCoverage: 0.73,
    mediaCoverage: 0.05
  }, 0.78);
  assert.equal(gallery.verdict, 'safe');
  assert.equal(gallery.reason, 'bg-media');

  // Record cache stamps CACHE_VERSION
  const rec = GG.recordCache({}, 'a.com/', 'a.com', 'safe');
  assert.equal(rec.v, GG.CACHE_VERSION);
});

// 14. hasInvertFilter & rootInverted guard
test('hasInvertFilter detects active invert filters and protects already-inverted dark pages', () => {
  assert.equal(GG.hasInvertFilter('invert(1) hue-rotate(180deg)'), true);
  assert.equal(GG.hasInvertFilter('invert(90%)'), true);
  assert.equal(GG.hasInvertFilter('invert(0)'), false);
  assert.equal(GG.hasInvertFilter('brightness(0.8)'), false);
  assert.equal(GG.hasInvertFilter('none'), false);

  const inverted = GG.classifySignals({
    rootInverted: true,
    medianBgLum: 1.0,
    brightFraction: 0.9,
    lowSatFraction: 1.0,
    medianTextLum: 0.05
  }, 0.78);
  assert.equal(inverted.verdict, 'safe');
  assert.equal(inverted.reason, 'already-inverted');
});

// 15. videoCoverage guard
test('videoCoverage prevents inverting dark video player chrome on light wrapper pages', () => {
  const playerPage = GG.classifySignals({
    medianBgLum: 1.0,
    brightFraction: 0.67,
    lowSatFraction: 1.0,
    medianTextLum: 0.0,
    mediaCoverage: 0.29,
    videoCoverage: 0.29
  }, 0.78);
  assert.equal(playerPage.verdict, 'safe');
  assert.equal(playerPage.reason, 'video-player');

  // Tiny video ad (5% viewport) on a legacy white article should still be softened.
  const adArticle = GG.classifySignals({
    medianBgLum: 1.0,
    brightFraction: 0.9,
    lowSatFraction: 1.0,
    medianTextLum: 0.02,
    mediaCoverage: 0.05,
    videoCoverage: 0.05
  }, 0.78);
  assert.equal(adArticle.verdict, 'glare');
});

// 16. mixed light+dark page auto-fallback to warm-dim
test('mixed light+dark pages (hasDarkChrome) use warm-dim instead of inverting dark UI white', () => {
  const mixed = GG.classifySignals({
    medianBgLum: 0.89,
    brightFraction: 1.0,
    lowSatFraction: 1.0,
    medianTextLum: 0.0,
    mediaCoverage: 0.0,
    videoCoverage: 0.0,
    hasDarkChrome: true
  }, 0.67);
  assert.equal(mixed.verdict, 'mixed');
  assert.equal(mixed.reason, 'mixed-theme');
  assert.equal(GG.resolveAction(GG.DEFAULTS, 'artificialanalysis.ai', 'mixed', true), 'warm-dim');
  // Explicit per-site Dark override still wins when user requests it.
  assert.equal(GG.resolveAction(Object.assign({}, GG.DEFAULTS, { sites: { 'artificialanalysis.ai': 'darken' } }), 'artificialanalysis.ai', 'mixed', true), 'soft-dark');
});

// 17. bright tiled body background-image (legacy forum paper tiles)
test('bright tiled body background-image overrides bg-media skip and applies warm-dim', () => {
  const forum = GG.classifySignals({
    rootBgLum: null,
    medianBgLum: null,
    bgImageCoverage: 1.0,
    bodyBgImageIsWhite: true,
    mediaCoverage: 0.0
  }, 0.78);
  assert.equal(forum.verdict, 'glare');
  assert.equal(forum.reason, 'bright-bg-image');
  assert.equal(GG.resolveAction(GG.DEFAULTS, '9527acg.ca', forum.verdict, true), 'warm-dim');
});

console.log(`ALL ${passed} TESTS PASSED`);
