'use strict';

const crypto = require('node:crypto');

const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
let jwksCache = { keys: null, expiresAt: 0, pending: null };

function unauthorized(message = 'Your WorkSync session is invalid or expired.') {
  const error = new Error(message);
  error.statusCode = 401;
  return error;
}

function decodePart(value) {
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch (_) {
    throw unauthorized();
  }
}

async function getJwks(supabaseUrl, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && jwksCache.keys && jwksCache.expiresAt > now) return jwksCache.keys;
  if (!forceRefresh && jwksCache.pending) return jwksCache.pending;

  jwksCache.pending = (async () => {
    const response = await fetch(`${supabaseUrl}/auth/v1/.well-known/jwks.json`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error(`Supabase signing-key lookup failed (${response.status}).`);
    const payload = await response.json();
    if (!Array.isArray(payload.keys) || !payload.keys.length) throw new Error('Supabase returned no signing keys.');
    jwksCache = { keys: payload.keys, expiresAt: Date.now() + JWKS_CACHE_TTL_MS, pending: null };
    return payload.keys;
  })();

  try {
    return await jwksCache.pending;
  } finally {
    if (jwksCache.pending) jwksCache.pending = null;
  }
}

function verifySignature(signingInput, signature, header, jwk) {
  const alg = header.alg;
  if (alg === 'RS256' && jwk.kty === 'RSA') {
    return crypto.verify('RSA-SHA256', signingInput, crypto.createPublicKey({ key: jwk, format: 'jwk' }), signature);
  }
  if (alg === 'ES256' && jwk.kty === 'EC' && jwk.crv === 'P-256') {
    return crypto.verify('sha256', signingInput, {
      key: crypto.createPublicKey({ key: jwk, format: 'jwk' }),
      dsaEncoding: 'ieee-p1363'
    }, signature);
  }
  throw unauthorized();
}

async function verifySupabaseAccessToken(authorization) {
  const supabaseUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  if (!supabaseUrl) {
    const error = new Error('SUPABASE_URL is not configured.');
    error.statusCode = 503;
    throw error;
  }
  const match = /^Bearer\s+([A-Za-z0-9._~-]+)$/i.exec(String(authorization || ''));
  if (!match) throw unauthorized('Authentication is required.');

  const token = match[1];
  const parts = token.split('.');
  if (parts.length !== 3) throw unauthorized();
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  const header = decodePart(encodedHeader);
  const claims = decodePart(encodedPayload);
  const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`);
  const signature = Buffer.from(encodedSignature, 'base64url');

  if (!header || !claims || typeof header.alg !== 'string' || header.alg === 'none') throw unauthorized();
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(claims.exp) || claims.exp <= now ||
      (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now + 30)) ||
      claims.iss !== `${supabaseUrl}/auth/v1` ||
      !(claims.aud === 'authenticated' || (Array.isArray(claims.aud) && claims.aud.includes('authenticated'))) ||
      typeof claims.sub !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(claims.sub) ||
      claims.role !== 'authenticated') throw unauthorized();

  let valid = false;
  if (header.alg === 'HS256') {
    const secret = process.env.SUPABASE_JWT_SECRET;
    if (!secret) {
      const error = new Error('SUPABASE_JWT_SECRET is required to verify legacy HS256 Supabase tokens locally.');
      error.statusCode = 503;
      throw error;
    }
    const expected = crypto.createHmac('sha256', secret).update(signingInput).digest();
    valid = signature.length === expected.length && crypto.timingSafeEqual(signature, expected);
  } else if (['RS256', 'ES256'].includes(header.alg) && typeof header.kid === 'string') {
    let keys = await getJwks(supabaseUrl);
    let jwk = keys.find(key => key.kid === header.kid && key.alg === header.alg && key.use !== 'enc');
    if (!jwk) {
      keys = await getJwks(supabaseUrl, true);
      jwk = keys.find(key => key.kid === header.kid && key.alg === header.alg && key.use !== 'enc');
    }
    if (!jwk) throw unauthorized();
    try { valid = verifySignature(signingInput, signature, header, jwk); }
    catch (_) { throw unauthorized(); }
  } else {
    throw unauthorized();
  }
  if (!valid) throw unauthorized();

  return {
    id: claims.sub,
    email: typeof claims.email === 'string' ? claims.email : undefined,
    app_metadata: claims.app_metadata || {},
    user_metadata: claims.user_metadata || {},
    role: claims.role
  };
}

module.exports = { verifySupabaseAccessToken };
