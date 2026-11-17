import {
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  timingSafeEqual,
  verify,
} from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { eq, streamSigningKeys, type Db } from '@repo/db';
import { env } from '../env';

/*
 * Playback tokens, compatible with Cloudflare Stream's signed URLs: a JWT used in
 * place of the video uid (/<token>/manifest/video.m3u8, /<token>/iframe, ...).
 *
 * - Tokens from POST /stream/:uid/token are signed by the platform (HS256, kid "platform").
 * - Organizations can sign their own with a signing key (RS256, kid = key id) from
 *   POST /stream/keys, exactly like Stream's Option 3.
 *
 * Claims: sub (video uid), exp (at most 24 h ahead), nbf, accessRules.
 */

const PLATFORM_KID = 'platform';
const MAX_LIFETIME_SECONDS = 24 * 60 * 60;

export class TokenError extends Error {}

export interface AccessRule {
  type: 'any' | 'ip.src' | 'ip.geoip.country';
  action: 'allow' | 'block';
  ip?: string[];
  country?: string[];
}

export interface TokenOptions {
  exp?: number;
  nbf?: number;
  accessRules?: AccessRule[];
  downloadable?: boolean;
}

const json64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
const hmac = (data: string) =>
  createHmac('sha256', env.PLAYBACK_TOKEN_SECRET).update(data).digest();

/** A token for one video, signed by the platform (what POST /stream/:uid/token returns). */
export function signPlatformToken(uid: string, options: TokenOptions = {}): string {
  const header = json64({ alg: 'HS256', kid: PLATFORM_KID, typ: 'JWT' });
  const payload = json64({
    sub: uid,
    kid: PLATFORM_KID,
    exp: options.exp ?? now() + 60 * 60,
    ...(options.nbf != null && { nbf: options.nbf }),
    ...(options.accessRules && { accessRules: options.accessRules }),
    ...(options.downloadable != null && { downloadable: options.downloadable }),
  });
  return `${header}.${payload}.${hmac(`${header}.${payload}`).toString('base64url')}`;
}

/**
 * A new signing key, in Stream's response shape: `pem` and `jwk` are base64 of the
 * private key (shown once); only the public key is stored.
 */
export function generateSigningKey() {
  const id = randomBytes(16).toString('hex');
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
  const jwk = { ...privateKey.export({ format: 'jwk' }), kid: id, alg: 'RS256', use: 'sig' };
  return {
    id,
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    pem: Buffer.from(pem).toString('base64'),
    jwk: Buffer.from(JSON.stringify(jwk)).toString('base64'),
  };
}

/** Who is asking: used by accessRules. */
export interface Viewer {
  ip: string | undefined;
  /** 2-letter country, when known (Cloudflare's CF-IPCountry header). */
  country: string | undefined;
}

function normalizeIp(ip: string | undefined) {
  if (!ip) return undefined;
  return ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

function ipMatches(ip: string | undefined, ranges: string[] = []) {
  const addr = normalizeIp(ip);
  const family = addr ? isIP(addr) : 0;
  if (!addr || !family) return false;
  const list = new BlockList();
  for (const range of ranges) {
    const [net, bits] = range.split('/');
    const netFamily = isIP(net ?? '');
    if (!net || !netFamily) continue;
    const type = netFamily === 4 ? 'ipv4' : 'ipv6';
    if (bits === undefined) list.addAddress(net, type);
    else list.addSubnet(net, Number(bits), type);
  }
  return list.check(addr, family === 4 ? 'ipv4' : 'ipv6');
}

/** First matching rule decides; no match means allowed (Stream's semantics). */
function checkAccessRules(rules: unknown, viewer: Viewer) {
  if (rules == null) return;
  if (!Array.isArray(rules) || rules.length > 5) throw new TokenError('Invalid accessRules.');
  for (const rule of rules as AccessRule[]) {
    const matches =
      rule.type === 'any' ||
      (rule.type === 'ip.src' && ipMatches(viewer.ip, rule.ip)) ||
      (rule.type === 'ip.geoip.country' &&
        !!viewer.country &&
        (rule.country ?? []).some((c) => c.toUpperCase() === viewer.country!.toUpperCase()));
    if (matches) {
      if (rule.action === 'block') throw new TokenError('Access denied for this viewer.');
      return;
    }
  }
}

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/**
 * Checks a playback token. Returns the video uid, and the organization of the
 * signing key (null for platform tokens, whose sub is enough).
 */
export async function verifyPlaybackToken(
  db: Db,
  token: string,
  viewer: Viewer,
): Promise<{ uid: string; orgId: string | null }> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new TokenError('Malformed token.');
  const [h, p, s] = parts as [string, string, string];
  let header: { alg?: string; kid?: string };
  let claims: Record<string, unknown>;
  try {
    header = decode(h);
    claims = decode(p);
  } catch {
    throw new TokenError('Malformed token.');
  }
  const kid = header.kid ?? (claims.kid as string | undefined);
  const signature = Buffer.from(s, 'base64url');
  const data = Buffer.from(`${h}.${p}`);
  let orgId: string | null = null;

  // The key decides the algorithm, never the token header (no alg confusion).
  if (kid === PLATFORM_KID) {
    const expected = hmac(`${h}.${p}`);
    if (
      header.alg !== 'HS256' ||
      signature.length !== expected.length ||
      !timingSafeEqual(signature, expected)
    ) {
      throw new TokenError('Invalid token signature.');
    }
  } else {
    if (header.alg !== 'RS256' || !kid || !/^[0-9a-f]{32}$/.test(kid)) {
      throw new TokenError('Invalid token.');
    }
    const [key] = await db
      .select()
      .from(streamSigningKeys)
      .where(eq(streamSigningKeys.id, kid))
      .limit(1);
    if (!key || !verify('RSA-SHA256', data, createPublicKey(key.publicKey), signature)) {
      throw new TokenError('Invalid token signature.');
    }
    orgId = key.orgId;
  }

  const sub = claims.sub;
  if (typeof sub !== 'string' || !/^[0-9a-f]{32}$/.test(sub))
    throw new TokenError('Invalid token subject.');
  // Stream's own tokens carry exp/nbf as strings, so accept numeric strings too.
  const exp = Number(claims.exp);
  if (!Number.isFinite(exp)) throw new TokenError('The token has no expiry.');
  if (exp <= now()) throw new TokenError('The token has expired.');
  if (exp > now() + MAX_LIFETIME_SECONDS + 60) {
    throw new TokenError('Tokens may be valid for at most 24 hours.');
  }
  if (claims.nbf != null && Number(claims.nbf) > now() + 5) {
    throw new TokenError('The token is not valid yet.');
  }
  checkAccessRules(claims.accessRules, viewer);
  return { uid: sub, orgId };
}
