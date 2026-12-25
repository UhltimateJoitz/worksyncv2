"use strict";

const { randomUUID } = require("node:crypto");
const EXPORT_ROLES = new Set(["tl", "ops", "wfm"]);
const TZ = "Asia/Manila";

function send(res, status, payload, contentType = "application/json; charset=utf-8") {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Content-Type", contentType);
  return res.status(status).send(payload);
}
function parseBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body || "{}"); }
    catch { throw Object.assign(new Error("Invalid JSON request body."), { statusCode: 400 }); }
  }
  return {};
}
function normalizeLeader(value) {
  return String(value || "").trim().toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}
function csvCell(value) {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[\s\u0000-\u001f]*[=+\-@]/.test(text)) text = "'" + text;
  return `"${text.replace(/"/g, '""')}"`;
}
function phtTimestamp(value) {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
  }).format(date);
}
function timeValue(value) { return value ? String(value).slice(0, 8) : ""; }
function buildCsv(rows) {
  const columns = [
    ["Work Date", r => r.work_date], ["Employee ID", r => r.employee_id],
    ["Employee Name", r => r.employee_name], ["Team Leader", r => r.team_leader],
    ["Branch", r => r.branch_key], ["Schedule Version", r => r.schedule_version_number],
    ["Schedule Status", r => r.schedule_status], ["Scheduled Start (PHT)", r => timeValue(r.shift_start)],
    ["Scheduled End (PHT)", r => timeValue(r.shift_end)], ["First Login (PHT)", r => phtTimestamp(r.first_login_at)],
    ["Last Login (PHT)", r => phtTimestamp(r.last_login_at)], ["Login Source", r => r.login_source],
    ["Attendance Status", r => r.attendance_status], ["Late Minutes", r => r.late_minutes],
    ["Early Login Minutes", r => r.early_login_minutes], ["Actual Shift Start (PHT)", r => phtTimestamp(r.first_shift_start_at)],
    ["Actual Shift End (PHT)", r => phtTimestamp(r.last_shift_end_at)], ["Worked Minutes", r => r.worked_minutes],
    ["Pre-shift OT Minutes", r => r.pre_shift_minutes], ["Post-shift OT Minutes", r => r.post_shift_minutes],
    ["RDOT Minutes", r => r.rdot_minutes]
  ];
  const lines = [columns.map(c => csvCell(c[0])).join(",")];
  for (const row of rows) lines.push(columns.map(c => csvCell(c[1](row))).join(","));
  return "\uFEFF" + lines.join("\r\n");
}
function safeFilenamePart(value, fallback) {
  const cleaned = String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);
  return cleaned || fallback;
}

async function getAuthenticatedExporter(authorization) {
  const supabaseUrl = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
  const anonKey = process.env.SUPABASE_ANON_KEY || "";
  if (!supabaseUrl || !anonKey) throw Object.assign(new Error("Supabase authentication is not configured."), { statusCode: 503 });

  const headers = { apikey: anonKey, Authorization: authorization };
  const userResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers, signal: AbortSignal.timeout(10000)
  });
  if (!userResponse.ok) throw Object.assign(new Error("Your WorkSync session is invalid or expired."), { statusCode: 401 });
  const user = await userResponse.json();
  if (!user?.id) throw Object.assign(new Error("Unable to identify the authenticated WorkSync user."), { statusCode: 401 });

  const profileUrl = new URL(`${supabaseUrl}/rest/v1/profiles`);
  profileUrl.searchParams.set("id", `eq.${user.id}`);
  profileUrl.searchParams.set("select", "display_name,role");
  const profileResponse = await fetch(profileUrl, {
    headers, signal: AbortSignal.timeout(10000)
  });
  if (!profileResponse.ok) throw Object.assign(new Error("Unable to verify the exporting user's WorkSync profile."), { statusCode: 403 });
  const profile = (await profileResponse.json())[0];
  if (!profile?.display_name) throw Object.assign(new Error("The exporting user's WorkSync display name is missing."), { statusCode: 403 });
  return profile;
}

function scheduleWeekDate(body, rows) {
  const explicitDate = String(body.date || "");
  const sourceDate = /^\d{4}-\d{2}-\d{2}$/.test(explicitDate)
    ? explicitDate
    : rows.map(row => String(row.work_date || "")).filter(value => /^\d{4}-\d{2}-\d{2}$/.test(value)).sort()[0];
  if (!sourceDate) throw Object.assign(new Error("Unable to determine the schedule date for the export filename."), { statusCode: 400 });
  const date = new Date(`${sourceDate}T00:00:00Z`);
  const day = date.getUTCDay();
  date.setUTCDate(date.getUTCDate() - ((day + 6) % 7));
  return `${String(date.getUTCMonth() + 1).padStart(2, "0")}${String(date.getUTCDate()).padStart(2, "0")}${date.getUTCFullYear()}`;
}

function exportFilename(body, role, profile, rows) {
  const branches = [...new Set(rows.map(row => String(row.branch_key || "").trim().toUpperCase()).filter(Boolean))];
  const requestedBranch = String(body.branch || "").trim().toUpperCase();
  const lob = safeFilenamePart(requestedBranch || (branches.length === 1 ? branches[0] : branches.length ? "MULTI_LOB" : "UNKNOWN_LOB"), "UNKNOWN_LOB").toUpperCase();
  const exporterRole = safeFilenamePart(role, "UNKNOWN_ROLE").toUpperCase();
  const exporterName = safeFilenamePart(profile.display_name, "UNKNOWN_USER");
  const weekDate = scheduleWeekDate(body, rows);
  return `${lob}_Attendance_WS${weekDate}_${exporterRole}_${exporterName}.csv`;
}

// Invoke the existing locked Attendance API handler in-process. This reuses its
// Supabase authentication, role checks, branch/team scope, and Production/Neon
// routing without making a second HTTP request to a Vercel-protected deployment URL.
async function invokeAttendanceHandler(body, authorization) {
  const attendanceHandler = require("./worksync-attendance");
  let statusCode = 200, responseBody = null;
  const capturedHeaders = {};
  const capturedResponse = {
    setHeader(name, value) { capturedHeaders[String(name).toLowerCase()] = value; return this; },
    status(code) { statusCode = Number(code) || 500; return this; },
    json(value) { responseBody = value; return this; },
    send(value) { responseBody = value; return this; }
  };
  await attendanceHandler({
    method: "POST",
    headers: { authorization: authorization || "" },
    body
  }, capturedResponse);
  return { statusCode, body: responseBody, headers: capturedHeaders };
}

module.exports = async function worksyncAttendanceExport(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return send(res, 405, { success: false, error: "Method not allowed." });
  }
  const requestId = randomUUID();
  let stage = "request_validation";
  try {
    const origin = req.headers.origin, host = req.headers.host;
    if (origin && host) {
      try { if (new URL(origin).host !== host) return send(res, 403, { success: false, error: "Cross-origin requests are not allowed." }); }
      catch { return send(res, 403, { success: false, error: "Invalid request origin." }); }
    }
    const authorization = req.headers.authorization || "";
    if (!/^Bearer\s+\S+/i.test(authorization)) return send(res, 401, { success: false, error: "Your WorkSync session is missing. Sign in again.", request_id: requestId });
    const body = parseBody(req);
    if (String(body.action || "").trim().toLowerCase() !== "archive") return send(res, 400, { success: false, error: "Only attendance archive exports are supported.", request_id: requestId });

    stage = "attendance_scope_validation";
    const archive = await invokeAttendanceHandler(body, authorization);
    const archiveData = archive.body || {};
    if (archive.statusCode < 200 || archive.statusCode >= 300 || archiveData.success === false) {
      return send(res, archive.statusCode || 502, {
        success: false,
        error: archiveData.error || "The authorized attendance archive could not be loaded.",
        request_id: requestId,
        diagnostic_stage: archiveData.diagnostic_stage || stage
      });
    }
    const role = String(archiveData.role || "").trim().toLowerCase();
    if (!EXPORT_ROLES.has(role)) {
      return send(res, 403, { success: false, error: "CSV export is available only to Team Leaders, Operations, and Workforce.", request_id: requestId });
    }
    if (archiveData.truncated) {
      return send(res, 413, { success: false, error: "The selected period exceeds the 10,000-record export limit. Narrow the date range or add a branch/agent filter.", request_id: requestId });
    }

    stage = "scope_filtering";
    const authorizedEmployees = Array.isArray(archiveData.employees) ? archiveData.employees : [];
    let rows = Array.isArray(archiveData.rows) ? archiveData.rows.slice() : [];
    const requestedLeader = String(body.team_leader || "").trim();
    if (requestedLeader) {
      if (role !== "ops") return send(res, 403, { success: false, error: "Team Leader drill-down is available only in Operations scope.", request_id: requestId });
      const key = normalizeLeader(requestedLeader);
      const leaderExists = authorizedEmployees.some(employee => normalizeLeader(employee.team_leader) === key);
      if (!leaderExists) return send(res, 403, { success: false, error: "The selected Team Leader is outside your authorized branch scope.", request_id: requestId });
      rows = rows.filter(row => normalizeLeader(row.team_leader) === key);
    }
    const selectedEmployeeId = String(body.employee_id || "").trim();
    if (selectedEmployeeId) {
      const employeeAuthorized = authorizedEmployees.some(employee => String(employee.employee_id || "").trim() === selectedEmployeeId);
      if (!employeeAuthorized) return send(res, 403, { success: false, error: "The selected agent is outside your authorized archive scope.", request_id: requestId });
      rows = rows.filter(row => String(row.employee_id || "").trim() === selectedEmployeeId);
    }
    if (!rows.length) return send(res, 404, { success: false, error: "No attendance records matched the selected export scope and date filters.", request_id: requestId });

    stage = "exporter_identity";
    const exporterProfile = await getAuthenticatedExporter(authorization);

    stage = "csv_generation";
    const csv = buildCsv(rows);
    res.setHeader("Content-Disposition", `attachment; filename=\"${exportFilename(body, role, exporterProfile, rows)}\"`);
    res.setHeader("X-WorkSync-Export-Count", String(rows.length));
    res.setHeader("X-WorkSync-Export-Role", role);
    res.setHeader("X-WorkSync-Export-Scope", selectedEmployeeId ? "agent" : requestedLeader ? "team-leader-team" : "current-authorized-scope");
    return send(res, 200, csv, "text/csv; charset=utf-8");
  } catch (error) {
    const status = Number(error.statusCode) || 500;
    console.error("[WorkSync Attendance Export Failure]", {
      request_id: requestId, stage, status, code: error.code || null,
      message: error.message || "Attendance export failed."
    });
    return send(res, status, {
      success: false,
      error: status >= 500 ? `Attendance export failed during ${stage}.` : error.message,
      request_id: requestId,
      diagnostic_stage: stage
    });
  }
};
