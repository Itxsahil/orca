import { createRequire } from 'node:module';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import express, { type Request, type Response } from 'express';
import { deliveryPrefix, eq, videos, type Db, type Video } from '@repo/db';
import { env } from '../env';
import { buckets, r2 } from '../storage/r2';
import { renderPlayerPage } from './player-page';
import { TokenError, verifyPlaybackToken } from './tokens';

/*
 * Playback, with Cloudflare Stream's URLs (on PLAYBACK_PUBLIC_URL):
 *   /<id>/manifest/video.m3u8      HLS master playlist
 *   /<id>/manifest/v<n>.m3u8       one rendition (linked from the master)
 *   /<id>/thumbnails/thumbnail.jpg the default thumbnail
 *   /<id>/iframe, /<id>/watch      the player
 * <id> is the video uid, or a signed token (required when requireSignedURLs is on).
 *
 * The delivery bucket stays private: rendition playlists are rewritten so every
 * segment is a presigned R2 URL, and players fetch the video straight from R2.
 */

const ROUTE =
  /^\/([A-Za-z0-9_.-]{32,4096})\/(manifest\/video\.m3u8|manifest\/v(\d{1,2})\.m3u8|manifest\/video\.mpd|thumbnails\/thumbnail\.(?:jpg|jpeg|png)|iframe|watch)\/?$/;

class PlaybackError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/* ─── Allowed origins ────────────────────────────────────────── */

const hostOf = (url: string) => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
};
const trustedHosts = new Set([hostOf(env.PLAYBACK_PUBLIC_URL), hostOf(env.APP_URL)]);

/** Stream's rules: "*.example.com" covers subdomains only; a port must match if given. */
export function originAllowed(patterns: string[], host: string) {
  const hostname = host.split(':')[0]!;
  return patterns.some((raw) => {
    const p = raw
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '');
    if (!p) return false;
    const target = p.includes(':') ? host : hostname;
    const pattern = p;
    if (pattern.startsWith('*.')) return target.endsWith(pattern.slice(1));
    return target === pattern;
  });
}

/** The site asking: Origin (player fetches) or Referer (embeds, same-origin fetches). */
function requesterHost(req: Request) {
  const origin = req.headers.origin;
  if (origin && origin !== 'null') return hostOf(origin);
  const referer = req.headers.referer;
  return referer ? hostOf(referer) : null;
}

function checkOrigin(video: Video, req: Request) {
  if (video.allowedOrigins.length === 0) return;
  const host = requesterHost(req);
  if (host && (trustedHosts.has(host) || originAllowed(video.allowedOrigins, host))) return;
  throw new PlaybackError(403, 'This video cannot be played on this site.');
}

/* ─── Storage ────────────────────────────────────────────────── */

/** Playlists never change after encoding: keep recent ones in memory. */
const playlists = new Map<string, string>();
async function readPlaylist(key: string) {
  const cached = playlists.get(key);
  if (cached !== undefined) return cached;
  const res = await r2.send(new GetObjectCommand({ Bucket: buckets.delivery, Key: key }));
  const text = await res.Body!.transformToString();
  playlists.set(key, text);
  if (playlists.size > 2000) playlists.delete(playlists.keys().next().value!);
  return text;
}

/** Presigned URLs must outlast watching the whole video, paused breaks included. */
const urlLifetime = (video: Video) =>
  Math.min(7 * 24 * 3600, 6 * 3600 + Math.ceil((video.duration ?? 0) * 3));

const presign = (key: string, expiresIn: number) =>
  getSignedUrl(r2, new GetObjectCommand({ Bucket: buckets.delivery, Key: key }), { expiresIn });

/* ─── Router ─────────────────────────────────────────────────── */

const require = createRequire(import.meta.url);
const hlsJsPath = require.resolve('hls.js/dist/hls.min.js');

export function createPlaybackRouter(db: Db) {
  const router = express.Router();

  router.get('/_player/hls.min.js', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(hlsJsPath);
  });

  async function resolveVideo(req: Request, id: string) {
    let uid = id;
    let signed = false;
    let keyOrg: string | null = null;
    if (!/^[0-9a-f]{32}$/.test(id)) {
      try {
        const verified = await verifyPlaybackToken(db, id, {
          ip: req.ip,
          country: env.PLAYBACK_TRUST_CF_IPCOUNTRY
            ? ((req.headers['cf-ipcountry'] as string | undefined) ?? undefined)
            : undefined,
        });
        uid = verified.uid;
        keyOrg = verified.orgId;
        signed = true;
      } catch (err) {
        if (err instanceof TokenError) throw new PlaybackError(401, err.message);
        throw err;
      }
    }
    const [video] = await db.select().from(videos).where(eq(videos.uid, uid)).limit(1);
    // A signing key only works for its own organization's videos.
    if (!video || (keyOrg && keyOrg !== video.orgId)) {
      throw new PlaybackError(404, 'Video not found.');
    }
    if (video.requireSignedUrls && !signed) {
      throw new PlaybackError(401, 'This video requires a signed URL.');
    }
    return video;
  }

  router.use(async (req: Request, res: Response, next) => {
    const match = ROUTE.exec(req.path);
    if (!match || (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS')) {
      return next();
    }
    const [, id, what, variant] = match as unknown as [string, string, string, string | undefined];
    const isPage = what === 'iframe' || what === 'watch';

    // Players on any (allowed) site fetch manifests cross-origin.
    if (!isPage) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Range');
      if (req.method === 'OPTIONS') return void res.status(204).end();
    }

    try {
      const video = await resolveVideo(req, id);
      checkOrigin(video, req);
      const prefix = deliveryPrefix(video.orgId, video.uid);

      if (isPage) {
        const { html, nonce } = renderPlayerPage({
          title: typeof video.meta.name === 'string' ? video.meta.name : 'Video',
          // Root-relative, so the uid or token in the path carries over.
          manifest: `/${id}/manifest/video.m3u8`,
          defaultPoster: `/${id}/thumbnails/thumbnail.jpg`,
          query: req.query as Record<string, unknown>,
        });
        const frameAncestors = video.allowedOrigins.length
          ? video.allowedOrigins
              .flatMap((o) => [`https://${o}`, `http://${o}`])
              .concat(
                [...trustedHosts].filter(Boolean).flatMap((h) => [`https://${h}`, `http://${h}`]),
              )
              .join(' ')
          : '*';
        res.setHeader(
          'Content-Security-Policy',
          [
            "default-src 'none'",
            `script-src 'self' 'nonce-${nonce}'`,
            `style-src 'nonce-${nonce}'`,
            'img-src * data:',
            'media-src * blob:',
            'connect-src *',
            'worker-src blob:',
            `frame-ancestors ${frameAncestors}`,
          ].join('; '),
        );
        res.setHeader('Cache-Control', 'private, no-cache');
        if (video.state !== 'ready') {
          return void res
            .status(200)
            .type('html')
            .send(
              `<!doctype html><meta charset="utf-8"><style nonce="${nonce}">body{margin:0;height:100vh;display:grid;place-items:center;background:#000;color:#aaa;font:14px system-ui,sans-serif}</style><p>This video is still processing.</p>`,
            );
        }
        return void res.status(200).type('html').send(html);
      }

      if (video.state !== 'ready') throw new PlaybackError(404, 'This video is not ready yet.');

      if (what.startsWith('thumbnails/')) {
        res.setHeader('Cache-Control', 'private, max-age=300');
        return void res.redirect(302, await presign(`${prefix}thumbnails/thumbnail.jpg`, 3600));
      }

      if (what === 'manifest/video.mpd') {
        throw new PlaybackError(404, 'DASH is not available yet; use the HLS manifest.');
      }

      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'private, max-age=300');

      if (what === 'manifest/video.m3u8') {
        const master = await readPlaylist(`${prefix}hls/master.m3u8`);
        // v0/index.m3u8 → v0.m3u8, relative so the uid or token carries over.
        return void res.send(master.replace(/^v(\d+)\/index\.m3u8$/gm, 'v$1.m3u8'));
      }

      // One rendition: every file becomes a presigned R2 URL.
      const dir = `${prefix}hls/v${Number(variant)}/`;
      const playlist = await readPlaylist(`${dir}index.m3u8`).catch(() => {
        throw new PlaybackError(404, 'Rendition not found.');
      });
      const ttl = urlLifetime(video);
      const lines = await Promise.all(
        playlist.split('\n').map(async (line) => {
          if (line.startsWith('#EXT-X-MAP:')) {
            const uri = /URI="([^"]+)"/.exec(line)?.[1];
            return uri ? line.replace(uri, await presign(dir + uri, ttl)) : line;
          }
          if (!line || line.startsWith('#')) return line;
          return presign(dir + line.trim(), ttl);
        }),
      );
      res.send(lines.join('\n'));
    } catch (err) {
      if (err instanceof PlaybackError) {
        return void res.status(err.status).type('text/plain').send(err.message);
      }
      console.error('[playback]', err);
      res.status(500).type('text/plain').send('Playback failed.');
    }
  });

  return router;
}
