# Soupz Spin, v0.5 (YT Music)

A fullscreen "now playing" display for YouTube Music, meant to live on a second
monitor: low-saturation blurred album art, monochrome native-style scenes, big
synced lyrics with high-confidence **word-level emphasis**, optional romanized pronunciation
under Korean, Devanagari, kana and Arabic/Urdu lines, auto-hiding playback
controls with inline SVG icons (no emoji anywhere), and a toggle between lyrics,
big-art and split views.

## v0.5 changes

The display is now a full-bleed app scene rather than a decorated web page: true
black, white active lyrics, readable grey context, a translucent auto-hiding
control pill, and crossfaded Now, History, and Wrapped scenes. LRCLIB synced LRC
is preferred when available; plain text receives low-confidence line estimation;
estimated words never receive native-timing emphasis. History is normalized and
migrated locally, same-track replays count correctly, and SwiftBar now carries
SF Symbol transports plus current lyric context. See [CHANGELOG.md](CHANGELOG.md).

## v0.4 timing foundation

This release is mostly about the three things that made lyrics feel wrong.

**The clock.** Samples now carry a `capturedAt` timestamp and a `playbackRate`.
Before, the content script sampled every 300 ms and the display polled every
200 ms and then used the number as if it were current — a systematic ~500 ms
lag, not jitter. Invisible per line, fatal per word. The display now runs a PLL:
the playhead free-runs at the real playback rate and is *eased* toward the
timestamped target instead of being snapped to it five times a second. There is
also a **per-track sync offset slider** (the clock button, or `[` / `]` in
500 ms steps),
because Bluetooth output on macOS runs 150–300 ms behind `video.currentTime` and
no amount of good data fixes that on its own. Everything is biased ~90 ms early
on purpose: the perceptual tolerance is asymmetric, lyrics slightly ahead read as
correct and lyrics lagging read as broken.

**The art.** YouTube Music's own artwork is now the primary source, taken from
`mediaSession.metadata.artwork` (last entry is the largest) and rewritten to
`=w2000-h2000-p-l90-rj`. Google's image server clamps to the native master
(1500×1500) and never upscales, so that is a safe universal "give me the
maximum". The `-p` is required, not cosmetic — without it a 16:9 source comes
back 1000×562 and the square art slot letterboxes, and YTM mixes square album art
with 16:9 video thumbnails. iTunes is demoted to a **scored, gated** enrichment
step that only runs when YTM gave us nothing better than a video still. The old
code took `results[0]` blind, which returns *Timeless* by The Weeknd when you ask
for Playboi Carti's *Sky* — and widening to 25 results still doesn't contain the
right track, so no amount of local re-scoring would have fixed it.

**The lyrics.** Two independent bugs, both fixed:

- The prefetch called `fetchExtras(title, artist, null)`, dropping duration —
  LRCLIB's single best disambiguator — so it usually missed, fell through to
  fuzzy search, and then **cached that inferior result under the track's key**,
  so the real duration-qualified lookup never ran. Prefetch now only asks Unison,
  which is keyed on the YouTube videoId (nothing to get wrong), writes under the
  *next* track's key, and marks the entry provisional so a live resolve can still
  upgrade it.
- On an official music video, `lengthSeconds` is the *video* runtime: 263 s for
  Blinding Lights, where the track is 200 s. Sending 263 to LRCLIB is a
  guaranteed 404. The player's `musicVideoType` is now read and anything that
  isn't an `ATV` art-track has its duration marked untrusted, so duration stops
  being used as a matching key on exactly the popular tracks most likely to play.

Also: `parseLRC` keeps blank gap markers (a 4-second line used to sweep for 32)
and emits one line per timestamp in a multi-timestamp run (the first occurrence
used to vanish, and the survivor sorted out of order); negative results expire
after 6 hours instead of blacklisting a song forever; the cache moved to
IndexedDB; metadata comes from `mediaSession` instead of CSS selectors; the
fullscreen hijack and queue scraping are gone.

## Install

The full walkthrough — including **Arc**, the native-messaging bridge, and the SwiftBar
menu-bar plugin — lives in **[docs/INSTALL.md](docs/INSTALL.md)**. It also explains the
architecture in plain words (YTM has no Mac app; it plays in a browser tab; the extension
reads that tab and reaches the menu bar through Chrome native messaging — no local server).

The short version:

1. Keep this folder somewhere permanent (the unpacked extension ID is derived from its
   absolute path; moving it breaks the bridge registration).
2. Run `./native/install.sh` — launcher, host manifests, SwiftBar plugin. Rerun with
   `--extension-id THE_ID_FROM_THE_BROWSER` if the shown ID differs; `--check` verifies.
3. Load unpacked: `chrome://extensions` in Chrome, `arc://extensions` in Arc — Developer
   mode on, select this folder. Do it in **every** browser you play YTM in.
4. If Chrome and Arc show different unpacked IDs, rerun the installer with one
   repeatable `--extension-id` flag per ID, then fully restart both browsers.
5. Enable `spin.5s.mjs` in SwiftBar's plugin preferences, then Refresh All.
6. Open `music.youtube.com`, play something, press **Alt+Shift+S** for the fullscreen
   display; `./native/install.sh --check` proves the bridge end to end.

## How it works

| File | Role |
|---|---|
| `ytm-main.js` | Runs in the **page's** JS world. Reads `navigator.mediaSession.metadata` and the `movie_player` API, posts samples over `postMessage`. |
| `content-ytmusic.js` | Isolated-world bridge. Relays samples to the worker and controls back. Scrapes nothing. |
| `background.js` | Service worker. State, the lyrics ladder, art decision, cache, play log, display window. |
| `providers.js` | Every network lookup. Runs in the worker because `itunes.apple.com` sends no CORS headers at all. |
| `lyrics-model.js` | One internal model; parsers for TTML, lyricsfile, LRC, enhanced LRC and the aligner; the syllable estimator. |
| `store.js` | IndexedDB cache + play log, `chrome.storage` settings and rollups. |
| `translit.js` | The romanization tables, extracted verbatim from v0.3, now applied per token. |
| `display.*` | The fullscreen page. |
| `bridge.js` | Keeps a native-messaging port alive, pushes sampled state, and relays validated controls back to the worker. |
| `native/` | Native host, installer, and SwiftBar reader/controller. State stays in `~/Music/SoupzSpin/`. |
| `wrapped.*` | Local listening-history report with JSON and CSV exports. |

### Native menu bar and Wrapped

The native host writes the latest sample atomically to
`~/Music/SoupzSpin/now-playing.json`. The SwiftBar plugin extrapolates the
playhead from `capturedAt`, so its five-second refresh does not make progress
look five seconds late. Previous, play/pause, next, fullscreen, and Wrapped
commands return over the same native port; no localhost server or network
permission is involved.

`wrapped.html` reads only Spin's IndexedDB play log. Open it from the SwiftBar
menu, or from the service-worker console with
`chrome.runtime.sendMessage({type: 'open-wrapped'})`. It can filter the last 30,
90, or 365 days (or all time) and export the filtered records as JSON or CSV.

### The lyrics ladder

1. **Unison** (`unison.boidu.dev`) — keyed on the YouTube videoId, so **zero
   matching risk**. Apple-format TTML with per-word begin/end. Free, no auth.
   Data is ODbL-1.0; the attribution shows in the provenance chip.
2. **AMLL TTML DB** — conservatively matched CC0 timing.
3. **LRCLIB `syncedLyrics`** — the preferred genuinely synced LRC grid.
4. **LRCLIB `lyricsfile`** — the structured fallback when synced LRC is absent.
5. **lyrics.ovh** — plain text, assigned low-confidence estimated line windows
   only when track duration is known.

Anything that arrives line-level goes through the **syllable estimator**, but
word-level emphasis only appears for high-confidence native word timing. Estimated
timing drives conservative line motion, never pretend karaoke precision. The estimator is
script-aware (Hangul blocks, Han characters and kana morae are exact counts;
Devanagari counts matras plus inherent-a consonants; English uses a vowel-group
heuristic), weights the line-final word 1.6× because it is nearly always held,
clamps function words, reserves dead time after punctuation, caps any single word
at 1.2 s and banks the surplus into a tail on the last word rather than letting
one word crawl across an instrumental gap.

Provenance (`source · precision · confidence`) is shown bottom-right, so a song that looks
wrong is diagnosable at a glance.

### About `lrclib.net/lyricsfile`

**It is real and it is live.** Every `/api/get` and `/api/search` response now
carries a `lyricsfile` field alongside `plainLyrics` and `syncedLyrics`. It is a
YAML format, spec'd at `github.com/tranxuanthang/lyricsfile`. It can be richer
than LRC because each line carries an explicit
`end_ms` — line ends stop being inferred from the next line's start — and blank
instrumental stretches are real bounded ranges rather than markers you have to
know to keep.

The spec **does** define per-word sync (`lines[].words[] = {text, start_ms,
end_ms}`). **The corpus does not have any yet:** a 300-record sample across 15
queries returned zero entries containing `words:`. Synced LRC is preferred today;
`parseLyricsFile` already reads the `words` array — the day
the corpus fills, that tier becomes word-level with no code change.

### Word timings for songs nothing covers

`tools/aligner/` is a local CTC forced aligner (alignment against known lyric
text, not recognition). It cannot run against YouTube Music or Spotify playback —
both stream through DRM — so it works on local audio files and produces a cache
Spin reads. Import either of its exports from the service worker console:

```js
chrome.runtime.sendMessage({ type: 'import-aligned', videoId: 'dQw4w9WgXcQ',
                             data: /* aligner.json */ });
// or the enhanced-LRC export, with inline <mm:ss.xx> word stamps:
chrome.runtime.sendMessage({ type: 'import-aligned', videoId: '…', lrc: '…' });
```

It is written at word precision, so it wins over any network tier on the next
play. Words the aligner could not place come back with null timings and are
interpolated across their neighbours rather than dropped.

## What's solid vs. what's fragile

**Solid.** Identity and art no longer depend on CSS class names at all —
`mediaSession` and `movie_player` have survived a decade of YouTube redesigns,
and this is the same approach `web-scrobbler`'s YTM connector uses. Timing reads
the real `<video>` element and is stamped at capture. The cache is keyed on
videoId, so remixes, live versions and sped-up edits no longer collide.

**Fragile, by nature:**
- The remaining CSS selectors are for *state*, not identity: ad detection
  (`.ytmusic-player-bar.advertisement`) and the MutationObserver roots. If those
  break you lose an ad check, not the track — a much better failure mode.
- If `mediaSession` ever stops answering, the display shows a **"metadata source
  degraded"** chip naming the tier that answered instead, rather than silently
  showing a stale track. `__spinDebug()` in the page console dumps which tier
  answered for every field.
- Lyrics depend on Unison/LRCLIB having the song. Big tracks: usually. Obscure
  stuff: that is what `tools/aligner` is for.
- Romanization covers Korean, Devanagari (Hindi, Marathi, Sanskrit, Nepali —
  they share one script), Japanese kana (kanji is left alone since its reading
  needs a dictionary, not a character table), and Arabic/Urdu. The first three
  are fully mechanical and match standard schemes for the vast majority of words.
  Arabic/Urdu is genuinely harder: the script omits short vowels in normal
  writing, and two letters are ambiguous between consonant and vowel depending on
  the word, which a character table cannot resolve. `URDU_WORD_EXCEPTIONS` in
  `translit.js` is a hand-curated list of the highest-frequency Urdu words this
  breaks on, checked before the letter-by-letter fallback. It is **deliberately
  not exhaustive**. If a song comes out consistently wrong, the fix is adding
  that word to the list — this is a curated list, not a model.

## Not built, on purpose

- **A macOS system Now Playing takeover.** Not possible. `MPNowPlayingInfoCenter`
  requires your app to actually be engaging the audio hardware, and macOS 15.4
  added entitlement verification to `mediaremoted`. Read access has since been
  worked around by third parties; there is no `set`.
- **WidgetKit as a primary surface.** Apple budgets 40–70 refreshes/day for a
  frequently-viewed widget; per-track updates need ~300. Fine as a companion,
  never as the main surface.
- **A localhost WebSocket bridge.** Chrome 142 put loopback behind Local Network
  Access, Chrome 147 extended it to WebSockets, extension origins count as
  public, and an MV3 service worker cannot even trigger the permission prompt. If
  a bridge gets built it has to be **native messaging** (stdio, no network, no
  origin, no LNA involvement).
- Musixmatch or Apple Music tokens shipped inside the extension.

## Roadmap

1. ~~YT Music, fullscreen display, hi-res art, synced lyrics~~ — done.
2. ~~Word-level lyrics~~ — done (fetch first, estimate for the long tail).
3. ~~Native-messaging host → SwiftBar menu-bar display and controls~~ — done.
4. ~~Wrapped view and JSON/CSV history export~~ — done. The play log uses
   scrobbler thresholds (>30 s or >50%) and `get-history` returns the log.
5. Energy-onset snapping over a Web Audio tap, to fix late vocal entries and
   suppress word time in low-energy stretches.
