'use strict';

const { verifySupabaseAccessToken } = require('./_lib/supabase-jwt');

const Sentry = require('@sentry/node');
if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.VERCEL_ENV || process.env.NODE_ENV || 'preview',
    release: process.env.VERCEL_GIT_COMMIT_SHA || 'worksync-unversioned',
    tracesSampleRate: 0.05,
    sendDefaultPii: false,
    beforeSend(event) {
      if (event.request) {
        delete event.request.data;
        delete event.request.cookies;
        if (event.request.headers) {
          for (const key of Object.keys(event.request.headers)) {
            if (/authorization|cookie|token|apikey/i.test(key)) delete event.request.headers[key];
          }
        }
        if (event.request.url) {
          try { const url = new URL(event.request.url); url.search = ''; url.hash = ''; event.request.url = url.toString(); } catch (_) {}
        }
      }
      return event;
    }
  });
}

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://zjlauzyixseebifyvvvz.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_KEY;
const ACTIVE_WINDOW_MS = 5 * 60 * 1000;

function send(res, status, body) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}
function fail(message, status = 400) {
  const error = new Error(message); error.statusCode = status; throw error;
}
function validUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
async function sbFetch(path, authorization, options = {}) {
  const response = await fetch(`${SUPABASE_URL}${path}`, {
    ...options,
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: authorization,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const raw = await response.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch (_) { data = raw; }
  if (!response.ok) {
    const error = new Error(`Supabase usage request failed (${response.status}).`);
    error.statusCode = response.status >= 500 ? 502 : response.status;
    throw error;
  }
  return data;
}
async function authenticate(req) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) fail('Supabase environment is not configured.', 503);
  const authorization = req.headers.authorization || '';
  if (!/^Bearer\s+\S+/i.test(authorization)) fail('Authentication is required.', 401);
  const user = await verifySupabaseAccessToken(authorization);
  const profiles = await sbFetch(`/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=id,employee_id,display_name,role`, authorization);
  const profile = profiles && profiles[0];
  if (!profile) fail('WorkSync profile could not be verified.', 403);
  const role = String(profile.role || '').toLowerCase();
  if (!['admin', 'wfm', 'ops', 'tl', 'user'].includes(role)) fail('Unauthorized WorkSync role.', 403);
  let lob = null;
  let account = null;
  if (profile.employee_id) {
    const roster = await sbFetch(`/rest/v1/roster?employee_id=eq.${encodeURIComponent(profile.employee_id)}&select=lob,site&limit=1`, authorization);
    if (roster && roster[0]) {
      lob = roster[0].lob || null;
      // Site is not assumed to be an account identifier; account mapping is intentionally unset.
      account = null;
    }
  }
  return { user, profile, role, lob, account, authorization };
}
async function updateSession(ctx, sessionKey, ending = false) {
  const filter = `/rest/v1/worksync_app_sessions?session_key=eq.${encodeURIComponent(sessionKey)}&profile_id=eq.${encodeURIComponent(ctx.user.id)}`;
  const payload = ending
    ? { ended_at: new Date().toISOString(), last_seen_at: new Date().toISOString() }
    : { last_seen_at: new Date().toISOString(), user_role: ctx.role, employee_id: ctx.profile.employee_id || null, lob_key: ctx.lob, account_key: ctx.account };
  return sbFetch(filter, ctx.authorization, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify(payload) });
}
async function startSession(ctx, body) {
  if (!validUuid(body.session_key)) fail('A valid session key is required.');
  const now = new Date().toISOString();
  const payload = {
    session_key: body.session_key,
    profile_id: ctx.user.id,
    employee_id: ctx.profile.employee_id || null,
    user_role: ctx.role,
    account_key: ctx.account,
    lob_key: ctx.lob,
    started_at: now,
    last_seen_at: now,
    ended_at: null,
    client_timezone: typeof body.client_timezone === 'string' ? body.client_timezone.slice(0, 80) : null
  };
  const rows = await sbFetch('/rest/v1/worksync_app_sessions?on_conflict=session_key', ctx.authorization, {
    method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' }, body: JSON.stringify(payload)
  });
  return { session: rows && rows[0] ? { started_at: rows[0].started_at } : null };
}
async function heartbeat(ctx, body) {
  if (!validUuid(body.session_key)) fail('A valid session key is required.');
  const rows = await updateSession(ctx, body.session_key, false);
  if (!rows || !rows.length) fail('Application session was not found. Start a new session.', 404);
  return { last_seen_at: rows[0].last_seen_at };
}
async function endSession(ctx, body) {
  if (!validUuid(body.session_key)) fail('A valid session key is required.');
  const rows = await updateSession(ctx, body.session_key, true);
  return { ended: !!(rows && rows.length) };
}
async function summary(ctx) {
  if (!['admin', 'wfm'].includes(ctx.role)) fail('Usage monitoring is restricted to Admin and WFM.', 403);
  const since = new Date(Date.now() - ACTIVE_WINDOW_MS).toISOString();
  const rows = await sbFetch(`/rest/v1/worksync_app_sessions?select=profile_id,session_key,user_role,account_key,lob_key,last_seen_at,started_at&ended_at=is.null&last_seen_at=gte.${encodeURIComponent(since)}&order=last_seen_at.desc&limit=5000`, ctx.authorization);
  const sessions = Array.isArray(rows) ? rows : [];
  const users = new Set(sessions.map(row => row.profile_id));
  const lobUsers = new Map();
  const roleUsers = new Map();
  const accountUsers = new Map();
  const addUnique = (map, key, profileId) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(profileId);
  };
  for (const row of sessions) {
    addUnique(lobUsers, row.lob_key || 'Unassigned', row.profile_id);
    addUnique(roleUsers, row.user_role || 'Unknown', row.profile_id);
    addUnique(accountUsers, row.account_key || 'Unassigned', row.profile_id);
  }
  const counts = map => Object.fromEntries([...map.entries()].map(([key, set]) => [key, set.size]));
  const byLob = counts(lobUsers);
  const byRole = counts(roleUsers);
  const byAccount = counts(accountUsers);
  return { active_users: users.size, active_sessions: sessions.length, active_window_minutes: 5, by_lob: byLob, by_role: byRole, by_account: byAccount, sampled_at: new Date().toISOString() };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { success: false, error: 'Method not allowed.' });
  }
  try {
    const ctx = await authenticate(req);
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    let result;
    switch (String(body.action || '')) {
      case 'start': result = await startSession(ctx, body); break;
      case 'heartbeat': result = await heartbeat(ctx, body); break;
      case 'end': result = await endSession(ctx, body); break;
      case 'summary': result = await summary(ctx); break;
      default: fail('Unsupported usage action.');
    }
    return send(res, 200, { success: true, ...result });
  } catch (error) {
    const status = Number(error.statusCode) || 500;
    if (status >= 500) Sentry.captureException(error);
    console.error('[WorkSync Usage API]', error.message || error);
    return send(res, status, { success: false, error: status >= 500 ? 'Usage telemetry request failed.' : error.message });
  }
};
