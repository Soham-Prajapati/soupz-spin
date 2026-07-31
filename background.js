// Holds the latest now-playing state, fetches lyrics + hi-res art the first
// time a track is seen (then caches it), prefetches the next track's extras
// ahead of time, and answers state/control requests from the display window.
//
// Deliberately polled rather than pushed over a persistent port: MV3 kills
// this script after ~30s idle, which silently breaks long-lived connections
// (the display window had no way to know and would just stop updating until
// manually reopened). One-shot messages correctly wake this script back up
// on demand, so polling is the robust choice here, not just a workaround.

let state = {
  title: null,
  artist: null,
  album: null,
  artUrl: null,
  hiResArt: null,
  currentTime: 0,
  duration: 0,
  paused: true,
  trackKey: null,
  lyrics: null, // raw LRC string, or plain text
  lyricsType: null, // 'synced' | 'plain' | null
};

let npTabId = null; // the YT Music tab currently feeding us state
let displayWindowId = null;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'get-state') {
    sendResponse(state);
    return;
  }

  if (msg?.type === 'control') {
    if (npTabId !== null) {
      chrome.tabs.sendMessage(npTabId, { type: 'control', action: msg.action }).catch(() => {});
    }
    return;
  }

  if (msg?.type === 'open-display') {
    openOrFocusDisplay();
    return;
  }

  if (msg?.type === 'prefetch-next') {
    prefetchExtras(msg.payload?.title, msg.payload?.artist);
    return;
  }

  if (msg?.type !== 'now-playing') return;

  if (sender?.tab?.id !== undefined) npTabId = sender.tab.id;

  const p = msg.payload;
  const trackKey = `${p.title}__${p.artist}`;

  if (trackKey !== state.trackKey) {
    state = {
      ...state,
      title: p.title,
      artist: p.artist,
      album: p.album,
      artUrl: p.artUrl,
      hiResArt: null,
      currentTime: 0,
      duration: p.duration,
      trackKey,
      lyrics: null,
      lyricsType: null,
    };
    resolveExtras(trackKey, p.title, p.artist, p.duration);
  }

  state.currentTime = p.currentTime;
  if (p.duration) state.duration = p.duration;
  state.paused = p.paused;
  if (p.artUrl) state.artUrl = p.artUrl;
});

// Pure network fetch, no side effects on live state, usable for both the
// live current track and silent prefetch of the next one.
async function fetchExtras(title, artist, duration) {
  const result = { lyrics: null, lyricsType: null, hiResArt: null };

  try {
    const q = encodeURIComponent(`${artist || ''} ${title}`.trim());
    const res = await fetch(`https://itunes.apple.com/search?term=${q}&entity=song&limit=1`);
    const data = await res.json();
    const art = data?.results?.[0]?.artworkUrl100;
    if (art) result.hiResArt = art.replace('100x100', '1200x1200');
  } catch (e) {
    // offline or blocked, skip, the upscaled YT art still works
  }

  try {
    const params = new URLSearchParams({ track_name: title, artist_name: artist || '' });
    if (duration) params.set('duration', Math.round(duration));
    let res = await fetch(`https://lrclib.net/api/get?${params}`);
    let data = res.ok ? await res.json() : null;

    if (!data || (!data.syncedLyrics && !data.plainLyrics)) {
      const sparams = new URLSearchParams({ track_name: title, artist_name: artist || '' });
      const sres = await fetch(`https://lrclib.net/api/search?${sparams}`);
      const sdata = sres.ok ? await sres.json() : [];
      data = sdata?.[0] || null;
    }

    if (data?.syncedLyrics) {
      result.lyrics = data.syncedLyrics;
      result.lyricsType = 'synced';
    } else if (data?.plainLyrics) {
      result.lyrics = data.plainLyrics;
      result.lyricsType = 'plain';
    }
  } catch (e) {
    // LRCLIB had nothing, try the plain-text fallback below
  }

  if (!result.lyrics && artist) {
    try {
      const res = await fetch(`https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`);
      const data = res.ok ? await res.json() : null;
      if (data?.lyrics) {
        result.lyrics = data.lyrics;
        result.lyricsType = 'plain';
      }
    } catch (e) {
      // truly nothing found, UI handles this gracefully
    }
  }

  return result;
}

async function resolveExtras(trackKey, title, artist, duration) {
  const cacheKey = `np_cache_${trackKey}`;
  const cached = await chrome.storage.local.get(cacheKey);

  if (cached[cacheKey]) {
    applyResolved(trackKey, cached[cacheKey]);
    return;
  }

  const result = await fetchExtras(title, artist, duration);
  await chrome.storage.local.set({ [cacheKey]: result });
  applyResolved(trackKey, result);
}

// Warms the cache for a track that isn't playing yet (the next one in the
// queue). Doesn't touch live `state`, by the time the real track change
// happens, resolveExtras() above will just hit cache.
async function prefetchExtras(title, artist) {
  if (!title) return;
  const trackKey = `${title}__${artist}`;
  const cacheKey = `np_cache_${trackKey}`;
  const existing = await chrome.storage.local.get(cacheKey);
  if (existing[cacheKey]) return;

  const result = await fetchExtras(title, artist, null);
  await chrome.storage.local.set({ [cacheKey]: result });
}

function applyResolved(trackKey, result) {
  if (state.trackKey !== trackKey) return; // user already skipped to another song
  state.lyrics = result.lyrics;
  state.lyricsType = result.lyricsType;
  state.hiResArt = result.hiResArt;
}

async function openOrFocusDisplay() {
  if (displayWindowId !== null) {
    try {
      await chrome.windows.update(displayWindowId, { focused: true, state: 'fullscreen' });
      return;
    } catch (e) {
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
  chrome.windows.update(win.id, { state: 'fullscreen' });
}

chrome.action.onClicked.addListener(openOrFocusDisplay);

chrome.windows.onRemoved.addListener((id) => {
  if (id === displayWindowId) displayWindowId = null;
});
