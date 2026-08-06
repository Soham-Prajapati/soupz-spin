// Soupz Spin — the extension half of the native-messaging bridge.
//
// The point of the whole feature: macOS publishes "now playing" to the system
// (Control Centre, the media keys, Shortcuts, widgets) only for apps that
// register with MediaRemote, which in practice means Apple Music. A browser tab
// is invisible to all of it. This pushes the tab's state out to a file that any
// menu-bar app, widget or script can read.
//
// NOT a WebSocket, and not by preference. Chrome 147 brought WebSockets under
// Local Network Access; a chrome-extension:// origin counts as *public*, so
// ws://127.0.0.1 is a public→local request that needs a user-granted permission;
// and an MV3 service worker has no window in which the prompt could be shown,
// so it is auto-denied. On Chrome 150 that path is simply closed.
//
// Lifetime: Chrome spawns the host on connectNative() and kills it when this
// worker goes idle. That is fine — the host's job is to leave a file behind.
// It also means we must not try to reconnect on every sample when the host is
// not installed, hence the backoff.

const HOST_NAME = 'com.soupz.spin';

// Long, because the usual cause is "not installed" and retrying cannot fix it.
const BACKOFF_FATAL_MS = 10 * 60 * 1000;
const BACKOFF_TRANSIENT_MS = 30 * 1000;

// Position is extrapolated by the reader from capturedAt, so this only has to
// be often enough to keep that stamp fresh, not often enough to animate.
const HEARTBEAT_MS = 5000;

let port = null;
let nextAttemptAt = 0;
let lastError = null;
let controlHandler = null;
let lastSignature = '';
let lastSentAt = 0;
let requestSerial = 0;
const pendingRequests = new Map();

export function setControlHandler(fn) {
  controlHandler = fn;
}

export function bridgeStatus() {
  return { connected: !!port, lastError, retryIn: Math.max(0, nextAttemptAt - Date.now()) };
}

function connect() {
  if (port) return port;
  if (Date.now() < nextAttemptAt) return null;

  let p;
  try {
    p = chrome.runtime.connectNative(HOST_NAME);
  } catch (e) {
    lastError = String(e?.message || e);
    nextAttemptAt = Date.now() + BACKOFF_FATAL_MS;
    return null;
  }

  p.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'musicbrainz-genres-result' && msg.requestId) {
      const pending = pendingRequests.get(msg.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingRequests.delete(msg.requestId);
        pending.resolve({ genres: Array.isArray(msg.genres) ? msg.genres : [], error: msg.error || null });
      }
      return;
    }
    if (msg.type === 'control' && controlHandler) {
      try {
        controlHandler(msg.action, msg.value);
      } catch {
        /* a bad command must not take the port down */
      }
    }
  });

  p.onDisconnect.addListener(() => {
    // Reading lastError here is what stops Chrome logging "Unchecked
    // runtime.lastError" on every single disconnect.
    const err = chrome.runtime.lastError?.message || 'disconnected';
    lastError = err;
    port = null;
    lastSignature = '';
    for (const pending of pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ genres: [], error: err });
    }
    pendingRequests.clear();
    // "not found" means no manifest, "forbidden"/"not allowed" means the ID is
    // not in allowed_origins — the two install failures, neither of which a
    // fast retry can help with.
    const fatal = /not found|forbidden|not allowed|Access to the specified native/i.test(err);
    nextAttemptAt = Date.now() + (fatal ? BACKOFF_FATAL_MS : BACKOFF_TRANSIENT_MS);
    console.info('spin: native bridge disconnected —', err);
  });

  port = p;
  lastError = null;
  try {
    p.postMessage({ type: 'hello', version: chrome.runtime.getManifest().version });
  } catch {
    /* onDisconnect will fire and set the backoff */
  }
  console.info('spin: native bridge connected');
  return port;
}

// MusicBrainz requires an identifying User-Agent, which browser fetch() cannot
// set because User-Agent is a forbidden request header. Route this explicit,
// user-triggered Wrapped lookup through the native host so the request is both
// compliant and keyless. Listening history itself never leaves the machine;
// only one artist name at a time is sent to MusicBrainz.
export function requestMusicBrainzGenres(artist) {
  const p = connect();
  if (!p) return Promise.resolve({ genres: [], error: lastError || 'native bridge unavailable' });
  const requestId = `mb-${Date.now()}-${++requestSerial}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      resolve({ genres: [], error: 'MusicBrainz request timed out' });
    }, 30000);
    pendingRequests.set(requestId, { resolve, timer });
    try {
      p.postMessage({ type: 'musicbrainz-genres', requestId, artist: String(artist || '').slice(0, 256) });
    } catch (e) {
      clearTimeout(timer);
      pendingRequests.delete(requestId);
      resolve({ genres: [], error: String(e?.message || e) });
    }
  });
}

// Everything the reader cares about *except* position, which changes every
// frame and is reconstructed from capturedAt instead.
function signatureOf(state) {
  return [
    state.videoId,
    state.title,
    state.artist,
    state.album,
    state.paused ? 'p' : 'r',
    Math.round(state.duration || 0),
    state.artUrl,
    state.enrichedArt,
    state.lyricsSource,
    state.lyricsPrecision,
    state.lyricsConfidence,
    (state.lyricContext || []).map((line) => `${line.current ? 1 : 0}:${line.text}`).join('~'),
  ].join('|');
}

export function pushState(state, { force = false } = {}) {
  const p = connect();
  if (!p) return;

  const sig = signatureOf(state);
  const now = Date.now();
  if (!force && sig === lastSignature && now - lastSentAt < HEARTBEAT_MS) return;
  lastSignature = sig;
  lastSentAt = now;

  try {
    p.postMessage({
      type: 'now-playing',
      payload: {
        videoId: state.videoId,
        title: state.title,
        artist: state.artist,
        album: state.album,
        paused: state.paused,
        currentTime: state.currentTime,
        duration: state.duration,
        playbackRate: state.playbackRate,
        capturedAt: state.capturedAt,
        // Same precedence the display uses: YouTube Music's own art wins, the
        // scored iTunes result is only a stand-in for a 16:9 video still.
        artUrl:
          state.artUrl && !state.artIsFallback
            ? state.artUrl
            : state.enrichedArt || state.artUrl || null,
        lyricsSource: state.lyricsSource,
        lyricsPrecision: state.lyricsPrecision,
        lyricsConfidence: state.lyricsConfidence,
        lyricContext: state.lyricContext,
      },
    });
  } catch (e) {
    lastError = String(e?.message || e);
    try { p.disconnect(); } catch { /* already closed */ }
    port = null;
    lastSignature = '';
    lastSentAt = 0;
    nextAttemptAt = Date.now() + BACKOFF_TRANSIENT_MS;
  }
}

// Called when the YouTube Music tab goes away, so the menu bar stops claiming
// something is playing.
export function pushIdle(state) {
  const p = connect();
  if (!p) return;
  lastSignature = '';
  lastSentAt = Date.now();
  try {
    p.postMessage({
      type: 'idle',
      payload: {
        videoId: state?.videoId || null,
        title: state?.title || null,
        artist: state?.artist || null,
        album: state?.album || null,
        currentTime: state?.currentTime || 0,
        duration: state?.duration || 0,
        capturedAt: state?.capturedAt || Date.now(),
      },
    });
  } catch (e) {
    lastError = String(e?.message || e);
    try { p.disconnect(); } catch { /* already closed */ }
    port = null;
    nextAttemptAt = Date.now() + BACKOFF_TRANSIENT_MS;
  }
}
