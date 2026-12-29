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
test('luminanceRGB & saturationRGB match WCAG reference points', () => {
  assert.ok(Math.abs(GG.luminanceRGB({ r: 255, g: 255, b: 255 }) - 1) < 0.001);
  assert.equal(GG.luminanceRGB({ r: 0, g: 0, b: 0 }), 0);
  assert.equal(GG.saturationRGB({ r: 245, g: 245, b: 245 }), 0);
  assert.ok(GG.saturationRGB({ r: 255, g: 120, b: 120 }) > 0.7);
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

test('resolveAction respects site overrides and policies without hidden flips', () => {
  const base = Object.assign({}, GG.DEFAULTS, {
    policy: 'system',
    sites: { 'off.example': 'off', 'force.example': 'darken', 'dim.example': 'dim' }
  });
  assert.equal(GG.resolveAction(base, 'off.example', 'glare', true), 'none');
  assert.equal(GG.resolveAction(base, 'force.example', 'safe', false), 'soft-dark');
  assert.equal(GG.resolveAction(base, 'dim.example', 'safe', false), 'warm-dim');
  assert.equal(GG.resolveAction(base, 'normal.example', 'glare', false), 'none');
  assert.equal(GG.resolveAction(base, 'normal.example', 'glare', true), 'soft-dark');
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

console.log(`ALL ${passed} TESTS PASSED`);
