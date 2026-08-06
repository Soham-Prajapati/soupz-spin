# Word-level lyric aligner

Tier-4 fallback for Spin: generates word timings for songs no lyrics database
covers. Forced alignment (CTC over wav2vec2) against KNOWN lyric text — not
recognition, which is a much harder and unnecessary problem here.

    python3 -m http.server 8080     # must be http, not file:// (ES modules + model fetch)

- `index.html`        current version
- `prototype-v1.html` the original, kept for reference

Handles the two cases that break naive aligners: a held word (sustain
transition, so a stretched word accumulates frames instead of being squeezed to
its character count) and instrumental gaps (per-line windows + blank frames
assigned to nothing, so a word cannot smear across a drop).

Cannot run on YouTube Music or Spotify playback — both stream through DRM and a
Chrome extension cannot read decoded PCM from a protected pipeline. This is for
local audio files, generating a cache Spin then reads.
