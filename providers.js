// Soupz Spin — every network lookup, and the ladder that orders them.
//
// All of this runs in the service worker on purpose. itunes.apple.com sends no
// Access-Control-Allow-* headers at all, so a content script or the display
// page physically cannot read it; the worker's host_permissions bypass CORS.
//
// Ladder, highest confidence first:
//
//   1. Unison  — keyed on the YouTube videoId, so there is *zero* matching
//      risk. Apple-format TTML with per-word begin/end. Free, no auth.
//      Data is ODbL-1.0, so the attribution string is carried through to the UI.
//   2. AMLL TTML DB — CC0 syllable timing, matched conservatively against its
//      public metadata index and rejected when a trusted duration disagrees.
//   3. LRCLIB `lyricsfile` — LRCLIB's new YAML format. Verified live on
//      2026-07-31: every /api/get and /api/search response now carries a
//      `lyricsfile` field, spec'd at github.com/tranxuanthang/lyricsfile.
//      It gives explicit per-line `end_ms` (so line ends stop being guessed
//      from the next line's start) and has a `words` field in the spec for
//      word-level sync. The corpus is line-level today — a 300-record sample
//      across 15 queries found zero `words:` entries — but the parser reads
//      them already, so the day the corpus fills, this tier becomes word-level
//      with no code change.
//   4. LRCLIB `syncedLyrics` — the classic LRC string, same records.
//   5. lyrics.ovh — plain text, no timing. "At least show the words".

import {
  parseTTML,
  parseLRC,
  parseLyricsFile,
  parsePlain,
  emptyModel,
  modelRank,
} from './lyrics-model.js';
import { normalizeArtist, normalizeTitle } from './metadata.js';

const UNISON_ATTRIBUTION = 'Lyrics from Unison (https://unison.boidu.dev)';
const AMLL_ATTRIBUTION = 'Lyrics from AMLL TTML DB (CC0-1.0)';
const AMLL_ROOT = 'https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main';
const AMLL_INDEX_URL = `${AMLL_ROOT}/metadata/raw-lyrics-index.jsonl`;

async function getJson(url, timeoutMs = 9000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    return { ok: true, status: res.status, data: await res.json() };
  } catch {
    // Distinguished from a 404 on purpose: a network failure must not be
    // cached as "this song has no lyrics".
    return { ok: false, status: 0, data: null, networkError: true };
  } finally {
    clearTimeout(timer);
  }
}

async function getText(url, timeoutMs = 12000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    return { ok: true, status: res.status, data: await res.text() };
  } catch {
    return { ok: false, status: 0, data: null, networkError: true };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Metadata cleaning
// ---------------------------------------------------------------------------

// Applied unconditionally: these are YouTube Music facts, not guesses.
export function cleanArtist(artist) {
  return normalizeArtist(artist);
}

// The first credited artist, for lookups only. The full string stays on screen.
export function primaryArtist(artist) {
  if (!artist) return null;
  const first = artist.split(/\s*[,&;]\s*|\s+feat\.?\s+|\s+ft\.?\s+|\s+with\s+|\s+x\s+/i)[0];
  return (first || artist).trim() || null;
}

// Aggressive title rules, borrowed from web-scrobbler's YouTube rule set.
// Deliberately *conditional*: web-scrobbler only applies these when
// mediaSession has no album, because stripping "(Live)" from a track that
// genuinely lives on a live album makes the match worse, not better.
const TITLE_NOISE = [
  /\s*[[(]\s*(?:official\s*)?(?:music\s*)?video\s*[\])]/gi,
  /\s*[[(]\s*official\s*(?:audio|lyric|lyrics|visuali[sz]er|hd|4k)?\s*[\])]/gi,
  /\s*[[(]\s*(?:lyrics?|lyric\s*video|audio|visuali[sz]er|mv|m\/v|hd|hq|4k|8k)\s*[\])]/gi,
  /\s*[[(]\s*(?:full\s*)?(?:album|song|version)\s*(?:audio|video)?\s*[\])]/gi,
  /\s*[[(]\s*(?:free|no)\s*copyright\s*[^\])]*[\])]/gi,
  /\s*[[(]\s*(?:clip\s*)?officiel\s*[\])]/gi,
  /\s*-\s*(?:official\s*)?(?:music\s*)?video\s*$/gi,
  /\s*-\s*topic\s*$/gi,
  /\s*[[(]\s*(?:remaster(?:ed)?)\s*(?:\d{4})?\s*[\])]/gi,
  /\s*[[(]\s*\d{4}\s*remaster(?:ed)?\s*[\])]/gi,
  /\s*\|\s*official\b[^|]*$/gi,
  /\s*[[(]\s*explicit\s*[\])]/gi,
  /\s*\bhd\b\s*$/gi,
];

export function cleanTitle(title, { hasAlbum } = {}) {
  if (!title) return null;
  let out = title;
  if (!hasAlbum) {
    for (const re of TITLE_NOISE) out = out.replace(re, '');
  } else {
    // Even with an album we can safely drop the video-only markers, because no
    // release is genuinely titled "(Official Video)".
    out = out
      .replace(/\s*[[(]\s*(?:official\s*)?(?:music\s*)?video\s*[\])]/gi, '')
      .replace(/\s*[[(]\s*official\s*(?:audio|visuali[sz]er)\s*[\])]/gi, '');
  }
  return normalizeTitle(out.replace(/\s*[-–—]\s*$/, '')) || normalizeTitle(title);
}

const norm = (s) =>
  (s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

// ---------------------------------------------------------------------------
// Tier 1 — Unison, by videoId
// ---------------------------------------------------------------------------

export async function fetchUnison(videoId, { title, artist } = {}) {
  if (!videoId) return null;

  let res = await getJson(`https://unison.boidu.dev/lyrics?v=${encodeURIComponent(videoId)}`);
  if (res.networkError) return { networkError: true };

  // Fuzzy fallback, gated on Unison's own confidence so a bad match can never
  // outrank a clean LRCLIB hit.
  if (!res.ok && title) {
    const q = encodeURIComponent(`${artist || ''} ${title}`.trim());
    const alt = await getJson(`https://unison.boidu.dev/lyrics?q=${q}`);
    if (alt.networkError) return { networkError: true };
    const conf = alt.data?.data?.confidence ?? alt.data?.confidence;
    if (alt.ok && conf && String(conf).toLowerCase() !== 'low') res = alt;
    else return null;
  }

  const data = res.data?.data || res.data;
  const raw = data?.lyrics;
  if (!res.ok || !raw || typeof raw !== 'string') return null;

  const meta = { source: 'unison', attribution: UNISON_ATTRIBUTION };
  const model = raw.trim().startsWith('<')
    ? parseTTML(raw, meta)
    : /\[\d{1,3}:\d{2}/.test(raw)
      ? parseLRC(raw, meta)
      : parsePlain(raw, meta);

  if (!model || !model.lines.length) return null;
  model.attribution = UNISON_ATTRIBUTION;
  return model;
}

// ---------------------------------------------------------------------------
// Tier 2 — AMLL TTML DB
// ---------------------------------------------------------------------------

let amllIndexPromise = null;

function metadataMap(metadata) {
  const out = {};
  if (!Array.isArray(metadata)) return out;
  for (const pair of metadata) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string') continue;
    out[pair[0]] = Array.isArray(pair[1]) ? pair[1].map(String) : [];
  }
  return out;
}

async function loadAmllIndex() {
  if (amllIndexPromise) return amllIndexPromise;
  amllIndexPromise = getText(AMLL_INDEX_URL, 20000).then((res) => {
    if (!res.ok || !res.data) return { rows: [], networkError: !!res.networkError };
    const rows = [];
    for (const line of res.data.split('\n')) {
      if (!line.trim()) continue;
      try {
        const raw = JSON.parse(line);
        if (!/^[A-Za-z0-9._-]+\.ttml$/.test(raw.rawLyricFile || '')) continue;
        rows.push({ file: raw.rawLyricFile, metadata: metadataMap(raw.metadata) });
      } catch {
        // A malformed community row must not take down the provider.
      }
    }
    return { rows, networkError: false };
  });
  const result = await amllIndexPromise;
  if (result.networkError || !result.rows.length) amllIndexPromise = null;
  return result;
}

function includesIdentity(a, b) {
  return !!a && !!b && (a === b || a.includes(b) || b.includes(a));
}

function scoreAmllRow(row, track) {
  const titles = (row.metadata.musicName || []).map(norm).filter(Boolean);
  const artists = (row.metadata.artists || []).map(norm).filter(Boolean);
  const albums = (row.metadata.album || []).map(norm).filter(Boolean);
  const title = norm(track.title);
  const artist = norm(track.artist);
  const album = norm(track.album);

  // AMLL has almost no YouTube IDs, so exact normalised identity is the
  // safety boundary. A fuzzy title match is not allowed to outrank LRCLIB.
  if (!title || !titles.includes(title)) return -Infinity;
  if (artist && !artists.some((value) => includesIdentity(value, artist))) return -Infinity;

  let score = 100;
  if (artist && artists.includes(artist)) score += 50;
  else if (artist) score += 22;
  if (album && albums.includes(album)) score += 30;
  else if (album && albums.some((value) => includesIdentity(value, album))) score += 12;
  return score;
}

function ttmlDurationSeconds(xml) {
  const match = String(xml).match(/<(?:\w+:)?body\b[^>]*\bdur=["'](?:(\d+):)?(\d{1,2}):(\d{2}(?:\.\d+)?)["']/i);
  if (!match) return null;
  return (Number(match[1]) || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

export async function fetchAmll(track) {
  if (!track?.title || !track?.artist) return null;
  const index = await loadAmllIndex();
  if (index.networkError) return { networkError: true };

  const candidates = index.rows
    .map((row) => ({ row, score: scoreAmllRow(row, track) }))
    .filter(({ score }) => Number.isFinite(score))
    .sort((a, b) => b.score - a.score || b.row.file.localeCompare(a.row.file))
    .slice(0, 5);

  let sawNetworkError = false;
  for (const { row } of candidates) {
    const res = await getText(`${AMLL_ROOT}/raw-lyrics/${encodeURIComponent(row.file)}`);
    if (res.networkError) { sawNetworkError = true; continue; }
    if (!res.ok || !res.data) continue;

    if (track.durationTrusted && track.duration) {
      const declared = ttmlDurationSeconds(res.data);
      if (declared !== null && Math.abs(declared - track.duration) > 8) continue;
    }

    const model = parseTTML(res.data, { source: 'amll', attribution: AMLL_ATTRIBUTION });
    if (model?.lines?.length) {
      model.attribution = AMLL_ATTRIBUTION;
      return model;
    }
  }
  return sawNetworkError ? { networkError: true } : null;
}

// ---------------------------------------------------------------------------
// Tiers 3-4 — LRCLIB
// ---------------------------------------------------------------------------

const BAD_RELEASE = /karaoke|instrumental|tribute|made famous by|cover version|sped ?up|slowed|nightcore|8d audio|kidz bop|in the style of/i;

export function lrclibToModel(record, durationSec) {
  if (!record) return null;

  // Prefer LRCLIB's genuinely synced LRC grid. Lyricsfile remains the richer
  // structured fallback when LRC is absent (or fails to parse).
  if (record.syncedLyrics) {
    const m = parseLRC(record.syncedLyrics, { source: 'lrclib-lrc', durationSec });
    if (m && m.lines.length) return m;
  }
  if (typeof record.lyricsfile === 'string' && record.lyricsfile.trim()) {
    const m = parseLyricsFile(record.lyricsfile, { source: 'lrclib-lyricsfile' });
    if (m && m.lines.length) return m;
  }
  if (record.plainLyrics) {
    const m = parsePlain(record.plainLyrics, { source: 'lrclib-plain' });
    if (m && m.lines.length) return m;
  }
  return null;
}

function scoreLrclibRecord(record, want) {
  let score = 0;
  const rArtist = norm(record.artistName);
  const rTrack = norm(record.trackName);
  const rAlbum = norm(record.albumName);

  if (rTrack === want.title) score += 40;
  else if (rTrack.includes(want.title) || want.title.includes(rTrack)) score += 18;

  if (rArtist === want.artist) score += 35;
  else if (want.artist && (rArtist.includes(want.artist) || want.artist.includes(rArtist))) score += 15;

  if (want.album && rAlbum === want.album) score += 25;

  // Duration only counts when we actually trust ours — on an official music
  // video it is the video runtime, not the track, and would score the wrong way.
  if (want.durationTrusted && want.duration && record.duration) {
    const delta = Math.abs(record.duration - want.duration);
    if (delta <= 2) score += 40;
    else if (delta <= 6) score += 15;
    else if (delta > 15) score -= 40;
  }

  if (BAD_RELEASE.test(record.albumName || '') || BAD_RELEASE.test(record.trackName || '')) score -= 100;
  if (record.syncedLyrics || record.lyricsfile) score += 12;
  if (record.instrumental) score -= 20;
  return score;
}

export async function fetchLrclib({ title, artist, album, duration, durationTrusted }) {
  if (!title) return null;
  let sawNetworkError = false;

  const attempts = [];
  const base = { track_name: title, artist_name: artist || '' };

  // The single biggest disambiguator, but only when the duration is believable.
  if (durationTrusted && duration) {
    if (album) attempts.push({ ...base, album_name: album, duration: String(Math.round(duration)) });
    attempts.push({ ...base, duration: String(Math.round(duration)) });
  }
  // `album_name` was parsed by the old content script and then never sent —
  // free accuracy that was being left on the table.
  if (album) attempts.push({ ...base, album_name: album });
  attempts.push({ ...base });

  for (const params of attempts) {
    const res = await getJson(`https://lrclib.net/api/get?${new URLSearchParams(params)}`);
    if (res.networkError) { sawNetworkError = true; continue; }
    if (res.ok && res.data) {
      const model = lrclibToModel(res.data, duration);
      if (model) return model;
    }
  }

  // Fuzzy search, scored — never blind `results[0]`, which is what used to
  // decide this.
  const search = await getJson(
    `https://lrclib.net/api/search?${new URLSearchParams({ track_name: title, artist_name: artist || '' })}`
  );
  if (search.networkError) sawNetworkError = true;

  if (search.ok && Array.isArray(search.data) && search.data.length) {
    const want = {
      title: norm(title),
      artist: norm(artist),
      album: norm(album),
      duration,
      durationTrusted,
    };
    let best = null;
    let bestScore = -Infinity;
    for (const rec of search.data.slice(0, 25)) {
      const s = scoreLrclibRecord(rec, want);
      if (s > bestScore) { bestScore = s; best = rec; }
    }
    if (best && bestScore >= 45) {
      const model = lrclibToModel(best, duration);
      if (model) return model;
    }
  }

  return sawNetworkError ? { networkError: true } : null;
}

// ---------------------------------------------------------------------------
// Tier 4 — lyrics.ovh, plain text
// ---------------------------------------------------------------------------

export async function fetchLyricsOvh(artist, title) {
  if (!artist || !title) return null;
  const res = await getJson(
    `https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`
  );
  if (res.networkError) return { networkError: true };
  if (!res.ok || !res.data?.lyrics) return null;
  const model = parsePlain(res.data.lyrics, { source: 'lyrics.ovh' });
  return model.lines.length ? model : null;
}

// ---------------------------------------------------------------------------
// The ladder
// ---------------------------------------------------------------------------

export async function fetchLyrics(track) {
  let networkError = false;
  let best = null;

  const unison = await fetchUnison(track.videoId, track);
  if (unison?.networkError) networkError = true;
  else if (unison) best = unison;

  // Unison is word-level or nothing worth stopping for; anything less and we
  // still want AMLL's CC0 syllable timing, then LRCLIB's broader line grid.
  if (!best || modelRank(best) < 3) {
    const amll = await fetchAmll(track);
    if (amll?.networkError) networkError = true;
    else if (amll && modelRank(amll) > modelRank(best)) best = amll;
  }

  if (!best || modelRank(best) < 3) {
    const lrclib = await fetchLrclib(track);
    if (lrclib?.networkError) networkError = true;
    else if (lrclib && modelRank(lrclib) > modelRank(best)) best = lrclib;
  }

  if (!best) {
    const ovh = await fetchLyricsOvh(track.artist, track.title);
    if (ovh?.networkError) networkError = true;
    else if (ovh) best = ovh;
  }

  return { model: best, networkError };
}

// ---------------------------------------------------------------------------
// iTunes — demoted to scored, gated art enrichment
// ---------------------------------------------------------------------------
//
// This used to be the *primary* art source, doing
// `search?term=<artist> <title>&entity=song&limit=1` and taking results[0]
// blind. Verified failures on 2026-07-31:
//
//   • "Playboi Carti Sky" returns The Weeknd's *Timeless*, and widening to
//     limit=25 still does not contain the correct track anywhere in the list.
//     No amount of local re-scoring can fix a result set the track is not in.
//   • "blinding lights the weeknd" returns the *Single* release first; YouTube
//     Music shows the *After Hours* cover. results[0] is a correct match to the
//     wrong release, and the two covers are different images.
//
// So iTunes is now a fallback that has to earn its place: 25 results, scored,
// rejected below a threshold, and only ever consulted when YouTube Music's own
// artwork is missing or non-square.

export async function fetchItunesArt({ title, artist, album, duration, durationTrusted }) {
  if (!title) return null;
  const term = encodeURIComponent(`${artist || ''} ${title}`.trim());
  const res = await getJson(
    `https://itunes.apple.com/search?term=${term}&entity=song&limit=25`
  );
  if (!res.ok || !Array.isArray(res.data?.results) || !res.data.results.length) return null;

  const want = { title: norm(title), artist: norm(artist), album: norm(album) };
  let best = null;
  let bestScore = -Infinity;

  for (const r of res.data.results) {
    let score = 0;
    if (norm(r.artistName) === want.artist) score += 50;
    else if (want.artist && norm(r.artistName).includes(want.artist)) score += 20;

    if (want.album && norm(r.collectionName) === want.album) score += 40;
    if (norm(r.trackName) === want.title) score += 30;
    else if (norm(r.trackName).includes(want.title)) score += 10;

    if (durationTrusted && duration && r.trackTimeMillis) {
      const delta = Math.abs(r.trackTimeMillis / 1000 - duration);
      if (delta <= 2) score += 40;
      else if (delta > 15) score -= 40;
    }

    const haystack = `${r.trackName || ''} ${r.collectionName || ''} ${r.artistName || ''}`;
    if (BAD_RELEASE.test(haystack)) score -= 100;

    if (score > bestScore) { bestScore = score; best = r; }
  }

  if (!best || bestScore < 60 || !best.artworkUrl100) return null;
  return {
    url: best.artworkUrl100.replace(/\/\d+x\d+bb?\.(jpg|png)$/i, '/1200x1200bb.$1'),
    score: bestScore,
    album: best.collectionName || null,
  };
}

export { emptyModel };
