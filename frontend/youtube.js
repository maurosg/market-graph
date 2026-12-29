const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'www.youtube-nocookie.com',
]);

const YOUTUBE_EMBED_HOSTS = new Set([
  'www.youtube-nocookie.com',
  'www.youtube.com',
]);

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** Parse YouTube timestamp values like "245", "245s", "4m5s", or "1h2m3s". */
export function parseYouTubeTime(raw) {
  if (!raw) return 0;
  const trimmed = String(raw).trim().toLowerCase();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  if (/^\d+s$/.test(trimmed)) return Number(trimmed.slice(0, -1));
  const match = trimmed.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  if (!match || (!match[1] && !match[2] && !match[3])) return 0;
  return (Number(match[1] ?? 0) * 3600) + (Number(match[2] ?? 0) * 60) + Number(match[3] ?? 0);
}

/** Format seconds into mm:ss or h:mm:ss for compact video links. */
export function formatSeconds(total) {
  const safe = Math.max(0, Math.floor(total));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Extract YouTube video ID and optional start timestamp from a saved note URL. */
export function parseYouTubeUrl(input) {
  const trimmed = String(input || '').trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !YOUTUBE_HOSTS.has(host)) {
    return null;
  }
  const segments = parsed.pathname.split('/').filter(Boolean);
  let videoId = '';
  if (host === 'youtu.be') {
    videoId = segments[0] ?? '';
  } else if (segments[0] === 'watch') {
    videoId = parsed.searchParams.get('v') ?? '';
  } else if (segments.length >= 2 && ['embed', 'shorts', 'live'].includes(segments[0])) {
    videoId = segments[1] ?? '';
  }
  if (!VIDEO_ID_RE.test(videoId)) return null;

  const hashParams = parsed.hash.startsWith('#') ? new URLSearchParams(parsed.hash.slice(1)) : null;
  const startSeconds = parseYouTubeTime(
    parsed.searchParams.get('t')
      ?? parsed.searchParams.get('start')
      ?? hashParams?.get('t'),
  );
  const embed = new URL(`https://www.youtube-nocookie.com/embed/${videoId}`);
  if (startSeconds > 0) embed.searchParams.set('start', String(startSeconds));
  embed.searchParams.set('autoplay', '1');
  embed.searchParams.set('rel', '0');

  const watch = new URL('https://www.youtube.com/watch');
  watch.searchParams.set('v', videoId);
  if (startSeconds > 0) watch.searchParams.set('t', `${startSeconds}s`);

  return {
    videoId,
    startSeconds,
    embedUrl: embed.toString(),
    watchUrl: watch.toString(),
    label: startSeconds > 0 ? `YouTube (${formatSeconds(startSeconds)})` : 'YouTube',
  };
}

/** Verify that an embed URL received from a child frame targets a YouTube embed endpoint. */
export function isYouTubeEmbedUrl(src) {
  try {
    const url = new URL(src);
    if (url.protocol !== 'https:' || !YOUTUBE_EMBED_HOSTS.has(url.hostname.toLowerCase())) return false;
    const segments = url.pathname.split('/').filter(Boolean);
    return segments.length === 2 && segments[0] === 'embed' && VIDEO_ID_RE.test(segments[1]);
  } catch {
    return false;
  }
}
