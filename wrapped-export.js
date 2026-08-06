const safeNumber = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;

function ranked(items, keyFn, valueFn = () => 1) {
  const values = new Map();
  for (const item of items) {
    const key = keyFn(item);
    if (!key) continue;
    values.set(key, (values.get(key) || 0) + valueFn(item));
  }
  return [...values.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export function neutralizeSpreadsheetFormula(value) {
  if (typeof value !== 'string') return value;
  // Quoting a CSV cell does not stop Excel/Sheets formula evaluation. Prefix
  // every formula-shaped string, including values hidden behind whitespace or
  // control characters, with a literal apostrophe.
  return /^[\u0000-\u0020]*[=+\-@]/.test(value) ? `'${value}` : value;
}

export function csvCell(value) {
  return `"${String(neutralizeSpreadsheetFormula(value) ?? '').replaceAll('"', '""')}"`;
}

export function historyCsv(plays) {
  const fields = ['startedAt', 'title', 'artist', 'album', 'videoId', 'msPlayed', 'trackDuration', 'completed'];
  const rows = [fields.join(','), ...(plays || []).map((play) => fields.map((field) => csvCell(play[field])).join(','))];
  return `${rows.join('\n')}\n`;
}

function daypart(hour) {
  if (hour < 5) return 'late night';
  if (hour < 12) return 'morning';
  if (hour < 17) return 'afternoon';
  if (hour < 22) return 'evening';
  return 'late night';
}

export function buildWrappedStats(plays, genreRows = [], periodLabel = 'selected period') {
  const rows = Array.isArray(plays) ? plays : [];
  const artistPlays = ranked(rows, (play) => play.artist || 'Unknown');
  const artistMs = new Map(ranked(rows, (play) => play.artist || 'Unknown', (play) => safeNumber(play.msPlayed)));
  const trackPlays = ranked(rows, (play) => `${play.title || 'Unknown'}\u0000${play.artist || 'Unknown'}`);
  const albumPlays = ranked(rows, (play) => play.album || null);
  const monthMs = ranked(rows, (play) => {
    const date = new Date(play.startedAt);
    return Number.isNaN(date.valueOf()) ? null : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
  }, (play) => safeNumber(play.msPlayed));
  const hourCounts = Array.from({ length: 24 }, () => 0);
  const repeatCounts = new Map();
  for (const play of rows) {
    const date = new Date(play.startedAt);
    if (Number.isNaN(date.valueOf())) continue;
    hourCounts[date.getHours()]++;
    const track = `${play.title || 'Unknown'} — ${play.artist || 'Unknown'}`;
    const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}\u0000${track}`;
    repeatCounts.set(key, (repeatCounts.get(key) || 0) + 1);
  }
  const peakHour = hourCounts.indexOf(Math.max(...hourCounts, 0));
  const obsession = [...repeatCounts.entries()].sort((a, b) => b[1] - a[1])[0] || null;

  const artistCounts = new Map(artistPlays);
  const genreWeights = new Map();
  for (const row of genreRows || []) {
    const weight = artistCounts.get(row.artist) || 1;
    for (const genre of Array.isArray(row.genres) ? row.genres : []) {
      genreWeights.set(genre, (genreWeights.get(genre) || 0) + weight);
    }
  }

  return {
    period: periodLabel,
    totalMinutes: Math.round(rows.reduce((sum, play) => sum + safeNumber(play.msPlayed), 0) / 60000),
    countedPlays: rows.length,
    uniqueArtists: artistPlays.length,
    uniqueTracks: trackPlays.length,
    topArtists: artistPlays.slice(0, 5).map(([artist, playsCount]) => ({
      artist,
      plays: playsCount,
      minutes: Math.round((artistMs.get(artist) || 0) / 60000),
    })),
    topTracks: trackPlays.slice(0, 5).map(([key, playsCount]) => {
      const [title, artist] = key.split('\u0000');
      return { title, artist, plays: playsCount };
    }),
    topAlbums: albumPlays.slice(0, 5).map(([album, playsCount]) => ({ album, plays: playsCount })),
    dominantGenres: [...genreWeights.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([genre]) => genre),
    standoutMonth: monthMs[0]?.[0] || null,
    listeningClock: { peakHour, daypart: daypart(peakHour) },
    repeatObsession: obsession ? {
      track: obsession[0].split('\u0000')[1],
      playsInOneDay: obsession[1],
    } : null,
  };
}

export function generateWrappedPrompt(stats) {
  const genres = stats.dominantGenres.length ? stats.dominantGenres.join(', ') : 'genre metadata unavailable';
  const topArtist = stats.topArtists[0]?.artist || 'no dominant artist';
  const topTrack = stats.topTracks[0]
    ? `${stats.topTracks[0].title} — ${stats.topTracks[0].artist}`
    : 'no dominant track';
  const obsession = stats.repeatObsession
    ? `${stats.repeatObsession.track}, ${stats.repeatObsession.playsInOneDay} plays in one day`
    : 'no repeat-obsession signal';

  return `Create a vertical 4:5 editorial music-listening poster background for a private yearly recap.

Source signals (use as visual direction, not text to draw):
- ${stats.totalMinutes} listening minutes across ${stats.countedPlays} counted plays
- dominant artist: ${topArtist}
- dominant track: ${topTrack}
- MusicBrainz genres: ${genres}
- listening character: ${stats.listeningClock.daypart}; ${obsession}

Art direction:
- One loud object: a single abstract, sculptural waveform or orbit at the optical center.
- Everything else quiet: deep ink-black field, warm paper-white highlights, one electric teal accent, and a restrained amber secondary glow.
- Translate the genre mix into material and rhythm without depicting performers, album covers, instruments, or streaming-service UI.
- Use tactile grain, crisp editorial geometry, subtle spectral trails, and controlled depth. Premium independent-magazine finish; serious, intimate, contemporary.
- Reserve a clean headline zone across the upper 22%, a broad empty statistics zone in the lower-left, and five quiet horizontal slots in the lower-right for later HTML/CSS compositing.
- Strong hierarchy at thumbnail size, generous negative space, edge-safe composition, no decorative clutter.

Critical output constraints:
- Background/texture plate only. Do not render any words, letters, numbers, pseudo-text, logos, badges, watermarks, charts, or interface controls.
- Do not show artist likenesses or copyrighted album artwork.
- Do not invent additional listening facts.
- Deliver one polished 4:5 image with the reserved regions genuinely empty and high-contrast enough for real text to be composited later.`;
}
