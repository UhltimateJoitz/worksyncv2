'use strict';

const { Pool } = require('pg');
const { createHash } = require('node:crypto');

// Same-origin relay for Supabase Auth only.
// The public anon/publishable key is supplied by the server environment;
// no service-role key or privileged database credential is used here.
const SUPABASE_URL = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';
let attendancePool;

function getAttendancePool() {
  if (!process.env.SUPABASE_DB_URL) throw new Error('SUPABASE_DB_URL is not configured.');
  if (!attendancePool) {
    attendancePool = new Pool({
      connectionString: process.env.SUPABASE_DB_URL,
      ssl: { rejectUnauthorized: false },
      max: 1,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 1500,
      statement_timeout: 1500
    });
  }
  return attendancePool;
}

function getAuthSessionKey(accessToken) {
  try {
    const part = String(accessToken || '').split('.')[1];
    if (part) {
      const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
      if (typeof claims.session_id === 'string' && claims.session_id) return `session:${claims.session_id}`;
    }
  } catch (_) { /* Use a one-way token fingerprint when session_id is unavailable. */ }
  return `token:${createHash('sha256').update(String(accessToken || '')).digest('hex')}`;
}

async function captureAgentLogin(authPayload) {
  // Record only a successful password login for a linked Agent profile. Refreshes,
  // OTP, recovery, logout, and non-agent accounts do not create attendance rows.
  if (!authPayload || !authPayload.access_token || !authPayload.user?.id) return;
  const sessionKey = getAuthSessionKey(authPayload.access_token);
  await getAttendancePool().query(
    `WITH event_time AS (SELECT clock_timestamp() AS captured_at)
     INSERT INTO public.agent_login_events
       (profile_id, employee_id, auth_session_key, login_date, login_at, login_source)
     SELECT p.id, p.employee_id, $2,
            (event_time.captured_at AT TIME ZONE 'Asia/Manila')::date,
            event_time.captured_at, 'password_login'
     FROM public.profiles p CROSS JOIN event_time
     WHERE p.id = $1
       AND LOWER(COALESCE(p.role, '')) = 'user'
       AND NULLIF(TRIM(COALESCE(p.employee_id, '')), '') IS NOT NULL
     ON CONFLICT (employee_id, login_date) DO NOTHING`,
    [authPayload.user.id, sessionKey]
  );
}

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

    // Prepare the successful Supabase response first. The attendance capture is
    // best-effort and must not delay the user's login response.
    const shouldCaptureLogin = method === 'POST' && upstream.ok &&
      upstreamUrl.pathname === '/auth/v1/token' &&
      upstreamUrl.searchParams.get('grant_type') === 'password';
    let loginCapturePayload = null;
    if (shouldCaptureLogin) {
      try { loginCapturePayload = JSON.parse(responseBody); }
      catch (_) { loginCapturePayload = null; }
    }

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
    res.end(responseBody);

    // The response is flushed before this secondary write begins. Keep the
    // capture best-effort and bounded; never turn a successful Auth response
    // into a failed login because attendance storage is unavailable.
    if (loginCapturePayload) {
      try {
        // captureAgentLogin already has a 1.5s connection and statement timeout.
        // Await it after res.end(): the client response is already sent, while the
        // serverless invocation remains alive long enough to finish the write.
        await captureAgentLogin(loginCapturePayload);
      } catch (_) {
        console.warn('[WorkSync Attendance] Login capture failed; successful sign-in was preserved.');
      }
    }
    return;
  } catch (_) {
    // Do not log request bodies, credentials, tokens, or upstream authorization headers.
    return sendJson(res, 502, { message: 'Supabase Auth is temporarily unreachable. Please retry.', code: 'AUTH_UPSTREAM_UNAVAILABLE' });
  }
};
