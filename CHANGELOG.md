# Changelog

## 0.5.0 — 2026-08-05

- Redesign the fullscreen display as a monochrome, album-art-led app scene with crossfaded Now, History, and Wrapped views.
- Prefer LRCLIB synced LRC, estimate plain-text line timing conservatively, gate word emphasis on high-confidence native timing, and add a transliteration toggle.
- Persist `[` / `]` sync nudges in 500 ms steps per track.
- Normalize history metadata, migrate old rows with a visible repair log, and count same-track replays without double-counting pauses or ordinary seeks.
- Add SwiftBar SF Symbol transports, extrapolated elapsed/progress, current lyric context, trimmed titles, and concise idle/stale states.
- Make repeat installs cover Chrome and Arc, including repeatable extension IDs, and refresh install documentation and checks.
