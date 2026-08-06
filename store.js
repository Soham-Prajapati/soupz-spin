// Soupz Spin — persistence.
//
// Why IndexedDB and not chrome.storage.local: the 10 MB quota was never really
// the problem (a compact play record is ~100 bytes, so ~100k plays fits). The
// problem is the *write pattern*. chrome.storage stores JSON values, so
// appending one play means read → deserialize → push → serialize → rewrite the
// whole array — O(n) on every single track change, which stutters visibly
// within months. IndexedDB appends are O(1) and work fine in an MV3 worker.
//
// The old code also had a live quota bomb: `await chrome.storage.local.set()`
// rejects once the quota is hit, and it was un-awaited-un-caught inside
// resolveExtras() *before* applyResolved(), so the first quota failure would
// have silently stopped lyrics appearing for every new track, permanently.
// Every write in here is wrapped, and a failed cache write can never abort the
// path that actually displays the result.

import { normalizePlayMetadata, playIdentity } from './metadata.js';

const DB_NAME = 'spin';
const DB_VERSION = 2;
const STORE_LYRICS = 'lyrics';
const STORE_PLAYS = 'plays';

// Positive results are stable; negative ones must expire, otherwise a single
// offline blip blacklists a song forever (which is exactly what used to happen).
export const TTL_HIT_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
export const TTL_MISS_MS = 6 * 60 * 60 * 1000; //  6 hours
const MAX_LYRIC_ENTRIES = 3000;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_LYRICS)) {
        const s = db.createObjectStore(STORE_LYRICS, { keyPath: 'videoId' });
        s.createIndex('touchedAt', 'touchedAt');
      }
      if (!db.objectStoreNames.contains(STORE_PLAYS)) {
        const s = db.createObjectStore(STORE_PLAYS, { keyPath: 'id', autoIncrement: true });
        s.createIndex('startedAt', 'startedAt');
        s.createIndex('videoId', 'videoId');
      }

      if (event.oldVersion > 0 && event.oldVersion < 2 && db.objectStoreNames.contains(STORE_PLAYS)) {
        const store = req.transaction.objectStore(STORE_PLAYS);
        const seen = new Map();
        const stats = { version: 2, normalized: 0, merged: 0, migratedAt: Date.now() };
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) return;
          const normalized = normalizePlayMetadata(cursor.value);
          const identity = playIdentity(normalized);
          const startedAt = Number(normalized.startedAt) || 0;
          const fingerprint = `${identity}\u0000${Math.round(startedAt / 1000)}`;
          const previous = seen.get(fingerprint);

          if (previous) {
            const merged = {
              ...previous.value,
              msPlayed: Math.max(Number(previous.value.msPlayed) || 0, Number(normalized.msPlayed) || 0),
              trackDuration: Math.max(Number(previous.value.trackDuration) || 0, Number(normalized.trackDuration) || 0),
              completed: !!(previous.value.completed || normalized.completed),
            };
            store.put(merged);
            previous.value = merged;
            cursor.delete();
            stats.merged++;
          } else {
            const changed = normalized.title !== cursor.value.title
              || normalized.artist !== cursor.value.artist
              || normalized.album !== cursor.value.album;
            if (changed) { cursor.update(normalized); stats.normalized++; }
            seen.set(fingerprint, { key: cursor.primaryKey, value: normalized });
          }
          cursor.continue();
        };
        req.transaction.addEventListener('complete', () => {
          chrome?.storage?.local?.set({ spin_history_migration_v2: stats }).catch?.(() => {});
          console.info(`spin: history migration v2 normalized ${stats.normalized}, merged ${stats.merged}`);
        });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch((e) => {
    dbPromise = null;
    throw e;
  });
  return dbPromise;
}

function tx(store, mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = fn(t.objectStore(store));
        t.oncomplete = () => resolve(req ? req.result : undefined);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      })
  );
}

// --- Lyrics cache -----------------------------------------------------------

export async function getCachedLyrics(videoId, schemaVersion) {
  if (!videoId) return null;
  let row;
  try {
    row = await tx(STORE_LYRICS, 'readonly', (s) => s.get(videoId));
  } catch {
    return null;
  }
  if (!row) return null;
  if (row.schemaVersion !== schemaVersion) return null;

  const ttl = row.model && row.model.lines && row.model.lines.length ? TTL_HIT_MS : TTL_MISS_MS;
  if (Date.now() - row.fetchedAt > ttl) return null;

  // Bump touchedAt for LRU without blocking the read.
  tx(STORE_LYRICS, 'readwrite', (s) => s.put({ ...row, touchedAt: Date.now() })).catch(() => {});
  return row;
}

export async function putCachedLyrics(videoId, row) {
  if (!videoId) return;
  try {
    await tx(STORE_LYRICS, 'readwrite', (s) =>
      s.put({ videoId, touchedAt: Date.now(), fetchedAt: Date.now(), ...row })
    );
  } catch {
    // A cache write failing must never break the current track's display.
    return;
  }
  evictIfNeeded().catch(() => {});
}

async function evictIfNeeded() {
  const count = await tx(STORE_LYRICS, 'readonly', (s) => s.count());
  if (count <= MAX_LYRIC_ENTRIES) return;
  const overflow = count - MAX_LYRIC_ENTRIES;
  const db = await openDb();
  await new Promise((resolve) => {
    const t = db.transaction(STORE_LYRICS, 'readwrite');
    const cursorReq = t.objectStore(STORE_LYRICS).index('touchedAt').openCursor();
    let removed = 0;
    cursorReq.onsuccess = () => {
      const cur = cursorReq.result;
      if (!cur || removed >= overflow) return;
      cur.delete();
      removed++;
      cur.continue();
    };
    t.oncomplete = resolve;
    t.onerror = resolve;
    t.onabort = resolve;
  });
}

export async function clearLyricsCache() {
  try {
    await tx(STORE_LYRICS, 'readwrite', (s) => s.clear());
  } catch {
    /* nothing to do */
  }
}

// --- Play history -----------------------------------------------------------
//
// Append-only log, plus incrementally-updated rollup counters in
// chrome.storage.local so the common "what have I been listening to" question
// never has to scan the log.

export async function recordPlay(play) {
  try {
    play = normalizePlayMetadata(play);
    await tx(STORE_PLAYS, 'readwrite', (s) => s.add(play));
  } catch {
    return;
  }
  bumpRollups(play).catch(() => {});
}

async function bumpRollups(play) {
  const key = 'spin_rollups';
  const cur = (await chrome.storage.local.get(key))[key] || {
    artistCounts: {},
    artistMs: {},
    hourHistogram: new Array(24).fill(0),
    firstSeen: {},
    totalMs: 0,
    totalPlays: 0,
  };
  const artist = play.artist || 'Unknown';
  cur.artistCounts[artist] = (cur.artistCounts[artist] || 0) + 1;
  cur.artistMs[artist] = (cur.artistMs[artist] || 0) + (play.msPlayed || 0);
  const hour = new Date(play.startedAt).getHours();
  cur.hourHistogram[hour] = (cur.hourHistogram[hour] || 0) + 1;
  if (play.videoId && !cur.firstSeen[play.videoId]) cur.firstSeen[play.videoId] = play.startedAt;
  cur.totalMs += play.msPlayed || 0;
  cur.totalPlays += 1;
  try {
    await chrome.storage.local.set({ [key]: cur });
  } catch {
    /* rollups are a nicety, never a blocker */
  }
}

export async function readPlays(sinceMs) {
  const db = await openDb();
  return new Promise((resolve) => {
    const out = [];
    const t = db.transaction(STORE_PLAYS, 'readonly');
    const range = sinceMs ? IDBKeyRange.lowerBound(sinceMs) : undefined;
    const req = t.objectStore(STORE_PLAYS).index('startedAt').openCursor(range);
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return;
      out.push(normalizePlayMetadata(cur.value));
      cur.continue();
    };
    t.oncomplete = () => resolve(out);
    t.onerror = () => resolve(out);
  });
}

export async function getHistoryMigration() {
  try {
    const got = await chrome.storage.local.get('spin_history_migration_v2');
    return got.spin_history_migration_v2 || null;
  } catch {
    return null;
  }
}

// --- Settings ---------------------------------------------------------------

export const DEFAULT_SETTINGS = {
  latencyOffsetMs: 0, // + = lyrics wait for the audio (Bluetooth output delay)
  viewMode: 'lyrics',
  itunesEnrichment: true,
  wordLevel: true,
  showTransliteration: true,
  trackOffsets: {},
};

export async function getSettings() {
  try {
    const got = await chrome.storage.local.get('spin_settings');
    return { ...DEFAULT_SETTINGS, ...(got.spin_settings || {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function setSettings(patch) {
  const next = { ...(await getSettings()), ...patch };
  try {
    await chrome.storage.local.set({ spin_settings: next });
  } catch {
    /* ignore */
  }
  return next;
}

export async function setTrackOffset(videoId, offsetMs) {
  if (!videoId) return getSettings();
  const current = await getSettings();
  const entries = Object.entries(current.trackOffsets || {}).filter(([key]) => key !== videoId);
  entries.push([videoId, Math.max(-5000, Math.min(5000, Math.round(Number(offsetMs) || 0)))]);
  const trackOffsets = Object.fromEntries(entries.slice(-500));
  return setSettings({ trackOffsets });
}
