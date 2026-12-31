
'use strict';

const { Pool } = require('pg');
const { randomUUID } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { performance } = require('node:perf_hooks');
const { verifySupabaseAccessToken } = require('./_lib/supabase-jwt');

// Per-request metrics remain isolated across concurrent serverless invocations.
const requestMetricsStorage = new AsyncLocalStorage();

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

// Reuse the PostgreSQL pool across warm Vercel function invocations.
let pool;

function getPool() {
  if (!process.env.SUPABASE_DB_URL) {
    fail('SUPABASE_DB_URL is not configured.', 503);
  }

  if (!pool) {
    pool = new Pool({
      connectionString: process.env.SUPABASE_DB_URL,
      ssl: { rejectUnauthorized: false },
      max: 2,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 10000
    });
  }

  return pool;
}

const sql = {
  async query(queryText, params = []) {
    const metrics = requestMetricsStorage.getStore();
    const acquireStarted = performance.now();
    let client;
    let acquiredAt;

    try {
      client = await getPool().connect();
      acquiredAt = performance.now();
      if (metrics) {
        metrics.dbPoolAcquireCount += 1;
        metrics.dbPoolAcquireMs += acquiredAt - acquireStarted;
      }

      const queryStarted = performance.now();
      const result = await client.query(queryText, params);
      const queryMs = performance.now() - queryStarted;

      if (metrics) {
        metrics.dbQueryCount += 1;
        metrics.dbRowsReturned += Number(result.rowCount) || 0;
        metrics.dbQueryExecutionMs += queryMs;
        metrics.dbSlowestQueryMs = Math.max(metrics.dbSlowestQueryMs, queryMs);
      }

      return result.rows;
    } catch (error) {
      if (metrics && acquiredAt !== undefined) {
        metrics.dbQueryFailures += 1;
        metrics.dbQueryExecutionMs += performance.now() - acquiredAt;
      }
      console.error('[WorkSync Activity SQL]', {
        code: error.code || null,
        severity: error.severity || null,
        message: error.message || 'Database query failed',
        parameterCount: params.length,
        queryStart: String(queryText).replace(/\s+/g, ' ').slice(0, 180)
      });
      throw error;
    } finally {
      if (client) client.release();
      if (metrics && acquiredAt === undefined) {
        metrics.dbPoolAcquireFailed += 1;
        metrics.dbPoolAcquireMs += performance.now() - acquireStarted;
      }
    }
  },

  // Execute a related read set on one checked-out connection. This avoids
  // queuing several independent pool acquisitions for the same Agent request.
  async querySequence(queries) {
    if (!Array.isArray(queries) || queries.length === 0) return [];

    const metrics = requestMetricsStorage.getStore();
    const acquireStarted = performance.now();
    let client;
    let acquiredAt;

    try {
      client = await getPool().connect();
      acquiredAt = performance.now();
      if (metrics) {
        metrics.dbPoolAcquireCount += 1;
        metrics.dbPoolAcquireMs += acquiredAt - acquireStarted;
      }

      const resultSets = [];
      for (const item of queries) {
        const queryText = item.text;
        const params = Array.isArray(item.params) ? item.params : [];
        const queryStarted = performance.now();

        try {
          const result = await client.query(queryText, params);
          const queryMs = performance.now() - queryStarted;
          if (metrics) {
            metrics.dbQueryCount += 1;
            metrics.dbRowsReturned += Number(result.rowCount) || 0;
            metrics.dbQueryExecutionMs += queryMs;
            metrics.dbSlowestQueryMs = Math.max(metrics.dbSlowestQueryMs, queryMs);
          }
          resultSets.push(result.rows);
        } catch (error) {
          if (metrics) {
            metrics.dbQueryFailures += 1;
            metrics.dbQueryExecutionMs += performance.now() - queryStarted;
          }
          console.error('[WorkSync Activity SQL]', {
            code: error.code || null,
            severity: error.severity || null,
            message: error.message || 'Database query failed',
            parameterCount: params.length,
            queryStart: String(queryText).replace(/\s+/g, ' ').slice(0, 180)
          });
          throw error;
        }
      }

      return resultSets;
    } catch (error) {
      if (metrics && acquiredAt === undefined) {
        metrics.dbPoolAcquireFailed += 1;
        metrics.dbPoolAcquireMs += performance.now() - acquireStarted;
      }
      throw error;
    } finally {
      if (client) client.release();
    }
  }
};

const ALLOWED_ROLES = new Set(['admin', 'wfm', 'ops', 'tl', 'user']);

function send(res, status, payload) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(payload);
}

function fail(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
}

function text(value, label, maxLength = 120) {
  const result = String(value ?? '').trim();
  if (!result || result.length > maxLength) {
    fail(`${label} is required.`);
  }
  return result;
}

function uuid(value) {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function requestKey(value) {
  return uuid(value) ? value : randomUUID();
}

async function authenticate(req) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    fail('Supabase authentication environment variables are missing.', 503);
  }

  const authorization = req.headers.authorization || '';

  if (!/^Bearer\s+\S+/i.test(authorization)) {
    fail('Authentication is required.', 401);
  }

  const metrics = requestMetricsStorage.getStore();
  const authVerifyStarted = performance.now();
  const user = await verifySupabaseAccessToken(authorization);
  if (metrics) metrics.authLocalVerifyMs = performance.now() - authVerifyStarted;
  let stageStarted;

  const profileUrl = new URL(`${SUPABASE_URL}/rest/v1/profiles`);
  profileUrl.searchParams.set('id', `eq.${user.id}`);
  profileUrl.searchParams.set(
    'select',
    'id,employee_id,display_name,role'
  );

  stageStarted = performance.now();
  const profileResponse = await fetch(profileUrl, {
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: authorization
    }
  });
  if (metrics) metrics.profileFetchMs = performance.now() - stageStarted;

  if (!profileResponse.ok) {
    fail('Unable to verify your WorkSync profile.', 403);
  }

  stageStarted = performance.now();
  const profiles = await profileResponse.json();
  if (metrics) metrics.profileJsonMs = performance.now() - stageStarted;
  const profile = profiles[0];

  if (!profile) {
    fail('No WorkSync profile is linked to this account.', 403);
  }

  const role = String(profile.role || '').toLowerCase();

  if (!ALLOWED_ROLES.has(role)) {
    fail('Your account role is not authorized.', 403);
  }

  if (role === 'user' && !profile.employee_id) {
    fail('Your profile is not linked to an employee roster record.', 403);
  }

  let branches = [];

  if (role === 'ops') {
    const branchUrl = new URL(`${SUPABASE_URL}/rest/v1/user_branches`);
    branchUrl.searchParams.set('profile_id', `eq.${user.id}`);
    branchUrl.searchParams.set('select', 'branch');

    stageStarted = performance.now();
    const branchResponse = await fetch(branchUrl, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: authorization
      }
    });
    if (metrics) metrics.branchFetchMs = performance.now() - stageStarted;

    if (!branchResponse.ok) {
      fail('Unable to verify Operations branch access.', 403);
    }

    stageStarted = performance.now();
    branches = [...new Set((await branchResponse.json()).map(row => normalizeLob(row.branch)).filter(Boolean))];
    if (!branches.length) fail('No Operations branch access is configured for this account.', 403);
    if (metrics) metrics.branchJsonMs = performance.now() - stageStarted;
  }

  return { user, profile, role, branches };
}

function normalizeLob(value) {
  const raw = String(value || '').trim().toUpperCase();
  if (raw.includes('IGNITE')) return 'IGNITE';
  if (raw.includes('CMIP')) return 'CMIP';
  if (raw.includes('CDI')) return 'CDI';
  if (raw.includes('CCAC')) return 'CCAC';
  return raw;
}

function canReadEmployee(ctx, employee) {
  if (ctx.role === 'admin' || ctx.role === 'wfm') {
    return true;
  }

  if (ctx.role === 'user') {
    return String(employee.employee_id) ===
      String(ctx.profile.employee_id);
  }

  if (ctx.role === 'ops') {
    return ctx.branches.includes(normalizeLob(employee.lob));
  }

  if (ctx.role === 'tl') {
    return String(employee.team_leader || '').trim().toLowerCase() ===
      String(ctx.profile.display_name || '').trim().toLowerCase();
  }

  return false;
}

async function getEmployee(sql, employeeId) {
  const rows = await sql.query(
    `SELECT employee_id, name, lob, team_leader, active
     FROM public.roster
     WHERE employee_id = $1
     LIMIT 1`,
    [employeeId]
  );

  return rows[0] || null;
}

async function assertEmployeeAccess(sql, ctx, employeeId) {
  const employee = await getEmployee(sql, employeeId);

  if (!employee) {
    fail('Employee was not found in the Supabase roster.', 404);
  }

  if (!employee.active) {
    fail('This employee is inactive.', 409);
  }

  if (!canReadEmployee(ctx, employee)) {
    fail('Employee is outside your authorized scope.', 403);
  }

  return employee;
}

function assertSelfOrAdmin(ctx, employeeId) {
  if (ctx.role === 'admin') return;

  if (
    ctx.role !== 'user' ||
    String(ctx.profile.employee_id) !== String(employeeId)
  ) {
    fail('You can only change your own activity.', 403);
  }
}

function statusForCategory(category) {
  const mapping = {
    availability: 'available',
    call: 'on_call',
    break: 'break',
    meal: 'lunch',
    coaching: 'coaching',
    meeting: 'meeting',
    training: 'training',
    back_office: 'back_office',
    personal: 'personal',
    other: 'other'
  };

  const status = mapping[String(category || '').toLowerCase()];

  if (!status) {
    fail('The AUX code has an unsupported activity category.', 409);
  }

  return status;
}

async function listAuxCodes(sql) {
  return sql.query(
    `SELECT id, code, label, category, description, sort_order
     FROM public.agent_aux_codes
     WHERE is_active = TRUE
     ORDER BY sort_order, label`
  );
}

async function clockIn(sql, ctx, body) {
  if (ctx.role !== 'user') {
    fail('Clock-in is available to agent accounts only.', 403);
  }

  const employeeId = ctx.profile.employee_id;
  await assertEmployeeAccess(sql, ctx, employeeId);

  const key = requestKey(body.idempotency_key);

  const rows = await sql.query(
    `WITH locked_state AS (
       SELECT employee_id, session_id
       FROM public.agent_activity_state
       WHERE employee_id = $1
       FOR UPDATE
     ),
     existing_session AS (
       SELECT id, employee_id, clock_in_at
       FROM public.agent_work_sessions
       WHERE employee_id = $1
         AND clock_out_at IS NULL
     ),
     new_session AS (
       INSERT INTO public.agent_work_sessions (
         employee_id, profile_id, clock_in_at,
         clock_in_source, clock_in_idempotency_key,
         client_timezone, client_utc_offset_minutes
       )
       SELECT $1, $2, clock_timestamp(),
              'authentication', $3, $4, $5
       WHERE EXISTS (SELECT 1 FROM locked_state)
         AND NOT EXISTS (SELECT 1 FROM existing_session)
         AND EXISTS (
           SELECT 1 FROM public.agent_aux_codes
           WHERE code = 'AVAILABLE' AND is_active = TRUE
         )
       ON CONFLICT DO NOTHING
       RETURNING id, employee_id, clock_in_at
     ),
     selected_session AS (
       SELECT id, employee_id, clock_in_at
       FROM new_session
       UNION ALL
       SELECT id, employee_id, clock_in_at
       FROM existing_session
       WHERE NOT EXISTS (SELECT 1 FROM new_session)
     ),
     new_interval AS (
       INSERT INTO public.agent_activity_intervals (
         employee_id, session_id, aux_code_id, started_at,
         start_source, started_by_profile_id, start_event_key
       )
       SELECT s.employee_id, s.id, a.id, s.clock_in_at,
              'system', $2, $3
       FROM new_session s
       CROSS JOIN public.agent_aux_codes a
       WHERE a.code = 'AVAILABLE'
         AND a.is_active = TRUE
       RETURNING id, employee_id, session_id, aux_code_id, started_at
     ),
     new_event AS (
       INSERT INTO public.agent_activity_events (
         employee_id, session_id, interval_id, aux_code_id,
         event_type, source, actor_profile_id,
         occurred_at, idempotency_key, details
       )
       SELECT employee_id, session_id, id, aux_code_id,
              'clock_in', 'system', $2,
              started_at, $3, '{}'::jsonb
       FROM new_interval
       RETURNING id, employee_id, session_id, interval_id, aux_code_id
     ),
     update_state AS (
       UPDATE public.agent_activity_state s
       SET session_id = e.session_id,
           interval_id = e.interval_id,
           current_status = 'available',
           current_aux_code_id = e.aux_code_id,
           state_since = NOW(),
           last_event_id = e.id,
           updated_at = NOW()
       FROM new_event e
       WHERE s.employee_id = e.employee_id
       RETURNING s.employee_id, s.session_id, s.interval_id,
                 s.current_status, s.state_since
     )
     SELECT * FROM update_state`,
    [
      employeeId,
      ctx.user.id,
      key,
      body.timezone || null,
      Number.isInteger(body.utc_offset_minutes)
        ? body.utc_offset_minutes
        : null
    ]
  );

  if (rows.length) {
    return { success: true, state: rows[0] };
  }

  const existing = await sql.query(
    `SELECT id, clock_in_at, clock_out_at
     FROM public.agent_work_sessions
     WHERE employee_id = $1
     ORDER BY clock_in_at DESC
     LIMIT 1`,
    [employeeId]
  );

  if (existing[0]?.clock_out_at === null) {
    return {
      success: true,
      already_clocked_in: true,
      session: existing[0]
    };
  }

  fail(
    'Clock-in was not completed. Check that the AVAILABLE AUX code is active and retry.',
    409
  );
}

async function changeActivity(sql, ctx, body) {
  const employeeId = ctx.role === 'user'
    ? ctx.profile.employee_id
    : text(body.employee_id, 'Employee ID', 80);

  assertSelfOrAdmin(ctx, employeeId);
  await assertEmployeeAccess(sql, ctx, employeeId);

  const code = text(body.code, 'AUX code', 40).toUpperCase();
  const startKey = requestKey(body.idempotency_key);
  const endKey = randomUUID();

  const target = await sql.query(
    `SELECT id, code, category
     FROM public.agent_aux_codes
     WHERE code = $1 AND is_active = TRUE
     LIMIT 1`,
    [code]
  );

  if (!target.length) {
    fail('The selected AUX code is not active.', 404);
  }

  const current = await sql.query(
    `SELECT session_id, current_aux_code_id, current_status
     FROM public.agent_activity_state
     WHERE employee_id = $1`,
    [employeeId]
  );

  if (!current.length || !current[0].session_id) {
    fail('The employee does not have an open WorkSync session.', 409);
  }

  if (String(current[0].current_aux_code_id) === String(target[0].id)) {
    return {
      success: true,
      unchanged: true,
      message: 'The employee is already using this AUX code.'
    };
  }

  const newStatus = statusForCategory(target[0].category);

  const rows = await sql.query(
    `WITH locked_state AS (
       SELECT employee_id, session_id, interval_id
       FROM public.agent_activity_state
       WHERE employee_id = $1
         AND session_id IS NOT NULL
       FOR UPDATE
     ),
     closed_interval AS (
       UPDATE public.agent_activity_intervals i
       SET ended_at = clock_timestamp(),
           end_source = $4,
           ended_by_profile_id = $5,
           end_event_key = $6
       FROM locked_state s
       WHERE i.id = s.interval_id
         AND i.ended_at IS NULL
       RETURNING i.id, i.employee_id, i.session_id,
                 i.aux_code_id, i.ended_at
     ),
     end_event AS (
       INSERT INTO public.agent_activity_events (
         employee_id, session_id, interval_id, aux_code_id,
         event_type, source, actor_profile_id,
         occurred_at, idempotency_key, details
       )
       SELECT employee_id, session_id, id, aux_code_id,
              'activity_ended', $4, $5,
              ended_at, $6, '{}'::jsonb
       FROM closed_interval
       RETURNING id
     ),
     new_interval AS (
       INSERT INTO public.agent_activity_intervals (
         employee_id, session_id, aux_code_id, started_at,
         start_source, started_by_profile_id, start_event_key
       )
       SELECT s.employee_id, s.session_id, $2,
              clock_timestamp(), $4, $5, $3
       FROM locked_state s
       JOIN closed_interval old
         ON old.employee_id = s.employee_id
       RETURNING id, employee_id, session_id,
                 aux_code_id, started_at
     ),
     start_event AS (
       INSERT INTO public.agent_activity_events (
         employee_id, session_id, interval_id, aux_code_id,
         event_type, source, actor_profile_id,
         occurred_at, idempotency_key, details
       )
       SELECT employee_id, session_id, id, aux_code_id,
              'activity_started', $4, $5,
              started_at, $3, jsonb_build_object('code', $7::text)
       FROM new_interval
       RETURNING id, employee_id, session_id,
                 interval_id, aux_code_id
     ),
     update_state AS (
       UPDATE public.agent_activity_state s
       SET interval_id = e.interval_id,
           current_aux_code_id = e.aux_code_id,
           current_status = $8,
           state_since = NOW(),
           last_event_id = e.id,
           updated_at = NOW()
       FROM start_event e
       WHERE s.employee_id = e.employee_id
       RETURNING s.employee_id, s.session_id, s.interval_id,
                 s.current_status, s.current_aux_code_id,
                 s.state_since
     )
     SELECT * FROM update_state`,
    [
      employeeId,
      target[0].id,
      startKey,
      ctx.role === 'admin' ? 'admin' : 'agent',
      ctx.user.id,
      endKey,
      code,
      newStatus
    ]
  );

  if (!rows.length) {
    fail('Activity change was not applied. Refresh the current activity and retry.', 409);
  }

  return { success: true, state: rows[0] };
}

async function clockOut(sql, ctx, body) {
  const employeeId = ctx.role === 'user'
    ? ctx.profile.employee_id
    : text(body.employee_id, 'Employee ID', 80);

  assertSelfOrAdmin(ctx, employeeId);
  await assertEmployeeAccess(sql, ctx, employeeId);

  const clockOutKey = requestKey(body.idempotency_key);
  const intervalEndKey = randomUUID();

  const rows = await sql.query(
    `WITH locked_state AS (
       SELECT employee_id, session_id, interval_id
       FROM public.agent_activity_state
       WHERE employee_id = $1
         AND session_id IS NOT NULL
       FOR UPDATE
     ),
     closed_interval AS (
       UPDATE public.agent_activity_intervals i
       SET ended_at = clock_timestamp(),
           end_source = $3,
           ended_by_profile_id = $4,
           end_event_key = $5
       FROM locked_state s
       WHERE i.id = s.interval_id
         AND i.ended_at IS NULL
       RETURNING i.id, i.employee_id, i.session_id,
                 i.aux_code_id, i.ended_at
     ),
     end_event AS (
       INSERT INTO public.agent_activity_events (
         employee_id, session_id, interval_id, aux_code_id,
         event_type, source, actor_profile_id,
         occurred_at, idempotency_key, details
       )
       SELECT employee_id, session_id, id, aux_code_id,
              'activity_ended', $3, $4,
              ended_at, $5, '{}'::jsonb
       FROM closed_interval
       RETURNING employee_id, session_id
     ),
     closed_session AS (
       UPDATE public.agent_work_sessions ws
       SET clock_out_at = clock_timestamp(),
           session_status = CASE
             WHEN $3 = 'admin' THEN 'admin_closed'
             ELSE 'closed'
           END,
           clock_out_source = $3,
           clock_out_idempotency_key = $2
       FROM end_event e
       WHERE ws.id = e.session_id
         AND ws.clock_out_at IS NULL
       RETURNING ws.id, ws.employee_id, ws.clock_out_at
     ),
     clock_event AS (
       INSERT INTO public.agent_activity_events (
         employee_id, session_id, event_type, source,
         actor_profile_id, occurred_at, idempotency_key, details
       )
       SELECT employee_id, id, 'clock_out', $3,
              $4, clock_out_at, $2, '{}'::jsonb
       FROM closed_session
       RETURNING id, employee_id
     ),
     update_state AS (
       UPDATE public.agent_activity_state s
       SET session_id = NULL,
           interval_id = NULL,
           current_status = 'logged_out',
           current_aux_code_id = NULL,
           state_since = NOW(),
           last_event_id = e.id,
           updated_at = NOW()
       FROM clock_event e
       WHERE s.employee_id = e.employee_id
       RETURNING s.employee_id, s.current_status, s.updated_at
     )
     SELECT * FROM update_state`,
    [
      employeeId,
      clockOutKey,
      ctx.role === 'admin' ? 'admin' : 'agent',
      ctx.user.id,
      intervalEndKey
    ]
  );

  if (rows.length) {
    return { success: true, state: rows[0] };
  }

  const existing = await sql.query(
    `SELECT current_status
     FROM public.agent_activity_state
     WHERE employee_id = $1`,
    [employeeId]
  );

  if (existing[0]?.current_status === 'logged_out') {
    return { success: true, already_clocked_out: true };
  }

  fail('Clock-out was not completed. Refresh the activity state and retry.', 409);
}

async function getOwnActivity(sql, employeeId, from, to) {
  const [state, sessions, intervals, events] = await sql.querySequence([
    {
      text: `SELECT s.employee_id, s.session_id, s.interval_id,
                    s.current_status, s.current_aux_code_id,
                    c.code AS aux_code, c.label AS aux_label,
                    s.state_since, s.updated_at
             FROM public.agent_activity_state s
             LEFT JOIN public.agent_aux_codes c
               ON c.id = s.current_aux_code_id
             WHERE s.employee_id = $1`,
      params: [employeeId]
    },
    {
      text: `SELECT id, clock_in_at, clock_out_at,
                    clock_in_source, clock_out_source, session_status
             FROM public.agent_work_sessions
             WHERE employee_id = $1
               AND clock_in_at >= $2
               AND clock_in_at <= $3
             ORDER BY clock_in_at DESC`,
      params: [employeeId, from, to]
    },
    {
      text: `SELECT i.id, i.session_id, c.code, c.label,
                    c.category, i.started_at, i.ended_at,
                    i.start_source, i.end_source
             FROM public.agent_activity_intervals i
             JOIN public.agent_aux_codes c ON c.id = i.aux_code_id
             WHERE i.employee_id = $1
               AND i.started_at >= $2
               AND i.started_at <= $3
             ORDER BY i.started_at DESC`,
      params: [employeeId, from, to]
    },
    {
      text: `SELECT e.id, e.event_type, e.source,
                    e.occurred_at, e.details,
                    c.code AS aux_code, c.label AS aux_label
             FROM public.agent_activity_events e
             LEFT JOIN public.agent_aux_codes c
               ON c.id = e.aux_code_id
             WHERE e.employee_id = $1
               AND e.occurred_at >= $2
               AND e.occurred_at <= $3
             ORDER BY e.occurred_at DESC`,
      params: [employeeId, from, to]
    }
  ]);

  return {
    current_activity: state[0] || null,
    sessions,
    intervals,
    events
  };
}

async function getActivity(sql, ctx, body) {
  const to = body.to ? new Date(body.to) : new Date();
  const from = body.from
    ? new Date(body.from)
    : new Date(to.getTime() - 24 * 60 * 60 * 1000);

  if (
    !Number.isFinite(from.getTime()) ||
    !Number.isFinite(to.getTime()) ||
    from > to
  ) {
    fail('Invalid activity date range.');
  }

  if (ctx.role === 'user') {
    return getOwnActivity(sql, ctx.profile.employee_id, from, to);
  }

  if (body.employee_id) {
    const employee = await assertEmployeeAccess(
      sql,
      ctx,
      text(body.employee_id, 'Employee ID', 80)
    );

    return getOwnActivity(sql, employee.employee_id, from, to);
  }

  // Current state and historical events are independent reads. Run them
  // concurrently so the endpoint pays the slower query duration, not their sum.
  const [rows, history] = await Promise.all([
    sql.query(
      `SELECT s.employee_id, r.name, r.lob, r.team_leader,
              s.current_status, s.current_aux_code_id,
              c.code AS aux_code, c.label AS aux_label,
              s.state_since, s.updated_at
       FROM public.agent_activity_state s
       JOIN public.roster r ON r.employee_id = s.employee_id
       LEFT JOIN public.agent_aux_codes c
         ON c.id = s.current_aux_code_id
       WHERE r.active = TRUE
       ORDER BY r.lob, r.team_leader, r.name`
    ),
    sql.query(
    `SELECT e.employee_id, r.name, r.lob, r.team_leader,
            e.event_type, e.source, e.occurred_at,
            e.details, c.code AS aux_code, c.label AS aux_label
     FROM public.agent_activity_events e
     JOIN public.roster r ON r.employee_id = e.employee_id
     LEFT JOIN public.agent_aux_codes c ON c.id = e.aux_code_id
     WHERE e.occurred_at >= $1
       AND e.occurred_at <= $2
     ORDER BY e.occurred_at DESC
     LIMIT 2000`,
      [from, to]
    )
  ]);

  const agents = rows.filter(row => canReadEmployee(ctx, row));

  return {
    agents,
    history: history.filter(row => canReadEmployee(ctx, row)),
    from: from.toISOString(),
    to: to.toISOString()
  };
}

async function correctActivity(sql, ctx, body) {
  if (ctx.role !== 'admin') {
    fail('Only administrators can correct historical activity.', 403);
  }

  const intervalId = Number(body.interval_id);
  const reason = text(body.reason, 'Correction reason', 1000);

  if (!Number.isSafeInteger(intervalId) || intervalId <= 0) {
    fail('A valid activity interval ID is required.');
  }

  if (reason.length < 5) {
    fail('The correction reason must contain at least five characters.');
  }

  const newStart = new Date(body.started_at);
  const newEnd = body.ended_at ? new Date(body.ended_at) : null;

  if (
    !Number.isFinite(newStart.getTime()) ||
    (newEnd && !Number.isFinite(newEnd.getTime())) ||
    (newEnd && newEnd <= newStart)
  ) {
    fail('The corrected activity times are invalid.');
  }

  const rows = await sql.query(
    `WITH target AS (
       SELECT i.id, i.employee_id, i.session_id,
              i.started_at AS old_start,
              i.ended_at AS old_end
       FROM public.agent_activity_intervals i
       WHERE i.id = $1
       FOR UPDATE
     ),
     corrected AS (
       UPDATE public.agent_activity_intervals i
       SET started_at = $2,
           ended_at = $3
       FROM target t
       WHERE i.id = t.id
         AND i.ended_at IS NOT NULL
         AND $3 IS NOT NULL
         AND NOT EXISTS (
           SELECT 1
           FROM public.agent_activity_intervals other
           WHERE other.employee_id = i.employee_id
             AND other.id <> i.id
             AND other.started_at < $3
             AND COALESCE(other.ended_at, 'infinity'::timestamptz) > $2
         )
       RETURNING i.id, i.employee_id, i.session_id,
                 i.started_at, i.ended_at
     ),
     audit_row AS (
       INSERT INTO public.agent_activity_audit (
         employee_id, session_id, interval_id, action,
         reason, before_values, after_values, admin_profile_id
       )
       SELECT c.employee_id, c.session_id, c.id,
              'correct_interval', $4,
              jsonb_build_object(
                'started_at', t.old_start,
                'ended_at', t.old_end
              ),
              jsonb_build_object(
                'started_at', c.started_at,
                'ended_at', c.ended_at
              ),
              $5
       FROM corrected c
       JOIN target t ON t.id = c.id
       RETURNING id
     ),
     correction_event AS (
       INSERT INTO public.agent_activity_events (
         employee_id, session_id, interval_id,
         event_type, source, actor_profile_id,
         occurred_at, idempotency_key, details
       )
       SELECT c.employee_id, c.session_id, c.id,
              'admin_correction', 'admin', $5,
              NOW(), $6,
              jsonb_build_object('reason', $4, 'audit_id', a.id)
       FROM corrected c
       CROSS JOIN audit_row a
       RETURNING id, employee_id
     )
     SELECT c.id, c.employee_id, c.started_at, c.ended_at
     FROM corrected c
     JOIN correction_event e ON e.employee_id = c.employee_id`,
    [
      intervalId,
      newStart,
      newEnd,
      reason,
      ctx.user.id,
      randomUUID()
    ]
  );

  if (!rows.length) {
    fail(
      'Correction was not applied. Only closed intervals can be corrected, and intervals must not overlap.',
      409
    );
  }

  return { success: true, corrected_interval: rows[0] };
}

const AUX_CATEGORIES = new Set([
  'availability',
  'call',
  'break',
  'meal',
  'coaching',
  'meeting',
  'training',
  'back_office',
  'personal',
  'other'
]);

async function manageAux(sql, ctx, body) {
  if (ctx.role !== 'admin') {
    fail('Only administrators can manage AUX definitions.', 403);
  }

  const action = text(body.aux_action, 'AUX action', 20);

  if (action === 'list') {
    const codes = await sql.query(
      `SELECT id, code, label, category, description,
              sort_order, is_active, created_at, updated_at
       FROM public.agent_aux_codes
       ORDER BY sort_order, label`
    );

    return { codes };
  }

  if (!['create', 'update'].includes(action)) {
    fail('Unsupported AUX management action.');
  }

  const code = text(body.code, 'AUX code', 40).toUpperCase();
  const label = text(body.label, 'AUX label', 80);
  const category = text(body.category, 'AUX category', 30);

  if (!AUX_CATEGORIES.has(category)) {
    fail('Invalid AUX category.');
  }

  const description = body.description
    ? String(body.description).trim()
    : null;

  const sortOrder = Number.isInteger(Number(body.sort_order))
    ? Number(body.sort_order)
    : 100;

  if (action === 'create') {
    const rows = await sql.query(
      `INSERT INTO public.agent_aux_codes (
         code, label, category, description, sort_order,
         created_by_profile_id
       )
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        code,
        label,
        category,
        description,
        sortOrder,
        ctx.user.id
      ]
    );

    return { success: true, aux_code: rows[0] };
  }

  const rows = await sql.query(
    `UPDATE public.agent_aux_codes
     SET code = $1,
         label = $2,
         category = $3,
         description = $4,
         sort_order = $5,
         is_active = $6,
         updated_at = NOW()
     WHERE id = $7
     RETURNING *`,
    [
      code,
      label,
      category,
      description,
      sortOrder,
      body.is_active !== false,
      Number(body.id)
    ]
  );

  if (!rows.length) {
    fail('AUX code was not found.', 404);
  }

  return { success: true, aux_code: rows[0] };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, {
      success: false,
      error: 'Method not allowed.'
    });
  }

  const origin = req.headers.origin;
  const host = req.headers.host;

  if (origin && host) {
    try {
      if (new URL(origin).host !== host) {
        return send(res, 403, {
          success: false,
          error: 'Cross-origin requests are not allowed.'
        });
      }
    } catch {
      return send(res, 403, {
        success: false,
        error: 'Invalid request origin.'
      });
    }
  }

  const metrics = {
    requestId: randomUUID(),
    startedAt: performance.now(),
    authLocalVerifyMs: 0,
    profileFetchMs: 0,
    profileJsonMs: 0,
    branchFetchMs: 0,
    branchJsonMs: 0,
    dbQueryCount: 0,
    dbQueryFailures: 0,
    dbRowsReturned: 0,
    dbPoolAcquireMs: 0,
    dbPoolAcquireCount: 0,
    dbQueryExecutionMs: 0,
    dbSlowestQueryMs: 0,
    dbPoolAcquireFailed: 0,
    action: 'unresolved',
    role: 'unknown',
    status: 200
  };

  res.setHeader('X-WorkSync-Request-ID', metrics.requestId);

  return requestMetricsStorage.run(metrics, async () => {
    try {
      const ctx = await authenticate(req);
      metrics.role = ctx.role;

      const bodyStarted = performance.now();
      const body = typeof req.body === 'string'
        ? JSON.parse(req.body || '{}')
        : (req.body || {});
      metrics.bodyParseMs = performance.now() - bodyStarted;

      const action = text(body.action, 'Action', 50);
      metrics.action = action;

      let result;
      const actionStarted = performance.now();

      switch (action) {
        case 'list_aux_codes':
          result = {
            codes: await listAuxCodes(sql)
          };
          break;

        case 'clock_in':
          result = await clockIn(sql, ctx, body);
          break;

        case 'change_activity':
          result = await changeActivity(sql, ctx, body);
          break;

        case 'clock_out':
          result = await clockOut(sql, ctx, body);
          break;

        case 'get_activity':
        case 'list_activity':
          result = await getActivity(sql, ctx, body);
          break;

        case 'manage_aux':
          result = await manageAux(sql, ctx, body);
          break;

        case 'admin_correct_activity':
          result = await correctActivity(sql, ctx, body);
          break;

        default:
          fail(`Unsupported activity action: ${action}`);
      }

      metrics.actionMs = performance.now() - actionStarted;
      return send(res, 200, {
        success: true,
        ...result
      });

    } catch (error) {
      metrics.status = Number(error.statusCode) || 500;
      console.error('[WorkSync Activity API]', {
        message: error.message || String(error),
        code: error.code || null,
        statusCode: error.statusCode || null
      });

      const status = Number(error.statusCode) || 500;
      return send(res, status, {
        success: false,
        error: status >= 500
          ? 'An activity tracking server error occurred.'
          : error.message
      });

    } finally {
      const totalMs = performance.now() - metrics.startedAt;
      console.info('[WorkSync Activity Perf]', {
        request_id: metrics.requestId,
        action: metrics.action,
        role: metrics.role,
        status: metrics.status,
        total_ms: Number(totalMs.toFixed(2)),
        auth_local_verify_ms: Number(metrics.authLocalVerifyMs.toFixed(2)),
        profile_fetch_ms: Number(metrics.profileFetchMs.toFixed(2)),
        profile_json_ms: Number(metrics.profileJsonMs.toFixed(2)),
        branch_fetch_ms: Number(metrics.branchFetchMs.toFixed(2)),
        branch_json_ms: Number(metrics.branchJsonMs.toFixed(2)),
        body_parse_ms: Number((metrics.bodyParseMs || 0).toFixed(2)),
        action_ms: Number((metrics.actionMs || 0).toFixed(2)),
        db_query_count: metrics.dbQueryCount,
        db_query_failures: metrics.dbQueryFailures,
        db_rows_returned: metrics.dbRowsReturned,
        db_pool_acquire_total_ms: Number(metrics.dbPoolAcquireMs.toFixed(2)),
        db_pool_acquire_count: metrics.dbPoolAcquireCount,
        db_query_execution_total_ms: Number(metrics.dbQueryExecutionMs.toFixed(2)),
        db_slowest_query_ms: Number(metrics.dbSlowestQueryMs.toFixed(2)),
        db_pool_acquire_failed: metrics.dbPoolAcquireFailed
      });
    }
  });
};
