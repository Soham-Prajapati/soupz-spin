// Soupz Spin — the display window.
//
// Two things changed structurally from v0.3:
//
//   1. The clock. Samples now arrive with a `capturedAt` wall-clock stamp and a
//      playbackRate, so their age is knowable. v0.3 sampled every 300 ms and
//      polled every 200 ms and then trusted the number as if it were current —
//      a systematic ~500 ms lag, not jitter. Invisible at line level, fatal at
//      word level. The playhead is now a PLL: it free-runs at playbackRate and
//      is eased toward the timestamped target, rather than snapped to it five
//      times a second (which is visible stutter once words are involved).
//
//   2. The renderer. Lines are built out of per-word spans with a two-layer
//      lit/dim structure, and exactly one custom-property write per rendered
//      layer per frame drives the sweep. See display.css for why the filter
//      has to sit on the ancestor and the mask on the child.
//
// The romanization tables live in translit.js — extracted verbatim from v0.3,
// now applied per token so the romanized line carries the same word indices as
// the original and sweeps in lockstep with it for free.

import { EARLY_BIAS_S } from './lyrics-model.js';
import { transliterateTokens } from './translit.js';
import { exclusiveLyricsMessage } from './display-state.js';

const $ = (id) => document.getElementById(id);

const bgA = $('bgA');
const bgB = $('bgB');
const chipArtA = $('chipArtA');
const chipArtB = $('chipArtB');
const heroArtA = $('heroArtA');
const heroArtB = $('heroArtB');
const chipTitle = $('chipTitle');
const chipArtist = $('chipArtist');
const lyricsWrap = $('lyricsWrap');
const lyricsEl = $('lyrics');
const noLyricsEl = $('noLyrics');
const progressFill = $('progressFill');
const sampler = $('colorSampler');
const heroTitle = $('heroTitle');
const heroArtist = $('heroArtist');
const provenanceEl = $('provenance');
const controls = $('controls');
const btnPrev = $('btnPrev');
const btnNext = $('btnNext');
const btnPlayPause = $('btnPlayPause');
const btnToggleView = $('btnToggleView');
const btnSync = $('btnSync');
const btnTranslit = $('btnTranslit');
const syncPanel = $('syncPanel');
const syncOffset = $('syncOffset');
const syncValue = $('syncValue');
const syncReset = $('syncReset');
const sceneButtons = [...document.querySelectorAll('.scene-button')];
const scenes = {
  now: $('sceneNow'),
  history: $('sceneHistory'),
  wrapped: $('sceneWrapped'),
};

// --- Inline SVG icons (no emoji, anywhere) ---
const ICON_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';
const ICON_NEXT = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5l8.5 7L6 19V5z"/><rect x="16" y="5" width="2" height="14"/></svg>';
const ICON_PREV = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 5l-8.5 7L18 19V5z"/><rect x="6" y="5" width="2" height="14"/></svg>';
const ICON_ART = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L6 20"/></svg>';
const ICON_LYRICS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="12" x2="16" y2="12"/><line x1="4" y1="17" x2="20" y2="17"/></svg>';
const ICON_SPLIT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="12" y1="4" x2="12" y2="20"/></svg>';
const ICON_SYNC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.5 2"/></svg>';

btnPrev.innerHTML = ICON_PREV;
btnNext.innerHTML = ICON_NEXT;
btnSync.innerHTML = ICON_SYNC;

// --- Crossfade helper: swaps between two stacked layers, preloading the new
// image first so we never flash a half-loaded frame. Used for the backdrop and
// both art slots. This is the actual fix for "art/bg switch is instant":
// swapping .src or background-image directly can't be animated by CSS no
// matter what transition is declared on it. ---
function makeCrossfader(elA, elB, applyFn) {
  let active = 'A';
  let generation = 0;
  return function crossfadeTo(value) {
    const requestGeneration = ++generation;
    const showEl = active === 'A' ? elB : elA;
    const hideEl = active === 'A' ? elA : elB;
    const loader = new Image();
    const commit = () => {
      if (requestGeneration !== generation) return;
      applyFn(showEl, value);
      requestAnimationFrame(() => {
        showEl.classList.add('visible');
        hideEl.classList.remove('visible');
      });
      active = active === 'A' ? 'B' : 'A';
    };
    loader.onload = commit;
    loader.onerror = commit; // don't get stuck if the URL 404s
    loader.src = value;
  };
}

const crossfadeBg = makeCrossfader(bgA, bgB, (el, url) => { el.style.backgroundImage = `url("${url}")`; });
const crossfadeChipArt = makeCrossfader(chipArtA, chipArtB, (el, url) => { el.src = url; });
const crossfadeHeroArt = makeCrossfader(heroArtA, heroArtB, (el, url) => { el.src = url; });

function clearArtwork() {
  for (const el of [bgA, bgB]) { el.style.backgroundImage = ''; el.classList.remove('visible'); }
  for (const el of [chipArtA, chipArtB, heroArtA, heroArtB]) { el.removeAttribute('src'); el.classList.remove('visible'); }
}

// ---------------------------------------------------------------------------
// Accent colour
// ---------------------------------------------------------------------------
//
// v0.3 averaged a 20x20 downsample. The mean of an album cover is almost always
// a muddy grey-brown, which is exactly why it needed a `c * 1.25 + 30` fudge to
// look like anything. This buckets by hue instead, weights each bucket by
// saturation x coverage, throws away near-black and near-white, and then
// enforces a floor on luminance so the accent stays legible against the lyric
// column.

function rgbToHue(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  const d = max - min;
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

const luminance = (r, g, b) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

function ensureLegible(r, g, b) {
  let lum = luminance(r, g, b);
  let guard = 0;
  while (lum < 0.32 && guard++ < 24) {
    r = Math.min(255, r * 1.12 + 6);
    g = Math.min(255, g * 1.12 + 6);
    b = Math.min(255, b * 1.12 + 6);
    lum = luminance(r, g, b);
  }
  return [Math.round(r), Math.round(g), Math.round(b)];
}

function setAccentFromImage(url) {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    try {
      const S = 48;
      sampler.width = S;
      sampler.height = S;
      const ctx = sampler.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, S, S);
      const data = ctx.getImageData(0, 0, S, S).data;

      const BUCKETS = 24;
      const buckets = Array.from({ length: BUCKETS }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
      let mr = 0, mg = 0, mb = 0, n = 0;

      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        mr += r; mg += g; mb += b; n++;

        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const l = (max + min) / 510;
        if (l < 0.12 || l > 0.92) continue; // near-black / near-white carry no hue
        const sat = max === min ? 0 : (max - min) / (255 - Math.abs(max + min - 255));
        if (sat < 0.18) continue; // grey, not a colour

        const k = Math.min(BUCKETS - 1, Math.floor(rgbToHue(r, g, b) / (360 / BUCKETS)));
        const weight = sat;
        buckets[k].w += weight;
        buckets[k].r += r * weight;
        buckets[k].g += g * weight;
        buckets[k].b += b * weight;
      }

      let best = buckets[0];
      for (const bucket of buckets) if (bucket.w > best.w) best = bucket;

      let r, g, b;
      if (best.w > 0) { r = best.r / best.w; g = best.g / best.w; b = best.b / best.w; }
      else { r = mr / n; g = mg / n; b = mb / n; }

      const [cr, cg, cb] = ensureLegible(r, g, b);
      document.documentElement.style.setProperty('--art-tone', `rgb(${cr}, ${cg}, ${cb})`);
    } catch {
      // tainted canvas — keep the previous accent, which is fine
    }
  };
  img.src = url;
}

// ---------------------------------------------------------------------------
// The clock
// ---------------------------------------------------------------------------

const clock = {
  currentTime: 0,
  capturedAt: 0,
  rate: 1,
  paused: true,
  duration: 0,
  est: 0,
  valid: false,
};

let latencySec = 0; // user-tunable output latency (Bluetooth, mostly)
let lastFrameAt = 0;

function ingestSample(state) {
  clock.currentTime = state.currentTime || 0;
  clock.capturedAt = state.capturedAt || Date.now();
  clock.rate = state.playbackRate || 1;
  clock.paused = !!state.paused;
  clock.duration = state.duration || 0;
}

// Where the song *should* be right now, given how stale the last sample is.
function sampleTarget() {
  if (!clock.capturedAt) return clock.currentTime;
  if (clock.paused) return clock.currentTime;
  // Capped so a dead service worker can't let the estimate run away.
  const age = Math.min(5, Math.max(0, (Date.now() - clock.capturedAt) / 1000));
  return clock.currentTime + age * clock.rate;
}

function advanceClock(nowMs) {
  const dt = lastFrameAt ? Math.min(0.25, (nowMs - lastFrameAt) / 1000) : 0;
  lastFrameAt = nowMs;

  const target = sampleTarget();
  if (!clock.valid) {
    clock.est = target;
    clock.valid = true;
  } else {
    if (!clock.paused) clock.est += dt * clock.rate;
    const err = target - clock.est;
    // A seek, a stall, or a track change: snap. Anything smaller: ease, so the
    // sweep never visibly jumps when a fresh sample lands.
    if (Math.abs(err) > 0.35) clock.est = target;
    else clock.est += err * 0.08;
  }

  if (clock.est < 0) clock.est = 0;
  if (clock.duration && clock.est > clock.duration) clock.est = clock.duration;
  return clock.est;
}

// The time the *lyrics* should be drawn at.
//   - minus the output latency, because what you hear is that much behind
//     video.currentTime;
//   - plus a small constant bias, because the perceptual tolerance is
//     asymmetric: lyrics slightly ahead of the audio read as correct, lyrics
//     lagging read as broken.
const lyricTime = (playhead) => playhead - latencySec + EARLY_BIAS_S;

// ---------------------------------------------------------------------------
// Lyrics DOM
// ---------------------------------------------------------------------------

// Hebrew, Arabic, Syriac, Thaana, Arabic Extended-A and the presentation forms.
const RTL_SCRIPT = /[֐-׿؀-ۿ܀-ݿ߀-ࣿיִ-﷿ﹰ-﻿]/;

let model = null;
let lines = [];
let lineEls = [];
let activeIndex = -1;
let wordCursor = 0;
let lastLyricsRev = -1;
let containerHeight = 0;
let lyricsLoadRev = null;
let showTransliteration = true;

function makeWordSpan(text, held) {
  const w = document.createElement('span');
  w.className = held ? 'w held' : 'w';
  const dim = document.createElement('span');
  dim.className = 'dim';
  dim.textContent = text;
  const lit = document.createElement('span');
  lit.className = 'lit';
  const fill = document.createElement('span');
  fill.className = 'fill';
  fill.textContent = text;
  lit.appendChild(fill);
  w.appendChild(dim);
  w.appendChild(lit);
  return w;
}

function buildLyricsDom() {
  lyricsEl.style.transition = 'none';
  lyricsEl.textContent = '';
  lineEls = [];
  activeIndex = -1;
  wordCursor = 0;

  const untimed = !model || model.precision === 'plain';
  const wordConfident = model?.timingConfidence === 'high' && model?.wordSource === 'native';

  for (const line of lines) {
    const div = document.createElement('div');
    div.className = untimed ? 'line untimed' : 'line';
    if (wordConfident) div.classList.add('word-confident');
    if (RTL_SCRIPT.test(line.text)) div.dir = 'rtl';

    const main = document.createElement('div');
    main.className = 'main';

    const words = line.words && line.words.length
      ? line.words
      : [{ text: line.text, start: line.start, end: line.end, held: false }];

    const mainEls = [];
    words.forEach((word, i) => {
      // Real space text nodes between the inline-blocks, so wrapping stays
      // natural and a word can never be split mid-sweep.
      if (i > 0) main.appendChild(document.createTextNode(' '));
      const span = makeWordSpan(word.text, !!word.held);
      main.appendChild(span);
      mainEls.push(span);
    });
    div.appendChild(main);

    // Per-token romanization: same indices as the main line, so it sweeps in
    // lockstep for free rather than needing its own timing model.
    let translitEls = null;
    const romanized = showTransliteration ? transliterateTokens(words) : null;
    if (romanized) {
      const sub = document.createElement('div');
      sub.className = 'translit';
      translitEls = [];
      romanized.forEach((token, i) => {
        if (i > 0) sub.appendChild(document.createTextNode(' '));
        const span = makeWordSpan(token, !!words[i].held);
        sub.appendChild(span);
        translitEls.push(span);
      });
      div.appendChild(sub);
    }

    lyricsEl.appendChild(div);
    lineEls.push({ el: div, main: mainEls, translit: translitEls, words });
  }

  lyricsEl.style.transform = 'translateY(0px)';
  containerHeight = lyricsWrap.clientHeight;
  requestAnimationFrame(() => { lyricsEl.style.transition = ''; });
}

function setWordProgress(entry, index, value) {
  const v = value < 0 ? 0 : value > 1 ? 1 : value;
  const main = entry.main[index];
  if (main) main.style.setProperty('--p', v);
  if (entry.translit && entry.translit[index]) entry.translit[index].style.setProperty('--p', v);
}

function resetLineWords(index) {
  const entry = lineEls[index];
  if (!entry) return;
  for (let i = 0; i < entry.main.length; i++) setWordProgress(entry, i, 0);
  wordCursor = 0;
}

function updateScrollPosition() {
  const entry = lineEls[activeIndex];
  if (!entry) return;
  // The only layout read in the whole renderer, and it happens on a line
  // change (every few seconds), never inside the per-frame path.
  const el = entry.el;
  lyricsEl.style.transform = `translateY(${containerHeight / 2 - (el.offsetTop + el.offsetHeight / 2)}px)`;
}

function findLineIndex(t) {
  if (!lines.length) return -1;
  // Fast path: almost every frame is either the same line or the next one.
  if (activeIndex >= 0) {
    const cur = lines[activeIndex];
    const next = lines[activeIndex + 1];
    if (t >= cur.start && (!next || t < next.start)) return activeIndex;
    if (next && t >= next.start && (!lines[activeIndex + 2] || t < lines[activeIndex + 2].start)) {
      return activeIndex + 1;
    }
  }
  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].start <= t) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

function setActiveLine(idx) {
  const prev = activeIndex;
  activeIndex = idx;

  // Only the two neighbourhoods can have changed class, so this stays O(1)
  // rather than walking every line in the song.
  const touch = new Set();
  for (let d = -2; d <= 2; d++) {
    if (prev >= 0) touch.add(prev + d);
    if (idx >= 0) touch.add(idx + d);
  }
  for (const i of touch) {
    const entry = lineEls[i];
    if (!entry) continue;
    const dist = idx < 0 ? 99 : Math.abs(i - idx);
    entry.el.classList.toggle('active', dist === 0);
    entry.el.classList.toggle('near', dist === 1);
    entry.el.classList.toggle('near2', dist === 2);
  }

  if (prev >= 0 && prev !== idx) resetLineWords(prev);
  if (idx >= 0) resetLineWords(idx);
  updateScrollPosition();
}

function paintWords(t) {
  const entry = lineEls[activeIndex];
  if (!entry) return;
  const words = entry.words;
  if (!words.length) return;

  // Seek backwards inside the line: start the line over.
  if (wordCursor > 0 && t < words[wordCursor - 1].end) resetLineWords(activeIndex);

  // Catch up over any words that finished since the last frame. Normally this
  // loop runs zero or one times, so the per-frame cost is O(1) — one custom
  // property write on exactly one word (two when a romanized twin exists),
  // never a walk over every word in the line.
  while (wordCursor < words.length && t >= words[wordCursor].end) {
    setWordProgress(entry, wordCursor, 1);
    wordCursor++;
  }
  if (wordCursor >= words.length) return;

  const w = words[wordCursor];
  const span = w.end - w.start;
  const p = t <= w.start || span <= 0 ? 0 : (t - w.start) / span;
  setWordProgress(entry, wordCursor, p);
}

// ---------------------------------------------------------------------------
// Frame loop
// ---------------------------------------------------------------------------

let dirty = true;
let viewMode = 'lyrics';

function frame(nowMs) {
  requestAnimationFrame(frame);

  // A hidden document gets no rAF callbacks at all, so this loop is free when
  // the window is not visible. The remaining gates: nothing to draw, art-only
  // mode, and a paused player that has already settled. v0.3 ran it
  // unconditionally, forever.
  if (viewMode === 'art' || !lines.length) return;
  if (clock.paused && !dirty) return;

  const playhead = advanceClock(nowMs);
  const t = lyricTime(playhead);

  const idx = findLineIndex(t);
  if (idx !== activeIndex) setActiveLine(idx);
  if (activeIndex >= 0 && model?.timingConfidence === 'high' && model?.wordSource === 'native') paintWords(t);

  if (clock.duration) {
    progressFill.style.width = `${Math.min(100, (playhead / clock.duration) * 100)}%`;
  }

  dirty = false;
}
requestAnimationFrame(frame);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let lastArtUrl = null;

function pickArt(state) {
  // YouTube Music's own artwork first, always. It is literally the image on
  // screen in the player, so it can never be "not what YouTube Music shows" —
  // which was the entire failure mode of matching against iTunes. The scored
  // iTunes result is only consulted when YTM gave us nothing better than the
  // 16:9 video thumbnail.
  if (state.artUrl && !state.artIsFallback) return state.artUrl;
  if (state.enrichedArt) return state.enrichedArt;
  return state.artUrl || null;
}

function renderProvenance(state) {
  provenanceEl.textContent = '';
  if (!state.title) return;
  const bits = [];
  if (state.lyricsSource) {
    const precision = state.lyricsPrecision === 'word' ? 'word sync'
      : state.lyricsPrecision === 'estimated' ? 'line sync'
      : state.lyricsPrecision === 'line' ? 'line sync'
      : 'unsynced';
    bits.push(`${state.lyricsSource} · ${precision} · ${state.lyricsConfidence || 'low'} confidence`);
  }
  if (state.lyricsAttribution) bits.push(state.lyricsAttribution);
  if (bits.length) provenanceEl.textContent = bits.join(' · ');
  if (state.degradedSource) {
    const warn = document.createElement('div');
    warn.className = 'warn';
    warn.textContent = `metadata source degraded (${state.degradedSource})`;
    provenanceEl.appendChild(warn);
  }
}

async function loadLyrics(rev) {
  if (lyricsLoadRev === rev) return;
  lyricsLoadRev = rev;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'get-lyrics' });
    if (!res || res.rev !== rev) return;
    model = res.model || null;
    lines = model && Array.isArray(model.lines) ? model.lines : [];
    buildLyricsDom();
    dirty = true;
    setLyricsState(lines.length ? null : 'no lyrics found, vibing only');
  } catch {
    /* background not ready; the next poll retries */
  } finally {
    if (lyricsLoadRev === rev) lyricsLoadRev = null;
  }
}

function setLyricsState(message) {
  // The empty message and lyric lines are mutually exclusive by construction.
  const hasLines = Array.isArray(lines) && lines.length > 0;
  const exclusiveMessage = exclusiveLyricsMessage(lines, message);
  noLyricsEl.hidden = !exclusiveMessage;
  noLyricsEl.textContent = exclusiveMessage || '';
  lyricsEl.hidden = !hasLines;
}

function render(state) {
  ingestSample(state);

  const art = pickArt(state);
  if (art && art !== lastArtUrl) {
    crossfadeBg(art);
    crossfadeChipArt(art);
    crossfadeHeroArt(art);
    setAccentFromImage(art);
    lastArtUrl = art;
  } else if (!art && lastArtUrl) {
    clearArtwork();
    lastArtUrl = null;
  }

  chipTitle.textContent = state.title || 'Open YouTube Music and press play';
  chipArtist.textContent = state.artist || '';
  heroTitle.textContent = state.title || '';
  heroArtist.textContent = state.artist || '';
  btnPlayPause.innerHTML = state.paused ? ICON_PLAY : ICON_PAUSE;
  document.body.classList.toggle('paused', !!state.paused);
  renderProvenance(state);

  if (state.lyricsRev !== lastLyricsRev) {
    lastLyricsRev = state.lyricsRev;
    model = null;
    lines = [];
    lineEls = [];
    activeIndex = -1;
    lyricsLoadRev = null;
    lyricsEl.textContent = '';
    clock.valid = false; // new track: do not ease from the old position

    progressFill.style.transition = 'none';
    progressFill.style.width = '0%';
    requestAnimationFrame(() => { progressFill.style.transition = 'width 0.2s linear'; });

    setLyricsState(state.lyricsStatus === 'loading' ? 'looking for lyrics…' : 'no lyrics found, vibing only');

    currentVideoId = state.videoId || null;
    applyOffset(Number(currentSettings.trackOffsets?.[currentVideoId]) || 0, false);

    if (state.lyricsStatus === 'ready' || state.lyricsStatus === 'none') loadLyrics(state.lyricsRev);
  } else if (state.lyricsStatus === 'ready' && !lines.length) {
    loadLyrics(state.lyricsRev);
  } else if (state.lyricsStatus === 'none') {
    setLyricsState('no lyrics found, vibing only');
  }

  dirty = true;
}

async function pollState() {
  try {
    const state = await chrome.runtime.sendMessage({ type: 'get-state' });
    if (state) render(state);
  } catch {
    // background script not ready yet, next poll will catch it
  }
}
setInterval(pollState, 200);
pollState();

function sendControl(action) {
  chrome.runtime.sendMessage({ type: 'control', action }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Chrome
// ---------------------------------------------------------------------------

let idleTimer;
function showControls() {
  controls.classList.add('visible');
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    controls.classList.remove('visible');
    syncPanel.classList.remove('visible');
    document.body.classList.add('idle');
  }, 5000);
}
document.addEventListener('mousemove', showControls);
document.addEventListener('mousedown', showControls);
showControls();

btnPlayPause.addEventListener('click', () => sendControl('playpause'));
btnNext.addEventListener('click', () => sendControl('next'));
btnPrev.addEventListener('click', () => sendControl('prev'));

// --- Sync offset ---
//
// Bluetooth output on macOS runs 150-300 ms behind video.currentTime. Without
// this control, word highlighting looks wrong on AirPods no matter how good the
// underlying timing data is.

function applyOffset(ms, persist) {
  latencySec = ms / 1000;
  syncOffset.value = String(ms);
  syncValue.textContent = `${ms > 0 ? '+' : ''}${ms} ms`;
  dirty = true;
  if (persist) {
    if (currentVideoId) {
      currentSettings.trackOffsets = { ...(currentSettings.trackOffsets || {}), [currentVideoId]: ms };
      chrome.runtime.sendMessage({ type: 'set-track-offset', videoId: currentVideoId, offsetMs: ms }).catch(() => {});
    }
  }
}

btnSync.addEventListener('click', () => {
  syncPanel.classList.toggle('visible');
  showControls();
});
syncOffset.addEventListener('input', () => applyOffset(parseInt(syncOffset.value, 10) || 0, false));
syncOffset.addEventListener('change', () => applyOffset(parseInt(syncOffset.value, 10) || 0, true));
syncReset.addEventListener('click', () => applyOffset(0, true));

document.addEventListener('keydown', (e) => {
  if (e.key !== '[' && e.key !== ']') return;
  const step = e.key === '[' ? -500 : 500;
  const next = Math.max(-5000, Math.min(5000, (parseInt(syncOffset.value, 10) || 0) + step));
  applyOffset(next, true);
  syncPanel.classList.add('visible');
  showControls();
});

// --- View mode: cycles lyrics -> art -> split -> lyrics, persisted ---
const VIEW_MODES = ['lyrics', 'art', 'split'];
const ICONS_BY_NEXT_MODE = { lyrics: ICON_LYRICS, art: ICON_ART, split: ICON_SPLIT };

function applyViewMode(mode) {
  viewMode = mode;
  document.body.classList.remove('mode-art', 'mode-split');
  if (mode === 'art') document.body.classList.add('mode-art');
  else if (mode === 'split') document.body.classList.add('mode-split');
  const nextMode = VIEW_MODES[(VIEW_MODES.indexOf(mode) + 1) % VIEW_MODES.length];
  btnToggleView.innerHTML = ICONS_BY_NEXT_MODE[nextMode];
  // The half-width column needs a re-centered scroll position.
  requestAnimationFrame(() => {
    containerHeight = lyricsWrap.clientHeight;
    updateScrollPosition();
    dirty = true;
  });
}

let currentSettings = { trackOffsets: {}, showTransliteration: true };
let currentVideoId = null;

chrome.runtime
  .sendMessage({ type: 'get-settings' })
  .then((settings) => {
    if (!settings) { applyViewMode('lyrics'); return; }
    currentSettings = settings;
    showTransliteration = settings.showTransliteration !== false;
    document.body.classList.toggle('translit-off', !showTransliteration);
    if (currentVideoId) applyOffset(Number(settings.trackOffsets?.[currentVideoId]) || 0, false);
    applyViewMode(VIEW_MODES.includes(settings.viewMode) ? settings.viewMode : 'lyrics');
  })
  .catch(() => applyViewMode('lyrics'));

btnToggleView.addEventListener('click', () => {
  const next = VIEW_MODES[(VIEW_MODES.indexOf(viewMode) + 1) % VIEW_MODES.length];
  chrome.runtime.sendMessage({ type: 'set-settings', patch: { viewMode: next } }).catch(() => {});
  applyViewMode(next);
});

btnTranslit.addEventListener('click', () => {
  showTransliteration = !showTransliteration;
  currentSettings.showTransliteration = showTransliteration;
  document.body.classList.toggle('translit-off', !showTransliteration);
  chrome.runtime.sendMessage({ type: 'set-settings', patch: { showTransliteration } }).catch(() => {});
  buildLyricsDom();
  dirty = true;
});

let activeScene = 'now';
let historyLoadedAt = 0;

function formatDuration(ms) {
  const minutes = Math.round((Number(ms) || 0) / 60000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
}

async function loadSceneData() {
  if (Date.now() - historyLoadedAt < 15000) return;
  historyLoadedAt = Date.now();
  const result = await chrome.runtime.sendMessage({ type: 'get-history', since: 0 }).catch(() => null);
  const plays = Array.isArray(result?.plays) ? result.plays : [];
  const histogram = new Array(24).fill(0);
  for (const play of plays) histogram[new Date(play.startedAt).getHours()]++;
  const max = Math.max(1, ...histogram);
  $('historyHistogram').replaceChildren(...histogram.map((count, hour) => {
    const bar = document.createElement('div');
    bar.className = 'scene-bar';
    bar.style.height = `${Math.max(2, count / max * 100)}%`;
    bar.title = `${String(hour).padStart(2, '0')}:00 · ${count} plays`;
    return bar;
  }));
  $('historyRecent').replaceChildren(...plays.slice(-10).reverse().map((play) => {
    const row = document.createElement('div');
    row.className = 'scene-row';
    const title = document.createElement('strong');
    const when = document.createElement('span');
    title.textContent = `${play.title || 'Unknown'} — ${play.artist || 'Unknown'}`;
    when.textContent = new Date(play.startedAt).toLocaleDateString();
    row.append(title, when);
    return row;
  }));
  const migration = result?.migration;
  $('historyMigration').textContent = migration
    ? `History repaired: ${migration.normalized || 0} metadata rows normalized, ${migration.merged || 0} duplicates merged.`
    : 'Local listening history. Nothing leaves this Mac.';

  const totalMs = plays.reduce((sum, play) => sum + (Number(play.msPlayed) || 0), 0);
  const artists = new Map();
  for (const play of plays) artists.set(play.artist || 'Unknown', (artists.get(play.artist || 'Unknown') || 0) + (Number(play.msPlayed) || 0));
  const topArtist = [...artists].sort((a, b) => b[1] - a[1])[0]?.[0] || '—';
  $('sceneListening').textContent = formatDuration(totalMs);
  $('scenePlayCount').textContent = plays.length.toLocaleString();
  $('sceneTopArtist').textContent = topArtist;
}

function switchScene(name) {
  if (!scenes[name]) return;
  activeScene = name;
  for (const [key, scene] of Object.entries(scenes)) scene.classList.toggle('active', key === name);
  sceneButtons.forEach((button) => button.classList.toggle('selected', button.dataset.scene === name));
  document.body.classList.remove('scene-now', 'scene-history', 'scene-wrapped');
  document.body.classList.add(`scene-${name}`);
  if (name !== 'now') loadSceneData();
  showControls();
}

sceneButtons.forEach((button) => button.addEventListener('click', () => switchScene(button.dataset.scene)));
$('openWrapped').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'open-wrapped' }).catch(() => {}));
document.addEventListener('keydown', (event) => {
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(event.target?.tagName || '')) return;
  const scene = { '1': 'now', '2': 'history', '3': 'wrapped' }[event.key];
  if (scene) switchScene(scene);
});
document.body.classList.add('scene-now');

window.addEventListener('resize', () => {
  containerHeight = lyricsWrap.clientHeight;
  updateScrollPosition();
});
