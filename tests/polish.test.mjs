import assert from 'node:assert/strict';
import test from 'node:test';

import { estimatePlainTimings, finalizeModel, parseLRC } from '../lyrics-model.js';
import { isReplayRestart, qualifiesPlay } from '../history-policy.js';
import { normalizeArtist, normalizeTitle } from '../metadata.js';
import { lrclibToModel } from '../providers.js';
import { exclusiveLyricsMessage } from '../display-state.js';
import { historyCsv } from '../wrapped-export.js';
import fs from 'node:fs';

test('metadata normalization collapses letter runs and standardizes featuring', () => {
  assert.equal(normalizeTitle('S K Y (ft Future)'), 'SKY (feat. Future)');
  assert.equal(normalizeArtist('Artist featuring Guest - Topic'), 'Artist feat. Guest');
});

test('plain lyrics get low-confidence line windows when duration is known', () => {
  const model = {
    precision: 'plain',
    timingConfidence: 'low',
    lines: [
      { text: 'A short line', start: 0, end: 0, words: null },
      { text: 'A considerably longer lyric line', start: 0, end: 0, words: null },
    ],
  };
  estimatePlainTimings(model, 120);
  assert.equal(model.precision, 'line');
  assert.equal(model.timingConfidence, 'low');
  assert.ok(model.lines[0].start > 0);
  assert.ok(model.lines[1].end > model.lines[1].start);
  assert.ok(model.lines[1].end <= 120);
});

test('plain lyrics remain scrollable while duration is unknown', () => {
  const model = { precision: 'plain', lines: [{ text: 'one', start: 0, end: 0 }, { text: 'two', start: 0, end: 0 }] };
  estimatePlainTimings(model, null);
  assert.equal(model.precision, 'line');
  assert.ok(model.lines[1].start > model.lines[0].start);
});

test('source offsets are clamped after shifting', () => {
  const model = { offsetMs: -5000, lines: [{ start: 1, end: 2, text: 'early', words: null }] };
  finalizeModel(model, 10);
  assert.equal(model.lines[0].start, 0);
  assert.ok(model.lines[0].end > model.lines[0].start);
});

test('wrapped CSV neutralizes formulas hidden behind whitespace', () => {
  assert.match(historyCsv([{ title: '  =1+1' }]), /'  =1\+1/);
});

test('Wrapped top tracks spans the grid and owns a scrollable full ranking', () => {
  const html = fs.readFileSync(new URL('../wrapped.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../wrapped.css', import.meta.url), 'utf8');
  const js = fs.readFileSync(new URL('../wrapped.js', import.meta.url), 'utf8');
  assert.match(html, /panel wide tracks-panel/);
  assert.match(html, /id="tracks" tabindex="0"/);
  assert.match(css, /#tracks\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(js, /Number\.POSITIVE_INFINITY/);
});

test('synced LRC is high-confidence at line level without inventing word confidence', () => {
  const model = parseLRC('[00:01.00]First line\n[00:04.00]Second line');
  assert.equal(model.precision, 'line');
  assert.equal(model.wordSource, null);
  assert.equal(model.timingConfidence, 'high');
});

test('unscored aligner LRC cannot claim high-confidence word emphasis', () => {
  const model = parseLRC('[00:01.00]<00:01.00>Hello <00:01.50>world', { source: 'aligner' });
  assert.equal(model.precision, 'word');
  assert.equal(model.wordSource, 'native');
  assert.equal(model.timingConfidence, 'medium');
});

test('LRCLIB prefers synced LRC when a record also carries lyricsfile', () => {
  const model = lrclibToModel({
    syncedLyrics: '[00:01.00]LRC line',
    lyricsfile: "version: '1.0'\nlines:\n  - text: YAML line\n    start_ms: 2000\n",
  }, 30);
  assert.equal(model.source, 'lrclib-lrc');
  assert.equal(model.lines[0].text, 'LRC line');
});

test('play threshold counts once and replay detection ignores ordinary seeks', () => {
  assert.equal(qualifiesPlay({ msPlayed: 30000, trackDuration: 180000 }), true);
  assert.equal(qualifiesPlay({ msPlayed: 25000, trackDuration: 40000 }), true);
  assert.equal(qualifiesPlay({ msPlayed: 20000, trackDuration: 180000 }), false);
  assert.equal(isReplayRestart({ lastMediaTime: 179 }, { currentTime: 0.5, duration: 180, paused: false }), true);
  assert.equal(isReplayRestart({ lastMediaTime: 90 }, { currentTime: 20, duration: 180, paused: false }), false);
  assert.equal(isReplayRestart({ lastMediaTime: 179 }, { currentTime: 0.5, duration: 180, paused: true }), false);
});

test('no-lyrics copy is exclusive with rendered lyric lines', () => {
  assert.equal(exclusiveLyricsMessage([{ text: 'A real lyric' }], 'no lyrics found, vibing only'), null);
  assert.equal(exclusiveLyricsMessage([], 'no lyrics found, vibing only'), 'no lyrics found, vibing only');
});
