export const MIN_PLAY_MS = 30000;

export function qualifiesPlay(play) {
  const listened = Number(play?.msPlayed) || 0;
  const duration = Number(play?.trackDuration) || 0;
  return listened >= MIN_PLAY_MS || (duration > 0 && listened >= duration * 0.5);
}

export function isReplayRestart(play, sample, fallbackDuration = 0) {
  const duration = Number(sample?.duration) || Number(fallbackDuration) || 0;
  const before = Number(play?.lastMediaTime) || 0;
  const after = Number(sample?.currentTime) || 0;
  return !sample?.paused && duration > 0
    && before >= duration * 0.92
    && after < 5
    && before - after > 20;
}
