import { historyCsv } from './wrapped-export.js';

const $ = (id) => document.getElementById(id);

const period = $('period');
const empty = $('empty');
const report = $('report');
let currentPlays = [];

function duration(ms) {
  const minutes = Math.round((Number(ms) || 0) / 60000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function countBy(items, keyFn, valueFn = () => 1) {
  const map = new Map();
  for (const item of items) {
    const key = keyFn(item) || 'Unknown';
    map.set(key, (map.get(key) || 0) + valueFn(item));
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1]);
}

function addRankedList(target, rows, detailFn, limit = 7) {
  target.replaceChildren();
  for (const [label, value, detail] of rows.slice(0, limit)) {
    const li = document.createElement('li');
    const text = document.createElement('div');
    const strong = document.createElement('strong');
    const small = document.createElement('small');
    const metric = document.createElement('span');
    strong.textContent = label;
    small.textContent = detail || '';
    metric.textContent = detailFn(value);
    text.append(strong, small);
    li.append(text, metric);
    target.append(li);
  }
}

function render(plays) {
  currentPlays = plays;
  empty.hidden = plays.length > 0;
  report.hidden = plays.length === 0;
  if (!plays.length) return;

  const totalMs = plays.reduce((sum, play) => sum + (Number(play.msPlayed) || 0), 0);
  const artists = countBy(plays, (p) => p.artist, (p) => Number(p.msPlayed) || 0);
  const artistPlays = new Map(countBy(plays, (p) => p.artist));
  const tracks = countBy(plays, (p) => `${p.title || 'Unknown'}\u0000${p.artist || 'Unknown'}`);

  $('totalTime').textContent = duration(totalMs);
  $('totalPlays').textContent = plays.length.toLocaleString();
  $('artistCount').textContent = artists.length.toLocaleString();
  $('trackCount').textContent = tracks.length.toLocaleString();
  $('topArtist').textContent = artists[0]?.[0] || 'Unknown';
  $('topArtistDetail').textContent = `${duration(artists[0]?.[1] || 0)} across ${artistPlays.get(artists[0]?.[0]) || 0} plays`;

  addRankedList(
    $('artists'),
    artists.map(([artist, ms]) => [artist, ms, `${artistPlays.get(artist) || 0} plays`]),
    duration
  );
  addRankedList(
    $('tracks'),
    tracks.map(([key, count]) => {
      const [title, artist] = key.split('\u0000');
      return [title, count, artist];
    }),
    (count) => `${count}×`,
    Number.POSITIVE_INFINITY
  );

  const histogram = new Array(24).fill(0);
  for (const play of plays) histogram[new Date(play.startedAt).getHours()]++;
  const max = Math.max(...histogram, 1);
  const peak = histogram.indexOf(Math.max(...histogram));
  $('peakHour').textContent = `Peak: ${String(peak).padStart(2, '0')}:00`;
  $('hours').replaceChildren(...histogram.map((count, hour) => {
    const bar = document.createElement('div');
    bar.className = 'hour';
    bar.dataset.hour = String(hour).padStart(2, '0');
    bar.style.height = `${Math.max(2, (count / max) * 100)}%`;
    bar.title = `${hour}:00 — ${count} plays`;
    return bar;
  }));

  $('recent').replaceChildren(...plays.slice(-12).reverse().map((play) => {
    const row = document.createElement('div');
    row.className = 'recent-row';
    const title = document.createElement('strong');
    const when = document.createElement('span');
    title.textContent = `${play.title || 'Unknown'} — ${play.artist || 'Unknown'}`;
    when.textContent = new Date(play.startedAt).toLocaleString();
    row.append(title, when);
    return row;
  }));
}

async function load() {
  const days = Number(period.value);
  const since = days ? Date.now() - days * 86400000 : 0;
  try {
    const result = await chrome.runtime.sendMessage({ type: 'get-history', since });
    render(Array.isArray(result?.plays) ? result.plays : []);
    const migration = result?.migration;
    const migrationEl = $('migration');
    migrationEl.hidden = !migration;
    migrationEl.textContent = migration
      ? `History repair v${migration.version}: ${migration.normalized || 0} metadata rows normalized, ${migration.merged || 0} duplicates merged.`
      : '';
  } catch {
    render([]);
    empty.hidden = false;
    empty.querySelector('h2').textContent = 'Could not read listening history.';
  }
}

async function showBridgeStatus() {
  const el = $('bridge');
  try {
    const status = await chrome.runtime.sendMessage({ type: 'get-bridge-status' });
    if (status?.connected) {
      el.textContent = 'Native bridge connected · SwiftBar controls are live';
      el.className = 'bridge live';
    } else if (status?.lastError) {
      el.textContent = `Native bridge offline · ${status.lastError}`;
      el.className = 'bridge warn';
    } else {
      el.textContent = 'Native bridge waiting for the next now-playing sample';
    }
  } catch {
    el.textContent = 'Native bridge status unavailable';
    el.className = 'bridge warn';
  }
}

function download(name, type, contents) {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

period.addEventListener('change', load);
$('exportJson').addEventListener('click', () => {
  download('soupz-spin-history.json', 'application/json', `${JSON.stringify(currentPlays, null, 2)}\n`);
});
$('exportCsv').addEventListener('click', () => {
  download('soupz-spin-history.csv', 'text/csv', historyCsv(currentPlays));
});

load();
showBridgeStatus();
