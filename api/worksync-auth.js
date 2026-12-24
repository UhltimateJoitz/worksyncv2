'use strict';

// Same-origin relay for Supabase Auth only.
// The public anon/publishable key is supplied by the server environment;
// no service-role key or privileged database credential is used here.
const SUPABASE_URL = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';

const ALLOWED_METHODS = {
  '/auth/v1/token': new Set(['POST']),
  '/auth/v1/user': new Set(['GET', 'PUT']),
  '/auth/v1/logout': new Set(['POST']),
  '/auth/v1/verify': new Set(['POST']),
  '/auth/v1/otp': new Set(['POST']),
  '/auth/v1/resend': new Set(['POST']),
  '/auth/v1/recover': new Set(['POST']),
  '/auth/v1/settings': new Set(['GET'])
};

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.end(JSON.stringify(payload));
}

function getRequestBody(req) {
  if (['GET', 'HEAD'].includes(req.method)) return undefined;
  if (req.body === undefined || req.body === null) return undefined;
  if (Buffer.isBuffer(req.body) || typeof req.body === 'string') return req.body;
  return JSON.stringify(req.body);
}

module.exports = async function worksyncAuth(req, res) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    return sendJson(res, 503, { message: 'Supabase Auth proxy is not configured.', code: 'AUTH_PROXY_NOT_CONFIGURED' });
  }

  const method = String(req.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    res.setHeader('Allow', 'GET, POST, PUT, PATCH, DELETE');
    return sendJson(res, 405, { message: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' });
  }

  const requestedPath = typeof req.query?.path === 'string' ? req.query.path : '';
  if (!requestedPath || !requestedPath.startsWith('/auth/v1/')) {
    return sendJson(res, 400, { message: 'Invalid Auth route.', code: 'INVALID_AUTH_ROUTE' });
  }

  let upstreamUrl;
  try {
    upstreamUrl = new URL(requestedPath, SUPABASE_URL);
  } catch (_) {
    return sendJson(res, 400, { message: 'Invalid Auth route.', code: 'INVALID_AUTH_ROUTE' });
  }

  const configuredOrigin = new URL(SUPABASE_URL).origin;
  if (upstreamUrl.origin !== configuredOrigin || !ALLOWED_METHODS[upstreamUrl.pathname]?.has(method)) {
    return sendJson(res, 404, { message: 'Auth route is not available through this endpoint.', code: 'AUTH_ROUTE_NOT_ALLOWED' });
  }

  const headers = new Headers({
    apikey: SUPABASE_ANON_KEY,
    accept: req.headers.accept || 'application/json'
  });
  const forwardHeaders = [
    'authorization',
    'content-type',
    'x-client-info',
    'x-supabase-api-version',
    'x-client-platform',
    'x-client-runtime',
    'x-client-version'
  ];
  for (const name of forwardHeaders) {
    const value = req.headers[name];
    if (typeof value === 'string' && value) headers.set(name, value);
  }

  try {
    const upstream = await fetch(upstreamUrl.toString(), {
      method,
      headers,
      body: getRequestBody(req),
      redirect: 'manual',
      signal: AbortSignal.timeout(15000)
    });

    const responseBody = await upstream.text();
    res.statusCode = upstream.status;
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json; charset=utf-8');
    for (const name of ['retry-after', 'x-supabase-api-version']) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    if (typeof upstream.headers.getSetCookie === 'function') {
      const cookies = upstream.headers.getSetCookie();
      if (cookies.length) res.setHeader('Set-Cookie', cookies);
    }
    return res.end(responseBody);
  } catch (_) {
    // Do not log request bodies, credentials, tokens, or upstream authorization headers.
    return sendJson(res, 502, { message: 'Supabase Auth is temporarily unreachable. Please retry.', code: 'AUTH_UPSTREAM_UNAVAILABLE' });
  }
};
