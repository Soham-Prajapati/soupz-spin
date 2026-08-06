#!/usr/bin/env node
// Soupz Spin — Chrome native-messaging host.
//
// WHY NATIVE MESSAGING AND NOT A LOCALHOST WEBSOCKET
// --------------------------------------------------
// The obvious design is `new WebSocket('ws://127.0.0.1:8787')` from the service
// worker. It does not work on this machine and cannot be made to work:
//
//   • Chrome 147 extended Local Network Access to WebSockets. A connection to a
//     loopback/private address now requires the `local-network-access`
//     permission, granted by a user prompt.
//   • A `chrome-extension://` origin is classified as **public** for LNA
//     purposes, so extension → 127.0.0.1 is a public→local request and is
//     gated by that prompt.
//   • An MV3 service worker has no window and therefore cannot *display* the
//     prompt. The request is auto-denied. There is no flag, no permission, and
//     no manifest key that fixes it.
//
// Native messaging predates all of that and is unaffected: Chrome spawns this
// process itself and speaks to it over stdio. No ports, no listeners, no
// firewall dialog, nothing else on the machine can connect to it.
//
// ARCHITECTURE
// ------------
// Chrome owns this process's lifetime — it is spawned on connectNative() and
// killed when the port closes (which, for an MV3 worker, is whenever the worker
// goes idle). So the host cannot be the thing a menu-bar app talks to. Instead
// it is a *writer*: every state change is written to a JSON file, and any number
// of readers (SwiftBar, Shortcuts, a WidgetKit extension, `cat`) poll that file
// with no coordination at all. The file survives the host exiting, so a paused
// player still shows the last track.
//
// The reverse direction is a drop-box: a reader writes command.json, this host
// notices via fs.watch and forwards it to the extension, which relays it to the
// YouTube Music tab. That only works while something is playing (because that
// is when Chrome keeps the port, and therefore this process, alive) — which is
// exactly when transport controls are useful.
//
// PROTOCOL
// --------
// stdin/stdout, one message = uint32 little-endian byte length + UTF-8 JSON.
// Chrome caps host→extension messages at 1 MB. Ours are ~1 KB, plus a ~2 KB
// base64 thumbnail. Nothing may ever be written to stdout except framed
// messages; diagnostics go to stderr, where Chrome logs them.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const VERSION = '0.5.0';

// A visible folder, on purpose. ~/Library/Application Support is invisible in
// Finder and this is the owner's own listening data — he should be able to see
// it, open it and delete it without knowing a defaults command.
const DATA_DIR = path.join(os.homedir(), 'Music', 'SoupzSpin');
const STATE_FILE = path.join(DATA_DIR, 'now-playing.json');
const COMMAND_FILE = path.join(DATA_DIR, 'command.json');

try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
} catch (e) {
  process.stderr.write(`spin-host: cannot create ${DATA_DIR}: ${e.message}\n`);
  process.exit(1);
}

// --- Framing ---------------------------------------------------------------

function send(obj) {
  let body;
  try {
    body = Buffer.from(JSON.stringify(obj), 'utf8');
  } catch {
    return;
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  try {
    process.stdout.write(header);
    process.stdout.write(body);
  } catch {
    /* Chrome went away mid-write; the exit handler will tidy up */
  }
}

let inbox = Buffer.alloc(0);

process.stdin.on('data', (chunk) => {
  inbox = inbox.length ? Buffer.concat([inbox, chunk]) : chunk;
  // A single read can contain several messages, or half of one.
  for (;;) {
    if (inbox.length < 4) return;
    const len = inbox.readUInt32LE(0);
    if (len > 64 * 1024 * 1024) {
      process.stderr.write('spin-host: absurd frame length, resetting\n');
      inbox = Buffer.alloc(0);
      return;
    }
    if (inbox.length < 4 + len) return;
    const body = inbox.subarray(4, 4 + len);
    inbox = inbox.subarray(4 + len);
    let msg;
    try {
      msg = JSON.parse(body.toString('utf8'));
    } catch {
      continue;
    }
    handle(msg);
  }
});

// stdin closing is Chrome saying the port is gone. Mark the state as no longer
// live so a reader can tell "paused" from "nobody is home" and exit; if we
// lingered, Chrome would spawn a second host on the next connect.
process.stdin.on('end', () => {
  if (writeTimer) clearTimeout(writeTimer);
  writeStateNow({
    ...lastState,
    connected: false,
    playing: false,
    paused: true,
    disconnectedAt: Date.now(),
  });
  process.exit(0);
});
process.stdin.on('error', () => process.exit(0));

// --- State file ------------------------------------------------------------

let lastState = { v: 1, connected: false };
let writeTimer = null;
let pendingState = null;

// Atomic: a reader polling every few seconds must never catch a half-written
// file and JSON.parse its way to a crash.
function writeStateNow(state) {
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) {
    process.stderr.write(`spin-host: state write failed: ${e.message}\n`);
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
}

// Coalesce bursts. The extension pushes on every meaningful change plus a 5 s
// heartbeat, but a seek storm or a rapid skip can still produce several pushes
// in one tick and there is no point putting all of them on disk.
function writeState(state) {
  lastState = state;
  pendingState = state;
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    const s = pendingState;
    pendingState = null;
    if (s) writeStateNow(s);
  }, 120);
}

// --- Artwork ---------------------------------------------------------------
//
// SwiftBar renders `image=<base64>`, so the menu can show the real cover. No
// resizing library is needed: YouTube Music's art is served by Google's image
// host, where the size is part of the URL, so we simply *ask* for 44 px.

let artKey = null;
let artB64 = null;
let artGeneration = 0;

// Page-world messages are deliberately treated as untrusted. Any script on
// music.youtube.com can post a message with the same public marker as
// ytm-main.js, and the isolated content script cannot authenticate the sender.
// Never turn that into an arbitrary Node-side fetch (especially to localhost).
const ART_HOST_SUFFIXES = [
  'googleusercontent.com',
  'ggpht.com',
  'ytimg.com',
  'mzstatic.com',
];

function safeArtworkUrl(value) {
  if (!value || typeof value !== 'string' || value.length > 4096) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase();
    const allowed = ART_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
    return allowed ? url.href : null;
  } catch {
    return null;
  }
}

function safeText(value, max = 512) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) || null : null;
}

function safeVideoId(value) {
  const id = safeText(value, 64);
  return id && /^[A-Za-z0-9_-]{6,64}$/.test(id) ? id : null;
}

function safeLyricContext(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 5).map((line) => ({
    text: safeText(line?.text, 240),
    current: !!line?.current,
  })).filter((line) => line.text);
}

// --- MusicBrainz genre enrichment -----------------------------------------
//
// This lives in the host rather than the extension because browser fetch()
// forbids setting User-Agent, while MusicBrainz requires an identifying one.
// Requests are user-triggered from Wrapped, keyless, cached by the extension,
// and paced below MusicBrainz's one-request-per-second public limit.

const MUSICBRAINZ_UA = `SoupzSpin/${VERSION} (private unpacked Chrome extension)`;
let musicBrainzNextAt = 0;
let musicBrainzQueue = Promise.resolve();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const normalizeName = (value) => String(value || '')
  .toLowerCase()
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ')
  .trim();

async function musicBrainzJson(url) {
  const wait = Math.max(0, musicBrainzNextAt - Date.now());
  if (wait) await sleep(wait);
  musicBrainzNextAt = Date.now() + 1100;
  const response = await fetch(url, {
    headers: { 'User-Agent': MUSICBRAINZ_UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`MusicBrainz HTTP ${response.status}`);
  return response.json();
}

async function lookupMusicBrainzGenres(artist) {
  const query = `artist:"${artist.replace(/["\\]/g, ' ')}"`;
  const searchUrl = `https://musicbrainz.org/ws/2/artist/?${new URLSearchParams({ query, fmt: 'json', limit: '5' })}`;
  const search = await musicBrainzJson(searchUrl);
  const wanted = normalizeName(artist);
  const rows = Array.isArray(search.artists) ? search.artists : [];
  const match = rows.find((row) => normalizeName(row.name) === wanted && Number(row.score) >= 80)
    || rows.find((row) => Number(row.score) >= 95);
  if (!match?.id) return [];

  const detailUrl = `https://musicbrainz.org/ws/2/artist/${encodeURIComponent(match.id)}?${new URLSearchParams({ inc: 'genres', fmt: 'json' })}`;
  const detail = await musicBrainzJson(detailUrl);
  return Array.isArray(detail.genres)
    ? detail.genres
      .filter((genre) => genre?.name)
      .sort((a, b) => Number(b.count || 0) - Number(a.count || 0))
      .slice(0, 8)
      .map((genre) => safeText(genre.name, 80))
      .filter(Boolean)
    : [];
}

function queueMusicBrainzGenres(requestId, artist) {
  musicBrainzQueue = musicBrainzQueue
    .catch(() => {})
    .then(() => lookupMusicBrainzGenres(artist))
    .then((genres) => send({ type: 'musicbrainz-genres-result', requestId, genres }))
    .catch((error) => send({
      type: 'musicbrainz-genres-result',
      requestId,
      genres: [],
      error: safeText(error?.message || 'MusicBrainz request failed', 160),
    }));
}

function thumbUrl(url) {
  if (!url) return null;
  if (/=w\d+-h\d+/.test(url)) return url.replace(/=w\d+-h\d+[^/]*$/, '=w88-h88-p-rp');
  if (/=s\d+/.test(url)) return url.replace(/=s\d+[^/]*$/, '=s88-p-rp');
  return url; // i.ytimg fallback, or an iTunes URL — take it at full size
}

function refreshArt(videoId, url) {
  const key = `${videoId}|${url}`;
  if (key === artKey) return false;
  artKey = key;
  artB64 = null;
  const generation = ++artGeneration;
  const small = thumbUrl(url);
  if (!small) return true;

  fetch(small, { signal: AbortSignal.timeout(6000) })
    .then(async (res) => {
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      // Guard the 1 MB native-messaging ceiling and the plausibility of the file.
      return buf.length && buf.length < 400 * 1024 ? buf.toString('base64') : null;
    })
    .catch(() => null)
    .then((thumbnail) => {
      // A slow response for track A must never overwrite track B's state or art.
      if (generation !== artGeneration) return;
      artB64 = thumbnail;
      writeState({ ...lastState, artB64 });
    });
  return true;
}

// --- Messages from the extension -------------------------------------------

function handle(msg) {
  if (!msg || typeof msg !== 'object') return;

  switch (msg.type) {
    case 'hello':
      send({ type: 'hello', ok: true, version: VERSION, stateFile: STATE_FILE, pid: process.pid });
      startCommandWatch();
      break;

    case 'now-playing': {
      const p = msg.payload || {};
      const state = {
        v: 1,
        connected: true,
        updatedAt: Date.now(),
        // capturedAt is when the page actually read video.currentTime. A reader
        // that only refreshes every few seconds extrapolates from it rather
        // than showing a progress bar that is systematically stale.
        capturedAt: p.capturedAt || Date.now(),
        playing: !p.paused,
        paused: !!p.paused,
        videoId: safeVideoId(p.videoId),
        title: safeText(p.title),
        artist: safeText(p.artist),
        album: safeText(p.album),
        currentTime: Number(p.currentTime) || 0,
        duration: Number(p.duration) || 0,
        playbackRate: Number(p.playbackRate) || 1,
        artUrl: safeArtworkUrl(p.artUrl),
        lyricsSource: safeText(p.lyricsSource, 64),
        lyricsPrecision: safeText(p.lyricsPrecision, 64),
        lyricsConfidence: safeText(p.lyricsConfidence, 16)
          || (p.lyricsPrecision === 'word' ? 'high'
            : p.lyricsPrecision === 'estimated' ? 'low'
              : p.lyricsPrecision === 'line' ? 'medium' : null),
        lyricContext: safeLyricContext(p.lyricContext),
        host: { version: VERSION, pid: process.pid },
      };
      refreshArt(state.videoId, state.artUrl);
      // Write immediately, so text and playback state never wait on artwork.
      writeState({ ...state, artB64 });
      break;
    }

    case 'idle': {
      const p = msg.payload || {};
      const idleTime = Number(p.currentTime);
      const idleDuration = Number(p.duration);
      const state = {
        ...lastState,
        connected: false,
        playing: false,
        paused: true,
        updatedAt: Date.now(),
        disconnectedAt: Date.now(),
        videoId: safeVideoId(p.videoId) || lastState.videoId || null,
        title: safeText(p.title) || lastState.title || null,
        artist: safeText(p.artist) || lastState.artist || null,
        album: safeText(p.album) || lastState.album || null,
        currentTime: Number.isFinite(idleTime) ? idleTime : lastState.currentTime || 0,
        duration: Number.isFinite(idleDuration) ? idleDuration : lastState.duration || 0,
        capturedAt: p.capturedAt || lastState.capturedAt || Date.now(),
      };
      writeState({ ...state, artB64 });
      break;
    }

    case 'musicbrainz-genres': {
      const requestId = safeText(msg.requestId, 128);
      const artist = safeText(msg.artist, 256);
      if (requestId && artist) queueMusicBrainzGenres(requestId, artist);
      else if (requestId) send({ type: 'musicbrainz-genres-result', requestId, genres: [], error: 'artist required' });
      break;
    }

    case 'ping':
      send({ type: 'pong', at: Date.now() });
      break;

    default:
      break;
  }
}

// --- Commands from the menu bar --------------------------------------------
//
// fs.watch on the *directory*, not the file: SwiftBar writes the command with a
// temp-file + rename, and a watcher bound to an inode stops firing the moment
// that inode is replaced.

let watching = false;
let lastCommandAt = 0;

function drainCommand() {
  let raw;
  try {
    raw = fs.readFileSync(COMMAND_FILE, 'utf8');
  } catch {
    return; // not there, or vanished between the event and the read
  }
  try { fs.unlinkSync(COMMAND_FILE); } catch { /* already consumed */ }

  let cmd;
  try {
    cmd = JSON.parse(raw);
  } catch {
    return;
  }
  if (!cmd || !cmd.action) return;
  // Ignore anything stale: a command written while Chrome was closed must not
  // fire the instant playback resumes.
  const at = Number(cmd.at) || 0;
  if (at && Date.now() - at > 30000) return;
  if (at && at <= lastCommandAt) return;
  lastCommandAt = at || Date.now();

  send({ type: 'control', action: String(cmd.action), value: cmd.value });
}

function startCommandWatch() {
  if (watching) return;
  watching = true;
  try { fs.unlinkSync(COMMAND_FILE); } catch { /* nothing pending */ }
  try {
    fs.watch(DATA_DIR, { persistent: true }, (_event, filename) => {
      if (filename === 'command.json') drainCommand();
    });
  } catch (e) {
    process.stderr.write(`spin-host: command watch unavailable: ${e.message}\n`);
  }
}

// --- Shutdown ---------------------------------------------------------------

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    // Keep the persisted flags internally consistent. A reader may otherwise
    // see a dead host that still claims playback is active after Chrome kills
    // the native port during service-worker shutdown.
    writeStateNow({
      ...lastState,
      connected: false,
      playing: false,
      paused: true,
      disconnectedAt: Date.now(),
    });
    process.exit(0);
  });
}

process.stderr.write(`spin-host ${VERSION} up, writing ${STATE_FILE}\n`);
