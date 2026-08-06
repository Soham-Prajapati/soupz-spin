// Soupz Spin — MAIN-world page script for music.youtube.com.
//
// This has no chrome.* access by design; it talks to the isolated-world content
// script over window.postMessage.
//
// Why it exists at all: an isolated content script cannot see the page's
// `navigator.mediaSession` or the `movie_player` element's API. Both live in
// the page's own JS world. This is the same indirection web-scrobbler uses, and
// for the same reason.
//
// The point of the rewrite: web-scrobbler is the most redesign-hardened YouTube
// Music connector in existence and it uses ZERO CSS selectors for title, artist
// or album — it reads navigator.mediaSession.metadata. CSS class names churn
// every redesign; mediaSession and movie_player have survived a decade. The few
// selectors left below are for *state* (ads), never identity, so if they break
// you lose an ad check, not the track.

(function () {
  if (window.__spinMainInstalled) return;
  window.__spinMainInstalled = true;

  const SENDER = 'spin-main';
  const SAMPLE_MIN_GAP_MS = 90;

  let lastSentAt = 0;
  let lastSignature = '';
  let pendingTimer = null;

  // --- Sources -------------------------------------------------------------

  function player() {
    const el = document.getElementById('movie_player');
    return el && typeof el.getCurrentTime === 'function' ? el : null;
  }

  function videoEl() {
    return document.querySelector('#movie_player video') || document.querySelector('video');
  }

  function playerResponse() {
    const p = player();
    try {
      return p && typeof p.getPlayerResponse === 'function' ? p.getPlayerResponse() : null;
    } catch {
      return null;
    }
  }

  function videoData() {
    const p = player();
    try {
      return p && typeof p.getVideoData === 'function' ? p.getVideoData() : null;
    } catch {
      return null;
    }
  }

  // YouTube Music populates mediaSession's artwork array smallest → largest, so
  // the last entry is already the biggest it will admit to. That is the album
  // cover the user is literally looking at — it cannot be "not what YouTube
  // Music shows", which is the entire failure mode of matching against iTunes.
  function bestArtwork(metadata) {
    const arr = metadata && metadata.artwork;
    if (!arr || !arr.length) return null;
    let best = null;
    let bestArea = -1;
    for (const entry of arr) {
      if (!entry || !entry.src) continue;
      const m = String(entry.sizes || '').match(/(\d+)x(\d+)/);
      const area = m ? parseInt(m[1], 10) * parseInt(m[2], 10) : 0;
      if (area >= bestArea) { bestArea = area; best = entry.src; }
    }
    return best || arr[arr.length - 1].src || null;
  }

  // Google's image server clamps to the native master (1500x1500 for YTM album
  // art) and never upscales, so asking for 2000 is a safe universal "give me
  // the maximum you have" with no size probing.
  //
  // The `-p` is REQUIRED, not cosmetic: without it a 16:9 source comes back
  // 1000x562 rather than 1000x1000, and YouTube Music mixes square album art
  // with 16:9 video thumbnails. The old upscaleArt() omitted it.
  //
  // Match on the size suffix, not the host — art is served from both
  // lh3.googleusercontent.com and yt3.googleusercontent.com.
  function maxArt(url) {
    if (!url) return null;
    if (/=w\d+-h\d+/.test(url)) return url.replace(/=w\d+-h\d+[^/]*$/, '=w2000-h2000-p-l90-rj');
    if (/=s\d+/.test(url)) return url.replace(/=s\d+[^/]*$/, '=s2000-p');
    return url;
  }

  function isAd() {
    if (document.querySelector('.ytmusic-player-bar.advertisement')) return true;
    const pr = playerResponse();
    if (pr && pr.adPlacements && pr.adPlacements.length && !pr.videoDetails) return true;
    return false;
  }

  // --- The interception ladder --------------------------------------------
  // Rank sources by authority, fall through on validation failure, and record
  // which tier actually answered so a degradation is visible instead of silent.

  function collect() {
    const tiers = {};
    const vid = videoEl();
    const p = player();
    const vd = videoData();
    const pr = playerResponse();
    const meta = (navigator.mediaSession && navigator.mediaSession.metadata) || null;

    // Identity
    let videoId = null;
    if (vd && vd.video_id) { videoId = vd.video_id; tiers.videoId = 'movie_player'; }
    else if (pr && pr.videoDetails && pr.videoDetails.videoId) { videoId = pr.videoDetails.videoId; tiers.videoId = 'playerResponse'; }
    else {
      const m = location.search.match(/[?&]v=([\w-]{6,})/);
      if (m) { videoId = m[1]; tiers.videoId = 'url'; }
    }
    const urlVideoId = location.search.match(/[?&]v=([\w-]{6,})/)?.[1] || null;

    let title = null;
    let artist = null;
    let album = null;
    let artUrl = null;

    if (meta && meta.title) {
      title = meta.title;
      artist = meta.artist || null;
      album = meta.album || null;
      artUrl = bestArtwork(meta);
      tiers.metadata = 'mediaSession';
    } else if (vd && vd.title) {
      title = vd.title;
      artist = vd.author || null;
      tiers.metadata = 'movie_player';
    } else if (pr && pr.videoDetails && pr.videoDetails.title) {
      title = pr.videoDetails.title;
      artist = pr.videoDetails.author || null;
      tiers.metadata = 'playerResponse';
    } else {
      // Last-ditch. YouTube Music keeps document.title in sync with the track.
      const dt = document.title.replace(/\s*[-–]\s*YouTube Music\s*$/i, '').trim();
      if (dt && dt.toLowerCase() !== 'youtube music') { title = dt; tiers.metadata = 'document.title'; }
    }

    if (!artUrl) {
      // i.ytimg is 16:9 and cropping it to square usually decapitates the
      // artist, so it is genuinely last resort — flagged so the display knows
      // it may want the iTunes enrichment instead.
      if (videoId) { artUrl = `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`; tiers.art = 'ytimg-fallback'; }
    } else {
      tiers.art = 'mediaSession';
    }

    // Timing. Prefer the media element: it is the thing actually producing
    // sound, and its currentTime is what every timestamp here is relative to.
    let currentTime = 0;
    let duration = 0;
    let paused = true;
    let playbackRate = 1;

    if (vid) {
      currentTime = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
      duration = Number.isFinite(vid.duration) ? vid.duration : 0;
      paused = vid.paused;
      playbackRate = Number.isFinite(vid.playbackRate) && vid.playbackRate > 0 ? vid.playbackRate : 1;
      tiers.timing = 'video';
    } else if (p) {
      try {
        currentTime = p.getCurrentTime() || 0;
        duration = p.getDuration() || 0;
        paused = p.getPlayerState() !== 1;
        tiers.timing = 'movie_player';
      } catch { /* leave the defaults */ }
    }

    // §8.2b — the second independent cause of wrong lyrics.
    //
    // On an official music video (`MUSIC_VIDEO_TYPE_OMV`) the runtime is the
    // *video's*, not the track's: Blinding Lights reports 263 s where the song
    // is 200 s. Sending 263 to LRCLIB's /api/get guarantees a 404 (verified
    // live) and drops the old code through to fuzzy search + results[0].
    //
    // We cannot fix the number — the media really is 263 s long — so we flag it
    // as untrusted and the lookup stops using duration as a matching key.
    const details = (pr && pr.videoDetails) || null;
    const musicVideoType =
      (details && details.musicVideoType) ||
      (pr && pr.microformat && pr.microformat.microformatDataRenderer && pr.microformat.microformatDataRenderer.musicVideoType) ||
      null;
    // ATV = "art track", the auto-generated `- Topic` uploads: clean title,
    // correct audio duration. Everything else is suspect. With no signal at all,
    // the presence of an album is the same discriminator web-scrobbler uses.
    const durationTrusted = musicVideoType
      ? musicVideoType === 'MUSIC_VIDEO_TYPE_ATV'
      : !!album;

    // Queue, from the player's own data rather than a scraped, virtualised DOM
    // list that has to be open to exist.
    let nextVideoId = null;
    try {
      if (p && typeof p.getPlaylist === 'function') {
        const list = p.getPlaylist();
        const idx = typeof p.getPlaylistIndex === 'function' ? p.getPlaylistIndex() : -1;
        if (Array.isArray(list) && idx >= 0 && list[idx + 1]) nextVideoId = list[idx + 1];
      }
    } catch { /* no queue available, prefetch simply doesn't happen */ }

    return {
      sender: SENDER,
      kind: 'sample',
      videoId,
      pageUrl: location.href,
      // During a YTM SPA navigation the URL and player briefly describe
      // different tracks. Mark that transition so the bridge cannot roll the
      // display back to a late event from the old player.
      staleNavigation: !!(urlVideoId && videoId && urlVideoId !== videoId),
      title,
      artist,
      album,
      artUrl: maxArt(artUrl),
      artIsFallback: tiers.art === 'ytimg-fallback',
      currentTime,
      duration,
      paused,
      playbackRate,
      musicVideoType,
      durationTrusted,
      nextVideoId,
      isAd: isAd(),
      tiers,
      // The whole point of the clock rewrite: a sample with no timestamp is a
      // systematic ~500 ms lag, not jitter, because the consumer has no way to
      // know how stale it is. Invisible per line, fatal per word.
      capturedAt: Date.now(),
    };
  }

  function send(force, eventType = '') {
    const now = Date.now();
    if (!force && now - lastSentAt < SAMPLE_MIN_GAP_MS) {
      if (!pendingTimer) {
        pendingTimer = setTimeout(() => { pendingTimer = null; send(true); }, SAMPLE_MIN_GAP_MS);
      }
      return;
    }
    lastSentAt = now;
    let payload;
    try {
      payload = collect();
    } catch {
      return;
    }
    payload.ended = eventType === 'ended';
    if (!payload.title && !payload.videoId) return;
    lastSignature = `${payload.videoId}|${payload.title}|${payload.artist}`;
    window.postMessage(payload, location.origin);
  }

  // --- Triggers ------------------------------------------------------------
  //
  // Media events rather than a fixed interval. setInterval in a hidden tab is
  // throttled to once a minute after five minutes; a tab playing audio is
  // exempt but a *paused* hidden tab is not, so the old 300 ms tick froze the
  // display if you paused and walked away. Media events are never throttled.

  const MEDIA_EVENTS = [
    'timeupdate', 'play', 'playing', 'pause', 'seeked', 'seeking',
    'ratechange', 'loadedmetadata', 'durationchange', 'emptied', 'ended',
  ];

  let boundVideo = null;
  function bindVideo() {
    const vid = videoEl();
    if (!vid || vid === boundVideo) return;
    if (boundVideo) for (const ev of MEDIA_EVENTS) boundVideo.removeEventListener(ev, onMediaEvent);
    boundVideo = vid;
    for (const ev of MEDIA_EVENTS) vid.addEventListener(ev, onMediaEvent, { passive: true });
    send(true);
  }

  function onMediaEvent(e) {
    send(e.type !== 'timeupdate', e.type);
  }

  // Metadata can change without a media event firing (YTM swaps mediaSession
  // slightly after the source change), so watch the player bar's subtree too.
  const observer = new MutationObserver(() => {
    bindVideo();
    let sig = '';
    try {
      const meta = navigator.mediaSession && navigator.mediaSession.metadata;
      const vd = videoData();
      sig = `${vd && vd.video_id}|${meta && meta.title}|${meta && meta.artist}`;
    } catch { /* ignore */ }
    if (sig !== lastSignature) send(true);
  });

  function startObserving() {
    const roots = [
      document.querySelector('ytmusic-player-bar'),
      document.querySelector('#movie_player'),
      document.querySelector('title'),
    ].filter(Boolean);
    for (const root of roots) {
      observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
    }
    return roots.length > 0;
  }

  // Low-frequency backstop only — if every event source above has gone quiet
  // this still keeps the display alive, and it is cheap enough not to matter.
  setInterval(() => { bindVideo(); send(true); }, 2000);

  const bootTimer = setInterval(() => {
    bindVideo();
    if (startObserving() && boundVideo) clearInterval(bootTimer);
  }, 250);
  bindVideo();
  startObserving();

  // --- Controls ------------------------------------------------------------
  // movie_player's methods have survived a decade of redesigns; DOM buttons
  // have not. Buttons stay only as a fallback.

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.sender !== 'spin-content' || msg.kind !== 'control') return;

    const p = player();
    const vid = videoEl();
    try {
      switch (msg.action) {
        case 'playpause':
          if (vid) { vid.paused ? vid.play() : vid.pause(); }
          else if (p) { p.getPlayerState() === 1 ? p.pauseVideo() : p.playVideo(); }
          break;
        case 'next':
          if (p && typeof p.nextVideo === 'function') p.nextVideo();
          else clickControl(['.next-button', 'button[aria-label="Next"]', 'button[aria-label="Next song"]']);
          break;
        case 'prev':
          if (p && typeof p.previousVideo === 'function') p.previousVideo();
          else clickControl(['.previous-button', 'button[aria-label="Previous"]', 'button[aria-label="Previous song"]']);
          break;
        case 'seek':
          if (typeof msg.value === 'number') {
            if (vid) vid.currentTime = msg.value;
            else if (p && typeof p.seekTo === 'function') p.seekTo(msg.value, true);
          }
          break;
        default:
          break;
      }
    } catch { /* a failed control is not worth breaking the page over */ }
    send(true);
  });

  function clickControl(selectors) {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) { el.click(); return; }
    }
  }

  // Debug hook: `__spinDebug()` in the page console dumps which tier answered
  // for each field, so a degraded source is diagnosable in one command.
  window.__spinDebug = () => {
    const s = collect();
    return { tiers: s.tiers, videoId: s.videoId, title: s.title, artist: s.artist, album: s.album, musicVideoType: s.musicVideoType, durationTrusted: s.durationTrusted, artUrl: s.artUrl };
  };

  window.postMessage({ sender: SENDER, kind: 'hello' }, location.origin);
})();
