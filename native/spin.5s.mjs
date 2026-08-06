#!/usr/bin/env node
// SwiftBar plugin — Soupz Spin now playing.
//
// macOS only exposes "now playing" to third parties for Apple Music; there is
// no public API for what a browser tab is doing. This closes that gap: the
// Chrome extension pushes state through a native-messaging host, the host
// writes ~/Music/SoupzSpin/now-playing.json, and this reads it.
//
// Nothing here talks to Chrome. It reads one file and writes another, which is
// why it keeps working when Chrome is closed (it shows the last track, marked
// not-connected) and why it cannot hang the menu bar on a network call.
//
// Install: `native/install.sh` copies this into the SwiftBar plugin folder and
// rewrites the shebang to an absolute node path. Keep the `.5s.` in the name —
// SwiftBar reads the refresh interval out of the filename.
//
// <xbar.title>Soupz Spin</xbar.title>
// <xbar.author>Soupz Spin</xbar.author>
// <xbar.desc>YouTube Music now playing, from the Soupz Spin extension.</xbar.desc>
// <xbar.dependencies>node</xbar.dependencies>

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DATA_DIR = path.join(os.homedir(), 'Music', 'SoupzSpin');
const STATE_FILE = path.join(DATA_DIR, 'now-playing.json');
const COMMAND_FILE = path.join(DATA_DIR, 'command.json');
const SELF = process.argv[1];

const DIM = '#8A8F98';
const ACCENT = '#FFFFFF';
const WARN = '#F0805A';

// --- Control mode -----------------------------------------------------------
//
// Re-entry point for the menu items. The host is watching DATA_DIR, so dropping
// a file in it is the whole IPC. Written temp+rename because fs.watch fires on
// creation, and a watcher must never see a half-written command.
if (process.argv[2] === 'ctl') {
  const action = process.argv[3];
  if (action) {
    const tmp = `${COMMAND_FILE}.tmp`;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ action, at: Date.now() }), 'utf8');
      fs.renameSync(tmp, COMMAND_FILE);
    } catch {
      /* nothing sensible to report from a menu click */
    }
  }
  process.exit(0);
}

// --- Read state -------------------------------------------------------------

let s = null;
try {
  s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
} catch {
  s = null;
}

const out = (line) => process.stdout.write(`${line}\n`);
const sep = () => out('---');

function escape(str) {
  // A literal | would be read as the start of SwiftBar's parameter list.
  return String(str == null ? '' : str).replace(/\|/g, '❘').replace(/\n/g, ' ');
}

function truncate(str, n) {
  const t = String(str || '');
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

function mmss(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const r = Math.floor(sec % 60);
  return `${m}:${String(r).padStart(2, '0')}`;
}

// The whole reason the host stamps capturedAt. A 5 s refresh interval with a
// raw currentTime would show a progress bar that is up to five seconds behind;
// extrapolating from the stamp makes it correct at the moment it is drawn.
function playhead(state) {
  if (!state) return 0;
  const base = Number(state.currentTime) || 0;
  if (!state.playing || !state.connected) return base;
  const age = (Date.now() - (Number(state.capturedAt) || Date.now())) / 1000;
  const t = base + Math.max(0, age) * (Number(state.playbackRate) || 1);
  const dur = Number(state.duration) || 0;
  return dur ? Math.min(t, dur) : t;
}

function bar(frac, width = 18) {
  const filled = Math.max(0, Math.min(width, Math.round(frac * width)));
  return `${'━'.repeat(filled)}${'─'.repeat(width - filled)}`;
}

// --- Nothing to show --------------------------------------------------------

const STALE_MS = 12 * 60 * 60 * 1000;
const missing = !s || !s.title || Date.now() - (s.updatedAt || 0) > STALE_MS;

if (missing) {
  out('| sfimage=music.note.list color=' + DIM);
  sep();
  out(`Nothing playing — open YouTube Music and press play | color=${DIM} size=12`);
  sep();
  out('Open YouTube Music | href=https://music.youtube.com');
  out(`Reveal data folder | bash=/usr/bin/open param1=${DATA_DIR} terminal=false`);
  out('Refresh | refresh=true');
  process.exit(0);
}

// --- Menu bar line ----------------------------------------------------------

const live = !!s.connected;
const t = playhead(s);
const dur = Number(s.duration) || 0;

const barTitle = truncate(`${s.title}${s.artist ? ` · ${s.artist}` : ''}`, 34);
const icon = !live ? 'music.note' : s.playing ? 'music.note' : 'pause.fill';
out(
  `${escape(barTitle)} | sfimage=${icon} size=13 color=${live && s.playing ? ACCENT : DIM} length=34 trim=true`
);

sep();

// --- Dropdown ---------------------------------------------------------------

if (s.artB64) {
  out(`${escape(truncate(s.title, 44))} | image=${s.artB64} size=13`);
} else {
  out(`${escape(truncate(s.title, 44))} | size=13`);
}
if (s.artist) out(`${escape(truncate(s.artist, 46))} | size=12 color=${DIM}`);
if (s.album) out(`${escape(truncate(s.album, 46))} | size=11 color=${DIM}`);

sep();

if (dur) {
  out(`${mmss(t)}  ${bar(t / dur)}  ${mmss(dur)} | font=Menlo size=12 color=${live && s.playing ? ACCENT : DIM}`);
} else {
  out(`${mmss(t)} | font=Menlo size=12 color=${DIM}`);
}

if (!live) {
  out(`Host stale — resume playback in Chrome or Arc | color=${WARN} size=11`);
} else if (!s.playing) {
  out(`Paused | color=${DIM} size=11`);
}

if (s.lyricsSource) {
  out(`${escape(s.lyricsSource)} · ${escape(s.lyricsPrecision || 'unsynced')} · ${escape(s.lyricsConfidence || 'low')} confidence | size=10 color=${DIM}`);
}

if (Array.isArray(s.lyricContext) && s.lyricContext.length) {
  sep();
  for (const line of s.lyricContext.slice(0, 5)) {
    const prefix = line.current ? '› ' : '  ';
    const params = line.current
      ? `color=${ACCENT} size=12 font=SF\ Pro\ Display`
      : `color=${DIM} size=11`;
    out(`${prefix}${escape(truncate(line.text, 72))} | ${params}`);
  }
}

sep();

// Controls only exist while the host is alive, which is exactly while something
// is playing — a dead port means Chrome has nothing to relay the command to.
if (live) {
  out(`Previous | sfimage=backward.fill bash=${SELF} param1=ctl param2=prev terminal=false refresh=true`);
  out(`${s.playing ? 'Pause' : 'Play'} | sfimage=playpause.fill bash=${SELF} param1=ctl param2=playpause terminal=false refresh=true`);
  out(`Next | sfimage=forward.fill bash=${SELF} param1=ctl param2=next terminal=false refresh=true`);
  sep();
  out(`Open Soupz Spin display | bash=${SELF} param1=ctl param2=open-display terminal=false`);
  out(`Open Spin Wrapped | bash=${SELF} param1=ctl param2=open-wrapped terminal=false`);
} else {
  out(`Controls unavailable — Chrome is idle | color=${DIM} size=11`);
}

if (s.videoId) out(`Open in YouTube Music | href=https://music.youtube.com/watch?v=${s.videoId}`);
else out('Open YouTube Music | href=https://music.youtube.com');

sep();
out(`Reveal data folder | bash=/usr/bin/open param1=${DATA_DIR} terminal=false`);
out('Refresh | refresh=true');
