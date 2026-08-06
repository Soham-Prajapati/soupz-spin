// Soupz Spin — isolated-world bridge on music.youtube.com.
//
// This file no longer scrapes anything. All identity, art, timing and queue
// data comes from ytm-main.js in the page's own JS world (mediaSession +
// movie_player); this script just relays it to the service worker and relays
// controls back.
//
// Three things that used to live here are gone on purpose:
//
//   • The metadata selectors. See the header of ytm-main.js.
//   • The fullscreen-button hijack. It targeted a selector the README itself
//     admitted was unconfirmed — and it was: the element it grabbed is the
//     "Close miniplayer" button, not a fullscreen affordance. It is replaced by
//     a chrome.commands keyboard shortcut (which cannot break) plus a single
//     capture-phase listener that inspects composedPath() for *any* element
//     whose aria-label looks like fullscreen. That is self-healing by
//     construction and survives shadow-DOM re-parenting, instead of guessing
//     one class name and re-querying it every two seconds forever.
//   • The queue scraping. getNextTrackHint() compared the queue row's title to
//     the player bar's with `===`, which breaks on truncation or casing, and it
//     needed the queue panel rendered at all (YTM virtualises it). The player's
//     own getPlaylist() gives the next videoId directly.

(function () {
  const MAIN_SCRIPT = 'ytm-main.js';
  let sawMainWorld = false;

  // --- Get the page-world script running -----------------------------------
  //
  // The service worker registers it via chrome.scripting.registerContentScripts
  // ({world:'MAIN'}), which is documented since Chrome 102 and immune to the
  // page's CSP. If that has not landed by the time we are running (first
  // install, or a tab that was already open), fall back to a <script> tag.

  function injectFallback() {
    if (sawMainWorld || document.getElementById('spin-main-script')) return;
    try {
      const s = document.createElement('script');
      s.id = 'spin-main-script';
      s.src = chrome.runtime.getURL(MAIN_SCRIPT);
      s.onload = () => s.remove();
      (document.head || document.documentElement).appendChild(s);
    } catch {
      /* nothing else to try */
    }
  }
  setTimeout(injectFallback, 1200);

  // --- Page world -> service worker ----------------------------------------

  let lastSentSignature = '';
  let degradedSince = 0;

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.sender !== 'spin-main') return;

    if (msg.kind === 'hello') { sawMainWorld = true; return; }
    if (msg.kind !== 'sample') return;
    sawMainWorld = true;

    if (msg.staleNavigation) return;

    // Ads carry their own bogus mediaSession metadata; forwarding them makes
    // the display announce a track that isn't playing. web-scrobbler keeps this
    // selector for exactly the same reason.
    if (msg.isAd) return;

    // Surface a degraded metadata source rather than silently showing stale
    // data — if mediaSession stops answering we want to know immediately.
    const degraded = msg.tiers && msg.tiers.metadata !== 'mediaSession';
    if (degraded && !degradedSince) degradedSince = Date.now();
    if (!degraded) degradedSince = 0;

    const payload = { ...msg, degradedSource: degraded ? msg.tiers.metadata : null };
    delete payload.sender;
    delete payload.kind;

    try {
      chrome.runtime.sendMessage({ type: 'now-playing', payload }).catch(() => {});
    } catch {
      // Extension context invalidated (reload/update). The page script keeps
      // posting harmlessly; nothing to clean up.
      return;
    }

    lastSentSignature = `${msg.videoId}|${msg.title}`;
  });

  // --- Service worker -> page world ----------------------------------------

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== 'control') return;
    window.postMessage(
      { sender: 'spin-content', kind: 'control', action: msg.action, value: msg.value },
      location.origin
    );
  });

  // --- Fullscreen affordance, without guessing a selector ------------------
  //
  // One capture-phase listener on the document. Anything in the click's
  // composed path whose aria-label or title reads like "fullscreen" opens the
  // Soupz Spin display instead. No polling, no selector list to maintain, and it
  // works through shadow roots.

  const FULLSCREEN_LABEL = /full ?screen/i;

  document.addEventListener(
    'click',
    (event) => {
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
      for (const node of path) {
        if (!node || node.nodeType !== 1) continue;
        const label = node.getAttribute?.('aria-label') || node.getAttribute?.('title') || '';
        if (!FULLSCREEN_LABEL.test(label)) continue;
        event.preventDefault();
        event.stopImmediatePropagation();
        try {
          chrome.runtime.sendMessage({ type: 'open-display' }).catch(() => {});
        } catch { /* context gone */ }
        return;
      }
    },
    { capture: true }
  );

  // Debug hook mirroring the page-world one, reachable from the content-script
  // console context.
  Object.defineProperty(window, '__spinBridge', {
    value: () => ({ sawMainWorld, lastSentSignature, degradedSince }),
    configurable: true,
  });
})();
