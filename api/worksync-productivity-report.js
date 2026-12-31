'use strict';

const { neon } = require('@neondatabase/serverless');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://zjlauzyixseebifyvvvz.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_cFJ4HQ5nSa3T5GDYJl56sw_OUpXHF7l';
const ALLOWED_LOBS = new Set(['CCAC', 'IGNITE']);
const ALLOWED_ROLES = new Set(['admin', 'wfm', 'ops', 'ops_om', 'tl']);

function fail(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
}

function clean(value, max = 120) {
  return String(value ?? '').trim().slice(0, max);
}

function csvCell(value) {
  let text = value == null ? '' : String(value);
  if (/^[\s]*[=+@\-]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function toCsv(rows) {
  const columns = [
    'employee_id', 'employee_name', 'lob', 'team_leader', 'activity',
    'schedule_version', 'schedule_status', 'start_time_pht', 'end_time_pht', 'duration'
  ];
  return [
    columns.join(','),
    ...rows.map(row => columns.map(column => csvCell(row[column])).join(','))
  ].join('\r\n');
}

async function authenticate(req) {
  const bearer = req.headers.authorization || '';
  if (!/^Bearer\s+\S+/i.test(bearer)) fail('Authentication required.', 401);

  const userResponse = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: bearer }
  });
  if (!userResponse.ok) fail('Session expired. Sign in again.', 401);
  const user = await userResponse.json();

  const profileResponse = await fetch(
    `${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=id,employee_id,display_name,role,lob_scope`,
    { headers: { apikey: SUPABASE_ANON_KEY, Authorization: bearer } }
  );
  if (!profileResponse.ok) fail('Could not verify WorkSync profile.', 403);
  const profile = (await profileResponse.json())?.[0];
  const role = clean(profile?.role, 30).toLowerCase();
  if (!profile?.id || !ALLOWED_ROLES.has(role)) fail('This role cannot access Agent Productivity Reports.', 403);

  const lobScope = Array.isArray(profile.lob_scope)
    ? profile.lob_scope.map(value => clean(value, 30).toUpperCase()).filter(value => ALLOWED_LOBS.has(value))
    : [];
  if (!lobScope.length) fail('Your WorkSync profile has no authorized CCAC or IGNITE LOB scope.', 403);

  let branches = [];
  if (role === 'ops' || role === 'ops_om') {
    const branchResponse = await fetch(
      `${SUPABASE_URL}/rest/v1/user_branches?profile_id=eq.${encodeURIComponent(profile.id)}&select=branch`,
      { headers: { apikey: SUPABASE_ANON_KEY, Authorization: bearer } }
    );
    if (!branchResponse.ok) fail('Could not verify Operations branch access.', 403);
    branches = (await branchResponse.json())
      .map(row => clean(row.branch, 30).toUpperCase())
      .filter(branch => ALLOWED_LOBS.has(branch) && lobScope.includes(branch));
    if (!branches.length) fail('No authorized CCAC or IGNITE Operations branch is assigned.', 403);
  }

  return { profile, role, lobScope, branches };
}

function validDate(value) {
  const input = clean(value, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) return false;
  const parsed = new Date(`${input}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === input;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, error: 'Method not allowed.' });
  }

  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin && host) {
    try {
      if (new URL(origin).host !== host) {
        return res.status(403).json({ success: false, error: 'Cross-origin request blocked.' });
      }
    } catch {
      return res.status(403).json({ success: false, error: 'Invalid request origin.' });
    }
  }

  try {
    if (!process.env.NEON_DATABASE_URL) fail('NEON_DATABASE_URL is not configured for this deployment.', 503);
    const auth = await authenticate(req);
    const sql = neon(process.env.NEON_DATABASE_URL);
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});

    const fromDate = clean(body.from_date, 10);
    const toDate = clean(body.to_date, 10);
    if (body.mode !== 'filters') {
      if (!validDate(fromDate) || !validDate(toDate) || toDate < fromDate) {
        fail('Valid from_date and to_date values in YYYY-MM-DD format are required.');
      }
      const dayCount = (Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86400000 + 1;
      if (dayCount > 31) fail('The maximum report range is 31 calendar days.');
    }

    const requestedLob = clean(body.lob, 30).toUpperCase();
    const authorizedLobs = auth.role === 'ops' || auth.role === 'ops_om'
      ? auth.branches
      : auth.lobScope;
    const lobs = requestedLob
      ? authorizedLobs.filter(lob => lob === requestedLob)
      : authorizedLobs;
    if (!lobs.length) fail('Requested LOB is outside your authorized scope.', 403);

    if (body.mode === 'filters') {
      const requestedTeamLeader = clean(body.team_leader, 120);
      if (auth.role === 'tl' && !auth.profile.display_name) fail('Your Team Leader profile has no display name.', 403);
      if (auth.role === 'tl' && requestedTeamLeader && requestedTeamLeader.toLowerCase() !== auth.profile.display_name.toLowerCase()) {
        fail('Team Leaders may only access their assigned team.', 403);
      }
      const teamLeaderFilter = auth.role === 'tl' ? auth.profile.display_name : (requestedTeamLeader || null);
      const filterRows = await sql.query(`
        SELECT employee_id, name, team_leader
        FROM public.roster
        WHERE active = TRUE
          AND UPPER(lob) = ANY($1::text[])
          AND ($2::text IS NULL OR LOWER(COALESCE(team_leader, '')) = LOWER($2))
        ORDER BY team_leader NULLS LAST, name, employee_id
      `, [lobs, teamLeaderFilter]);
      const teamLeaders = [...new Set(filterRows.map(row => clean(row.team_leader, 120)).filter(Boolean))].sort((a, b) => a.localeCompare(b));
      return res.status(200).json({
        success: true,
        lobs,
        team_leaders: teamLeaders,
        employees: filterRows.map(row => ({ employee_id: row.employee_id, name: row.name }))
      });
    }
    const requestedTeamLeader = clean(body.team_leader, 120);
    const requestedEmployee = clean(body.employee_id, 40);
    if (auth.role === 'tl') {
      if (!auth.profile.display_name) fail('Your Team Leader profile has no display name.', 403);
      if (requestedTeamLeader && requestedTeamLeader.toLowerCase() !== auth.profile.display_name.toLowerCase()) {
        fail('Team Leaders may only access their assigned team.', 403);
      }
    }

    const teamLeaderFilter = auth.role === 'tl' ? auth.profile.display_name : (requestedTeamLeader || null);
    const employeeFilter = requestedEmployee || null;

    const rows = await sql.query(`
      WITH report_bounds AS (
        SELECT
          ($1::date::timestamp AT TIME ZONE 'Asia/Manila') AS range_start,
          (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Manila') AS range_end
      ),
      scoped_intervals AS (
        SELECT
          i.id AS interval_id,
          i.employee_id,
          i.started_at,
          i.ended_at,
          a.label AS activity,
          r.name AS employee_name,
          UPPER(r.lob) AS lob,
          r.team_leader AS current_team_leader
        FROM public.agent_activity_intervals i
        JOIN public.agent_aux_codes a ON a.id = i.aux_code_id
        JOIN public.roster r ON r.employee_id = i.employee_id
        CROSS JOIN report_bounds b
        WHERE UPPER(r.lob) = ANY($3::text[])
          AND i.started_at < b.range_end
          AND COALESCE(i.ended_at, NOW()) > b.range_start
          AND ($4::text IS NULL OR i.employee_id = $4)
      ),
      enriched AS (
        SELECT
          x.*,
          sched.version_number,
          sched.schedule_status,
          COALESCE(NULLIF(sched.team_leader_snapshot, ''), x.current_team_leader) AS team_leader
        FROM scoped_intervals x
        LEFT JOIN LATERAL (
          SELECT
            sv.version_number,
            s.schedule_status,
            s.team_leader_snapshot
          FROM public.schedules s
          JOIN public.schedule_versions sv ON sv.id = s.schedule_version_id
          WHERE s.employee_id = x.employee_id
            AND s.schedule_date = (x.started_at AT TIME ZONE 'Asia/Manila')::date
            AND UPPER(COALESCE(sv.lob, '')) = x.lob
            AND sv.week_start <= s.schedule_date
            AND sv.week_end >= s.schedule_date
            AND sv.published_at IS NOT NULL
            AND sv.published_at <= x.started_at
          ORDER BY sv.published_at DESC, sv.version_number DESC, s.id DESC
          LIMIT 1
        ) sched ON TRUE
      )
      SELECT
        employee_id,
        employee_name,
        lob,
        team_leader,
        activity,
        version_number AS schedule_version,
        schedule_status,
        to_char(started_at AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD HH24:MI:SS.US') AS start_time_pht,
        CASE WHEN ended_at IS NULL THEN NULL
          ELSE to_char(ended_at AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD HH24:MI:SS.US')
        END AS end_time_pht,
        CASE WHEN ended_at IS NULL THEN 'OPEN'
          ELSE lpad((floor(EXTRACT(EPOCH FROM (ended_at - started_at)) / 3600))::text, 2, '0')
            || ':' || lpad((floor(mod(EXTRACT(EPOCH FROM (ended_at - started_at)), 3600) / 60))::text, 2, '0')
            || ':' || lpad((floor(mod(EXTRACT(EPOCH FROM (ended_at - started_at)), 60)))::text, 2, '0')
        END AS duration,
        interval_id,
        started_at
      FROM enriched
      WHERE ($5::text IS NULL OR LOWER(COALESCE(team_leader, '')) = LOWER($5))
      ORDER BY lob, team_leader, employee_name, started_at, interval_id
      LIMIT 20000
    `, [fromDate, toDate, lobs, employeeFilter, teamLeaderFilter]);

    const reportRows = rows.map(({ interval_id, started_at, ...row }) => row);
    if (body.format === 'csv') {
      const csv = toCsv(reportRows);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${requestedLob || 'CCAC_IGNITE'}_Agent_Productivity_${fromDate}_${toDate}.csv"`);
      return res.status(200).send('\uFEFF' + csv);
    }

    return res.status(200).json({
      success: true,
      report: 'agent_productivity',
      timezone: 'Asia/Manila',
      lobs,
      from_date: fromDate,
      to_date: toDate,
      truncated: rows.length === 20000,
      count: reportRows.length,
      rows: reportRows
    });
  } catch (error) {
    const status = Number(error.statusCode) || 500;
    console.error('[WorkSync Productivity Report]', {
      message: error.message || String(error),
      statusCode: status,
      code: error.code || null,
      detail: error.detail || null
    });
    return res.status(status).json({
      success: false,
      error: status >= 500 ? 'Agent Productivity Report could not be generated.' : error.message
    });
  }
};
