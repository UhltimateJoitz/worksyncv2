'use strict';

const { Pool } = require('pg');
const { randomUUID } = require('node:crypto');
const { verifySupabaseAccessToken } = require('./_lib/supabase-jwt');

const SUPABASE_URL = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';
const TZ = 'Asia/Manila';
const ALLOWED_ROLES = new Set(['user', 'tl', 'ops', 'ops_om', 'wfm', 'admin']);
const VALID_BRANCHES = new Set(['CCAC', 'CMIP', 'CDI', 'IGNITE']);

let pool;
let neonSql;
function getNeon() {
  if (!process.env.NEON_DATABASE_URL) throw httpError('NEON_DATABASE_URL is not configured for the sandbox deployment.', 503);
  if (!neonSql) {
    // Load the optional Sandbox driver only for Sandbox requests. Production Agent
    // attendance must not depend on Neon module initialization at function startup.
    const { neon } = require('@neondatabase/serverless');
    neonSql = neon(process.env.NEON_DATABASE_URL);
  }
  return neonSql;
}

function getPool() {
  if (!process.env.SUPABASE_DB_URL) throw httpError('Attendance database is not configured.', 503);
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

function httpError(message, status = 400) {
  const error = new Error(message);
  error.statusCode = status;
  return error;
}

function send(res, status, payload) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.status(status).json(payload);
}

function normalizeBranch(value) {
  const raw = String(value || '').trim().toUpperCase();
  if (raw.includes('IGNITE')) return 'IGNITE';
  if (raw.includes('CMIP')) return 'CMIP';
  if (raw.includes('CDI')) return 'CDI';
  if (raw.includes('CCAC')) return 'CCAC';
  return raw;
}

function phtDate() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const part = type => parts.find(item => item.type === type)?.value || '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function isDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

async function authenticate(req) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) throw httpError('Supabase authentication is not configured.', 503);
  const authorization = req.headers.authorization || '';
  if (!/^Bearer\s+\S+/i.test(authorization)) throw httpError('Authentication is required.', 401);

  const user = await verifySupabaseAccessToken(authorization);

  const profileUrl = new URL(`${SUPABASE_URL}/rest/v1/profiles`);
  profileUrl.searchParams.set('id', `eq.${user.id}`);
  profileUrl.searchParams.set('select', 'id,employee_id,display_name,role');
  const profileResponse = await fetch(profileUrl, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: authorization },
    signal: AbortSignal.timeout(10000)
  });
  if (!profileResponse.ok) throw httpError('Unable to verify your WorkSync profile.', 403);
  const profile = (await profileResponse.json())[0];
  if (!profile) throw httpError('No WorkSync profile is linked to this account.', 403);

  let role = String(profile.role || '').trim().toLowerCase();
  if (role === 'ops_om') role = 'ops';
  if (role !== 'user' && String(profile.display_name || '').toLowerCase().includes('bienvenido')) role = 'ops';
  if (!ALLOWED_ROLES.has(role)) throw httpError('Your account role cannot access attendance records.', 403);
  if (role === 'user' && !profile.employee_id) throw httpError('Your profile is not linked to an employee roster record.', 403);

  let teamLeaderNames = [];
  if (role === 'tl') {
    const leadersUrl = new URL(`${SUPABASE_URL}/rest/v1/profiles`);
    leadersUrl.searchParams.set('role', 'eq.tl');
    leadersUrl.searchParams.set('select', 'display_name');
    const leadersResponse = await fetch(leadersUrl, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: authorization },
      signal: AbortSignal.timeout(10000)
    });
    if (!leadersResponse.ok) throw httpError('Unable to verify Team Leader roster mappings.', 403);
    teamLeaderNames = (await leadersResponse.json()).map(row => String(row.display_name || '').trim()).filter(Boolean);
  }

  let branches = [];
  if (role === 'ops') {
    const branchUrl = new URL(`${SUPABASE_URL}/rest/v1/user_branches`);
    branchUrl.searchParams.set('profile_id', `eq.${user.id}`);
    branchUrl.searchParams.set('select', 'branch');
    const branchResponse = await fetch(branchUrl, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: authorization },
      signal: AbortSignal.timeout(10000)
    });
    if (!branchResponse.ok) throw httpError('Unable to verify Operations branch access.', 403);
    branches = (await branchResponse.json()).map(row => normalizeBranch(row.branch)).filter(x => VALID_BRANCHES.has(x));
  }

  return { user, profile, role, branches, teamLeaderNames };
}

const ROSTER_BRANCH_SQL = `CASE
  WHEN UPPER(COALESCE(r.lob, '')) LIKE '%IGNITE%' THEN 'IGNITE'
  WHEN UPPER(COALESCE(r.lob, '')) LIKE '%CMIP%' THEN 'CMIP'
  WHEN UPPER(COALESCE(r.lob, '')) LIKE '%CDI%' THEN 'CDI'
  WHEN UPPER(COALESCE(r.lob, '')) LIKE '%CCAC%' THEN 'CCAC'
  ELSE UPPER(TRIM(COALESCE(r.lob, '')))
END`;

function buildRosterScope(ctx, body) {
  const values = [];
  const where = [];
  const bind = value => { values.push(value); return `$${values.length}`; };

  if (ctx.role === 'user') {
    where.push(`r.employee_id = ${bind(ctx.profile.employee_id)}`);
  } else if (ctx.role === 'tl') {
    const aliases = Array.isArray(ctx.teamLeaderAliases) && ctx.teamLeaderAliases.length
      ? ctx.teamLeaderAliases
      : [String(ctx.profile.display_name || '').trim()];
    where.push(`LOWER(TRIM(COALESCE(r.team_leader, ''))) = ANY(${bind(aliases.map(value => String(value).toLowerCase().trim()))}::text[])`);
  } else if (ctx.role === 'ops') {
    if (!ctx.branches.length) throw httpError('No Operations branch access is configured for this account.', 403);
    where.push(`${ROSTER_BRANCH_SQL} = ANY(${bind(ctx.branches)}::text[])`);
  } else if (!['wfm', 'admin'].includes(ctx.role)) {
    throw httpError('Your role is not authorized to view attendance archives.', 403);
  }

  const requestedBranch = body.branch ? normalizeBranch(body.branch) : '';
  if (requestedBranch) {
    if (!VALID_BRANCHES.has(requestedBranch)) throw httpError('Invalid branch filter.');
    if (ctx.role === 'ops' && !ctx.branches.includes(requestedBranch)) {
      throw httpError('The selected branch is outside your authorized scope.', 403);
    }
    where.push(`${ROSTER_BRANCH_SQL} = ${bind(requestedBranch)}`);
  }

  const requestedEmployee = body.employee_id ? String(body.employee_id).trim() : '';
  if (requestedEmployee) {
    if (requestedEmployee.length > 80) throw httpError('Invalid Employee ID filter.');
    if (ctx.role === 'user' && requestedEmployee !== String(ctx.profile.employee_id)) {
      throw httpError('You can only view your own attendance records.', 403);
    }
    where.push(`r.employee_id = ${bind(requestedEmployee)}`);
  }

  return { whereSql: where.length ? where.join(' AND ') : 'TRUE', values };
}

function getArchiveRange(body, action) {
  if (action === 'today') {
    const today = phtDate();
    return { fromDate: today, toDate: today, weekday: null };
  }

  if (body.date) {
    if (!isDate(body.date)) throw httpError('Select a valid attendance date.');
    return { fromDate: body.date, toDate: body.date, weekday: null };
  }

  const year = Number(body.year);
  const month = body.month === '' || body.month === null || body.month === undefined ? null : Number(body.month);
  const weekday = body.weekday === '' || body.weekday === null || body.weekday === undefined ? null : Number(body.weekday);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw httpError('Select a valid archive year.');
  if (month !== null && (!Number.isInteger(month) || month < 1 || month > 12)) throw httpError('Select a valid archive month.');
  if (weekday !== null && (!Number.isInteger(weekday) || weekday < 0 || weekday > 6)) throw httpError('Select a valid day of week.');

  const fromDate = month
    ? `${year}-${String(month).padStart(2, '0')}-01`
    : `${year}-01-01`;
  const lastDay = month
    ? new Date(Date.UTC(year, month, 0)).getUTCDate()
    : 31;
  const toDate = month
    ? `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`
    : `${year}-12-31`;
  return { fromDate, toDate, weekday };
}

async function getLoginCaptureStartDate(client) {
  const result = await client.query(
    `SELECT (login_capture_started_at AT TIME ZONE '${TZ}')::date::text AS capture_start_date
     FROM public.attendance_capture_config
     WHERE id = TRUE
     LIMIT 1`,
    []
  );
  const date = result.rows?.[0]?.capture_start_date;
  if (!date || !isDate(String(date))) {
    throw httpError('Attendance capture activation record is missing. Run db/attendance_login_events.sql before using the archive.', 503);
  }
  return String(date);
}

async function ensureAgentDailyLogin(client, ctx) {
  if (ctx.role !== 'user' || !ctx.profile.employee_id) return;
  // Existing long-lived Supabase sessions may cross midnight without another
  // password grant. Capture the first Agent Home/archive access for that PHT day.
  await client.query(
    `WITH event_time AS (SELECT clock_timestamp() AS captured_at)
     INSERT INTO public.agent_login_events
       (profile_id, employee_id, auth_session_key, login_date, login_at, login_source)
     SELECT $1, $2, NULL,
            (event_time.captured_at AT TIME ZONE '${TZ}')::date,
            event_time.captured_at, 'app_session'
     FROM event_time
     ON CONFLICT (employee_id, login_date) DO NOTHING`,
    [ctx.user.id, ctx.profile.employee_id]
  );
}


function rowsFromQuery(result) {
  if (Array.isArray(result)) return result;
  return Array.isArray(result?.rows) ? result.rows : [];
}

function phtTimestamp(dateValue, timeValue, addDay = false) {
  if (!dateValue || !timeValue) return null;
  const date = String(dateValue).slice(0, 10);
  const time = String(timeValue).trim();
  const iso = `${date}T${time.length === 5 ? `${time}:00` : time}+08:00`;
  const value = new Date(iso);
  if (!Number.isFinite(value.getTime())) return null;
  if (addDay) value.setUTCDate(value.getUTCDate() + 1);
  return value.toISOString();
}

function minutesBetween(later, earlier) {
  if (!later || !earlier) return 0;
  const delta = new Date(later).getTime() - new Date(earlier).getTime();
  return Number.isFinite(delta) ? Math.max(0, Math.floor(delta / 60000)) : 0;
}

async function queryAgentToday(client, scheduleDb, ctx, environment) {
  if (ctx.role !== 'user' || !ctx.profile.employee_id) {
    throw httpError('The Agent Home attendance summary is available to linked Agent accounts only.', 403);
  }

  const employeeId = String(ctx.profile.employee_id).trim();
  const workDate = phtDate();
  const query = async (db, stage, sql, params = []) => {
    try {
      return rowsFromQuery(await db.query(sql, params));
    } catch (error) {
      error.attendanceStage = stage;
      console.error('[WorkSync Attendance SQL Failure]', {
        stage,
        code: error.code || null,
        severity: error.severity || null,
        message: error.message || 'Database query failed',
        detail: error.detail || null,
        hint: error.hint || null,
        routine: error.routine || null,
        queryStart: String(sql).replace(/\s+/g, ' ').slice(0, 180)
      });
      throw error;
    }
  };

  // Resolve the employee from the same database destination used by WorkSync schedules.
  const rosterRows = await query(scheduleDb, 'agent_today_roster_lookup',
    `SELECT r.employee_id, r.name AS employee_name, r.team_leader, r.lob,
            ${ROSTER_BRANCH_SQL} AS branch_key
     FROM public.roster r
     WHERE r.employee_id = $1
     LIMIT 1`, [employeeId]);
  const roster = rosterRows[0] || {
    employee_id: employeeId,
    employee_name: ctx.profile.display_name || employeeId,
    team_leader: null,
    lob: null,
    branch_key: null
  };

  // Match the same employee/date directly against the latest effective published schedule.
  // This avoids making the compact Agent card depend on the archive's cross-employee query.
  const scheduleRows = await query(scheduleDb, 'agent_today_schedule_lookup', `
    SELECT s.id AS schedule_id, s.schedule_version_id,
           s.schedule_date::text AS work_date, s.schedule_status,
           s.shift_start, s.shift_end,
           v.version_number AS schedule_version_number,
           v.lob AS schedule_lob, v.week_start::text AS week_start,
           v.week_end::text AS week_end, v.published_at
    FROM public.schedules s
    JOIN public.schedule_versions v ON v.id = s.schedule_version_id
    WHERE s.employee_id = $1
      AND s.schedule_date = $2::date
      AND v.status IN ('published', 'archived')
      AND v.published_at IS NOT NULL
      AND $2::date BETWEEN v.week_start AND v.week_end
    ORDER BY v.published_at DESC, v.version_number DESC
    LIMIT 1`, [employeeId, workDate]);
  const schedule = scheduleRows[0] || null;

  // Login and Start/End Shift records always remain in Supabase, including in Neon Sandbox mode.
  const [loginRows, workRows] = await Promise.all([
    query(client, 'agent_today_login_lookup', `
      SELECT MIN(login_at) AS first_login_at,
             MAX(login_at) AS last_login_at,
             (ARRAY_AGG(login_source ORDER BY login_at))[1] AS login_source,
             COUNT(*)::integer AS login_count
      FROM public.agent_login_events
      WHERE employee_id = $1 AND login_date = $2::date`, [employeeId, workDate]),
    query(client, 'agent_today_shift_session_lookup', `
      SELECT COUNT(*)::integer AS session_count,
             MIN(clock_in_at) AS first_shift_start_at,
             MAX(clock_out_at) AS last_shift_end_at,
             COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM
               (COALESCE(clock_out_at, clock_timestamp()) - clock_in_at)) / 60)::integer), 0)::integer AS worked_minutes
      FROM public.agent_work_sessions
      WHERE employee_id = $1
        AND (clock_in_at AT TIME ZONE '${TZ}')::date = $2::date`, [employeeId, workDate])
  ]);
  const login = loginRows[0] || {};
  const work = workRows[0] || {};
  const scheduleStatus = String(schedule?.schedule_status || '').trim().toUpperCase();
  const sessionCount = Number(work.session_count || 0);
  const firstLogin = login.first_login_at || null;
  const firstShiftStart = work.first_shift_start_at || null;
  const lastShiftEnd = work.last_shift_end_at || null;
  const shiftStart = schedule?.shift_start || null;
  const shiftEnd = schedule?.shift_end || null;
  const scheduledStart = shiftStart ? phtTimestamp(workDate, shiftStart) : null;
  const overnight = Boolean(shiftStart && shiftEnd && String(shiftEnd) <= String(shiftStart));
  const scheduledEnd = shiftEnd ? phtTimestamp(workDate, shiftEnd, overnight) : null;

  let attendanceStatus;
  if (!scheduleStatus && sessionCount > 0) attendanceStatus = 'UNSCHEDULED_WORK';
  else if (!scheduleStatus && firstLogin) attendanceStatus = 'UNSCHEDULED_LOGIN';
  else if (!scheduleStatus) attendanceStatus = 'NO_SCHEDULE';
  else if (scheduleStatus === 'WORKING' && !scheduledStart) attendanceStatus = 'SCHEDULE_INCOMPLETE';
  else if (scheduleStatus === 'WORKING' && !firstLogin && scheduledStart && new Date(scheduledStart).getTime() > Date.now()) attendanceStatus = 'UPCOMING';
  else if (scheduleStatus === 'WORKING' && !firstLogin) attendanceStatus = 'NO_LOGIN';
  else if (scheduleStatus === 'WORKING' && new Date(firstLogin).getTime() <= new Date(scheduledStart).getTime()) attendanceStatus = 'ON_TIME';
  else if (scheduleStatus === 'WORKING') attendanceStatus = 'LATE';
  else if (['OFF', 'REST', 'REST DAY', 'RDOT'].includes(scheduleStatus) && sessionCount > 0) attendanceStatus = 'RDOT';
  else if (['OFF', 'REST', 'REST DAY', 'RDOT'].includes(scheduleStatus) && firstLogin) attendanceStatus = 'REST_DAY_LOGIN';
  else if (['OFF', 'REST', 'REST DAY', 'RDOT'].includes(scheduleStatus)) attendanceStatus = 'REST_DAY';
  else if (sessionCount > 0) attendanceStatus = 'UNSCHEDULED_WORK';
  else if (firstLogin) attendanceStatus = 'LEAVE_LOGIN';
  else attendanceStatus = 'SCHEDULED_LEAVE';

  const row = {
    employee_id: employeeId,
    employee_name: roster.employee_name,
    team_leader: roster.team_leader,
    lob: roster.lob,
    branch_key: roster.branch_key,
    work_date: workDate,
    schedule_id: schedule?.schedule_id || null,
    schedule_version_number: schedule?.schedule_version_number ?? null,
    schedule_status: scheduleStatus || null,
    shift_start: shiftStart,
    shift_end: shiftEnd,
    scheduled_start_at: scheduledStart,
    scheduled_end_at: scheduledEnd,
    first_login_at: firstLogin,
    last_login_at: login.last_login_at || null,
    login_source: login.login_source || null,
    login_count: Number(login.login_count || 0),
    session_count: sessionCount,
    first_shift_start_at: firstShiftStart,
    last_shift_end_at: lastShiftEnd,
    worked_minutes: Number(work.worked_minutes || 0),
    attendance_status: attendanceStatus,
    late_minutes: minutesBetween(firstLogin, scheduledStart),
    early_login_minutes: minutesBetween(scheduledStart, firstLogin),
    pre_shift_minutes: minutesBetween(scheduledStart, firstShiftStart),
    post_shift_minutes: minutesBetween(lastShiftEnd, scheduledEnd),
    rdot_minutes: attendanceStatus === 'RDOT' ? Number(work.worked_minutes || 0) : 0
  };

  return {
    rows: (schedule || firstLogin || sessionCount > 0) ? [row] : [],
    range: { fromDate: workDate, toDate: workDate, weekday: null },
    truncated: false
  };
}

async function listEmployees(client, ctx, body) {
  const scope = buildRosterScope(ctx, body);
  const result = await client.query(
    `SELECT r.employee_id, r.name, r.team_leader, r.lob,
            ${ROSTER_BRANCH_SQL} AS branch_key
     FROM public.roster r
     WHERE ${scope.whereSql}
     ORDER BY r.name, r.employee_id
     LIMIT 2000`,
    scope.values
  );
  return result.rows;
}

async function queryAttendance(client, ctx, body, action, captureStartDate) {
  if (action === 'today' && ctx.role !== 'user') {
    throw httpError('The Agent Home attendance summary is available to agent accounts only.', 403);
  }

  const range = getArchiveRange(body, action);
  const scope = buildRosterScope(ctx, body);
  const values = [...scope.values, range.fromDate, range.toDate, range.weekday, captureStartDate];
  const fromBind = `$${scope.values.length + 1}`;
  const toBind = `$${scope.values.length + 2}`;
  const weekdayBind = `$${scope.values.length + 3}`;
  const captureStartBind = `$${scope.values.length + 4}`;

  const query = `
    WITH scoped_employees AS (
      SELECT r.employee_id, r.name, r.team_leader, r.lob,
             ${ROSTER_BRANCH_SQL} AS branch_key
      FROM public.roster r
      WHERE ${scope.whereSql}
    ),
    calendar AS (
      SELECT generate_series(${fromBind}::date, ${toBind}::date, INTERVAL '1 day')::date AS work_date
    ),
    raw_rows AS (
      SELECT e.employee_id, e.name AS employee_name, e.team_leader,
             e.lob, e.branch_key, d.work_date,
             sch.schedule_id, sch.schedule_version_number,
             sch.schedule_status, sch.shift_start, sch.shift_end,
             login.first_login_at, login.last_login_at, login.login_source, login.login_count,
             work.session_count, work.first_shift_start_at, work.last_shift_end_at,
             work.worked_minutes,
             CASE WHEN sch.shift_start IS NOT NULL
               THEN ((d.work_date + sch.shift_start) AT TIME ZONE '${TZ}')
               ELSE NULL END AS scheduled_start_at,
             CASE WHEN sch.shift_end IS NOT NULL
               THEN ((d.work_date + sch.shift_end +
                 CASE WHEN sch.shift_start IS NOT NULL AND sch.shift_end <= sch.shift_start
                      THEN INTERVAL '1 day' ELSE INTERVAL '0 days' END) AT TIME ZONE '${TZ}')
               ELSE NULL END AS scheduled_end_at
      FROM scoped_employees e
      CROSS JOIN calendar d
      LEFT JOIN LATERAL (
        SELECT s.id AS schedule_id, v.version_number AS schedule_version_number,
               s.schedule_status, s.shift_start, s.shift_end
        FROM public.schedule_versions v
        JOIN public.schedules s ON s.schedule_version_id = v.id
        WHERE v.status IN ('published', 'archived')
          AND v.published_at IS NOT NULL
          AND d.work_date BETWEEN v.week_start AND v.week_end
          AND CASE
            WHEN UPPER(COALESCE(v.lob, '')) LIKE '%IGNITE%' THEN 'IGNITE'
            WHEN UPPER(COALESCE(v.lob, '')) LIKE '%CMIP%' THEN 'CMIP'
            WHEN UPPER(COALESCE(v.lob, '')) LIKE '%CDI%' THEN 'CDI'
            WHEN UPPER(COALESCE(v.lob, '')) LIKE '%CCAC%' THEN 'CCAC'
            ELSE UPPER(TRIM(COALESCE(v.lob, '')))
          END = e.branch_key
          AND s.employee_id = e.employee_id
          AND s.schedule_date = d.work_date
        ORDER BY v.week_start DESC, v.published_at DESC
        LIMIT 1
      ) sch ON TRUE
      LEFT JOIN LATERAL (
        SELECT MIN(le.login_at) AS first_login_at,
               MAX(le.login_at) AS last_login_at,
               (ARRAY_AGG(le.login_source ORDER BY le.login_at))[1] AS login_source,
               COUNT(*)::integer AS login_count
        FROM public.agent_login_events le
        WHERE le.employee_id = e.employee_id
          AND le.login_date = d.work_date
      ) login ON TRUE
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::integer AS session_count,
               MIN(ws.clock_in_at) AS first_shift_start_at,
               MAX(ws.clock_out_at) AS last_shift_end_at,
               COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM
                 (COALESCE(ws.clock_out_at, clock_timestamp()) - ws.clock_in_at)) / 60)::integer), 0)::integer AS worked_minutes
        FROM public.agent_work_sessions ws
        WHERE ws.employee_id = e.employee_id
          AND (ws.clock_in_at AT TIME ZONE '${TZ}')::date = d.work_date
      ) work ON TRUE
      WHERE (${weekdayBind}::integer IS NULL OR EXTRACT(DOW FROM d.work_date)::integer = ${weekdayBind}::integer)
    ),
    computed AS (
      SELECT raw_rows.*,
        CASE
          WHEN schedule_status IS NULL AND COALESCE(session_count, 0) > 0 THEN 'UNSCHEDULED_WORK'
          WHEN schedule_status IS NULL AND first_login_at IS NOT NULL THEN 'UNSCHEDULED_LOGIN'
          WHEN schedule_status IS NULL THEN 'NO_SCHEDULE'
          WHEN UPPER(schedule_status) = 'WORKING' AND scheduled_start_at IS NULL THEN 'SCHEDULE_INCOMPLETE'
          WHEN UPPER(schedule_status) = 'WORKING' AND first_login_at IS NULL AND work_date < ${captureStartBind}::date THEN 'NOT_CAPTURED'
          WHEN UPPER(schedule_status) = 'WORKING' AND first_login_at IS NULL AND scheduled_start_at > CURRENT_TIMESTAMP THEN 'UPCOMING'
          WHEN UPPER(schedule_status) = 'WORKING' AND first_login_at IS NULL THEN 'NO_LOGIN'
          WHEN UPPER(schedule_status) = 'WORKING' AND first_login_at <= scheduled_start_at THEN 'ON_TIME'
          WHEN UPPER(schedule_status) = 'WORKING' THEN 'LATE'
          WHEN UPPER(schedule_status) IN ('OFF', 'REST', 'REST DAY', 'RDOT') AND COALESCE(session_count, 0) > 0 THEN 'RDOT'
          WHEN UPPER(schedule_status) IN ('OFF', 'REST', 'REST DAY', 'RDOT') AND first_login_at IS NOT NULL THEN 'REST_DAY_LOGIN'
          WHEN UPPER(schedule_status) IN ('OFF', 'REST', 'REST DAY', 'RDOT') THEN 'REST_DAY'
          WHEN COALESCE(session_count, 0) > 0 THEN 'UNSCHEDULED_WORK'
          WHEN first_login_at IS NOT NULL THEN 'LEAVE_LOGIN'
          ELSE 'SCHEDULED_LEAVE'
        END AS attendance_status,
        CASE WHEN scheduled_start_at IS NOT NULL AND first_login_at IS NOT NULL
          THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (first_login_at - scheduled_start_at)) / 60)::integer)
          ELSE 0 END AS late_minutes,
        CASE WHEN scheduled_start_at IS NOT NULL AND first_login_at IS NOT NULL
          THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (scheduled_start_at - first_login_at)) / 60)::integer)
          ELSE 0 END AS early_login_minutes,
        CASE WHEN scheduled_start_at IS NOT NULL AND first_shift_start_at IS NOT NULL
          THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (scheduled_start_at - first_shift_start_at)) / 60)::integer)
          ELSE 0 END AS pre_shift_minutes,
        CASE WHEN scheduled_end_at IS NOT NULL AND last_shift_end_at IS NOT NULL
          THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (last_shift_end_at - scheduled_end_at)) / 60)::integer)
          ELSE 0 END AS post_shift_minutes
      FROM raw_rows
    )
    SELECT employee_id, employee_name, team_leader, lob, branch_key,
           work_date, schedule_id, schedule_version_number, schedule_status,
           shift_start, shift_end, scheduled_start_at, scheduled_end_at,
           first_login_at, last_login_at, login_source, login_count,
           session_count, first_shift_start_at, last_shift_end_at, worked_minutes,
           attendance_status, late_minutes, early_login_minutes,
           pre_shift_minutes, post_shift_minutes,
           CASE WHEN attendance_status = 'RDOT' THEN worked_minutes ELSE 0 END AS rdot_minutes
    FROM computed
    WHERE schedule_status IS NOT NULL
       OR first_login_at IS NOT NULL
       OR COALESCE(session_count, 0) > 0
    ORDER BY work_date DESC, employee_name ASC
    LIMIT 10000`;

  const result = await client.query(query, values);
  return { rows: result.rows, range, truncated: result.rows.length >= 10000 };
}


function normalizeTeamLeaderName(value) {
  return String(value || '').trim().toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function teamLeaderNameSimilarity(a, b) {
  a = normalizeTeamLeaderName(a); b = normalizeTeamLeaderName(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const matrix = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) matrix[i][0] = i;
  for (let j = 0; j <= b.length; j++) matrix[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }
  return 1 - matrix[a.length][b.length] / Math.max(a.length, b.length);
}

function resolveTeamLeaderName(value, leaders) {
  const source = normalizeTeamLeaderName(value);
  if (!source) return '';
  const exact = leaders.find(name => normalizeTeamLeaderName(name) === source);
  if (exact) return exact;
  const ranked = leaders.map(name => ({ name, score: teamLeaderNameSimilarity(value, name) }))
    .sort((a, b) => b.score - a.score);
  if (ranked.length && ranked[0].score >= 0.88 && (!ranked[1] || ranked[0].score - ranked[1].score >= 0.05)) {
    return ranked[0].name;
  }
  return String(value || '').trim();
}

async function loadTeamLeaderAliases(db, ctx) {
  if (ctx.role !== 'tl') return;
  const result = await db.query(
    `SELECT DISTINCT team_leader FROM public.roster
     WHERE NULLIF(TRIM(COALESCE(team_leader, '')), '') IS NOT NULL`, []
  );
  const target = normalizeTeamLeaderName(resolveTeamLeaderName(ctx.profile.display_name, ctx.teamLeaderNames || []));
  const aliases = (result.rows || result).map(row => String(row.team_leader || '').trim()).filter(Boolean)
    .filter(name => normalizeTeamLeaderName(resolveTeamLeaderName(name, ctx.teamLeaderNames || [])) === target);
  ctx.teamLeaderAliases = [...new Set(aliases.map(name => name.toLowerCase().trim()))];
  if (!ctx.teamLeaderAliases.length && ctx.profile.display_name) {
    ctx.teamLeaderAliases = [String(ctx.profile.display_name).toLowerCase().trim()];
  }
}

function computeMinutes(later, earlier) {
  if (!later || !earlier) return 0;
  const delta = new Date(later).getTime() - new Date(earlier).getTime();
  return Number.isFinite(delta) ? Math.max(0, Math.floor(delta / 60000)) : 0;
}

async function listEmployeesForEnvironment(client, sql, ctx, body, environment) {
  if (environment !== 'sandbox') return listEmployees(client, ctx, body);
  const scope = buildRosterScope(ctx, body);
  const rows = await sql.query(
    `SELECT r.employee_id, r.name, r.team_leader, r.lob,
            ${ROSTER_BRANCH_SQL} AS branch_key
     FROM public.roster r
     WHERE ${scope.whereSql}
     ORDER BY r.name, r.employee_id
     LIMIT 2000`,
    scope.values
  );
  return rows;
}

async function queryAttendanceSandbox(sql, client, ctx, body, action, captureStartDate) {
  if (action === 'today' && ctx.role !== 'user') {
    throw httpError('The Agent Home attendance summary is available to agent accounts only.', 403);
  }

  const range = getArchiveRange(body, action);
  const scope = buildRosterScope(ctx, body);
  const values = [...scope.values, range.fromDate, range.toDate, range.weekday];
  const fromBind = `$${scope.values.length + 1}`;
  const toBind = `$${scope.values.length + 2}`;
  const weekdayBind = `$${scope.values.length + 3}`;

  // Roster and published schedules follow WorkSync's Neon Sandbox selection.
  // Login events and Start/End Shift sessions remain in Supabase, where the
  // authenticated identity and agent_work_sessions records are authoritative.
  const baseRows = await sql.query(`
    WITH scoped_employees AS (
      SELECT r.employee_id, r.name AS employee_name, r.team_leader, r.lob,
             ${ROSTER_BRANCH_SQL} AS branch_key
      FROM public.roster r
      WHERE ${scope.whereSql}
    ),
    calendar AS (
      SELECT generate_series(${fromBind}::date, ${toBind}::date, INTERVAL '1 day')::date AS work_date
    )
    SELECT e.employee_id, e.employee_name, e.team_leader, e.lob, e.branch_key,
           d.work_date, sch.schedule_id, sch.schedule_version_number,
           sch.schedule_status, sch.shift_start, sch.shift_end,
           CASE WHEN sch.shift_start IS NOT NULL
             THEN ((d.work_date + sch.shift_start) AT TIME ZONE '${TZ}')
             ELSE NULL END AS scheduled_start_at,
           CASE WHEN sch.shift_end IS NOT NULL
             THEN ((d.work_date + sch.shift_end +
               CASE WHEN sch.shift_start IS NOT NULL AND sch.shift_end <= sch.shift_start
                    THEN INTERVAL '1 day' ELSE INTERVAL '0 days' END) AT TIME ZONE '${TZ}')
             ELSE NULL END AS scheduled_end_at
    FROM scoped_employees e
    CROSS JOIN calendar d
    LEFT JOIN LATERAL (
      SELECT s.id AS schedule_id, v.version_number AS schedule_version_number,
             s.schedule_status, s.shift_start, s.shift_end
      FROM public.schedule_versions v
      JOIN public.schedules s ON s.schedule_version_id = v.id
      WHERE v.status IN ('published', 'archived')
        AND v.published_at IS NOT NULL
        AND d.work_date BETWEEN v.week_start AND v.week_end
        AND CASE
          WHEN UPPER(COALESCE(v.lob, '')) LIKE '%IGNITE%' THEN 'IGNITE'
          WHEN UPPER(COALESCE(v.lob, '')) LIKE '%CMIP%' THEN 'CMIP'
          WHEN UPPER(COALESCE(v.lob, '')) LIKE '%CDI%' THEN 'CDI'
          WHEN UPPER(COALESCE(v.lob, '')) LIKE '%CCAC%' THEN 'CCAC'
          ELSE UPPER(TRIM(COALESCE(v.lob, '')))
        END = e.branch_key
        AND s.employee_id = e.employee_id
        AND s.schedule_date = d.work_date
      ORDER BY v.week_start DESC, v.published_at DESC
      LIMIT 1
    ) sch ON TRUE
    WHERE (${weekdayBind}::integer IS NULL OR EXTRACT(DOW FROM d.work_date)::integer = ${weekdayBind}::integer)
    ORDER BY d.work_date DESC, e.employee_name ASC
    LIMIT 10000`, values);

  const employeeIds = [...new Set(baseRows.map(row => String(row.employee_id)).filter(Boolean))];
  let loginRows = [];
  let workRows = [];
  if (employeeIds.length) {
    const [loginResult, workResult] = await Promise.all([
      client.query(
        `SELECT employee_id, login_date::text AS work_date,
                MIN(login_at) AS first_login_at, MAX(login_at) AS last_login_at,
                (ARRAY_AGG(login_source ORDER BY login_at))[1] AS login_source,
                COUNT(*)::integer AS login_count
         FROM public.agent_login_events
         WHERE employee_id = ANY($1::text[])
           AND login_date BETWEEN $2::date AND $3::date
         GROUP BY employee_id, login_date`,
        [employeeIds, range.fromDate, range.toDate]
      ),
      client.query(
        `SELECT employee_id,
                (clock_in_at AT TIME ZONE '${TZ}')::date::text AS work_date,
                COUNT(*)::integer AS session_count,
                MIN(clock_in_at) AS first_shift_start_at,
                MAX(clock_out_at) AS last_shift_end_at,
                COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM
                  (COALESCE(clock_out_at, clock_timestamp()) - clock_in_at)) / 60)::integer), 0)::integer AS worked_minutes
         FROM public.agent_work_sessions
         WHERE employee_id = ANY($1::text[])
           AND (clock_in_at AT TIME ZONE '${TZ}')::date BETWEEN $2::date AND $3::date
         GROUP BY employee_id, (clock_in_at AT TIME ZONE '${TZ}')::date`,
        [employeeIds, range.fromDate, range.toDate]
      )
    ]);
    loginRows = loginResult.rows || [];
    workRows = workResult.rows || [];
  }

  const byKey = (rows) => new Map(rows.map(row => [`${row.employee_id}|${String(row.work_date).slice(0, 10)}`, row]));
  const logins = byKey(loginRows);
  const sessions = byKey(workRows);
  const rows = [];

  for (const base of baseRows) {
    const key = `${base.employee_id}|${String(base.work_date).slice(0, 10)}`;
    const login = logins.get(key) || {};
    const work = sessions.get(key) || {};
    const row = { ...base, ...login, ...work };
    const scheduleStatus = String(row.schedule_status || '').trim().toUpperCase();
    const sessionCount = Number(row.session_count || 0);
    let status;
    if (!scheduleStatus && sessionCount > 0) status = 'UNSCHEDULED_WORK';
    else if (!scheduleStatus && row.first_login_at) status = 'UNSCHEDULED_LOGIN';
    else if (!scheduleStatus) status = 'NO_SCHEDULE';
    else if (scheduleStatus === 'WORKING' && !row.scheduled_start_at) status = 'SCHEDULE_INCOMPLETE';
    else if (scheduleStatus === 'WORKING' && !row.first_login_at && String(row.work_date).slice(0, 10) < captureStartDate) status = 'NOT_CAPTURED';
    else if (scheduleStatus === 'WORKING' && !row.first_login_at && new Date(row.scheduled_start_at).getTime() > Date.now()) status = 'UPCOMING';
    else if (scheduleStatus === 'WORKING' && !row.first_login_at) status = 'NO_LOGIN';
    else if (scheduleStatus === 'WORKING' && new Date(row.first_login_at) <= new Date(row.scheduled_start_at)) status = 'ON_TIME';
    else if (scheduleStatus === 'WORKING') status = 'LATE';
    else if (['OFF', 'REST', 'REST DAY', 'RDOT'].includes(scheduleStatus) && sessionCount > 0) status = 'RDOT';
    else if (['OFF', 'REST', 'REST DAY', 'RDOT'].includes(scheduleStatus) && row.first_login_at) status = 'REST_DAY_LOGIN';
    else if (['OFF', 'REST', 'REST DAY', 'RDOT'].includes(scheduleStatus)) status = 'REST_DAY';
    else if (sessionCount > 0) status = 'UNSCHEDULED_WORK';
    else if (row.first_login_at) status = 'LEAVE_LOGIN';
    else status = 'SCHEDULED_LEAVE';

    row.attendance_status = status;
    row.session_count = sessionCount;
    row.login_count = Number(row.login_count || 0);
    row.worked_minutes = Number(row.worked_minutes || 0);
    row.late_minutes = computeMinutes(row.first_login_at, row.scheduled_start_at);
    row.early_login_minutes = computeMinutes(row.scheduled_start_at, row.first_login_at);
    row.pre_shift_minutes = computeMinutes(row.scheduled_start_at, row.first_shift_start_at);
    row.post_shift_minutes = computeMinutes(row.last_shift_end_at, row.scheduled_end_at);
    row.rdot_minutes = status === 'RDOT' ? row.worked_minutes : 0;

    if (row.schedule_status || row.first_login_at || sessionCount > 0) rows.push(row);
  }

  return { rows, range, truncated: baseRows.length >= 10000 };
}

module.exports = async function worksyncAttendance(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { success: false, error: 'Method not allowed.' });
  }

  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin && host) {
    try {
      if (new URL(origin).host !== host) return send(res, 403, { success: false, error: 'Cross-origin requests are not allowed.' });
    } catch (_) {
      return send(res, 403, { success: false, error: 'Invalid request origin.' });
    }
  }

  let client;
  let stage = 'authentication';
  const requestId = randomUUID();
  try {
    const ctx = await authenticate(req);
    stage = 'request_body_parse';
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const action = String(body.action || '').trim().toLowerCase();
    if (!['today', 'archive'].includes(action)) throw httpError('Unsupported attendance action.');
    const environment = String(body.environment || 'production').trim().toLowerCase() === 'sandbox' ? 'sandbox' : 'production';

    stage = 'supabase_database_connection';
    client = await getPool().connect();
    // The daily app-session fallback is deliberately best-effort. It must never
    // hide an already captured password_login record or make the Agent card fail.
    if (action === 'today' && ctx.role === 'user') {
      stage = 'daily_login_fallback_capture';
      try { await ensureAgentDailyLogin(client, ctx); }
      catch (captureError) {
        console.warn('[WorkSync Attendance] Daily fallback capture skipped:', captureError.code || captureError.message || 'database error');
      }
      stage = environment === 'sandbox' ? 'neon_sandbox_connection' : 'agent_today_queries';
      const scheduleDb = environment === 'sandbox' ? getNeon() : client;
      const result = await queryAgentToday(client, scheduleDb, ctx, environment);
      return send(res, 200, { success: true, environment, ...result });
    }

    const captureStartDate = await getLoginCaptureStartDate(client);

    if (environment === 'sandbox') {
      const sql = getNeon();
      if (ctx.role === 'tl') await loadTeamLeaderAliases(sql, ctx);
      const [employees, result] = await Promise.all([
        listEmployeesForEnvironment(client, sql, ctx, body, environment),
        queryAttendanceSandbox(sql, client, ctx, body, action, captureStartDate)
      ]);
      const branchOptions = ctx.role === 'ops'
        ? ctx.branches
        : ctx.role === 'tl'
          ? [...new Set(employees.map(row => row.branch_key).filter(branch => VALID_BRANCHES.has(branch)))].sort()
          : ['CCAC', 'CMIP', 'CDI', 'IGNITE'];
      return send(res, 200, {
        success: true, environment, ...result, employees,
        branches: branchOptions,
        role: ctx.role
      });
    }

    if (ctx.role === 'tl') await loadTeamLeaderAliases(client, ctx);

    if (action === 'today') {
      const result = await queryAttendance(client, ctx, body, action, captureStartDate);
      return send(res, 200, { success: true, environment, ...result });
    }

    const [employees, result] = await Promise.all([
      listEmployees(client, ctx, body),
      queryAttendance(client, ctx, body, action, captureStartDate)
    ]);
    const branchOptions = ctx.role === 'ops'
      ? ctx.branches
      : ctx.role === 'tl'
        ? [...new Set(employees.map(row => row.branch_key).filter(branch => VALID_BRANCHES.has(branch)))].sort()
        : ['CCAC', 'CMIP', 'CDI', 'IGNITE'];
    return send(res, 200, {
      success: true, environment, ...result, employees,
      branches: branchOptions,
      role: ctx.role
    });
  } catch (error) {
    const status = Number(error.statusCode) || 500;
    const failureStage = error.attendanceStage || stage;
    console.error('[WorkSync Attendance API Failure]', {
      requestId,
      stage: failureStage,
      message: error.message || String(error),
      code: error.code || null,
      severity: error.severity || null,
      detail: error.detail || null,
      hint: error.hint || null,
      statusCode: status
    });
    return send(res, status, {
      success: false,
      error: status >= 500
        ? `Attendance records could not be loaded (stage: ${failureStage}).`
        : error.message,
      code: error.code || error.statusCode || 'ATTENDANCE_REQUEST_FAILED',
      diagnostic_stage: failureStage,
      request_id: requestId
    });
  } finally {
    if (client) client.release();
  }
};
