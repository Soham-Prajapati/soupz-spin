# Contributing to Soupz Spin

Soupz Spin is a fullscreen "now playing" display for YouTube Music: an unpacked
browser extension plus an optional native macOS bridge (SwiftBar menu-bar
plugin via Chrome native messaging). There is no build step — the extension
loads straight from this folder.

## Prerequisites

- Chrome or Arc (the extension loads unpacked; YTM plays in a browser tab)
- Node.js (recent LTS) — only for running the test suite
- macOS + SwiftBar — only if you work on the native bridge under `native/`

## Development setup

```bash
git clone <your fork>
cd spin
```

1. Load unpacked: `chrome://extensions` (or `arc://extensions`), Developer mode
   on, select this folder.
2. Keep the folder path stable — the unpacked extension ID is derived from the
   absolute path, and moving it breaks the bridge registration.
3. Open `music.youtube.com`, play something, press Alt+Shift+S for the display.
4. Dev loop: edit a file, click the extension's reload button, refresh the YTM
   tab.

For the native bridge and SwiftBar plugin, follow `docs/INSTALL.md`. Bridge
changes need a real macOS test — state in your PR whether you did one.

## Running tests

```bash
npm test
```

This runs `node --test tests/*.test.mjs` with no dependencies to install. New
logic in the parsers, scoring, or timing paths should come with a test in the
same style.

## Code style

- Plain ES modules, no frameworks, no bundler — keep it that way.
- No emoji anywhere in code or UI; icons are inline SVG.
- The sync/timing code (PLL, sync offset, the deliberate ~90 ms early bias) and
  the artwork/lyrics-matching code embody hard-won empirical decisions that are
  documented in comments and the README. Do not "simplify" these paths without
  reproducing the underlying experiment; preserve the rationale comments.
- Lyrics/artwork lookups must stay resilient: negative caching with expiry, no
  blind `results[0]` picks.

## Proposing a change

1. Open an issue first for behavior changes — especially anything touching
   sync timing, provider matching, or the native bridge.
2. Branch from the default branch; keep PRs focused.
3. Fill in the PR template: what/why, how tested, which browser(s) and OS.

## What maintainers look for

- `npm test` passes.
- Manual verification on `music.youtube.com` (say which browser).
- Timing changes justified with observed behavior, not aesthetics.
- No credentials, tokens, or tracking added; the extension makes no calls
  beyond the documented lyrics/artwork providers.

## What not to change

- **Brand assets** (logos, icons) are locked and not accepted in PRs.
- **Product names are fixed.** "Soupz Spin" and related Soupz names are not
  open to renaming.

## Conduct

Be respectful and constructive. A formal code of conduct may be adopted later;
until then, ordinary professional courtesy applies.
