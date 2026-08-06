// Soupz Spin — the one internal lyrics model, and every parser that feeds it.
//
// Shared verbatim between the service worker (which fetches + normalises) and
// the display page (which renders). No DOM APIs are used anywhere in here:
// MV3 service workers have no DOMParser, so the TTML reader is a hand-rolled
// tag walker rather than an XML parse.
//
// The model, and the only shape the renderer ever sees:
//
//   {
//     schemaVersion, source, precision, wordSource, attribution, offsetMs,
//     lines: [ { start, end, text, words: [ { start, end, text } ] } ]
//   }
//
// Times are seconds. Every line always has a `words` array — line-level
// sources get a single synthetic word spanning the line until the estimator
// runs over them, so the renderer never needs a special case.

export const SCHEMA_VERSION = 6;

// §2.1 of the plan: perceptual thresholds are asymmetric — listeners tolerate
// −0.33 s of lyrics running ahead but only +0.22 s of lag. Biasing everything
// slightly early is free perceived accuracy.
export const EARLY_BIAS_S = 0.09;

// A word held longer than this reads as a sustained note and gets the bloom.
export const HELD_WORD_S = 0.8;

export function emptyModel(extra = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    source: null,
    precision: null, // 'word' | 'line' | 'plain'
    wordSource: null, // 'native' | 'estimated' | null
    timingConfidence: 'low', // 'high' | 'medium' | 'low'
    attribution: null,
    offsetMs: 0,
    lines: [],
    ...extra,
  };
}

export function hasTiming(model) {
  return !!(model && model.lines && model.lines.length && model.precision !== 'plain');
}

// Ranks a model so a lower tier can never overwrite a higher one in cache.
export function modelRank(model) {
  if (!model || !model.lines || !model.lines.length) return 0;
  if (model.precision === 'plain') return 1;
  if (model.precision === 'line') return 2;
  if (model.precision === 'word') return 3;
  return 0;
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(str) {
  if (!str || str.indexOf('&') === -1) return str;
  return str.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

// ---------------------------------------------------------------------------
// LRC  (the format LRCLIB's `syncedLyrics` field still uses)
// ---------------------------------------------------------------------------
//
// Two bugs are fixed here relative to the old display.js implementation, both
// reproduced executably before the rewrite:
//
//   1. Gap markers were dropped. LRCLIB genuinely emits blank timestamped
//      lines to mark instrumental sections; discarding them meant a line's
//      `end` jumped to the *next line with text*, so a 4-second line swept for
//      32 seconds. They are kept here as `text: ''` and used purely to bound
//      the preceding line, then filtered out of the rendered set.
//
//   2. Multi-timestamp lines lost their first occurrence. `[01:02][02:14]Chorus`
//      captured empty text for 01:02, which the old `if (text)` guard threw
//      away — and because the survivor carried the *later* stamp, the sort put
//      the chorus after lines that play before it, rendering the column out of
//      order. Each timestamp in a bracket run now emits its own line.

const LRC_RUN = /((?:\[\s*\d{1,4}\s*:\s*\d{1,2}(?:[.:]\d{1,3})?\s*\])+)([^\n\[]*)/g;
const LRC_STAMP = /\[\s*(\d{1,4})\s*:\s*(\d{1,2}(?:[.:]\d{1,3})?)\s*\]/g;
const LRC_OFFSET = /\[offset:\s*([+-]?\d+)\s*\]/i;
// Enhanced ("A2") LRC puts per-word stamps inline in angle brackets. This is
// what tools/aligner exports, and what most karaoke players emit.
const LRC_WORD = /<\s*(\d{1,4})\s*:\s*(\d{1,2}(?:[.:]\d{1,3})?)\s*>/g;

function lrcStampToSeconds(minStr, secStr) {
  const min = parseInt(minStr, 10);
  const sec = parseFloat(String(secStr).replace(':', '.'));
  return Number.isFinite(min) && Number.isFinite(sec) ? min * 60 + sec : null;
}

// Pulls inline <mm:ss.xx> word stamps out of a line's text, returning both the
// clean display text and the word list. Word times are absolute, matching both
// the A2 convention and tools/aligner's output.
function splitInlineWords(raw) {
  LRC_WORD.lastIndex = 0;
  if (!LRC_WORD.test(raw)) return { text: raw.trim(), words: null };

  LRC_WORD.lastIndex = 0;
  const words = [];
  let current = null;
  let lead = '';
  let cursor = 0;
  let m;
  while ((m = LRC_WORD.exec(raw))) {
    const between = raw.slice(cursor, m.index);
    if (current) current.text += between;
    else lead += between;
    const start = lrcStampToSeconds(m[1], m[2]);
    cursor = LRC_WORD.lastIndex;
    if (start === null) { current = null; continue; }
    current = { start, end: null, text: '' };
    words.push(current);
  }
  if (current) current.text += raw.slice(cursor);

  const text = (lead + words.map((w) => w.text).join('')).replace(/\s+/g, ' ').trim();
  const kept = words.map((w) => ({ ...w, text: w.text.trim() })).filter((w) => w.text);
  return { text, words: kept.length ? kept : null };
}

export function parseLRC(lrc, meta = {}) {
  const model = emptyModel({
    source: meta.source || 'lrclib-lrc',
    precision: 'line',
    timingConfidence: meta.timingConfidence || (meta.source === 'aligner' ? 'medium' : 'high'),
    ...meta,
  });
  if (!lrc) return model;

  const offsetMatch = lrc.match(LRC_OFFSET);
  if (offsetMatch) model.offsetMs = parseInt(offsetMatch[1], 10) || 0;

  const stamped = [];
  let sawWords = false;

  LRC_RUN.lastIndex = 0;
  let run;
  while ((run = LRC_RUN.exec(lrc))) {
    const parsed = splitInlineWords(run[2]);

    // Count the timestamps first: inline word times are absolute, so they can
    // only belong to a single occurrence. A repeated-chorus run gets the text
    // at every stamp but the word grid only at the one it was measured against.
    const starts = [];
    LRC_STAMP.lastIndex = 0;
    let s;
    while ((s = LRC_STAMP.exec(run[1]))) {
      const t = lrcStampToSeconds(s[1], s[2]);
      if (t !== null) starts.push(t);
    }

    // One entry per timestamp in the run — this is fix (2).
    for (let k = 0; k < starts.length; k++) {
      const words = starts.length === 1 && parsed.words ? parsed.words : null;
      if (words) sawWords = true;
      // Blank text is kept — this is fix (1).
      stamped.push({ start: starts[k], text: parsed.text, words });
    }
  }

  stamped.sort((a, b) => a.start - b.start);
  model.lines = closeLineEnds(stamped, meta.durationSec);
  if (sawWords) {
    model.precision = 'word';
    model.wordSource = 'native';
  }
  return model;
}

// Turns a start-only list into [start, end) ranges, then drops the gap markers
// now that they have done their job of bounding the line before them.
function closeLineEnds(stamped, durationSec) {
  const out = [];
  for (let i = 0; i < stamped.length; i++) {
    const cur = stamped[i];
    const next = stamped[i + 1];
    let end = next ? next.start : (durationSec || cur.start + 4);
    if (!(end > cur.start)) end = cur.start + 0.4;
    if (!cur.text) continue;
    if (cur.words) closeWordEnds(cur.words, end);
    out.push({ start: cur.start, end, text: cur.text, words: cur.words || null });
  }
  return out;
}

// ---------------------------------------------------------------------------
// tools/aligner output  (tier 4 — the long tail)
// ---------------------------------------------------------------------------
//
// The local CTC forced aligner emits `{duration, lines:[{text,start,end,words:
// [{word,start,end,score,guessed}]}]}`, all times in seconds, plus an enhanced
// LRC form which parseLRC above already reads. Words the aligner could not
// place come back with `start: null, end: null, guessed: true` — those are
// interpolated across their neighbours rather than dropped, so the line's text
// stays complete and only the sweep through that stretch is approximate.

const num = (v) => (Number.isFinite(v) ? v : null);

export function parseAlignerResult(data, meta = {}) {
  const rows = data && Array.isArray(data.lines) ? data.lines : null;
  if (!rows || !rows.length) return null;

  const lines = [];
  let sawWords = false;
  let confidenceSum = 0;
  let confidenceCount = 0;
  let guessedCount = 0;

  for (const row of rows) {
    if (!row) continue;
    const start = num(row.start);
    if (start === null) continue;

    const rawWords = Array.isArray(row.words) ? row.words : [];
    const words = rawWords
      .map((w) => ({
        start: num(w && w.start),
        end: num(w && w.end),
        text: String((w && (w.word ?? w.text)) || '').trim(),
        guessed: !!(w && w.guessed),
        score: num(w && w.score),
      }))
      .filter((w) => w.text);

    const text = String(row.text || words.map((w) => w.text).join(' ')).trim();
    if (!text) continue;

    let end = num(row.end);
    if (end === null || end <= start) {
      const lastPlaced = [...words].reverse().find((w) => w.end !== null || w.start !== null);
      end = lastPlaced ? (lastPlaced.end ?? lastPlaced.start) + 0.4 : start + 4;
    }

    if (words.length) {
      fillWordGaps(words, start, end);
      closeWordEnds(words, end);
      sawWords = true;
      for (const word of words) {
        if (word.guessed) guessedCount++;
        if (word.score !== null) { confidenceSum += word.score; confidenceCount++; }
      }
    }

    lines.push({ start, end, text, words: words.length ? words : null });
  }

  if (!lines.length) return null;

  return emptyModel({
    source: meta.source || 'aligner',
    precision: sawWords ? 'word' : 'line',
    wordSource: sawWords ? 'native' : null,
    timingConfidence: sawWords && guessedCount === 0
      && confidenceCount > 0 && confidenceSum / confidenceCount >= 0.6 ? 'high' : 'low',
    attribution: meta.attribution || null,
    lines,
  });
}

// Linear interpolation across runs of unplaced words, anchored on the nearest
// placed neighbours (or the line bounds at the edges).
function fillWordGaps(words, lineStart, lineEnd) {
  for (let i = 0; i < words.length; i++) {
    if (words[i].start !== null) continue;
    let j = i;
    while (j < words.length && words[j].start === null) j++;

    const prev = i > 0 ? (words[i - 1].end ?? words[i - 1].start) : lineStart;
    const next = j < words.length ? words[j].start : lineEnd;
    const span = Math.max(0.05, next - prev);
    const step = span / (j - i + 1);

    for (let k = i; k < j; k++) {
      words[k].start = prev + step * (k - i);
      words[k].end = prev + step * (k - i + 1);
    }
    i = j - 1;
  }
}

export function parsePlain(text, meta = {}) {
  const model = emptyModel({ source: meta.source || 'plain', precision: 'plain', timingConfidence: 'low', ...meta });
  if (!text) return model;
  model.lines = text
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => ({ start: 0, end: 0, text: t, words: null }));
  return model;
}

// ---------------------------------------------------------------------------
// Lyricsfile  (LRCLIB's new YAML format — see the note in providers.js)
// ---------------------------------------------------------------------------
//
// A deliberately small YAML reader covering exactly the subset the spec uses:
// nested mappings, block sequences, plain/single/double-quoted scalars and
// `|`/`>` block scalars. Writing 130 lines here beats bundling a YAML library
// into a service worker, and it cannot execute anything the way a general
// parser's tag handling can.

export function miniYaml(src) {
  const raw = String(src).replace(/\r\n?/g, '\n').split('\n');
  // Pre-scan into {indent, body} records, dropping blank + comment-only lines
  // but remembering the original text so block scalars can reclaim them.
  const rows = raw.map((line) => {
    const indent = line.search(/\S/);
    return { indent: indent < 0 ? -1 : indent, text: line, body: indent < 0 ? '' : line.slice(indent) };
  });

  let i = 0;
  const skippable = () => i < rows.length && (rows[i].indent < 0 || rows[i].body.startsWith('#'));
  const isSeqRow = (row) => row.body.startsWith('- ') || row.body === '-';

  // The value of a key. YAML lets a block sequence sit at the *same* indent as
  // the key that owns it — which is exactly how LRCLIB emits `lines:` — while a
  // nested mapping must be deeper. Both spellings have to be accepted.
  function parseValue(parentIndent) {
    while (skippable()) i++;
    if (i >= rows.length) return null;
    const ind = rows[i].indent;
    if (isSeqRow(rows[i]) && ind >= parentIndent) return parseSeq(ind);
    if (ind > parentIndent) return parseMap(ind);
    return null;
  }

  function parseDocument() {
    while (skippable()) i++;
    if (i >= rows.length) return {};
    const ind = rows[i].indent;
    return isSeqRow(rows[i]) ? parseSeq(ind) : parseMap(ind);
  }

  function parseSeq(indent) {
    const arr = [];
    for (;;) {
      while (skippable()) i++;
      if (i >= rows.length || rows[i].indent !== indent) break;
      if (!rows[i].body.startsWith('- ') && rows[i].body !== '-') break;

      const rest = rows[i].body === '-' ? '' : rows[i].body.slice(2);
      if (!rest.trim()) {
        i++;
        arr.push(parseValue(indent));
        continue;
      }
      // Rewrite "- key: v" as "  key: v" so the item's mapping can be parsed
      // in place at indent + 2, which is where its sibling keys already sit.
      rows[i] = { indent: indent + 2, text: rows[i].text, body: rest };
      arr.push(rest.startsWith('- ') ? parseSeq(indent + 2) : parseMap(indent + 2));
    }
    return arr;
  }

  function parseMap(indent) {
    const obj = {};
    for (;;) {
      while (skippable()) i++;
      if (i >= rows.length || rows[i].indent !== indent) break;
      const body = rows[i].body;
      if (body.startsWith('- ')) break;

      const key = readKey(body);
      if (key === null) break;
      const valueText = body.slice(key.length + 1).trim();
      i++;

      if (valueText === '|' || valueText === '>' || valueText === '|-' || valueText === '>-') {
        obj[key.trim()] = readBlockScalar(indent, valueText[0] === '>');
      } else if (valueText === '') {
        obj[key.trim()] = parseValue(indent);
      } else {
        obj[key.trim()] = scalar(valueText);
      }
    }
    return obj;
  }

  // A key ends at the first ": " (or a trailing ":"), but never inside quotes —
  // lyric text like "Sin City: cold" would otherwise split in the wrong place.
  function readKey(body) {
    let quote = null;
    for (let k = 0; k < body.length; k++) {
      const ch = body[k];
      if (quote) { if (ch === quote) quote = null; continue; }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === ':' && (k === body.length - 1 || body[k + 1] === ' ')) return body.slice(0, k);
    }
    return null;
  }

  function readBlockScalar(parentIndent, folded) {
    const collected = [];
    let blockIndent = null;
    while (i < rows.length) {
      if (rows[i].indent < 0) { collected.push(''); i++; continue; }
      if (rows[i].indent <= parentIndent) break;
      if (blockIndent === null) blockIndent = rows[i].indent;
      collected.push(rows[i].text.slice(blockIndent));
      i++;
    }
    while (collected.length && collected[collected.length - 1] === '') collected.pop();
    return folded ? collected.join(' ') : collected.join('\n');
  }

  function scalar(text) {
    if (text === '~' || text === 'null') return null;
    if (text === 'true') return true;
    if (text === 'false') return false;
    if (text[0] === "'" && text[text.length - 1] === "'" && text.length >= 2) {
      return text.slice(1, -1).replace(/''/g, "'");
    }
    if (text[0] === '"' && text[text.length - 1] === '"' && text.length >= 2) {
      try { return JSON.parse(text); } catch { return text.slice(1, -1); }
    }
    if (/^[+-]?\d+$/.test(text)) return parseInt(text, 10);
    if (/^[+-]?\d*\.\d+$/.test(text)) return parseFloat(text);
    return text;
  }

  const doc = parseDocument();
  return doc || {};
}

export function parseLyricsFile(yamlText, meta = {}) {
  let doc;
  try {
    doc = miniYaml(yamlText);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object') return null;
  // §8 of the spec: readers must not treat an unknown version as 1.0.
  if (doc.version !== undefined && String(doc.version) !== '1.0') return null;

  const rows = Array.isArray(doc.lines) ? doc.lines : [];
  if (!rows.length) {
    if (typeof doc.plain === 'string' && doc.plain.trim()) {
      return parsePlain(doc.plain, { source: meta.source || 'lrclib-lyricsfile', ...meta });
    }
    return null;
  }

  const lines = [];
  let sawWords = false;

  for (let k = 0; k < rows.length; k++) {
    const row = rows[k] || {};
    const start = msToS(row.start_ms);
    if (start === null) continue;
    const text = typeof row.text === 'string' ? row.text : '';

    // `end_ms` is optional in the spec; when it is missing fall back to the
    // next line's start, exactly the inference the LRC path has to make.
    let end = msToS(row.end_ms);
    if (end === null || end < start) {
      const nextStart = findNextStart(rows, k);
      end = nextStart !== null ? nextStart : start + 4;
    }

    // Blank rows are real gap markers here too — they bound the previous line
    // and are then dropped rather than rendered.
    if (!text.trim()) continue;

    let words = null;
    if (Array.isArray(row.words) && row.words.length) {
      words = row.words
        .map((w) => {
          const ws = msToS(w && w.start_ms);
          if (ws === null) return null;
          const we = msToS(w && w.end_ms);
          return { start: ws, end: we === null ? null : we, text: String((w && w.text) ?? '') };
        })
        .filter((w) => w && w.text.trim() !== '');
      if (words.length) {
        sawWords = true;
        closeWordEnds(words, end);
      } else {
        words = null;
      }
    }

    lines.push({ start, end, text: text.trim(), words });
  }

  if (!lines.length) return null;

  return emptyModel({
    source: meta.source || 'lrclib-lyricsfile',
    precision: sawWords ? 'word' : 'line',
    wordSource: sawWords ? 'native' : null,
    timingConfidence: sawWords ? 'high' : 'medium',
    attribution: meta.attribution || null,
    lines,
  });
}

function findNextStart(rows, from) {
  for (let k = from + 1; k < rows.length; k++) {
    const s = msToS(rows[k] && rows[k].start_ms);
    if (s !== null) return s;
  }
  return null;
}

function msToS(v) {
  const n = typeof v === 'string' ? parseInt(v, 10) : v;
  return Number.isFinite(n) && n >= 0 ? n / 1000 : null;
}

function closeWordEnds(words, lineEnd) {
  for (let k = 0; k < words.length; k++) {
    if (words[k].end === null || words[k].end < words[k].start) {
      words[k].end = k + 1 < words.length ? words[k + 1].start : lineEnd;
    }
    if (!(words[k].end > words[k].start)) words[k].end = words[k].start + 0.12;
  }
}

// ---------------------------------------------------------------------------
// Apple-format TTML  (Unison, AMLL TTML DB)
// ---------------------------------------------------------------------------

// Accepts clock-time (`0:02.449`, `1:02:03.456`) and offset-time (`12.5s`,
// `400ms`), which is the full set TTML timing actually uses in these corpora.
export function parseTtmlTime(value) {
  if (!value) return null;
  const v = String(value).trim();
  let m = v.match(/^(\d+(?:\.\d+)?)(h|m|s|ms|f|t)$/i);
  if (m) {
    const n = parseFloat(m[1]);
    switch (m[2].toLowerCase()) {
      case 'h': return n * 3600;
      case 'm': return n * 60;
      case 's': return n;
      case 'ms': return n / 1000;
      default: return null; // frames/ticks need a frame rate we do not have
    }
  }
  m = v.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (m) {
    return (m[1] ? parseInt(m[1], 10) * 3600 : 0) + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
  }
  m = v.match(/^(\d{1,2}(?:\.\d+)?)$/);
  return m ? parseFloat(m[1]) : null;
}

function attr(attrs, name) {
  const m = attrs.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i'));
  return m ? decodeEntities(m[2] !== undefined ? m[2] : m[3]) : null;
}

// Walks a <p>'s inner markup and returns only the *leaf* spans, each carrying
// the raw text that preceded it. Nested spans are real — background vocals are
// `<span ttm:role="x-bg"><span begin=…>word</span></span>` — so a non-greedy
// regex over `<span>…</span>` mismatches its closing tag. Hence the walker.
function leafSpans(inner) {
  const out = [];
  const tagRe = /<(\/?)([\w:-]+)((?:"[^"]*"|'[^']*'|[^>])*?)(\/?)>/g;
  const stack = [];
  let cursor = 0;
  let pending = '';
  let m;
  while ((m = tagRe.exec(inner))) {
    pending += inner.slice(cursor, m.index);
    cursor = tagRe.lastIndex;
    const closing = m[1] === '/';
    const selfClosing = m[4] === '/';
    const tag = m[2].toLowerCase();

    if (!closing && !selfClosing) {
      stack.push({ tag, attrs: m[3], text: '', pre: pending, hasChild: false });
      if (tag === 'span') pending = '';
      continue;
    }
    if (selfClosing) {
      if (tag === 'br') pending += ' ';
      continue;
    }
    const node = stack.pop();
    if (!node) continue;
    node.text += pending;
    pending = '';
    if (stack.length) stack[stack.length - 1].hasChild = true;
    if (node.tag === 'span' && !node.hasChild) {
      out.push(node);
    } else if (node.tag === 'span') {
      // A container span contributed no word of its own; hand its trailing
      // whitespace on so spacing between groups survives.
      pending = node.pre;
    }
  }
  return out;
}

const P_RE = /<p\b((?:"[^"]*"|'[^']*'|[^>])*)>([\s\S]*?)<\/p>/gi;

export function parseTTML(xml, meta = {}) {
  if (!xml || xml.indexOf('<p') === -1) return null;

  const timingAttr = (xml.match(/itunes:timing\s*=\s*["']([^"']+)["']/i) || [])[1];
  const lines = [];
  let sawWords = false;

  P_RE.lastIndex = 0;
  let p;
  while ((p = P_RE.exec(xml))) {
    const pAttrs = p[1];
    const inner = p[2];
    const lineStart = parseTtmlTime(attr(pAttrs, 'begin'));
    let lineEnd = parseTtmlTime(attr(pAttrs, 'end'));
    if (lineStart === null) continue;

    const spans = leafSpans(inner);
    const words = [];
    let text = '';

    for (const span of spans) {
      const wStart = parseTtmlTime(attr(span.attrs, 'begin'));
      const wEnd = parseTtmlTime(attr(span.attrs, 'end'));
      const wText = decodeEntities(span.text).replace(/\s+/g, ' ');
      const pre = decodeEntities(span.pre).replace(/\s+/g, ' ');
      if (!wText.trim()) { text += pre + wText; continue; }
      text += pre + wText;
      if (wStart !== null) {
        words.push({ start: wStart, end: wEnd === null ? null : wEnd, text: wText.trim() });
      }
    }

    if (!spans.length) {
      text = decodeEntities(inner.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ');
    }
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) continue;

    if (lineEnd === null || lineEnd <= lineStart) {
      lineEnd = words.length
        ? Math.max(lineStart + 0.4, words[words.length - 1].end ?? lineStart + 0.4)
        : lineStart + 4;
    }

    if (words.length) {
      sawWords = true;
      closeWordEnds(words, lineEnd);
      lines.push({ start: lineStart, end: lineEnd, text, words });
    } else {
      lines.push({ start: lineStart, end: lineEnd, text, words: null });
    }
  }

  if (!lines.length) return null;
  lines.sort((a, b) => a.start - b.start);

  return emptyModel({
    source: meta.source || 'ttml',
    precision: sawWords || /word/i.test(timingAttr || '') ? (sawWords ? 'word' : 'line') : 'line',
    wordSource: sawWords ? 'native' : null,
    timingConfidence: sawWords ? 'high' : 'medium',
    attribution: meta.attribution || null,
    lines,
  });
}

// ---------------------------------------------------------------------------
// Word tokenisation + the syllable estimator (tier 4a)
// ---------------------------------------------------------------------------

const RE_HANGUL = /[가-힣]/;
const RE_HAN = /[㐀-䶿一-鿿豈-﫿]/;
const RE_KANA = /[぀-ヿ]/;
const RE_DEVANAGARI = /[ऀ-ॿ]/;
const RE_ARABIC = /[؀-ۿݐ-ݿ]/;

// Kana that attach to the preceding mora rather than forming their own.
const SMALL_KANA = /[ぁぃぅぇぉゃゅょゎァィゥェォャュョヮ]/;

export function countSyllables(token) {
  const word = token.replace(/[^\p{L}\p{N}ऀ-ॿ؀-ۿ]/gu, '');
  if (!word) return 1;

  // Hangul: every precomposed block is exactly one syllable.
  if (RE_HANGUL.test(word)) return Math.max(1, (word.match(/[가-힣]/g) || []).length);
  // Han: one character, one syllable.
  if (RE_HAN.test(word)) return Math.max(1, (word.match(/[㐀-䶿一-鿿豈-﫿]/g) || []).length);
  // Kana: count morae — small kana attach backwards, っ and ー stand alone.
  if (RE_KANA.test(word)) {
    let n = 0;
    for (const ch of word) {
      if (!RE_KANA.test(ch)) continue;
      if (SMALL_KANA.test(ch)) continue;
      n++;
    }
    return Math.max(1, n);
  }
  if (RE_DEVANAGARI.test(word)) return countDevanagariSyllables(word);
  // Unvocalised Arabic/Urdu writes no short vowels, so characters is the only
  // honest signal available without a pronunciation dictionary.
  if (RE_ARABIC.test(word)) return Math.max(1, Math.round(word.length / 2.6));

  return countEnglishSyllables(word);
}

function countDevanagariSyllables(word) {
  const VIRAMA = '्';
  const MATRAS = /[ा-ौॢॣॕॖॗ]/;
  const INDEPENDENT_VOWELS = /[ऄ-औॠॡॲ-ॷ]/;
  const CONSONANTS = /[क-हक़-य़ॹ-ॿ]/;

  let n = 0;
  const chars = Array.from(word);
  for (let k = 0; k < chars.length; k++) {
    const ch = chars[k];
    if (INDEPENDENT_VOWELS.test(ch)) { n++; continue; }
    if (MATRAS.test(ch)) { n++; continue; }
    if (CONSONANTS.test(ch)) {
      // A bare consonant carries the inherent 'a' unless a matra follows (already
      // counted above) or a virama kills it.
      const next = chars[k + 1];
      if (next === VIRAMA) { k++; continue; }
      if (next && MATRAS.test(next)) continue;
      n++;
    }
  }
  return Math.max(1, n);
}

const EN_VOWELS = /[aeiouy]+/g;

function countEnglishSyllables(word) {
  const w = word.toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return 1;
  if (w.length <= 3) return 1;
  let stripped = w
    .replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '')
    .replace(/^y/, '');
  const groups = stripped.match(EN_VOWELS);
  let n = groups ? groups.length : 0;
  // Hiatus the vowel-group rule swallows ("media"), minus the -tion/-cious
  // family where the same letter pair is a single syllable ("nation").
  if (/(ia|eo|ua)/.test(w) && !/(cia|tia|sio|tio|cio|cious|tious)/.test(w)) n++;
  return Math.max(1, n);
}

// Function words are rushed hard by singers; a fixed small share beats a
// syllable-proportional one for these specifically.
const FUNCTION_WORDS = new Set([
  'the', 'a', 'an', 'of', 'and', 'to', 'in', 'is', 'it', 'on', 'at', 'as', 'or',
  'be', 'so', 'if', 'my', 'me', 'we', 'he', 'i', "i'm", 'you', 'your', 'that',
  'this', 'but', 'for', 'with', 'was', 'are', "it's", 'do', 'no', 'oh',
]);

// Long/tense vowels and diphthongs sustain; schwa-ish clusters do not.
const LONG_VOWEL = /(ee|oo|ay|ai|ou|igh|ea|oa|ie|ow|aw|oe)/i;

export function tokenizeLine(text) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  // Scripts written without spaces sweep far better per character than as one
  // undifferentiated blob.
  if (!/\s/.test(trimmed) && (RE_HAN.test(trimmed) || RE_KANA.test(trimmed) || RE_HANGUL.test(trimmed))) {
    return Array.from(trimmed).map((ch) => ({ text: ch, sep: '' }));
  }
  const parts = trimmed.split(/(\s+)/);
  const out = [];
  let pendingSep = '';
  for (const part of parts) {
    if (!part) continue;
    if (/^\s+$/.test(part)) { pendingSep = ' '; continue; }
    out.push({ text: part, sep: out.length ? pendingSep || ' ' : '' });
    pendingSep = '';
  }
  return out;
}

/**
 * Fills in per-word timings for any line that has none, distributing the line's
 * own [start, end) across its tokens. Everything here is a weighting heuristic
 * from §2.5 of the plan; the point is not exactness but that the sweep stops
 * being uniform-across-pixels, which is what actually reads as wrong.
 */
export function estimateWordTimings(model, opts = {}) {
  if (!model || !model.lines || !model.lines.length) return model;
  if (model.precision === 'plain') return model;

  const maxWord = opts.maxWordDuration ?? 1.2;
  let estimatedAny = false;

  for (const line of model.lines) {
    if (line.words && line.words.length) continue;
    const tokens = tokenizeLine(line.text);
    if (!tokens.length) { line.words = []; continue; }

    const span = Math.max(0.2, line.end - line.start);

    // 1. Reserve dead time for punctuation pauses before anything is shared out.
    let reserved = 0;
    const pauseAfter = tokens.map((t, idx) => {
      if (idx === tokens.length - 1) return 0;
      if (/[.?!]["')\]]?$/.test(t.text)) return 0.22;
      if (/[,;:—–-]["')\]]?$/.test(t.text)) return 0.15;
      return 0;
    });
    for (const p of pauseAfter) reserved += p;
    if (reserved > span * 0.35) {
      const scale = (span * 0.35) / reserved;
      for (let k = 0; k < pauseAfter.length; k++) pauseAfter[k] *= scale;
      reserved = span * 0.35;
    }

    // 2. Weight each token.
    const weights = tokens.map((t, idx) => {
      const bare = t.text.replace(/[^\p{L}\p{N}'’]/gu, '').toLowerCase();
      let w = countSyllables(t.text);
      if (FUNCTION_WORDS.has(bare)) w = Math.min(w, 0.55);
      if (LONG_VOWEL.test(bare)) w *= 1.25;
      if (idx === tokens.length - 1) w *= 1.6; // line-final elongation
      return Math.max(0.25, w);
    });

    const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
    const payable = Math.max(0.15, span - reserved);

    // 3. Lay the words out, clamping any single word and banking the surplus.
    let cursor = line.start;
    let surplus = 0;
    const words = [];
    for (let k = 0; k < tokens.length; k++) {
      let dur = (weights[k] / totalWeight) * payable;
      if (dur > maxWord) { surplus += dur - maxWord; dur = maxWord; }
      const start = cursor;
      const end = start + dur;
      words.push({ start, end, text: tokens[k].text });
      cursor = end + pauseAfter[k];
    }

    // 4. The surplus becomes an explicit tail on the final word rather than one
    //    word crawling across an instrumental gap.
    if (words.length) {
      const last = words[words.length - 1];
      last.end = Math.min(line.end, last.end + surplus);
      if (last.end <= last.start) last.end = last.start + 0.2;
    }

    line.words = words;
    estimatedAny = true;
  }

  if (estimatedAny) {
    model.wordSource = model.wordSource === 'native' ? 'mixed' : 'estimated';
    if (model.precision === 'line') model.precision = 'line';
  }
  return model;
}

// Plain sources have no anchors. When duration is trustworthy enough to be
// useful, assign conservative line windows before running the word estimator.
// This is explicitly low-confidence: it makes line scrolling usable but never
// authorizes karaoke-style word emphasis.
export function estimatePlainTimings(model, durationSec) {
  if (!model?.lines?.length || model.precision !== 'plain') return model;
  if (!(durationSec > 8)) {
    model.lines.forEach((line, index) => { line.start = index * 4; line.end = index * 4 + 3.8; });
    model.precision = 'line';
    model.wordSource = null;
    model.timingConfidence = 'low';
    return model;
  }
  const intro = Math.min(12, Math.max(1.5, durationSec * 0.055));
  const outro = Math.min(8, Math.max(1, durationSec * 0.035));
  const usable = Math.max(2, durationSec - intro - outro);
  const weights = model.lines.map((line) => {
    const tokens = tokenizeLine(line.text);
    const syllables = tokens.reduce((sum, token) => sum + countSyllables(token.text), 0);
    return Math.max(1, syllables + Math.sqrt(line.text.length) * 0.35);
  });
  const total = weights.reduce((sum, value) => sum + value, 0) || 1;
  let cursor = intro;
  model.lines.forEach((line, index) => {
    const share = usable * (weights[index] / total);
    line.start = cursor;
    line.end = Math.min(durationSec - outro, cursor + Math.max(0.8, share));
    cursor = line.end;
  });
  model.precision = 'line';
  model.wordSource = null;
  model.timingConfidence = 'low';
  return model;
}

// Final pass before the model is handed to the renderer: sort, de-overlap, and
// apply the source's own [offset:] tag. Rendering-time offsets (user latency
// slider, early bias) are applied live in the display, not baked in here.
export function finalizeModel(model, durationSec) {
  if (!model || !model.lines) return model;

  if (model.offsetMs) {
    const shift = model.offsetMs / 1000;
    for (const line of model.lines) {
      line.start += shift;
      line.end += shift;
      if (line.words) for (const w of line.words) { w.start += shift; w.end += shift; }
    }
    model.offsetMs = 0;
  }

  model.lines.sort((a, b) => a.start - b.start);

  for (let i = 0; i < model.lines.length; i++) {
    const line = model.lines[i];
    const next = model.lines[i + 1];
    line.start = Math.max(0, durationSec ? Math.min(durationSec, line.start) : line.start);
    line.end = Math.max(0, durationSec ? Math.min(durationSec, line.end) : line.end);
    if (next && line.end > Math.max(0, next.start)) line.end = Math.max(0, next.start);
    if (durationSec && line.end > durationSec + 5) line.end = durationSec;
    if (!(line.end > line.start)) line.end = line.start + 0.4;

    if (line.words && line.words.length) {
      line.words.sort((a, b) => a.start - b.start);
      for (let k = 0; k < line.words.length; k++) {
        const w = line.words[k];
        const nw = line.words[k + 1];
        w.start = Math.max(line.start, Math.min(line.end, w.start));
        w.end = Math.max(line.start, Math.min(line.end, w.end));
        if (nw && w.end > nw.start) w.end = nw.start;
        if (!(w.end > w.start)) w.end = w.start + 0.1;
        w.held = w.end - w.start >= HELD_WORD_S;
      }
    }
  }

  return model;
}
