'use strict';

const { randomUUID } = require('node:crypto');

const SUPABASE_URL = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';
const EXPORT_ROLES = new Set(['tl', 'ops', 'wfm']);
const TZ = 'Asia/Manila';

function send(res, status, payload, contentType = 'application/json; charset=utf-8') {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Content-Type', contentType);
  return res.status(status).send(payload);
}

function parseBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body || '{}'); }
    catch { throw Object.assign(new Error('Invalid JSON request body.'), { statusCode: 400 }); }
  }
  return {};
}

function normalizeRole(profile) {
  let role = String(profile?.role || '').trim().toLowerCase();
  if (role === 'ops_om') role = 'ops';
  if (role !== 'user' && String(profile?.display_name || '').toLowerCase().includes('bienvenido')) role = 'ops';
  return role;
}

async function authenticateExporter(req) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    throw Object.assign(new Error('Supabase authentication is not configured.'), { statusCode: 503 });
  }
  const authorization = req.headers.authorization || '';
  if (!/^Bearer\s+\S+/i.test(authorization)) {
    throw Object.assign(new Error('Authentication is required.'), { statusCode: 401 });
  }

  const userResponse = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: authorization },
    signal: AbortSignal.timeout(10000)
  });
  if (!userResponse.ok) {
    throw Object.assign(new Error('Your WorkSync session is invalid or expired.'), { statusCode: 401 });
  }
  const user = await userResponse.json();

  const profileUrl = new URL(`${SUPABASE_URL}/rest/v1/profiles`);
  profileUrl.searchParams.set('id', `eq.${user.id}`);
  profileUrl.searchParams.set('select', 'id,employee_id,display_name,role');
  const profileResponse = await fetch(profileUrl, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: authorization },
    signal: AbortSignal.timeout(10000)
  });
  if (!profileResponse.ok) {
    throw Object.assign(new Error('Unable to verify your WorkSync profile.'), { statusCode: 403 });
  }
  const profile = (await profileResponse.json())[0];
  if (!profile) {
    throw Object.assign(new Error('No WorkSync profile is linked to this account.'), { statusCode: 403 });
  }

  const role = normalizeRole(profile);
  if (!EXPORT_ROLES.has(role)) {
    throw Object.assign(new Error('Attendance export is available only to Team Leaders, Operations, and Workforce.'), { statusCode: 403 });
  }
  return { authorization, role };
}

function internalOrigin(req) {
  const configured = process.env.WORKSYNC_PUBLIC_URL;
  if (configured) {
    const url = new URL(configured);
    if (!['https:', 'http:'].includes(url.protocol)) throw new Error('WORKSYNC_PUBLIC_URL must use HTTP or HTTPS.');
    return url.origin;
  }
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;

  const host = String(req.headers.host || '').trim();
  if (!/^(localhost(?::\d+)?|127\.0\.0\.1(?::\d+)?|[a-z0-9.-]+\.vercel\.app)$/i.test(host)) {
    throw Object.assign(new Error('The WorkSync deployment URL is not available for the export service.'), { statusCode: 503 });
  }
  return `${/^localhost|^127\.0\.0\.1/i.test(host) ? 'http' : 'https'}://${host}`;
}

function normalizeTeamLeader(value) {
  return String(value || '').trim().toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  // Prevent spreadsheet formula injection when exported values are opened in Excel.
  if (/^[\s\u0000-\u001f]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function phtTimestamp(value) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).format(date);
}

function timeValue(value) {
  if (!value) return '';
  const raw = String(value);
  return raw.length >= 5 ? raw.slice(0, 8) : raw;
}

function buildCsv(rows) {
  const columns = [
    ['Work Date', row => row.work_date],
    ['Employee ID', row => row.employee_id],
    ['Employee Name', row => row.employee_name],
    ['Team Leader', row => row.team_leader],
    ['Branch', row => row.branch_key],
    ['Schedule Version', row => row.schedule_version_number],
    ['Schedule Status', row => row.schedule_status],
    ['Scheduled Start (PHT)', row => timeValue(row.shift_start)],
    ['Scheduled End (PHT)', row => timeValue(row.shift_end)],
    ['First Login (PHT)', row => phtTimestamp(row.first_login_at)],
    ['Last Login (PHT)', row => phtTimestamp(row.last_login_at)],
    ['Login Source', row => row.login_source],
    ['Attendance Status', row => row.attendance_status],
    ['Late Minutes', row => row.late_minutes],
    ['Early Login Minutes', row => row.early_login_minutes],
    ['Actual Shift Start (PHT)', row => phtTimestamp(row.first_shift_start_at)],
    ['Actual Shift End (PHT)', row => phtTimestamp(row.last_shift_end_at)],
    ['Worked Minutes', row => row.worked_minutes],
    ['Pre-shift OT Minutes', row => row.pre_shift_minutes],
    ['Post-shift OT Minutes', row => row.post_shift_minutes],
    ['RDOT Minutes', row => row.rdot_minutes]
  ];
  const lines = [columns.map(column => csvCell(column[0])).join(',')];
  for (const row of rows) lines.push(columns.map(column => csvCell(column[1](row))).join(','));
  return `\uFEFF${lines.join('\r\n')}`;
}

function exportFilename(body) {
  const year = /^\d{4}$/.test(String(body.year || '')) ? String(body.year) : new Date().toISOString().slice(0, 4);
  const month = /^\d{1,2}$/.test(String(body.month || '')) ? String(body.month).padStart(2, '0') : 'all-months';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? String(body.date) : '';
  return `WorkSync_Attendance_${date || `${year}_${month}`}.csv`;
}

module.exports = async function worksyncAttendanceExport(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { success: false, error: 'Method not allowed.' });
  }

  const requestId = randomUUID();
  let stage = 'authentication';
  try {
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (origin && host) {
      try {
        if (new URL(origin).host !== host) return send(res, 403, { success: false, error: 'Cross-origin requests are not allowed.' });
      } catch {
        return send(res, 403, { success: false, error: 'Invalid request origin.' });
      }
    }

    const auth = await authenticateExporter(req);
    stage = 'request_validation';
    const body = parseBody(req);
    if (String(body.action || '').trim().toLowerCase() !== 'archive') {
      return send(res, 400, { success: false, error: 'Only attendance archive exports are supported.' });
    }

    stage = 'scoped_archive_query';
    const url = `${internalOrigin(req)}/api/worksync-attendance`;
    const archiveResponse = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: auth.authorization,
        apikey: SUPABASE_ANON_KEY
      },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: AbortSignal.timeout(30000)
    });
    const archiveData = await archiveResponse.json().catch(() => ({}));
    if (!archiveResponse.ok || archiveData.success === false) {
      const status = archiveResponse.status || 502;
      return send(res, status, {
        success: false,
        error: archiveData.error || 'The authorized attendance archive could not be loaded.',
        request_id: requestId
      });
    }
    if (archiveData.truncated) {
      return send(res, 413, {
        success: false,
        error: 'The selected period exceeds the 10,000-record export limit. Narrow the date range or add a branch/agent filter.',
        request_id: requestId
      });
    }

    let rows = Array.isArray(archiveData.rows) ? archiveData.rows : [];
    const requestedTeamLeader = String(body.team_leader || '').trim();
    if (requestedTeamLeader) {
      if (auth.role !== 'ops') {
        return send(res, 403, { success: false, error: 'Team Leader drill-down is available only within Operations archive scope.' });
      }
      const authorizedEmployees = Array.isArray(archiveData.employees) ? archiveData.employees : [];
      const selectedKey = normalizeTeamLeader(requestedTeamLeader);
      const authorizedLeader = authorizedEmployees.some(employee => normalizeTeamLeader(employee.team_leader) === selectedKey);
      if (!authorizedLeader) {
        return send(res, 403, { success: false, error: 'The selected Team Leader is outside your authorized branch scope.' });
      }
      rows = rows.filter(row => normalizeTeamLeader(row.team_leader) === selectedKey);
    }
    if (!rows.length) return send(res, 404, { success: false, error: 'No attendance records matched the selected filters.' });

    stage = 'csv_generation';
    const csv = buildCsv(rows);
    res.setHeader('Content-Disposition', `attachment; filename="${exportFilename(body)}"`);
    res.setHeader('X-WorkSync-Export-Count', String(rows.length));
    res.setHeader('X-WorkSync-Export-Role', auth.role);
    return send(res, 200, csv, 'text/csv; charset=utf-8');
  } catch (error) {
    const status = Number(error.statusCode) || 500;
    console.error('[WorkSync Attendance Export Failure]', {
      request_id: requestId,
      stage,
      status,
      code: error.code || null,
      message: error.message || 'Attendance export failed.'
    });
    return send(res, status, {
      success: false,
      error: status >= 500 ? 'Attendance export could not be completed.' : error.message,
      request_id: requestId
    });
  }
};
