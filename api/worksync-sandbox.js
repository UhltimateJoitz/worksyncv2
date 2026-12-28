// Sentry is optional. Do not make the API depend on @sentry/node being installed
// unless a SENTRY_DSN is configured. This prevents a missing optional package
// from crashing the Vercel function during module initialization.
let Sentry = null;
if (process.env.SENTRY_DSN) {
  try {
    Sentry = require('@sentry/node');
    Sentry.init({
      dsn: process.env.SENTRY_DSN,
      environment: process.env.VERCEL_ENV || process.env.NODE_ENV || 'preview',
      release: process.env.VERCEL_GIT_COMMIT_SHA || 'worksync-unversioned',
      tracesSampleRate: 0.05,
      sendDefaultPii: false,
      beforeSend(event) {
        // API events must not contain request bodies, auth tokens, cookies, or query strings.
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
  } catch (sentryLoadError) {
    // Monitoring must never prevent the operational API from starting.
    console.warn('WorkSync Sentry integration unavailable; continuing without error reporting:', sentryLoadError.message);
    Sentry = null;
  }
}

// Load database dependencies after optional monitoring initialization.
const { neon } = require('@neondatabase/serverless');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://zjlauzyixseebifyvvvz.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_cFJ4HQ5nSa3T5GDYJl56sw_OUpXHF7l';
const REQUIRED_TABLES = ['roster', 'schedule_versions', 'schedules', 'schedule_activities', 'schedule_change_log'];
const ALLOWED_TABLES = new Set(REQUIRED_TABLES);
const ROSTER_SYNC_COLUMNS = [
  'employee_id', 'name', 'email', 'lob', 'group_name', 'subgroup', 'site',
  'team_leader', 'verint_group', 'intalk_id', 'active', 'created_at',
  'channel_allocation', 'workforce_role'
];
const ALLOWED_ROLES = new Set(['admin', 'wfm', 'ops']);
const DISPERSION_ACTIVITY_TYPES = new Set(['Break 1', 'Lunch 1', 'Break 2', 'Lunch 2']);

function normalizeBranch(value) {
  const raw = String(value || '').trim().toUpperCase();
  if (raw.includes('CMIP')) return 'CMIP';
  if (raw.includes('CDI')) return 'CDI';
  if (raw.includes('CCAC')) return 'CCAC';
  return raw;
}

function send(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.json(body);
}

function ident(value) {
  const name = String(value || '');
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error(`Invalid SQL identifier: ${name}`);
  return `"${name}"`;
}

function parseSelection(value) {
  const raw = String(value || '*').trim();
  if (!raw || raw === '*') return '*';
  return raw.split(',').map(part => {
    const item = part.trim();
    const aliasMatch = item.match(/^([a-z_][a-z0-9_]*)\s*:\s*([a-z_][a-z0-9_]*)$/i);
    if (aliasMatch) return `${ident(aliasMatch[2])} AS ${ident(aliasMatch[1])}`;
    const asMatch = item.match(/^([a-z_][a-z0-9_]*)(?:\s+as\s+([a-z_][a-z0-9_]*))?$/i);
    if (!asMatch) throw new Error(`Unsupported select expression: ${item}`);
    return asMatch[2] ? `${ident(asMatch[1])} AS ${ident(asMatch[2])}` : ident(asMatch[1]);
  }).join(', ');
}

function makeWhere(filters, params) {
  const clauses = [];
  for (const filter of (filters || [])) {
    const col = ident(filter.column);
    const op = String(filter.operator || '').toLowerCase();
    const value = filter.value;
    if (op === 'eq' && value === null) clauses.push(`${col} IS NULL`);
    else if (op === 'neq' && value === null) clauses.push(`${col} IS NOT NULL`);
    else if (op === 'is') {
      if (value === null) clauses.push(`${col} IS NULL`);
      else if (value === true) clauses.push(`${col} IS TRUE`);
      else if (value === false) clauses.push(`${col} IS FALSE`);
      else throw new Error(`Unsupported IS filter for ${filter.column}`);
    } else if (op === 'in') {
      if (!Array.isArray(value) || !value.length) { clauses.push('FALSE'); continue; }
      const marks = value.map(v => { params.push(v); return `$${params.length}`; });
      clauses.push(`${col} IN (${marks.join(', ')})`);
    } else {
      const operators = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };
      if (!operators[op]) throw new Error(`Unsupported filter operator: ${op}`);
      params.push(value);
      clauses.push(`${col} ${operators[op]} $${params.length}`);
    }
  }
  return clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
}

function asError(message, code) { return { message: String(message || 'Database request failed'), code: code || 'WORKSYNC_NEON_ERROR' }; }

async function authenticate(req) {
  const auth = req.headers.authorization || '';
  if (!/^Bearer\s+\S+/i.test(auth)) throw Object.assign(new Error('Sign in to WorkSync before using the Neon Sandbox.'), { statusCode: 401 });
  const userResponse = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: auth }
  });
  if (!userResponse.ok) throw Object.assign(new Error('Your WorkSync session is invalid or expired. Sign in again.'), { statusCode: 401 });
  const user = await userResponse.json();
  const profileUrl = new URL(`${SUPABASE_URL}/rest/v1/profiles`);
  profileUrl.searchParams.set('id', `eq.${user.id}`);
  profileUrl.searchParams.set('select', 'id,employee_id,display_name,role');
  const profileResponse = await fetch(profileUrl, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: auth },
    signal: AbortSignal.timeout(10000)
  });
  if (!profileResponse.ok) throw Object.assign(new Error('Could not verify your WorkSync access role.'), { statusCode: 403 });
  const profile = (await profileResponse.json())[0];
  if (!profile) throw Object.assign(new Error('No WorkSync profile is linked to this account.'), { statusCode: 403 });
  let role = String(profile.role || '').trim().toLowerCase();
  if (role === 'ops_om') role = 'ops';
  if (!ALLOWED_ROLES.has(role)) throw Object.assign(new Error('Only Admin, WFM, or Operations roles can use the Neon Sandbox data router.'), { statusCode: 403 });

  let branches = [];
  if (role === 'ops') {
    const branchUrl = new URL(`${SUPABASE_URL}/rest/v1/user_branches`);
    branchUrl.searchParams.set('profile_id', `eq.${user.id}`);
    branchUrl.searchParams.set('select', 'branch');
    const branchResponse = await fetch(branchUrl, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: auth },
      signal: AbortSignal.timeout(10000)
    });
    if (!branchResponse.ok) throw Object.assign(new Error('Unable to verify Operations branch access.'), { statusCode: 403 });
    branches = (await branchResponse.json()).map(row => normalizeBranch(row.branch)).filter(x => ['CCAC', 'CMIP', 'CDI'].includes(x));
    if (!branches.length) throw Object.assign(new Error('No Operations branch access is configured for this account.'), { statusCode: 403 });
  }
  return { user, profile, role, branches };
}

async function resolveHgsAccess(sql, authContext) {
  const profileId = authContext.user.id;
  const memberships = await sql.query(
    `SELECT m.id AS membership_id, m.account_role, m.is_active,
            a.id AS account_id, a.account_key, a.account_name, a.status AS account_status
       FROM public.account_memberships m
       JOIN public.accounts a ON a.id = m.account_id
      WHERE m.profile_id = $1::uuid AND m.is_active = TRUE
        AND a.account_key = 'hgs' AND a.status = 'active'
      LIMIT 2`, [profileId]
  );
  if (memberships.length !== 1) {
    throw Object.assign(new Error(memberships.length ? 'Your WorkSync account has ambiguous HGS memberships. Contact an administrator.' : 'Your HGS WorkSync membership has not been provisioned in Neon yet.'), { statusCode: 403, code: 'HGS_MEMBERSHIP_REQUIRED' });
  }
  const membership = memberships[0];
  if (String(membership.account_role).toLowerCase() !== authContext.role) {
    throw Object.assign(new Error('Your Supabase role and HGS membership role do not match. Contact a WorkSync administrator.'), { statusCode: 403, code: 'ROLE_ASSIGNMENT_MISMATCH' });
  }

  const lobs = await sql.query(
    `SELECT DISTINCT l.lob_key, l.lob_name, la.assignment_type
       FROM public.lob_assignments la
       JOIN public.account_lobs l ON l.id = la.lob_id
      WHERE la.membership_id = $1::uuid AND la.is_active = TRUE AND l.status = 'active'
      ORDER BY l.lob_key`, [membership.membership_id]
  );
  const groups = await sql.query(
    `SELECT DISTINCT g.group_key, g.group_name, l.lob_key, ga.assignment_type
       FROM public.operating_group_assignments ga
       JOIN public.operating_groups g ON g.id = ga.operating_group_id
       JOIN public.account_lobs l ON l.id = g.lob_id
      WHERE ga.membership_id = $1::uuid AND ga.is_active = TRUE AND g.status = 'active' AND l.status = 'active'
      ORDER BY l.lob_key, g.group_key`, [membership.membership_id]
  );
  if (!lobs.length) throw Object.assign(new Error('No active LOB access is assigned to your HGS membership.'), { statusCode: 403, code: 'LOB_ASSIGNMENT_REQUIRED' });

  const requiredAssignmentType = { admin: 'manager', wfm: 'wfm', ops: 'ops', tl: 'tl', user: 'user' }[authContext.role];
  if (!requiredAssignmentType || lobs.some(x => String(x.assignment_type).toLowerCase() !== requiredAssignmentType) || groups.some(x => String(x.assignment_type).toLowerCase() !== requiredAssignmentType)) {
    throw Object.assign(new Error('Your HGS LOB or operating-group assignment type does not match your WorkSync role.'), { statusCode: 403, code: 'ASSIGNMENT_ROLE_MISMATCH' });
  }

  const lobKeys = [...new Set(lobs.map(x => String(x.lob_key).toUpperCase()))];
  const groupKeys = [...new Set(groups.map(x => String(x.group_key).toUpperCase()))];
  const ccacBroad = lobs.some(x => String(x.lob_key).toUpperCase() === 'CCAC');
  const effectiveBranches = [...new Set([
    ...lobKeys.filter(x => x !== 'CCAC'),
    ...(ccacBroad ? ['CCAC', 'CMIP', 'CDI'] : groupKeys.filter(x => ['CCAC', 'CMIP', 'CDI'].includes(x)))
  ])];
  if (!effectiveBranches.length) throw Object.assign(new Error('Your HGS membership has no usable roster or schedule scope.'), { statusCode: 403, code: 'EMPTY_ACCESS_SCOPE' });

  return {
    ...authContext,
    account: { key: membership.account_key, name: membership.account_name },
    membershipId: membership.membership_id,
    lobKeys,
    groupKeys,
    branches: effectiveBranches,
    assignments: { lobs, operatingGroups: groups }
  };
}

async function checkSchema(sql) {
  const result = await sql.query(
    'SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = ANY($2::text[])',
    ['public', REQUIRED_TABLES]
  );
  const present = new Set(result.map(row => row.table_name));
  return { ready: REQUIRED_TABLES.every(name => present.has(name)), missing: REQUIRED_TABLES.filter(name => !present.has(name)) };
}

async function requireSchema(sql) {
  const schema = await checkSchema(sql);
  if (!schema.ready) throw Object.assign(new Error(`Neon is reachable, but its WorkSync schema is incomplete. Missing: ${schema.missing.join(', ')}. Run neon/worksync-sandbox-schema.sql in the Neon SQL Editor.`), { statusCode: 409 });
}

function shapeMutationRows(rows, q, returning) {
  if (!returning) return null;
  if (q.single) {
    if (rows.length !== 1) throw Object.assign(new Error(rows.length ? 'Multiple rows returned for a single-row mutation.' : 'No row was returned by the mutation.'), { statusCode: 409 });
    return rows[0];
  }
  if (q.maybeSingle) {
    if (rows.length > 1) throw Object.assign(new Error('Multiple rows returned for a maybeSingle mutation.'), { statusCode: 409 });
    return rows[0] || null;
  }
  return rows;
}

function branchExpr(alias) {
  return `CASE WHEN UPPER(COALESCE(${alias}.lob, '')) LIKE '%CMIP%' THEN 'CMIP' WHEN UPPER(COALESCE(${alias}.lob, '')) LIKE '%CDI%' THEN 'CDI' WHEN UPPER(COALESCE(${alias}.lob, '')) LIKE '%CCAC%' THEN 'CCAC' ELSE UPPER(TRIM(COALESCE(${alias}.lob, ''))) END`;
}

function scopeForTable(table, branches) {
  if (!branches || !branches.length) return 'TRUE';
  const list = branches.map(x => `'${String(x).replace(/'/g, "''")}'`).join(',');
  if (table === 'roster') return `${branchExpr('r')} IN (${list})`;
  if (table === 'schedule_versions') return `UPPER(v.lob) IN (${list}) OR (UPPER(v.lob) LIKE '%CCAC%' AND 'CCAC' IN (${list}))`;
  if (table === 'schedules') return `EXISTS (SELECT 1 FROM public.roster r JOIN public.schedule_versions v ON v.id = s.schedule_version_id WHERE r.employee_id = s.employee_id AND (${branchExpr('r')} IN (${list})) AND (${scopeForTable('schedule_versions', branches).replaceAll('v.', 'v.')}))`;
  if (table === 'schedule_activities') return `EXISTS (SELECT 1 FROM public.schedules s JOIN public.roster r ON r.employee_id = s.employee_id JOIN public.schedule_versions v ON v.id = s.schedule_version_id WHERE s.id = a.schedule_id AND ${branchExpr('r')} IN (${list}) AND (UPPER(v.lob) IN (${list}) OR (UPPER(v.lob) LIKE '%CCAC%' AND 'CCAC' IN (${list}))))`;
  if (table === 'schedule_change_log') return `employee_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.roster r WHERE r.employee_id = schedule_change_log.employee_id AND ${branchExpr('r')} IN (${list}))`;
  return 'FALSE';
}

function scopedTable(table, branches) {
  if (!branches || !branches.length) return { from: `public.${ident(table)}`, where: 'TRUE' };
  const alias = { roster: 'r', schedule_versions: 'v', schedules: 's', schedule_activities: 'a', schedule_change_log: 'schedule_change_log' }[table];
  const from = `public.${ident(table)}${alias === 'schedule_change_log' ? '' : ` ${alias}`}`;
  return { from, where: scopeForTable(table, branches) };
}

async function runGenericQuery(sql, q, authContext) {
  const table = String(q.table || '');
  if (!ALLOWED_TABLES.has(table)) throw new Error(`Table ${table} is not available in the Neon Sandbox router.`);
  const scoped = scopedTable(table, authContext.branches);
  const tableSql = scoped.from;
  const action = String(q.action || 'select').toLowerCase();
  const params = [];
  const requestedWhere = makeWhere(q.filters, params);
  const where = ` WHERE (${scoped.where})${requestedWhere ? ` AND (${requestedWhere.slice(7)})` : ''}`;
  const returning = q.returning ? parseSelection(q.returning) : null;

  if (action === 'select') {
    const columns = parseSelection(q.columns || '*');
    const order = (q.orders || []).map(item => `${ident(item.column)} ${item.ascending === false ? 'DESC' : 'ASC'}${item.nullsFirst === true ? ' NULLS FIRST' : item.nullsFirst === false ? ' NULLS LAST' : ''}`).join(', ');
    let count = null;
    if (q.count === 'exact' || q.head) {
      const countRows = await sql.query(`SELECT COUNT(*)::bigint AS count FROM ${tableSql}${where}`, params);
      count = Number(countRows?.[0]?.count || 0);
    }
    if (q.head) return { data: null, error: null, count };
    let text = `SELECT ${columns} FROM ${tableSql}${where}`;
    if (order) text += ` ORDER BY ${order}`;
    if (q.limit !== null && q.limit !== undefined && q.limit !== '' && Number.isFinite(Number(q.limit)) && Number(q.limit) >= 0) text += ` LIMIT ${Math.min(10000, Number(q.limit))}`;
    const rows = await sql.query(text, params);
    if (q.single) {
      if (rows.length !== 1) return { data: null, error: asError(rows.length ? 'Multiple rows returned for a single-row query.' : 'No row found.', 'PGRST116'), count };
      return { data: rows[0], error: null, count };
    }
    if (q.maybeSingle) {
      if (rows.length > 1) return { data: null, error: asError('Multiple rows returned for maybeSingle query.', 'PGRST116'), count };
      return { data: rows[0] || null, error: null, count };
    }
    return { data: rows, error: null, count };
  }

  if (action === 'insert' || action === 'upsert') {
    if (authContext.role === 'ops' || authContext.role === 'tl' || authContext.role === 'user') throw Object.assign(new Error('This role has read-only access in the Sandbox data router.'), { statusCode: 403 });
    const incomingRows = Array.isArray(q.values) ? q.values : [q.values];
    if (!['roster', 'schedule_versions'].includes(table)) throw Object.assign(new Error('Generic writes are limited to roster and schedule version records. Use the dedicated schedule publishing action for schedules and activities.'), { statusCode: 403 });
    if (incomingRows.some(row => !row || !authContext.branches.includes(normalizeBranch(row.lob)))) throw Object.assign(new Error('Write contains a LOB or operating group outside your HGS assignment.'), { statusCode: 403 });
    const rows = Array.isArray(q.values) ? q.values : [q.values];
    if (!rows.length || !rows[0] || typeof rows[0] !== 'object') throw new Error('Insert payload is empty.');
    if (rows.length > 5000) throw new Error('Insert payload is too large. Split it into smaller batches.');
    const columns = [...new Set(rows.flatMap(row => Object.keys(row)))];
    if (!columns.length) throw new Error('Insert payload has no columns.');
    columns.forEach(ident);
    const values = [];
    const tuples = rows.map(row => {
      const marks = columns.map(col => { values.push(row[col] === undefined ? null : row[col]); return `$${values.length}`; });
      return `(${marks.join(', ')})`;
    });
    let text = `INSERT INTO public.${ident(table)} (${columns.map(ident).join(', ')}) VALUES ${tuples.join(', ')}`;
    if (action === 'upsert') {
      const conflictCols = String(q.onConflict || '').split(',').map(x => x.trim()).filter(Boolean);
      if (!conflictCols.length) throw new Error('Upsert requires an onConflict column.');
      conflictCols.forEach(ident);
      const updates = columns.filter(col => !conflictCols.includes(col));
      if (!updates.length) text += ` ON CONFLICT (${conflictCols.map(ident).join(', ')}) DO NOTHING`;
      else text += ` ON CONFLICT (${conflictCols.map(ident).join(', ')}) DO UPDATE SET ${updates.map(col => `${ident(col)} = EXCLUDED.${ident(col)}`).join(', ')}`;
    }
    if (returning) text += ` RETURNING ${returning}`;
    const result = await sql.query(text, values);
    return { data: shapeMutationRows(result, q, returning), error: null, count: result.length };
  }

  if (action === 'update') {
    if (authContext.role === 'ops' || authContext.role === 'tl' || authContext.role === 'user') throw Object.assign(new Error('This role has read-only access in the Sandbox data router.'), { statusCode: 403 });
    const updateParams = [];
    const values = q.values || {};
    const entries = Object.entries(values);
    if (!entries.length) throw new Error('Update payload is empty.');
    const setSql = entries.map(([key, value]) => { updateParams.push(value); return `${ident(key)} = $${updateParams.length}`; }).join(', ');
    const updateWhere = makeWhere(q.filters, updateParams);
    if (!updateWhere) throw new Error('Sandbox update requires at least one filter.');
    // Enforce the same server-derived tenant/LOB scope on UPDATE as SELECT/DELETE.
    // tableSql includes the trusted per-table alias referenced by scoped.where.
    const scopedUpdateWhere = ` WHERE (${scoped.where}) AND (${updateWhere.slice(7)})`;
    const text = `UPDATE ${tableSql} SET ${setSql}${scopedUpdateWhere}${returning ? ` RETURNING ${returning}` : ''}`;
    const result = await sql.query(text, updateParams);
    return { data: shapeMutationRows(result, q, returning), error: null, count: result.length };
  }

  if (action === 'delete') {
    if (authContext.role === 'ops' || authContext.role === 'tl' || authContext.role === 'user') throw Object.assign(new Error('This role has read-only access in the Sandbox data router.'), { statusCode: 403 });
    if (!where) throw new Error('Sandbox delete requires at least one filter.');
    const text = `DELETE FROM ${tableSql}${where}${returning ? ` RETURNING ${returning}` : ''}`;
    const result = await sql.query(text, params);
    return { data: shapeMutationRows(result, q, returning), error: null, count: result.length };
  }

  throw new Error(`Unsupported database action: ${action}`);
}

async function syncRoster(sql, rows, authContext) {
  if (!['admin', 'wfm'].includes(authContext.role)) throw Object.assign(new Error('Only Admin or WFM can synchronize the master roster.'), { statusCode: 403 });
  if (!Array.isArray(rows) || !rows.length) throw new Error('No production roster rows were supplied for synchronization.');
  if (rows.length > 2000) throw new Error('Roster sync exceeds the supported 2,000-row limit.');
  const clean = rows.map(row => {
    if (!authContext.branches.includes(normalizeBranch(row.lob))) throw Object.assign(new Error('Roster sync includes a LOB or operating group outside your HGS assignment.'), { statusCode: 403 });
    const out = {};
    for (const col of ROSTER_SYNC_COLUMNS) if (Object.prototype.hasOwnProperty.call(row, col)) out[col] = row[col];
    out.employee_id = String(out.employee_id || '').trim();
    if (!out.employee_id) throw new Error('A roster row is missing employee_id.');
    if (out.active === undefined || out.active === null) out.active = true;
    return out;
  });
  const columns = [...new Set(clean.flatMap(row => Object.keys(row)))];
  const values = [];
  const tuples = clean.map(row => `(${columns.map(col => { values.push(row[col] === undefined ? null : row[col]); return `$${values.length}`; }).join(', ')})`);
  const updateCols = columns.filter(col => col !== 'employee_id');
  const text = `INSERT INTO public.roster (${columns.map(ident).join(', ')}) VALUES ${tuples.join(', ')} ON CONFLICT (employee_id) DO UPDATE SET ${updateCols.map(col => `${ident(col)} = EXCLUDED.${ident(col)}`).join(', ')}`;
  await sql.query(text, values);
  return { synced: clean.length };
}

async function publishSchedule(sql, payload, authContext) {
  if (!['admin', 'wfm'].includes(authContext.role)) throw Object.assign(new Error('Only Admin or WFM can publish schedules.'), { statusCode: 403 });
  const user = authContext.user;
  const version = payload.version || {};
  const schedules = payload.schedules;
  const activities = payload.activities;
  const lob = String(payload.lob || '').trim().toUpperCase();
  const weekStart = String(version.week_start || '').slice(0, 10);
  const weekEnd = String(version.week_end || '').slice(0, 10);
  const allowedScheduleKeys = new Set([...authContext.branches, ...(authContext.lobKeys.includes('CCAC') ? ['CET', 'CIT', 'CAT'] : [])]);
  if (!allowedScheduleKeys.has(lob)) throw Object.assign(new Error('You are not assigned to publish schedules for this LOB or operating group.'), { statusCode: 403 });
  if (!['CCAC', 'CMIP', 'CDI', 'CET', 'CIT', 'CAT'].includes(lob)) throw new Error('This LOB is registered but its schedule schema adapter is not yet enabled.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart) || !/^\d{4}-\d{2}-\d{2}$/.test(weekEnd)) throw new Error('Invalid schedule week dates.');
  if (!Array.isArray(schedules) || !schedules.length || !Array.isArray(activities)) throw new Error('Schedule payload is incomplete.');
  if (schedules.length > 5000 || activities.length > 20000) throw new Error('Schedule payload exceeds the supported size.');
  const scheduleKeys = new Set();
  for (const row of schedules) {
    if (!row.employee_id || !/^\d{4}-\d{2}-\d{2}$/.test(String(row.schedule_date || '').slice(0, 10))) throw new Error('A schedule row is missing employee_id or a valid schedule_date.');
    const key = `${row.employee_id}|${String(row.schedule_date).slice(0, 10)}`;
    if (scheduleKeys.has(key)) throw new Error(`Duplicate employee/date schedule row: ${key}`);
    scheduleKeys.add(key);
  }
  for (const row of activities) {
    const key = `${row.employee_id}|${String(row.schedule_date || '').slice(0, 10)}`;
    if (!scheduleKeys.has(key)) throw new Error(`Activity does not match a schedule row: ${key}`);
  }
  const schedulePayload = schedules.map(row => ({
    employee_id: String(row.employee_id), schedule_date: String(row.schedule_date).slice(0, 10),
    schedule_status: row.schedule_status || null, shift_start: row.shift_start || null, shift_end: row.shift_end || null,
    agent_group: row.agent_group || null, channel_allocation: row.channel_allocation || null,
    team_leader_snapshot: row.team_leader_snapshot || null
  }));
  const activityPayload = activities.map(row => ({
    employee_id: String(row.employee_id), schedule_date: String(row.schedule_date).slice(0, 10),
    activity_type: String(row.activity_type || ''), start_time: row.start_time || null, end_time: row.end_time || null
  }));

  const text = `
    WITH new_version AS (
      INSERT INTO public.schedule_versions (
        lob, week_start, week_end, version_number, source_file_name,
        status, uploaded_by, published_at, published_by
      )
      VALUES (
        $1, $2::date, $3::date,
        COALESCE((SELECT MAX(version_number) + 1 FROM public.schedule_versions WHERE week_start = $2::date AND week_end = $3::date), 1),
        $4, 'published', $5, NOW(), $5
      )
      RETURNING id, version_number
    ), new_schedules AS (
      INSERT INTO public.schedules (schedule_version_id, employee_id, schedule_date, schedule_status, shift_start, shift_end, agent_group, channel_allocation, team_leader_snapshot)
      SELECT v.id, x.employee_id, x.schedule_date, x.schedule_status, x.shift_start, x.shift_end, x.agent_group, x.channel_allocation, x.team_leader_snapshot
      FROM new_version v
      CROSS JOIN jsonb_to_recordset($6::jsonb) AS x(employee_id text, schedule_date date, schedule_status text, shift_start time, shift_end time, agent_group text, channel_allocation text, team_leader_snapshot text)
      RETURNING id, employee_id, schedule_date
    ), new_activities AS (
      INSERT INTO public.schedule_activities (schedule_id, activity_type, start_time, end_time)
      SELECT s.id, a.activity_type, a.start_time, a.end_time
      FROM new_schedules s
      JOIN jsonb_to_recordset($7::jsonb) AS a(employee_id text, schedule_date date, activity_type text, start_time time, end_time time)
        ON a.employee_id = s.employee_id AND a.schedule_date = s.schedule_date
      RETURNING id
    ), archived_versions AS (
      UPDATE public.schedule_versions old
      SET status = 'archived'
      WHERE old.status = 'published' AND old.lob = $1
        AND old.week_start <= $3::date AND old.week_end >= $2::date
        AND old.id NOT IN (SELECT id FROM new_version)
      RETURNING old.id
    )
    SELECT
      (SELECT id FROM new_version LIMIT 1) AS version_id,
      (SELECT version_number FROM new_version LIMIT 1) AS version_number,
      (SELECT COUNT(*) FROM new_schedules)::int AS schedule_count,
      (SELECT COUNT(*) FROM new_activities)::int AS activity_count,
      (SELECT COUNT(*) FROM archived_versions)::int AS archived_count
  `;
  const result = await sql.query(text, [lob, weekStart, weekEnd, version.source_file_name || 'WorkSync schedule import', user.id, JSON.stringify(schedulePayload), JSON.stringify(activityPayload)]);
  const row = result?.[0] || {};
  if (!row.version_id || Number(row.schedule_count) !== schedules.length || Number(row.activity_count) !== activities.length) {
    throw new Error(`Atomic Neon publication did not return a complete commit acknowledgement (version ${row.version_id || 'missing'}, schedules ${row.schedule_count ?? 0}/${schedules.length}, activities ${row.activity_count ?? 0}/${activities.length}).`);
  }
  return { success: true, versionId: row.version_id, versionNumber: Number(row.version_number), scheduleCount: Number(row.schedule_count), activityCount: Number(row.activity_count), archivedCount: Number(row.archived_count) };
}

async function loadDispersion(sql, date, authContext) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) throw new Error('A valid schedule date is required.');
  const allowedBranches = authContext.branches.filter(x => ['CCAC', 'CMIP', 'CDI'].includes(x));
  if (!allowedBranches.length) throw Object.assign(new Error('Break Dispersion is only available to users assigned to the CCAC LOB or its operating groups.'), { statusCode: 403 });
  const versions = await sql.query(
    `SELECT id, lob, version_number, week_start, week_end, status, source_file_name, published_at
     FROM public.schedule_versions
     WHERE status = 'published' AND UPPER(lob) = ANY($2::text[]) AND week_start <= $1::date AND week_end >= $1::date
     ORDER BY version_number DESC, published_at DESC LIMIT 1`, [date, allowedBranches]
  );
  if (!versions.length) return { versions: [], schedules: [], roster: [], activities: [] };
  // Join roster before returning schedules: a group-scoped WFM must not receive
  // schedules belonging to sibling operating groups in the same CCAC version.
  const branchSql = `CASE WHEN UPPER(COALESCE(r.lob, '')) LIKE '%CMIP%' THEN 'CMIP' WHEN UPPER(COALESCE(r.lob, '')) LIKE '%CDI%' THEN 'CDI' WHEN UPPER(COALESCE(r.lob, '')) LIKE '%CCAC%' THEN 'CCAC' ELSE UPPER(TRIM(COALESCE(r.lob, ''))) END`;
  const schedules = await sql.query(
    `SELECT s.id, s.schedule_version_id, s.employee_id, s.schedule_date, s.schedule_status, s.shift_start, s.shift_end
     FROM public.schedules s
     JOIN public.roster r ON r.employee_id = s.employee_id
     WHERE s.schedule_version_id = $1 AND s.schedule_date = $2::date
       AND ${branchSql} = ANY($3::text[])
     ORDER BY s.employee_id`, [versions[0].id, date, allowedBranches]
  );
  const employeeIds = [...new Set(schedules.map(row => String(row.employee_id)))];
  const scheduleIds = schedules.map(row => row.id);
  let roster = [], activities = [];
  if (employeeIds.length) roster = await sql.query(
    'SELECT employee_id, name, team_leader, group_name, lob, site, active, channel_allocation FROM public.roster WHERE employee_id = ANY($1::text[])', [employeeIds]
  );
  if (scheduleIds.length) activities = await sql.query(
    'SELECT id, schedule_id, activity_type, start_time, end_time FROM public.schedule_activities WHERE schedule_id = ANY($1::bigint[]) ORDER BY start_time', [scheduleIds]
  );
  return { versions, schedules, roster, activities };
}

async function applyDispersion(sql, payload, authContext) {
  if (!['admin', 'wfm'].includes(authContext.role)) throw Object.assign(new Error('Only Admin or WFM can apply Break Dispersion changes.'), { statusCode: 403 });
  if (!authContext.branches.some(x => ['CCAC', 'CMIP', 'CDI'].includes(x))) throw Object.assign(new Error('Break Dispersion is only available to users assigned to the CCAC LOB or its operating groups.'), { statusCode: 403 });
  const date = String(payload.date || '');
  const employeeIds = [...new Set((payload.employeeIds || []).map(String).filter(Boolean))];
  const activities = payload.activities || [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !employeeIds.length || !Array.isArray(activities) || !activities.length) throw new Error('Break Dispersion apply payload is incomplete.');
  if (activities.some(a => !DISPERSION_ACTIVITY_TYPES.has(String(a.activity_type)))) throw new Error('Only Break 1, Lunch 1, Break 2, and Lunch 2 can be applied by Break Dispersion.');
  const allowedBranches = authContext.branches.filter(x => ['CCAC', 'CMIP', 'CDI'].includes(x));
  const branchSql = `CASE WHEN UPPER(COALESCE(r.lob, '')) LIKE '%CMIP%' THEN 'CMIP' WHEN UPPER(COALESCE(r.lob, '')) LIKE '%CDI%' THEN 'CDI' WHEN UPPER(COALESCE(r.lob, '')) LIKE '%CCAC%' THEN 'CCAC' ELSE UPPER(TRIM(COALESCE(r.lob, ''))) END`;
  const versions = await sql.query(
    `SELECT v.id, v.lob FROM public.schedule_versions v
     JOIN public.schedules s ON s.schedule_version_id = v.id AND s.schedule_date = $1::date
     JOIN public.roster r ON r.employee_id = s.employee_id
     WHERE v.status = 'published' AND UPPER(v.lob) = ANY($2::text[])
       AND v.week_start <= $1::date AND v.week_end >= $1::date
       AND s.employee_id = ANY($3::text[]) AND ${branchSql} = ANY($2::text[])
     GROUP BY v.id, v.lob, v.version_number, v.published_at
     HAVING COUNT(DISTINCT s.employee_id) = cardinality($3::text[])
     ORDER BY v.version_number DESC, v.published_at DESC LIMIT 1`, [date, allowedBranches, employeeIds]
  );
  if (!versions.length) throw Object.assign(new Error('No single published schedule version contains every requested agent within your assigned operating-group scope.'), { statusCode: 403 });
  const schedules = await sql.query(
    `SELECT s.id, s.employee_id FROM public.schedules s
     JOIN public.roster r ON r.employee_id = s.employee_id
     WHERE s.schedule_version_id = $1 AND s.schedule_date = $2::date
       AND s.employee_id = ANY($3::text[]) AND ${branchSql} = ANY($4::text[])`,
    [versions[0].id, date, employeeIds, allowedBranches]
  );
  const scheduleMap = new Map(schedules.map(row => [String(row.employee_id), row.id]));
  const missing = employeeIds.filter(id => !scheduleMap.has(id));
  if (missing.length) throw new Error(`Agents without a published Neon schedule: ${missing.join(', ')}.`);
  const validActivities = activities.map(a => ({
    employee_id: String(a.employee_id || ''), activity_type: String(a.activity_type || ''),
    start_time: a.start_time, end_time: a.end_time
  }));
  if (validActivities.some(a => !scheduleMap.has(a.employee_id))) throw new Error('An activity row belongs to an employee without a schedule for the selected date.');

  const text = `
    WITH target_schedules AS (
      SELECT id, employee_id FROM public.schedules
      WHERE schedule_version_id = $1 AND schedule_date = $2::date AND employee_id = ANY($3::text[])
    ), deleted AS (
      DELETE FROM public.schedule_activities
      WHERE schedule_id IN (SELECT id FROM target_schedules)
        AND activity_type IN ('Break 1', 'Lunch 1', 'Break 2', 'Lunch 2')
      RETURNING schedule_id
    ), inserted AS (
      INSERT INTO public.schedule_activities (schedule_id, activity_type, start_time, end_time)
      SELECT t.id, a.activity_type, a.start_time, a.end_time
      FROM target_schedules t
      JOIN jsonb_to_recordset($4::jsonb) AS a(employee_id text, activity_type text, start_time time, end_time time)
        ON a.employee_id = t.employee_id
      CROSS JOIN (SELECT COUNT(*) FROM deleted) delete_barrier
      RETURNING id
    )
    SELECT (SELECT COUNT(*) FROM inserted)::int AS activity_count,
           (SELECT COUNT(*) FROM target_schedules)::int AS schedule_count
  `;
  const result = await sql.query(text, [versions[0].id, date, employeeIds, JSON.stringify(validActivities)]);
  const row = result?.[0] || {};
  if (Number(row.schedule_count) !== employeeIds.length || Number(row.activity_count) !== validActivities.length) throw new Error('Neon did not commit the complete Break Dispersion payload.');
  return { success: true, activityCount: Number(row.activity_count), schedulesTouched: Number(row.schedule_count) };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin && host) {
    try { if (new URL(origin).host !== host) return send(res, 403, { error: 'Cross-origin requests are not allowed.' }); }
    catch { return send(res, 403, { error: 'Invalid request origin.' }); }
  }
  try {
    const authContext = await authenticate(req);
    const connectionString = process.env.NEON_DATABASE_URL;
    if (!connectionString) return send(res, 503, { error: 'NEON_DATABASE_URL is not configured for this Vercel deployment. Add it to the Preview environment and redeploy.' });
    const sql = neon(connectionString);
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const action = String(body.action || '');

    if (action === 'health') {
      await sql.query('SELECT 1 AS ping');
      const schema = await checkSchema(sql);
      let rosterCount = null;
      if (!schema.missing.includes('roster')) {
        const rows = await sql.query('SELECT COUNT(*)::bigint AS count FROM public.roster');
        rosterCount = Number(rows?.[0]?.count || 0);
      }
      return send(res, 200, { connected: true, mode: 'Vercel server-side Neon adapter', schemaReady: schema.ready, missingTables: schema.missing, rosterCount });
    }

    if (action !== 'health') await requireSchema(sql);
    const accessContext = await resolveHgsAccess(sql, authContext);
    if (action === 'access_context') {
      return send(res, 200, { success: true, account: accessContext.account, role: accessContext.role, lobKeys: accessContext.lobKeys, operatingGroups: accessContext.groupKeys, assignments: accessContext.assignments });
    }
    if (action === 'query') {
      const result = await runGenericQuery(sql, body.query || {}, accessContext);
      return send(res, 200, result);
    }
    if (action === 'sync_roster') {
      const result = await syncRoster(sql, body.rows, accessContext);
      return send(res, 200, { success: true, ...result });
    }
    if (action === 'publish_schedule') {
      const result = await publishSchedule(sql, body.payload || {}, accessContext);
      return send(res, 200, result);
    }
    if (action === 'dispersion_load') {
      const result = await loadDispersion(sql, body.date, accessContext);
      return send(res, 200, result);
    }
    if (action === 'dispersion_apply') {
      const result = await applyDispersion(sql, body.payload || {}, accessContext);
      return send(res, 200, result);
    }
    return send(res, 400, { error: `Unknown WorkSync Neon action: ${action}` });
  } catch (error) {
    const status = Number(error?.statusCode) || 500;
    // Capture unexpected server failures, not expected auth/validation responses.
    if (status >= 500 && Sentry) {
      Sentry.withScope(scope => {
        scope.setTag('component', 'neon-sandbox-api');
        scope.setTag('http.status_code', String(status));
        scope.setContext('worksync', { action: String(req.body?.action || 'unknown') });
        Sentry.captureException(error);
      });
      await Sentry.flush(1500);
    }
    console.error('WorkSync Neon Sandbox API error:', error?.message || error);
    return send(res, status, { error: error?.message || 'Neon Sandbox request failed.', code: error?.code || null });
  }
};
