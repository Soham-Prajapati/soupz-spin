// Canonical metadata used by lookups, history, exports, and Wrapped.

const FEATURE = /\b(?:feat(?:uring)?|ft)\.?\s+/gi;

function collapseLetterRuns(value) {
  return value.replace(/(?:\b[\p{L}\p{N}]\s+){2,}\b[\p{L}\p{N}]\b/gu, (run) =>
    run.replace(/\s+/g, '')
  );
}

export function normalizeTitle(value) {
  if (!value) return null;
  return collapseLetterRuns(String(value))
    .replace(FEATURE, 'feat. ')
    .replace(/\(\s*feat\.\s*([^)]*?)\s*\)/gi, '(feat. $1)')
    .replace(/\[\s*feat\.\s*([^\]]*?)\s*\]/gi, '(feat. $1)')
    .replace(/\s{2,}/g, ' ')
    .trim() || null;
}

export function normalizeArtist(value) {
  if (!value) return null;
  return collapseLetterRuns(String(value))
    .replace(/\s+-\s+Topic$/i, '')
    .replace(FEATURE, 'feat. ')
    .replace(/\s{2,}/g, ' ')
    .trim() || null;
}

export function normalizePlayMetadata(play) {
  return {
    ...play,
    title: normalizeTitle(play?.title),
    artist: normalizeArtist(play?.artist),
    album: play?.album ? String(play.album).replace(/\s{2,}/g, ' ').trim() || null : null,
  };
}

export function playIdentity(play) {
  const normalized = normalizePlayMetadata(play || {});
  return normalized.videoId || `${normalized.title || 'Unknown'}\u0000${normalized.artist || 'Unknown'}`;
}
