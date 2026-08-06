// Soupz Spin — service worker.
//
// Owns: the live now-playing state, the lyrics ladder, the art decision, the
// cache, the play log, and the display window.
//
// Deliberately polled rather than pushed over a persistent port: MV3 kills this
// script after ~30 s idle, which silently breaks long-lived connections (the
// display window had no way to know and would just stop updating). One-shot
// messages correctly wake it back up on demand.

import {
  SCHEMA_VERSION,
  estimatePlainTimings,
  estimateWordTimings,
  finalizeModel,
  modelRank,
  parseAlignerResult,
  parseLRC,
} from './lyrics-model.js';
import { fetchLyrics, fetchUnison, fetchItunesArt, cleanArtist, cleanTitle, primaryArtist } from './providers.js';
import {
  getCachedLyrics,
  putCachedLyrics,
  recordPlay,
  getSettings,
  setSettings,
  setTrackOffset,
  readPlays,
  getHistoryMigration,
} from './store.js';
import { normalizePlayMetadata } from './metadata.js';
import { isReplayRestart, qualifiesPlay } from './history-policy.js';
import {
  pushState,
  pushIdle,
  setControlHandler,
  bridgeStatus,
  requestMusicBrainzGenres,
} from './bridge.js';

// --- Live state -------------------------------------------------------------

let state = {
  videoId: null,
  title: null,
  artist: null,
  album: null,
  artUrl: null, // YouTube Music's own artwork — the primary source now
  enrichedArt: null, // scored iTunes result, only used when artUrl is unusable
  artIsFallback: false,
  duration: 0,
  durationTrusted: false,
  currentTime: 0,
  capturedAt: 0,
  playbackRate: 1,
  paused: true,
  degradedSource: null,
  lyricsRev: 0,
  lyricsStatus: 'idle', // 'idle' | 'loading' | 'ready' | 'none' | 'error'
  lyricsSource: null,
  lyricsPrecision: null,
  lyricsAttribution: null,
  lyricsConfidence: null,
  lyricContext: [],
};

let currentModel = null;
let npTabId = null;
let npTabSampleAt = 0;
let displayWindowId = null;
const lastSampleAtByTab = new Map();

// --- MAIN-world registration -------------------------------------------------
//
// registerContentScripts({world:'MAIN'}) is documented from Chrome 102, unlike
// the static manifest content_scripts[].world key which ships no version badge
// in the docs. Same behaviour, no guessing.

const MAIN_SCRIPT_ID = 'spin-ytm-main';

async function registerMainWorld() {
  const definition = {
    id: MAIN_SCRIPT_ID,
    matches: ['https://music.youtube.com/*'],
    js: ['ytm-main.js'],
    runAt: 'document_start',
    world: 'MAIN',
    allFrames: false,
    persistAcrossSessions: true,
  };
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [MAIN_SCRIPT_ID] });
    if (existing.length) await chrome.scripting.updateContentScripts([definition]);
    else await chrome.scripting.registerContentScripts([definition]);
  } catch {
    // The content script's <script>-tag fallback covers this.
  }

  // Tabs already open when the extension installed/updated have no script yet.
  try {
    const tabs = await chrome.tabs.query({ url: 'https://music.youtube.com/*' });
    for (const tab of tabs) {
      chrome.scripting
        .executeScript({ target: { tabId: tab.id }, files: ['ytm-main.js'], world: 'MAIN' })
        .catch(() => {});
    }
  } catch {
    /* ignore */
  }
}

chrome.runtime.onInstalled.addListener(registerMainWorld);
chrome.runtime.onStartup.addListener(registerMainWorld);
registerMainWorld();

// --- Native bridge controls -------------------------------------------------

const TAB_CONTROL_ACTIONS = new Set(['playpause', 'next', 'prev']);

function handleControl(action, value) {
  if (action === 'open-display') {
    openOrFocusDisplay().catch(() => {});
    return;
  }
  if (action === 'open-wrapped') {
    chrome.tabs.create({ url: chrome.runtime.getURL('wrapped.html') }).catch(() => {});
    return;
  }
  if (!TAB_CONTROL_ACTIONS.has(action) || npTabId === null) return;
  chrome.tabs.sendMessage(npTabId, { type: 'control', action, value }).catch(() => {});
}

setControlHandler(handleControl);

// --- Messages ----------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg?.type) {
    case 'get-state':
      sendResponse(state);
      return false;

    case 'get-lyrics':
      sendResponse({ rev: state.lyricsRev, model: currentModel });
      return false;

    case 'get-settings':
      getSettings().then(sendResponse);
      return true;

    case 'set-settings':
      setSettings(msg.patch || {}).then(sendResponse);
      return true;

    case 'set-track-offset':
      setTrackOffset(msg.videoId || state.videoId, msg.offsetMs).then(sendResponse);
      return true;

    case 'get-history':
      Promise.all([readPlays(msg.since), getHistoryMigration()])
        .then(([plays, migration]) => sendResponse({ plays, migration }))
        .catch(() => sendResponse({ plays: [], migration: null }));
      return true;

    case 'get-wrapped-genres':
      getWrappedGenres(msg.artists).then(sendResponse).catch(() => sendResponse({ rows: [], partial: true }));
      return true;

    case 'get-bridge-status':
      sendResponse(bridgeStatus());
      return false;

    case 'open-wrapped':
      chrome.tabs.create({ url: chrome.runtime.getURL('wrapped.html') }).catch(() => {});
      return false;

    // Import from tools/aligner — the tier-4 local CTC forced aligner, for
    // songs no database covers. Accepts either its JSON export
    // ({duration, lines:[{text,start,end,words:[{word,start,end}]}]}) or its
    // enhanced-LRC export (inline <mm:ss.xx> word stamps), and writes the
    // result straight into the cache at word precision so it wins over any
    // network tier on the next play.
    case 'import-aligned':
      importAligned(msg.videoId, msg.data, msg.lrc)
        .then(sendResponse)
        .catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;

    case 'control':
      handleControl(msg.action, msg.value);
      return false;

    case 'open-display':
      openOrFocusDisplay();
      return false;

    case 'now-playing':
      if (sender?.tab?.id !== undefined) {
        const tabId = sender.tab.id;
        const capturedAt = Number(msg.payload?.capturedAt) || 0;
        const previous = lastSampleAtByTab.get(tabId) || 0;
        if (capturedAt && capturedAt < previous) return false;
        if (capturedAt) lastSampleAtByTab.set(tabId, capturedAt);
        const currentFresh = Date.now() - npTabSampleAt < 5000;
        if (npTabId !== null && tabId !== npTabId && currentFresh && !state.paused) return false;
        if (npTabId !== null && tabId !== npTabId && currentFresh && state.paused && msg.payload?.paused) return false;
        npTabId = tabId;
        npTabSampleAt = Date.now();
      }
      onSample(msg.payload);
      return false;

    default:
      return false;
  }
});

async function getWrappedGenres(input) {
  const artists = [...new Set((Array.isArray(input) ? input : [])
    .filter((artist) => typeof artist === 'string')
    .map((artist) => artist.trim().slice(0, 256))
    .filter(Boolean))].slice(0, 5);
  const cacheKey = 'spin_musicbrainz_genres_v1';
  const stored = await chrome.storage.local.get(cacheKey).catch(() => ({}));
  const cache = Array.isArray(stored[cacheKey]) ? stored[cacheKey] : [];
  const rows = [];
  let partial = false;

  for (const artist of artists) {
    const cached = cache.find((row) => row?.artist === artist && Array.isArray(row.genres));
    if (cached) { rows.push({ artist, genres: cached.genres }); continue; }

    const result = await requestMusicBrainzGenres(artist);
    const genres = Array.isArray(result.genres) ? result.genres.slice(0, 8) : [];
    rows.push({ artist, genres });
    if (result.error) { partial = true; continue; }
    cache.push({ artist, genres, fetchedAt: Date.now() });
  }

  if (cache.length) {
    await chrome.storage.local.set({ [cacheKey]: cache.slice(-1000) }).catch(() => {});
  }
  return { rows, partial };
}

// --- Sample handling ---------------------------------------------------------

let resolveTimer = null;
let pendingSignature = null;
let resolvedSignature = null;
let lastPrefetchedNext = null;
let resolveGeneration = 0;

function onSample(p) {
  if (!p || (!p.videoId && !p.title)) return;
  const key = p.videoId || `${p.title}__${p.artist}`;
  accountElapsed(Date.now());

  if (key !== state.videoId) {
    flushPlay();
    currentModel = null;
    state = {
      ...state,
      videoId: key,
      title: p.title,
      artist: p.artist,
      album: p.album,
      artUrl: p.artUrl,
      enrichedArt: null,
      artIsFallback: !!p.artIsFallback,
      duration: p.duration || 0,
      durationTrusted: !!p.durationTrusted,
      lyricsRev: state.lyricsRev + 1,
      lyricsStatus: 'loading',
      lyricsSource: null,
      lyricsPrecision: null,
      lyricsAttribution: null,
      lyricsConfidence: null,
      lyricContext: [],
    };
    beginPlay(p);
    resolvedSignature = null;
  } else {
    // Metadata can arrive slightly after the source change; keep taking the
    // better value without restarting the track.
    if (p.title) state.title = p.title;
    if (p.artist) state.artist = p.artist;
    if (p.album) state.album = p.album;
    if (p.artUrl && !p.artIsFallback) { state.artUrl = p.artUrl; state.artIsFallback = false; }
    else if (p.artUrl && !state.artUrl) { state.artUrl = p.artUrl; state.artIsFallback = true; }
    if (p.duration) state.duration = p.duration;
    state.durationTrusted = !!p.durationTrusted;

    // A loop/replay keeps the same videoId. Only treat a jump to the opening
    // as a new listen when the previous sample was genuinely at the ending;
    // ordinary seeks (including backwards seeks) stay in one continuous play.
    const replayed = play && isReplayRestart(play, p, state.duration);
    if (replayed) {
      flushPlay();
      beginPlay(p);
    }
  }

  state.currentTime = p.currentTime || 0;
  state.capturedAt = p.capturedAt || Date.now();
  state.playbackRate = p.playbackRate || 1;
  state.paused = !!p.paused;
  state.degradedSource = p.degradedSource || null;
  state.lyricContext = lyricContextAt(currentModel, state.currentTime);

  accumulatePlay(p);
  if (p.ended) flushPlay();
  pushState(state);

  // §8.5 — on a track change the title updates before video.duration settles,
  // so firing the lookup immediately can send the *previous* track's duration
  // to LRCLIB, which guarantees a miss and a fall-through to fuzzy search.
  // Wait until (videoId, duration) have been stable for 500 ms.
  scheduleResolve();

  // Prefetch the next track's word-level lyrics. Unison only, keyed on the
  // videoId we already have — no metadata needed, so nothing can be looked up
  // wrong, and it is written under the *next* track's own key.
  if (p.nextVideoId && p.nextVideoId !== lastPrefetchedNext && state.duration && state.duration - state.currentTime < 25) {
    lastPrefetchedNext = p.nextVideoId;
    prefetchNext(p.nextVideoId);
  }
}

function scheduleResolve() {
  const sig = `${state.videoId}|${state.title || ''}|${state.artist || ''}|${Math.round(state.duration)}|${state.durationTrusted ? 1 : 0}`;
  if (sig === resolvedSignature) return;
  if (sig === pendingSignature) return;
  pendingSignature = sig;
  clearTimeout(resolveTimer);
  const generation = ++resolveGeneration;
  // Trusted art tracks often report duration one event after identity. Do not
  // cache a duration-qualified miss before that delayed value arrives.
  const delay = state.durationTrusted && !state.duration ? 1500 : 500;
  resolveTimer = setTimeout(() => {
    if (generation !== resolveGeneration) return;
    resolvedSignature = sig;
    pendingSignature = null;
    resolveTrack(state.videoId, sig, generation).catch(() => {});
  }, delay);
}

// --- Lyrics resolution -------------------------------------------------------

async function resolveTrack(videoId, signature, generation) {
  if (state.videoId !== videoId || generation !== resolveGeneration) return;
  const rev = state.lyricsRev;

  const cached = await getCachedLyrics(videoId, SCHEMA_VERSION);
  if (generation !== resolveGeneration || state.videoId !== videoId) return;
  if (cached && !cached.provisional && cached.signature === signature) {
    applyModel(rev, cached.model, cached.enrichedArt, generation);
    return;
  }

  const settings = await getSettings();
  const hasAlbum = !!state.album;
  const lookup = {
    videoId,
    title: cleanTitle(state.title, { hasAlbum }),
    artist: primaryArtist(cleanArtist(state.artist)),
    album: state.album || null,
    duration: state.duration || null,
    durationTrusted: state.durationTrusted,
  };

  const [lyricsResult, art] = await Promise.all([
    fetchLyrics(lookup),
    settings.itunesEnrichment && (!state.artUrl || state.artIsFallback)
      ? fetchItunesArt(lookup).catch(() => null)
      : Promise.resolve(null),
  ]);

  if (state.videoId !== videoId || state.lyricsRev !== rev || generation !== resolveGeneration) return;

  let model = lyricsResult.model;
  if (model) {
    estimatePlainTimings(model, state.duration || null);
    if (settings.wordLevel) estimateWordTimings(model);
    finalizeModel(model, state.duration || null);
  }

  // A network failure must not be written as "this song has no lyrics" — that
  // is how one offline blip used to blacklist a song permanently. It is only
  // cached when we actually got an answer, and misses expire after 6 hours.
  const shouldCache = !!model || !lyricsResult.networkError;
  if (shouldCache) {
    const existing = await getCachedLyrics(videoId, SCHEMA_VERSION);
    // Never let a lower tier overwrite a higher one.
    if (!existing || existing.provisional || modelRank(model) >= modelRank(existing.model)) {
      await putCachedLyrics(videoId, {
        schemaVersion: SCHEMA_VERSION,
        model: model || null,
        enrichedArt: art?.url || null,
        signature,
        provisional: false,
      });
    }
  }

  applyModel(rev, model, art?.url || null, generation);
}

function applyModel(rev, model, enrichedArt, generation = resolveGeneration) {
  if (generation !== resolveGeneration) return;
  if (state.lyricsRev !== rev) return; // user already skipped
  currentModel = model || null;
  state.enrichedArt = enrichedArt || null;
  state.lyricsSource = model?.source || null;
  state.lyricsPrecision = model
    ? model.wordSource === 'native' || model.wordSource === 'mixed'
      ? 'word'
      : model.wordSource === 'estimated'
        ? 'estimated'
        : model.precision
    : null;
  state.lyricsAttribution = model?.attribution || null;
  state.lyricsConfidence = model?.timingConfidence || null;
  state.lyricsStatus = model && model.lines.length ? 'ready' : 'none';
  state.lyricContext = lyricContextAt(model, state.currentTime);
  pushState(state, { force: true });
}

// The old prefetch was actively harmful: it called fetchExtras(title, artist,
// null), dropping duration — LRCLIB's single best disambiguator — so it usually
// missed and fell through to fuzzy search, then wrote that inferior result to
// the cache under the track's key. When the track actually started, the real
// lookup found a cache hit and never ran. The feature meant to make lyrics
// instant is what made them wrong.
//
// This version cannot do that. It only asks Unison, which is keyed on the
// videoId, so there is no metadata to get wrong and no fuzzy path to fall into.
// It writes under the *next* track's key, marked provisional, so a live resolve
// is always still allowed to run and upgrade it.
async function prefetchNext(nextVideoId) {
  try {
    const existing = await getCachedLyrics(nextVideoId, SCHEMA_VERSION);
    if (existing) return;
    const model = await fetchUnison(nextVideoId);
    if (!model || model.networkError || !model.lines?.length) return;
    const settings = await getSettings();
    estimatePlainTimings(model, null);
    if (settings.wordLevel) estimateWordTimings(model);
    finalizeModel(model, null);
    await putCachedLyrics(nextVideoId, {
      schemaVersion: SCHEMA_VERSION,
      model,
      enrichedArt: null,
      provisional: true,
    });
  } catch {
    /* prefetch is best-effort by definition */
  }
}

async function importAligned(videoId, data, lrc) {
  if (!videoId) return { ok: false, error: 'videoId required' };

  let imported = null;
  if (data) imported = parseAlignerResult(data, { source: 'aligner' });
  else if (lrc) imported = parseLRC(lrc, { source: 'aligner' });
  if (!imported || !imported.lines.length) return { ok: false, error: 'nothing parsed' };

  estimateWordTimings(imported); // fills any line the aligner left line-level
  finalizeModel(imported, data?.duration || null);

  const existing = await getCachedLyrics(videoId, SCHEMA_VERSION);
  if (existing && !existing.provisional && modelRank(existing.model) > modelRank(imported)) {
    return { ok: false, error: 'a higher-precision entry is already cached' };
  }

  await putCachedLyrics(videoId, {
    schemaVersion: SCHEMA_VERSION,
    model: imported,
    enrichedArt: existing?.enrichedArt || null,
    provisional: false,
  });

  if (state.videoId === videoId) applyModel(state.lyricsRev, imported, state.enrichedArt);
  return { ok: true, lines: imported.lines.length, precision: imported.precision };
}

// --- Play history ------------------------------------------------------------

let play = null;

function beginPlay(p) {
  play = normalizePlayMetadata({
    videoId: p.videoId || null,
    title: p.title || null,
    artist: p.artist || null,
    album: p.album || null,
    startedAt: Date.now(),
    msPlayed: 0,
    trackDuration: Math.round((p.duration || 0) * 1000),
    lastAt: Date.now(),
    lastPaused: !!p.paused,
    lastMediaTime: Number(p.currentTime) || 0,
  });
}

function accumulatePlay(p) {
  if (!play) return;
  const now = Date.now();
  if (p.duration && (!play.trackDuration || Math.abs(play.trackDuration - p.duration * 1000) > 500)) {
    play.trackDuration = Math.round(p.duration * 1000);
  }
  play.lastAt = now;
  play.lastPaused = !!p.paused;
  play.lastMediaTime = Number(p.currentTime) || 0;
  const normalized = normalizePlayMetadata(p);
  if (normalized.title) play.title = normalized.title;
  if (normalized.artist) play.artist = normalized.artist;
  if (normalized.album) play.album = normalized.album;
}

function accountElapsed(now) {
  if (play && !play.lastPaused) play.msPlayed += Math.min(Math.max(0, now - play.lastAt), 5000);
}

function lyricContextAt(lyricsModel, time) {
  const rows = lyricsModel?.lines;
  if (!Array.isArray(rows) || !rows.length) return [];
  let active = -1;
  for (let index = 0; index < rows.length; index++) {
    if (rows[index].start <= time) active = index;
    else break;
  }
  if (active < 0) active = 0;
  return rows.slice(Math.max(0, active - 2), active + 3).map((line, offset) => ({
    text: line.text,
    current: Math.max(0, active - 2) + offset === active,
  }));
}

// Scrobbler thresholds: >30 s or >50% of the track. Without this, skipping
// through a playlist generates garbage stats.
function flushPlay() {
  if (!play) return;
  const counted = qualifiesPlay(play);
  if (counted) {
    recordPlay({
      videoId: play.videoId,
      title: play.title,
      artist: play.artist,
      album: play.album,
      startedAt: play.startedAt,
      msPlayed: play.msPlayed,
      trackDuration: play.trackDuration,
      completed: play.trackDuration ? play.msPlayed >= play.trackDuration * 0.9 : false,
    }).catch(() => {});
  }
  play = null;
}

// --- Display window ----------------------------------------------------------

async function openOrFocusDisplay() {
  if (displayWindowId !== null) {
    try {
      await chrome.windows.update(displayWindowId, { focused: true, state: 'fullscreen' });
      return;
    } catch {
      displayWindowId = null;
    }
  }

  const displays = await chrome.system.display.getInfo();
  const target = displays.find((d) => !d.isPrimary) || displays[0];
  const b = target.workArea || target.bounds;

  const win = await chrome.windows.create({
    url: chrome.runtime.getURL('display.html'),
    type: 'popup',
    left: b.left,
    top: b.top,
    width: b.width,
    height: b.height,
  });
  displayWindowId = win.id;
  chrome.windows.update(win.id, { state: 'fullscreen' }).catch(() => {});
}

chrome.action.onClicked.addListener(openOrFocusDisplay);

// A keyboard shortcut cannot be renamed out from under us the way a DOM button
// can. This is what replaces the fullscreen-button hijack.
chrome.commands?.onCommand.addListener((command) => {
  if (command === 'open-display') openOrFocusDisplay();
});

chrome.windows.onRemoved.addListener((id) => {
  if (id === displayWindowId) displayWindowId = null;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  lastSampleAtByTab.delete(tabId);
  if (tabId === npTabId) {
    flushPlay();
    state.paused = true;
    pushIdle(state);
    npTabId = null;
  }
});
