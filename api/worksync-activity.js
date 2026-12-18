'use strict';

const { neon } = require('@neondatabase/serverless');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://zjlauzyixseebifyvvvz.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const ROLES = new Set(['admin', 'wfm', 'ops', 'tl', 'user']);

function send(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}
function fail(message, status = 400) {
  const e = new Error(message); e.statusCode = status; throw e;
}
function validUuid(v) {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
}
function requiredText(v, label, max = 120) {
  const s = String(v || '').trim();
  if (!s || s.length > max) fail(`${label} is required.`);
  return s;
}

async function authenticate(req) {
  if (!SUPABASE_ANON_KEY) fail('SUPABASE_ANON_KEY is not configured.', 503);
  const auth = req.headers.authorization || '';
  if (!/^Bearer\s+\S+/i.test(auth)) fail('Sign in to WorkSync first.', 401);
  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: auth }
  });
  if (!userRes.ok) fail('Your WorkSync session is invalid or expired.', 401);
  const user = await userRes.json();
  const profileRes = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=id,employee_id,display_name,role`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: auth }
  });
  if (!profileRes.ok) fail('Unable to verify your WorkSync profile.', 403);
  const profiles = await profileRes.json();
  const profile = profiles[0];
  const role = String(profile?.role || '').toLowerCase();
  if (!profile || !ROLES.has(role)) fail('Your WorkSync role is not authorized for activity tracking.', 403);
  if (role === 'user' && !profile.employee_id) fail('Your profile is not linked to an employee roster record.', 403);

  let branches = [];
  if (role === 'ops') {
    const branchRes = await fetch(`${SUPABASE_URL}/rest/v1/user_branches?profile_id=eq.${encodeURIComponent(user.id)}&select=branch`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: auth }
    });
    if (!branchRes.ok) fail('Unable to verify Operations branch scope.', 403);
    branches = (await branchRes.json()).map(x => x.branch);
  }
  return { user, profile, role, branches };
}

function canReadEmployee(ctx, row) {
  if (ctx.role === 'admin' || ctx.role === 'wfm') return true;
  if (ctx.role === 'user') return String(row.employee_id) === String(ctx.profile.employee_id);
  if (ctx.role === 'ops') return ctx.branches.includes(row.lob);
  if (ctx.role === 'tl') {
    // Current sandbox roster has a text Team Leader field, not a stable TL profile FK.
    return String(row.team_leader || '').trim().toLowerCase() === String(ctx.profile.display_name || '').trim().toLowerCase();
  }
  return false;
}

async function getEmployee(sql, employeeId) {
  const rows = await sql.query(
    'SELECT employee_id, name, lob, team_leader, active FROM public.roster WHERE employee_id=$1 LIMIT 1',
    [employeeId]
  );
  return rows[0] || null;
}
async function assertEmployeeScope(sql, ctx, employeeId, allowSelfOnly = false) {
  if (ctx.role === 'user') {
    if (String(ctx.profile.employee_id) !== String(employeeId)) fail('Agents can only access their own activity.', 403);
  } else if (allowSelfOnly && ctx.role !== 'admin') {
    fail('Only an administrator can perform this action for another employee.', 403);
  } else if (!['admin', 'wfm', 'ops', 'tl'].includes(ctx.role)) {
    fail('Not authorized.', 403);
  }
  const roster = await getEmployee(sql, employeeId);
  if (!roster) fail('Employee was not found in the sandbox roster.', 404);
  if (!roster.active) fail('This employee is inactive.', 409);
  if (!canReadEmployee(ctx, roster)) fail('Employee is outside your authorized scope.', 403);
  return roster;
}

async function listAux(sql) {
  return sql.query(
    `SELECT id, code, label, category, description, sort_order
     FROM public.agent_aux_codes WHERE is_active=TRUE ORDER BY sort_order, label`
  );
}

async function clockIn(sql, ctx, body) {
  if (ctx.role !== 'user') fail('Automatic agent clock-in is only available to agent accounts.', 403);
  const employeeId = ctx.profile.employee_id;
  await assertEmployeeScope(sql, ctx, employeeId);
  const key = validUuid(body.idempotency_key) ? body.idempotency_key : crypto.randomUUID();
  const rows = await sql.query(
    `WITH existing AS (
       SELECT id FROM public.agent_work_sessions
       WHERE employee_id=$1 AND clock_out_at IS NULL LIMIT 1
     ), new_session AS (
       INSERT INTO public.agent_work_sessions
         (employee_id, profile_id, clock_in_at, clock_in_source, clock_in_idempotency_key, client_timezone, client_utc_offset_minutes)
       SELECT $1,$2,clock_timestamp(),'authentication',$3,$4,$5
       WHERE NOT EXISTS (SELECT 1 FROM existing)
       ON CONFLICT DO NOTHING
       RETURNING id, employee_id, clock_in_at
     ), aux AS (
       SELECT id FROM public.agent_aux_codes WHERE code='AVAILABLE' AND is_active=TRUE LIMIT 1
     ), new_interval AS (
       INSERT INTO public.agent_activity_intervals
         (employee_id,session_id,aux_code_id,started_at,start_source,started_by_profile_id,start_event_key)
       SELECT n.employee_id,n.id,a.id,n.clock_in_at,'system',$2,$3
       FROM new_session n CROSS JOIN aux a
       RETURNING id,employee_id,session_id,aux_code_id,started_at
     ), event_row AS (
       INSERT INTO public.agent_activity_events
         (employee_id,session_id,interval_id,aux_code_id,event_type,source,actor_profile_id,occurred_at,idempotency_key,details)
       SELECT i.employee_id,i.session_id,i.id,i.aux_code_id,'clock_in','system',$2,i.started_at,$3,'{}'::jsonb
       FROM new_interval i
       RETURNING id,employee_id,session_id,interval_id
     ), state_row AS (
       INSERT INTO public.agent_activity_state
         (employee_id,session_id,interval_id,current_status,current_aux_code_id,state_since,last_event_id,updated_at)
       SELECT e.employee_id,e.session_id,e.interval_id,'available',i.aux_code_id,i.started_at,e.id,NOW()
       FROM event_row e JOIN new_interval i ON i.id=e.interval_id
       ON CONFLICT(employee_id) DO UPDATE SET
         session_id=EXCLUDED.session_id, interval_id=EXCLUDED.interval_id,
         current_status='available', current_aux_code_id=EXCLUDED.current_aux_code_id,
         state_since=EXCLUDED.state_since,last_event_id=EXCLUDED.last_event_id,updated_at=NOW()
       RETURNING employee_id,session_id,interval_id,current_status,state_since
     )
     SELECT * FROM state_row`,
    [employeeId, ctx.user.id, key, body.timezone || null, Number.isInteger(body.utc_offset_minutes) ? body.utc_offset_minutes : null]
  );
  if (!rows.length) {
    const prior = await sql.query('SELECT id,clock_in_at,clock_out_at FROM public.agent_work_sessions WHERE employee_id=$1 ORDER BY id DESC LIMIT 1',[employeeId]);
    if (prior[0]?.clock_out_at === null) return { already_clocked_in: true, session: prior[0] };
    fail('Clock-in could not be completed. Check that the AVAILABLE AUX code is active and retry.', 409);
  }
  return { success: true, state: rows[0] };
}
async function changeActivity(sql, ctx, body) {
  const employeeId = requiredText(body.employee_id || ctx.profile.employee_id, 'Employee ID', 80);
  await assertEmployeeScope(sql, ctx, employeeId, true);

  const code = requiredText(body.code, 'AUX code', 40).toUpperCase();
  const key = validUuid(body.idempotency_key) ? body.idempotency_key : crypto.randomUUID();

  const codes = await sql.query(
    `SELECT id, code, category FROM public.agent_aux_codes
     WHERE code=$1 AND is_active=TRUE LIMIT 1`,
    [code]
  );
  if (!codes.length) fail('The selected AUX code is unavailable.', 404);

  const rows = await sql.query(
    `WITH current_state AS (
       SELECT s.employee_id,s.session_id,s.interval_id,s.current_aux_code_id,
              s.current_status,s.state_since
       FROM public.agent_activity_state s
       WHERE s.employee_id=$1
     ), current_interval AS (
       UPDATE public.agent_activity_intervals i
       SET ended_at=clock_timestamp(), end_source='agent',
           ended_by_profile_id=$2
       FROM current_state s
       WHERE i.id=s.interval_id AND i.ended_at IS NULL
       RETURNING i.id,i.employee_id,i.session_id,i.aux_code_id,i.started_at
     ), ended_event AS (
       INSERT INTO public.agent_activity_events
         (employee_id,session_id,interval_id,aux_code_id,event_type,source,
          actor_profile_id,occurred_at,idempotency_key,details)
       SELECT employee_id,session_id,id,aux_code_id,'activity_end','agent',
              $2,clock_timestamp(),$3,'{}'::jsonb
       FROM current_interval
       RETURNING id
     ), new_interval AS (
       INSERT INTO public.agent_activity_intervals
         (employee_id,session_id,aux_code_id,started_at,start_source,
          started_by_profile_id,start_event_key)
       SELECT s.employee_id,s.session_id,c.id,clock_timestamp(),'agent',$2,$3
       FROM current_state s CROSS JOIN (SELECT id FROM public.agent_aux_codes WHERE code=$4 AND is_active=TRUE) c
       WHERE s.session_id IS NOT NULL
       RETURNING id,employee_id,session_id,aux_code_id,started_at
     ), start_event AS (
       INSERT INTO public.agent_activity_events
         (employee_id,session_id,interval_id,aux_code_id,event_type,source,
          actor_profile_id,occurred_at,idempotency_key,details)
       SELECT employee_id,session_id,id,aux_code_id,'activity_start','agent',
              $2,started_at,$3,jsonb_build_object('code',$4)
       FROM new_interval
       RETURNING id,employee_id,session_id,interval_id,aux_code_id
     ), updated_state AS (
       UPDATE public.agent_activity_state s
       SET interval_id=e.interval_id,current_aux_code_id=e.aux_code_id,
           current_status=c.category,state_since=clock_timestamp(),
           last_event_id=e.id,updated_at=NOW()
       FROM start_event e JOIN public.agent_aux_codes c ON c.id=e.aux_code_id
       WHERE s.employee_id=e.employee_id
       RETURNING s.employee_id,s.session_id,s.interval_id,
                 s.current_status,s.current_aux_code_id,s.state_since
     )
     SELECT * FROM updated_state`,
    [employeeId, ctx.user.id, key, code]
  );

  if (!rows.length) {
    fail('Activity change could not be completed. Verify that the employee is clocked in.', 409);
  }
  return { success: true, state: rows[0] };
}

async function clockOut(sql, ctx, body) {
  const employeeId = requiredText(body.employee_id || ctx.profile.employee_id, 'Employee ID', 80);
  await assertEmployeeScope(sql, ctx, employeeId, true);

  const rows = await sql.query(
    `WITH current_state AS (
       SELECT employee_id,session_id,interval_id,current_aux_code_id
       FROM public.agent_activity_state
       WHERE employee_id=$1
     ), close_interval AS (
       UPDATE public.agent_activity_intervals i
       SET ended_at=clock_timestamp(),end_source='agent',
           ended_by_profile_id=$2
       FROM current_state s
       WHERE i.id=s.interval_id AND i.ended_at IS NULL
       RETURNING i.id,i.employee_id,i.session_id,i.aux_code_id
     ), close_event AS (
       INSERT INTO public.agent_activity_events
         (employee_id,session_id,interval_id,aux_code_id,event_type,source,
          actor_profile_id,occurred_at,idempotency_key,details)
       SELECT employee_id,session_id,id,aux_code_id,'clock_out','agent',
              $2,clock_timestamp(),gen_random_uuid(),'{}'::jsonb
       FROM close_interval
       RETURNING id,employee_id,session_id
     ), close_session AS (
       UPDATE public.agent_work_sessions ws
       SET clock_out_at=clock_timestamp(),clock_out_source='agent',
           clock_out_by_profile_id=$2
       FROM close_event e
       WHERE ws.id=e.session_id AND ws.clock_out_at IS NULL
       RETURNING ws.id,ws.employee_id
     ), update_state AS (
       UPDATE public.agent_activity_state s
       SET session_id=NULL,interval_id=NULL,current_status='logged_out',
           current_aux_code_id=NULL,state_since=NOW(),
           last_event_id=e.id,updated_at=NOW()
       FROM close_event e
       WHERE s.employee_id=e.employee_id
       RETURNING s.employee_id,s.current_status,s.state_since
     )
     SELECT * FROM update_state`,
    [employeeId, ctx.user.id]
  );

  if (!rows.length) {
    const prior = await sql.query(
      `SELECT current_status FROM public.agent_activity_state WHERE employee_id=$1`,
      [employeeId]
    );
    if (prior[0]?.current_status === 'logged_out') {
      return { success: true, already_clocked_out: true };
    }
    fail('Clock-out could not be completed.', 409);
  }
  return { success: true, state: rows[0] };
}

async function getActivity(sql, ctx, body) {
  const employeeId = body.employee_id ? String(body.employee_id) : null;

  if (ctx.role === 'user') {
    const ownId = ctx.profile.employee_id;
    if (employeeId && employeeId !== ownId) fail('Agents can only view their own activity.', 403);
    return getOwnActivity(sql, ownId);
  }

  if (employeeId) {
    const roster = await assertEmployeeScope(sql, ctx, employeeId);
    return getOwnActivity(sql, roster.employee_id);
  }

  let rows = await sql.query(
    `SELECT s.employee_id,r.name,r.lob,r.team_leader,
            s.current_status,s.current_aux_code_id,c.code AS aux_code,
            c.label AS aux_label,s.state_since
     FROM public.agent_activity_state s
     JOIN public.roster r ON r.employee_id=s.employee_id
     LEFT JOIN public.agent_aux_codes c ON c.id=s.current_aux_code_id
     WHERE r.active=TRUE
     ORDER BY r.lob,r.name`
  );

  rows = rows.filter(row => canReadEmployee(ctx, row));
  return { current_activity: rows };
}

async function getOwnActivity(sql, employeeId) {
  const [state, sessions, intervals, events] = await Promise.all([
    sql.query(
      `SELECT s.employee_id,s.session_id,s.interval_id,s.current_status,
              s.current_aux_code_id,c.code AS aux_code,c.label AS aux_label,
              s.state_since
       FROM public.agent_activity_state s
       LEFT JOIN public.agent_aux_codes c ON c.id=s.current_aux_code_id
       WHERE s.employee_id=$1`,
      [employeeId]
    ),
    sql.query(
      `SELECT id,clock_in_at,clock_out_at,clock_in_source,clock_out_source
       FROM public.agent_work_sessions
       WHERE employee_id=$1
       ORDER BY clock_in_at DESC LIMIT 30`,
      [employeeId]
    ),
    sql.query(
      `SELECT i.id,i.session_id,c.code,c.label,i.started_at,i.ended_at,
              i.start_source,i.end_source
       FROM public.agent_activity_intervals i
       JOIN public.agent_aux_codes c ON c.id=i.aux_code_id
       WHERE i.employee_id=$1
       ORDER BY i.started_at DESC LIMIT 100`,
      [employeeId]
    ),
    sql.query(
      `SELECT id,event_type,source,occurred_at,details
       FROM public.agent_activity_events
       WHERE employee_id=$1
       ORDER BY occurred_at DESC LIMIT 100`,
      [employeeId]
    )
  ]);

  return {
    current_activity: state[0] || null,
    sessions,
    intervals,
    events
  };
}
async function manageAux(sql, ctx, body) {
  if (ctx.role !== 'admin') {
    fail('Only administrators can manage AUX codes.', 403);
  }

  const action = requiredText(body.action, 'AUX action', 20);

  if (action === 'create') {
    const code = requiredText(body.code, 'AUX code', 40).toUpperCase();
    const label = requiredText(body.label, 'AUX label', 100);
    const category = requiredText(body.category, 'AUX category', 40);

    const rows = await sql.query(
      `INSERT INTO public.agent_aux_codes
         (code,label,category,description,sort_order,is_active)
       VALUES ($1,$2,$3,$4,$5,TRUE)
       RETURNING id,code,label,category,description,sort_order,is_active`,
      [
        code,
        label,
        category,
        body.description || null,
        Number.isInteger(body.sort_order) ? body.sort_order : 100
      ]
    );

    return { success: true, aux_code: rows[0] };
  }

  if (action === 'update') {
    const id = requiredText(body.id, 'AUX ID', 80);
    const code = requiredText(body.code, 'AUX code', 40).toUpperCase();
    const label = requiredText(body.label, 'AUX label', 100);
    const category = requiredText(body.category, 'AUX category', 40);

    const rows = await sql.query(
      `UPDATE public.agent_aux_codes
       SET code=$2,label=$3,category=$4,description=$5,
           sort_order=$6,is_active=$7,updated_at=NOW()
       WHERE id=$1
       RETURNING id,code,label,category,description,sort_order,is_active`,
      [
        id,
        code,
        label,
        category,
        body.description || null,
        Number.isInteger(body.sort_order) ? body.sort_order : 100,
        body.is_active !== false
      ]
    );

    if (!rows.length) fail('AUX code not found.', 404);
    return { success: true, aux_code: rows[0] };
  }

  fail('Unsupported AUX management action.');
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { error: 'Method not allowed.' });
  }

  try {
    const ctx = await authenticate(req);

    const databaseUrl = process.env.NEON_DATABASE_URL;
    if (!databaseUrl) {
      fail('NEON_DATABASE_URL is not configured.', 503);
    }

    const sql = neon(databaseUrl);
    const body = req.body || {};
    const action = requiredText(body.action, 'Action', 50);

    let result;

    switch (action) {
      case 'list_aux_codes':
        result = await listAux(sql);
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
        result = await getActivity(sql, ctx, body);
        break;

      case 'manage_aux':
        result = await manageAux(sql, ctx, body);
        break;

      default:
        fail('Unsupported activity action.');
    }

    return send(res, 200, { success: true, data: result });
  } catch (error) {
    console.error('[WorkSync Activity API]', error);

    const status = Number.isInteger(error.statusCode)
      ? error.statusCode
      : 500;

    return send(res, status, {
      success: false,
      error: status === 500
        ? 'An unexpected activity tracking error occurred.'
        : error.message
    });
  }
}
