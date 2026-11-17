import { randomBytes } from 'node:crypto';

/*
 * The embeddable player (/<id>/iframe and /<id>/watch), with Stream's player
 * options as query parameters: autoplay, muted, loop, controls, preload, poster,
 * startTime, primaryColor, letterboxColor. Uses hls.js where Media Source
 * Extensions exist and the browser's own HLS elsewhere (older iPhones).
 */

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const flag = (value: unknown, fallback: boolean) =>
  value === undefined ? fallback : value === '' || value === 'true' || value === '1';

const color = (value: unknown) =>
  typeof value === 'string' && /^(#[0-9a-f]{3,8}|[a-z]{3,20})$/i.test(value) ? value : null;

/** "90", "90s", "1m30s", "1h2m3s" → seconds. */
export function parseStartTime(value: unknown): number {
  if (typeof value !== 'string' || !value) return 0;
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value);
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(value);
  if (!m) return 0;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

export function renderPlayerPage(input: {
  title: string;
  /** e.g. /<id>/manifest/video.m3u8 */
  manifest: string;
  defaultPoster: string;
  query: Record<string, unknown>;
}) {
  const q = input.query;
  const nonce = randomBytes(16).toString('base64');
  const poster =
    typeof q.poster === 'string' && /^https?:\/\//.test(q.poster) ? q.poster : input.defaultPoster;
  const preload = ['none', 'metadata', 'auto'].includes(String(q.preload))
    ? String(q.preload)
    : 'none';
  const attrs = [
    'playsinline',
    flag(q.controls, true) && 'controls',
    flag(q.autoplay, false) && 'autoplay',
    // Browsers only autoplay muted video.
    (flag(q.muted, false) || flag(q.autoplay, false)) && 'muted',
    flag(q.loop, false) && 'loop',
    `preload="${preload}"`,
    `poster="${escapeHtml(poster)}"`,
  ]
    .filter(Boolean)
    .join(' ');
  const settings = JSON.stringify({ src: input.manifest, start: parseStartTime(q.startTime) });

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(input.title)}</title>
<style nonce="${nonce}">
  html, body { margin: 0; height: 100%; background: ${color(q.letterboxColor) ?? '#000'}; overflow: hidden; }
  video { display: block; width: 100%; height: 100%; object-fit: contain; accent-color: ${color(q.primaryColor) ?? 'auto'}; }
</style>
</head>
<body>
<video id="v" ${attrs}></video>
<script src="/_player/hls.min.js"></script>
<script nonce="${nonce}">
  const { src, start } = ${settings.replace(/</g, '\\u003c')};
  const video = document.getElementById('v');
  if (start) video.addEventListener('loadedmetadata', () => { video.currentTime = start; }, { once: true });
  // hls.js wherever Media Source Extensions exist (consistent behaviour, adaptive
  // bitrate); the browser's own HLS only where they don't (older iPhones).
  if (window.Hls && Hls.isSupported()) {
    const hls = new Hls({ startPosition: start || -1 });
    hls.loadSource(src);
    hls.attachMedia(video);
    window.__hls = hls;
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = src;
  }
</script>
</body>
</html>`;
  return { html, nonce };
}
