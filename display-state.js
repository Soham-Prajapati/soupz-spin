export function exclusiveLyricsMessage(lines, requestedMessage) {
  return Array.isArray(lines) && lines.length ? null : (requestedMessage || null);
}
