'use strict';

const { Pool } = require('pg');

const SUPABASE_URL = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';
const ALLOWED_LOBS = new Set(['CCAC', 'CMIP', 'CDI', 'IGNITE']);
const ALLOWED_ROLES = new Set(['admin', 'wfm', 'ops', 'ops_om', 'tl']);
let pool;

function fail(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
}
function clean(value, max = 120) { return String(value ?? '').trim().slice(0, max); }
function normalizeLob(value) { const raw = clean(value, 30).toUpperCase(); if (raw.includes('IGNITE')) return 'IGNITE'; if (raw.includes('CMIP')) return 'CMIP'; if (raw.includes('CDI')) return 'CDI'; if (raw.includes('CCAC')) return 'CCAC'; return raw; }
function getPool() {
  if (!process.env.SUPABASE_DB_URL) fail('SUPABASE_DB_URL is not configured for this deployment.', 503);
  if (!pool) pool = new Pool({
    connectionString: process.env.SUPABASE_DB_URL,
    ssl: { rejectUnauthorized: false },
    max: 2,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000
  });
  return pool;
}
function csvCell(value) {
  let text = value == null ? '' : String(value);
  if (/^[\s]*[=+@\-]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}
function toCsv(rows) {
  const columns = ['employee_id','employee_name','lob','team_leader','activity','schedule_version','schedule_status','start_time_pht','end_time_pht','duration'];
  return [columns.join(','), ...rows.map(row => columns.map(column => csvCell(row[column])).join(','))].join('\r\n');
}
async function authenticate(req) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) fail('Supabase authentication is not configured.', 503);
  const bearer = req.headers.authorization || '';
  if (!/^Bearer\s+\S+/i.test(bearer)) fail('Authentication required.', 401);
  const userResponse = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: bearer },
    signal: AbortSignal.timeout(10000)
  });
  if (!userResponse.ok) fail('Session expired. Sign in again.', 401);
  const user = await userResponse.json();
  const profileResponse = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=id,employee_id,display_name,role,lob_scope`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: bearer },
    signal: AbortSignal.timeout(10000)
  });
  if (!profileResponse.ok) fail('Could not verify WorkSync profile.', 403);
  const profile = (await profileResponse.json())?.[0];
  const role = clean(profile?.role, 30).toLowerCase();
  if (!profile?.id || !ALLOWED_ROLES.has(role)) fail('This role cannot access Agent Productivity Reports.', 403);
  // Admin can report across all supported LOBs. WFM and TL remain governed by
  // their explicit profile.lob_scope. Operations access is governed exclusively
  // by user_branches so each Operations profile can be assigned an exact subset.
  const lobScope = role === 'admin'
    ? [...ALLOWED_LOBS]
    : (Array.isArray(profile.lob_scope)
        ? profile.lob_scope.map(value => clean(value, 30).toUpperCase()).filter(value => ALLOWED_LOBS.has(value))
        : []);
  let branches = [];
  if (role === 'ops' || role === 'ops_om') {
    const branchResponse = await fetch(`${SUPABASE_URL}/rest/v1/user_branches?profile_id=eq.${encodeURIComponent(profile.id)}&select=branch`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: bearer },
      signal: AbortSignal.timeout(10000)
    });
    if (!branchResponse.ok) fail('Could not verify Operations branch access.', 403);
    branches = [...new Set((await branchResponse.json())
      .map(row => normalizeLob(row.branch))
      .filter(branch => ALLOWED_LOBS.has(branch)))];
    if (!branches.length) fail('No Operations LOB access is assigned to this profile.', 403);
  } else if (!lobScope.length) {
    fail('Your WorkSync profile has no authorized LOB scope.', 403);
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
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  if (req.method !== 'POST') { res.setHeader('Allow','POST'); return res.status(405).json({success:false,error:'Method not allowed.'}); }
  const origin = req.headers.origin, host = req.headers.host;
  if (origin && host) { try { if (new URL(origin).host !== host) return res.status(403).json({success:false,error:'Cross-origin request blocked.'}); } catch { return res.status(403).json({success:false,error:'Invalid request origin.'}); } }
  try {
    const auth = await authenticate(req);
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const requestedLob = clean(body.lob,30).toUpperCase();
    const authorizedLobs = auth.role === 'ops' || auth.role === 'ops_om' ? auth.branches : auth.lobScope;
    const lobs = requestedLob ? authorizedLobs.filter(lob => lob === requestedLob) : authorizedLobs;
    if (!lobs.length) fail('Requested LOB is outside your authorized scope.',403);
    const db = getPool();

    if (body.mode === 'filters') {
      const requestedTeamLeader = clean(body.team_leader,120);
      if (auth.role === 'tl' && !auth.profile.display_name) fail('Your Team Leader profile has no display name.',403);
      if (auth.role === 'tl' && requestedTeamLeader && requestedTeamLeader.toLowerCase() !== auth.profile.display_name.toLowerCase()) fail('Team Leaders may only access their assigned team.',403);
      const teamLeaderFilter = auth.role === 'tl' ? auth.profile.display_name : (requestedTeamLeader || null);
      // Ignite import rows were intentionally staged with active = FALSE.
      // Include those IGNITE rows in report filters without activating them in the
      // operational roster. CCAC remains restricted to active roster members.
      // If the Ignite agent-to-TL text mapping has not yet been applied, use the
      // single roster TL record as a safe fallback for the Ignite team.
      const result = await db.query(`
        SELECT
          agent.employee_id,
          agent.name,
          COALESCE(
            NULLIF(agent.team_leader, ''),
            CASE WHEN UPPER(agent.lob) = 'IGNITE' THEN ignite_tl.name END
          ) AS team_leader
        FROM public.roster agent
        LEFT JOIN LATERAL (
          SELECT tl.name
          FROM public.roster tl
          WHERE UPPER(tl.lob) = UPPER(agent.lob)
            AND tl.workforce_role = 'tl'
          ORDER BY tl.name
          LIMIT 1
        ) ignite_tl ON TRUE
        WHERE UPPER(agent.lob) = ANY($1::text[])
          AND agent.workforce_role = 'agent'
          AND (agent.active = TRUE OR UPPER(agent.lob) = 'IGNITE')
          AND ($2::text IS NULL OR LOWER(COALESCE(
            NULLIF(agent.team_leader, ''),
            CASE WHEN UPPER(agent.lob) = 'IGNITE' THEN ignite_tl.name END,
            ''
          )) = LOWER($2))
        ORDER BY team_leader NULLS LAST, agent.name, agent.employee_id
      `, [lobs,teamLeaderFilter]);
      const teamLeaders = [...new Set(result.rows.map(row => clean(row.team_leader,120)).filter(Boolean))].sort((a,b)=>a.localeCompare(b));
      return res.status(200).json({success:true,lobs,team_leaders:teamLeaders,employees:result.rows.map(row=>({employee_id:row.employee_id,name:row.name}))});
    }

    const fromDate = clean(body.from_date,10), toDate = clean(body.to_date,10);
    if (!validDate(fromDate) || !validDate(toDate) || toDate < fromDate) fail('Valid from_date and to_date values in YYYY-MM-DD format are required.');
    const dayCount = (Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`))/86400000 + 1;
    if (dayCount > 31) fail('The maximum report range is 31 calendar days.');
    const requestedTeamLeader = clean(body.team_leader,120), requestedEmployee = clean(body.employee_id,40);
    if (auth.role === 'tl') {
      if (!auth.profile.display_name) fail('Your Team Leader profile has no display name.',403);
      if (requestedTeamLeader && requestedTeamLeader.toLowerCase() !== auth.profile.display_name.toLowerCase()) fail('Team Leaders may only access their assigned team.',403);
    }
    const teamLeaderFilter = auth.role === 'tl' ? auth.profile.display_name : (requestedTeamLeader || null);
    const result = await db.query(`
      WITH report_bounds AS (
        SELECT ($1::date::timestamp AT TIME ZONE 'Asia/Manila') AS range_start,
               (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Manila') AS range_end
      ), scoped_intervals AS (
        SELECT i.id AS interval_id, i.employee_id, i.started_at, i.ended_at,
               a.label AS activity, r.name AS employee_name, UPPER(r.lob) AS lob,
               COALESCE(
                 NULLIF(r.team_leader, ''),
                 CASE WHEN UPPER(r.lob) = 'IGNITE' THEN (
                   SELECT tl.name FROM public.roster tl
                   WHERE UPPER(tl.lob) = 'IGNITE' AND tl.workforce_role = 'tl'
                   ORDER BY tl.name LIMIT 1
                 ) END
               ) AS current_team_leader
        FROM public.agent_activity_intervals i
        JOIN public.agent_aux_codes a ON a.id=i.aux_code_id
        JOIN public.roster r ON r.employee_id=i.employee_id
        CROSS JOIN report_bounds b
        WHERE UPPER(r.lob)=ANY($3::text[])
          AND i.started_at < b.range_end
          AND COALESCE(i.ended_at,NOW()) > b.range_start
          AND ($4::text IS NULL OR i.employee_id=$4)
      ), enriched AS (
        SELECT x.*, sched.version_number, sched.schedule_status,
               COALESCE(NULLIF(sched.team_leader_snapshot,''),x.current_team_leader) AS team_leader
        FROM scoped_intervals x
        LEFT JOIN LATERAL (
          SELECT sv.version_number,s.schedule_status,s.team_leader_snapshot
          FROM public.schedules s
          JOIN public.schedule_versions sv ON sv.id=s.schedule_version_id
          WHERE s.employee_id=x.employee_id
            AND s.schedule_date=(x.started_at AT TIME ZONE 'Asia/Manila')::date
            AND UPPER(COALESCE(sv.lob,''))=x.lob
            AND sv.week_start<=s.schedule_date AND sv.week_end>=s.schedule_date
            AND sv.published_at IS NOT NULL AND sv.published_at<=x.started_at
          ORDER BY sv.published_at DESC,sv.version_number DESC,s.id DESC LIMIT 1
        ) sched ON TRUE
      )
      SELECT employee_id,employee_name,lob,team_leader,activity,
             version_number AS schedule_version,schedule_status,
             to_char(started_at AT TIME ZONE 'Asia/Manila','YYYY-MM-DD HH24:MI:SS.US') AS start_time_pht,
             CASE WHEN ended_at IS NULL THEN NULL ELSE to_char(ended_at AT TIME ZONE 'Asia/Manila','YYYY-MM-DD HH24:MI:SS.US') END AS end_time_pht,
             CASE WHEN ended_at IS NULL THEN 'OPEN' ELSE
               lpad(floor(EXTRACT(EPOCH FROM (ended_at-started_at))/3600)::text,2,'0') || ':' ||
               lpad(floor(mod(EXTRACT(EPOCH FROM (ended_at-started_at)),3600)/60)::text,2,'0') || ':' ||
               lpad(floor(mod(EXTRACT(EPOCH FROM (ended_at-started_at)),60))::text,2,'0') END AS duration,
             interval_id,started_at
      FROM enriched
      WHERE ($5::text IS NULL OR LOWER(COALESCE(team_leader,''))=LOWER($5))
      ORDER BY lob,team_leader,employee_name,started_at,interval_id LIMIT 20000
    `,[fromDate,toDate,lobs,requestedEmployee||null,teamLeaderFilter]);
    const reportRows = result.rows.map(({interval_id,started_at,...row})=>row);
    if (body.format === 'csv') {
      const csv = toCsv(reportRows);
      res.setHeader('Content-Type','text/csv; charset=utf-8');
      res.setHeader('Content-Disposition',`attachment; filename="${requestedLob || 'CCAC_IGNITE'}_Agent_Productivity_${fromDate}_${toDate}.csv"`);
      return res.status(200).send('\uFEFF'+csv);
    }
    return res.status(200).json({success:true,report:'agent_productivity',database:'supabase',timezone:'Asia/Manila',lobs,from_date:fromDate,to_date:toDate,truncated:result.rows.length===20000,count:reportRows.length,rows:reportRows});
  } catch (error) {
    const status = Number(error.statusCode)||500;
    console.error('[WorkSync Productivity Report]',{message:error.message||String(error),statusCode:status,code:error.code||null,detail:error.detail||null});
    return res.status(status).json({success:false,error:status>=500?'Agent Productivity Report could not be generated.':error.message});
  }
};
