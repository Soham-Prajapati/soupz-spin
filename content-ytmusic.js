// Runs on music.youtube.com. Reads the actual <video> element for accurate
// timing, the on-screen time display for a trustworthy duration, and the
// player bar's text/art for metadata.
//
// Also hijacks YT Music's own "fullscreen" button to open our display
// instead, listens for playback commands relayed from the display window,
// and scrapes the queue for the next track so we can prefetch its lyrics
// before it actually starts playing.
//
// If YT changes their DOM, open devtools on music.youtube.com, inspect the
// element in question, and update the relevant selector list below.

(function () {
  const SELECTORS = {
    title: ['.title.ytmusic-player-bar', 'ytmusic-player-bar .title'],
    byline: ['.byline.ytmusic-player-bar', 'ytmusic-player-bar .byline'],
    art: ['ytmusic-player-bar img', '.image.ytmusic-player-bar img'],
    timeInfo: ['.time-info.ytmusic-player-bar', '.time-info'],
    video: ['#movie_player video', 'ytmusic-player video', 'video'],
  };

  const CONTROL_SELECTORS = {
    next: ['.next-button', 'button[aria-label="Next"]', 'button[aria-label="Next song"]'],
    prev: ['.previous-button', 'button[aria-label="Previous"]', 'button[aria-label="Previous song"]'],
  };

  // Confirmed via devtools inspection, the "Close miniplayer" button inside
  // ytmusic-player is the element that sits in the player chrome where a
  // fullscreen affordance would normally live. We intercept it and open our
  // display instead of whatever YT would have done.
  const FULLSCREEN_BTN_SELECTORS = [
    'ytmusic-player yt-icon-button.player-close-button',
    'ytmusic-player button[aria-label="Close miniplayer"]',
    'yt-icon-button.player-close-button',
  ];

  // Best guess at the "Up Next" queue row structure, used only for prefetch,
  // if it never finds anything, prefetching just silently doesn't happen,
  // nothing else breaks.
  const QUEUE_SELECTORS = {
    item: ['ytmusic-player-queue-item'],
    title: ['.song-title', '.title'],
    byline: ['.byline'],
  };

  function pickEl(selectors) {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  function pickText(selectors) {
    const el = pickEl(selectors);
    return el && el.textContent.trim() ? el.textContent.trim() : null;
  }

  function pickAttr(selectors, attr) {
    const el = pickEl(selectors);
    const val = el && el.getAttribute(attr);
    return val || null;
  }

  // YT Music thumbnails carry a "=wN-hN..." size param. Ask for something
  // huge instead of the tiny default, same source image, sharper result.
  function upscaleArt(url) {
    if (!url) return url;
    if (/=w\d+-h\d+/.test(url)) return url.replace(/=w\d+-h\d+/, '=w1200-h1200');
    return url;
  }

  // Byline is usually "Artist • Album • Year", split it heuristically.
  function parseByline(byline) {
    if (!byline) return { artist: null, album: null };
    const parts = byline.split('•').map((s) => s.trim()).filter(Boolean);
    return { artist: parts[0] || null, album: parts.slice(1).join(' • ') || null };
  }

  function parseTimeToSeconds(str) {
    const segs = str.trim().split(':').map(Number);
    if (!segs.length || segs.some((n) => Number.isNaN(n))) return null;
    return segs.reduce((acc, v) => acc * 60 + v, 0);
  }

  // The on-screen "1:04 / 3:45" text is literally what the user sees, so use
  // it as the source of truth for duration whenever it's parseable.
  function readTimeInfoDuration() {
    const el = pickEl(SELECTORS.timeInfo);
    if (!el) return null;
    const parts = el.textContent.split('/');
    if (parts.length < 2) return null;
    return parseTimeToSeconds(parts[1]);
  }

  function getVideo() {
    return pickEl(SELECTORS.video);
  }

  let lastTitleForPrefetch = null;
  let prefetchedForTrack = null;

  function getNextTrackHint(currentTitle) {
    const items = document.querySelectorAll(QUEUE_SELECTORS.item.join(','));
    if (!items.length) return null;
    let foundCurrent = false;
    for (const item of items) {
      let titleEl = null;
      for (const sel of QUEUE_SELECTORS.title) {
        const el = item.querySelector(sel);
        if (el && el.textContent.trim()) { titleEl = el; break; }
      }
      const title = titleEl ? titleEl.textContent.trim() : null;
      if (!title) continue;
      if (foundCurrent) {
        let artist = null;
        for (const sel of QUEUE_SELECTORS.byline) {
          const el = item.querySelector(sel);
          if (el && el.textContent.trim()) { artist = el.textContent.trim().split('•')[0].trim(); break; }
        }
        return { title, artist };
      }
      if (title === currentTitle) foundCurrent = true;
    }
    return null;
  }

  function maybePrefetchNext(title, currentTime, duration) {
    if (!duration || !title) return;
    if (duration - currentTime > 15) {
      // left the "about to end" window, reset so next track end re-triggers this
      if (prefetchedForTrack === title) prefetchedForTrack = null;
      return;
    }
    if (prefetchedForTrack === title) return; // already tried for this track
    prefetchedForTrack = title;

    const hint = getNextTrackHint(title);
    if (hint?.title) {
      chrome.runtime.sendMessage({ type: 'prefetch-next', payload: hint });
    }
  }

  function tick() {
    const video = getVideo();
    if (!video) return; // page still loading, try again next tick

    const title = pickText(SELECTORS.title);
    if (!title) return;

    const byline = pickText(SELECTORS.byline);
    const { artist, album } = parseByline(byline);
    const rawArt = pickAttr(SELECTORS.art, 'src');

    const textDuration = readTimeInfoDuration();
    const videoDuration = Number.isFinite(video.duration) ? video.duration : null;
    const duration = textDuration || videoDuration || 0;
    const currentTime = video.currentTime || 0;

    chrome.runtime.sendMessage({
      type: 'now-playing',
      payload: {
        title,
        artist,
        album,
        artUrl: upscaleArt(rawArt),
        currentTime,
        duration,
        paused: video.paused,
      },
    });

    maybePrefetchNext(title, currentTime, duration);
  }

  setInterval(tick, 300);

  // --- Playback control relay (display window -> background -> here) ---
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== 'control') return;
    const video = getVideo();
    if (msg.action === 'playpause' && video) {
      video.paused ? video.play() : video.pause();
    } else if (msg.action === 'next') {
      pickEl(CONTROL_SELECTORS.next)?.click();
    } else if (msg.action === 'prev') {
      pickEl(CONTROL_SELECTORS.prev)?.click();
    }
  });

  // --- Hijack YT Music's own fullscreen button to open our display instead ---
  function findFullscreenButton() {
    const direct = pickEl(FULLSCREEN_BTN_SELECTORS);
    if (direct) return direct;
    // Generic fallback: scan player-bar buttons for a "full screen" aria-label.
    const candidates = document.querySelectorAll('ytmusic-player-bar button, ytmusic-player-bar tp-yt-paper-icon-button');
    for (const el of candidates) {
      const label = (el.getAttribute('aria-label') || '').toLowerCase();
      if (label.includes('full screen') || label.includes('fullscreen')) return el;
    }
    return null;
  }

  function hijackFullscreenButton() {
    const btn = findFullscreenButton();
    if (!btn || btn.dataset.npHijacked) return;
    btn.dataset.npHijacked = '1';
    btn.addEventListener(
      'click',
      (e) => {
        e.preventDefault();
        e.stopImmediatePropagation();
        chrome.runtime.sendMessage({ type: 'open-display' });
      },
      { capture: true }
    );
  }

  setInterval(hijackFullscreenButton, 2000);
})();
