# Now Playing Screensaver, v0.3 (YT Music only)

A fullscreen "now playing" display for YouTube Music, meant to live on a second
monitor: ambient blurred album art (color-matched accent pulled from the
cover), big synced lyrics with a glow on the active line, romanized
pronunciation under Korean and Devanagari-script lines (Hindi/Marathi/
Sanskrit/Nepali), auto-hiding playback controls with proper SVG icons (no
emoji anywhere), and a toggle between lyrics view and a big-album-art view.

**v0.3 changes:** removed every emoji, replaced with inline SVG icons.
Replaced the floating launcher button with a hijack of YT Music's own
fullscreen button (clicking it opens our display instead of YT's native
fullscreen). Added Devanagari romanization alongside Korean. Bigger album art
in both the corner chip and the big-art toggle view. Added next-track lyrics
prefetching so the lyrics for the upcoming song are usually already cached by
the time it starts playing.

**v0.2 changes:** real play/pause/skip controls that control YT Music back, a
fix for the progress bar mismatch bug, art <-> lyrics toggle, glow on the
active lyric line, and a second lyrics fallback (lyrics.ovh) for songs LRCLIB
doesn't have.

## Install (unpacked, dev mode, totally normal for personal tools)

1. Unzip this folder somewhere permanent (not Downloads, so it doesn't get
   deleted by a cleanup later).
2. Open `chrome://extensions`.
3. Toggle **Developer mode** on (top right).
4. Click **Load unpacked**, select this folder.
5. Open `music.youtube.com` in a tab, play something.
6. Click the extension's icon in the toolbar. It'll find your secondary
   display and open the fullscreen view there. Click it again any time to
   refocus that window.

## How it actually works

- `content-ytmusic.js` sits on the YT Music tab, reads the real `<video>`
  element for accurate time/duration, and the player bar's text/art for
  metadata. Sends an update every 300ms.
- `background.js` is the hub: holds the latest state, and the first time it
  sees a new track, fetches a hi-res cover (iTunes Search API) and synced
  lyrics (LRCLIB) in the background, then caches the result so replays are
  instant.
- `display.html/css/js` is the fullscreen page. It connects to the background
  script over a persistent port and re-renders live.

## What's solid vs. what's fragile

**Solid:** time sync (reads the actual video element, not a scraped progress
bar), duration now reads from the on-screen "1:04 / 3:45" text first, that's
literally what you see, so the bar can't visually disagree with it anymore.
Hi-res art (real upscale trick + iTunes fallback), caching (won't re-fetch
lyrics/art for a song you've already played), and play/pause/next/prev now
actually control YT Music, not just observe it.

**Fragile, by nature of how this has to work:**
- The title/artist/art/control-button selectors in `content-ytmusic.js` are
  tied to YT Music's current DOM. If YouTube ships a redesign, this breaks
  until you update the selectors (open devtools on the page, inspect the
  relevant element, swap the class names / aria-labels).
- **The fullscreen-button hijack is a best guess.** I don't have a confirmed
  selector for YT Music's native fullscreen toggle. If clicking it still does
  YT's own fullscreen instead of opening our display, right-click that exact
  button -> Inspect, copy its class or aria-label, and add it to
  `FULLSCREEN_BTN_SELECTORS` near the top of `content-ytmusic.js`. The
  toolbar puzzle-piece icon always works as a fallback regardless.
- **Next-track prefetching is also a best guess** at the queue row structure
  (`QUEUE_SELECTORS` in `content-ytmusic.js`). If it never seems to prefetch
  (check by watching the Network tab in devtools for lrclib/itunes requests
  firing ~15s before a track ends), the selectors for the queue item/title/
  byline probably need adjusting the same way.
- Lyrics depend on LRCLIB (then lyrics.ovh as backup) having that song. Big
  tracks: usually yes. Obscure stuff: maybe not.
- Romanization covers Korean, Devanagari (Hindi, Marathi, Sanskrit, Nepali,
  they share one script), Japanese kana (kanji is left untouched since its
  reading needs a dictionary, not a character table), and Arabic/Urdu.
  Korean, Devanagari, and Japanese kana are fully mechanical and match
  standard schemes for the vast majority of words.
  Arabic/Urdu is a genuinely different, harder case: the script itself
  omits short vowels in normal writing, and two letters (و and ی/ے) are
  ambiguous between being a consonant or a vowel depending on the specific
  word, which a character table can't resolve on its own. There's a
  ~65-word exception dictionary of the highest-frequency Urdu words this
  breaks on (پیار، دل، میں، نہیں، ہے، ہوں, etc, exactly the words that
  show up constantly in song lyrics), checked before the letter-by-letter
  fallback. That covers a lot of real lyric lines well, but it's
  deliberately not exhaustive, any word outside that list will still come
  out missing short vowels or with و/ی read the "wrong" way (e.g. a word
  using long و for "oo" that isn't in the list will read like و means "w").
  If a specific song is consistently coming out wrong, the fix is adding
  that word to `URDU_WORD_EXCEPTIONS` in `display.js`, not a deeper
  algorithm, this is a hand-curated list, not a model.
- True word-by-word karaoke highlighting still isn't included, see the
  separate `lyric-alignment-prototype` folder for where that's at.

## Roadmap (don't build all of this at once)

1. YT Music, fullscreen display, hi-res art, synced lyrics, this zip.
2. Spotify: skip DOM scraping entirely, use the official Web API
   (`/me/player/currently-playing` + `/me/player/queue`) with OAuth. More
   robust than scraping, and Spotify's own queue endpoint means you get the
   "up next" list for free.
3. SoundCloud: weakest link, no good official path for a regular user
   session. DOM scraping the open tab is the only realistic option, and it'll
   be flakier than the YT Music version. Lowest priority, only build it if
   you actually use SoundCloud enough to care.
4. If you want zero window chrome (no title bar at all, true kiosk look for
   filming), the same `display.html` can later be dropped into a tiny
   Electron wrapper, or launched via `chrome --app=<url> --window-position`
   from a shortcut. Not needed for v0.
