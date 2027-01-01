-- READ-ONLY WorkSync Operations LOB isolation audit
-- Run in Supabase SQL Editor. This query does not change data or policies.
SELECT
  n.nspname AS schema_name,
  c.relname AS table_name,
  c.relrowsecurity AS rls_enabled,
  c.relforcerowsecurity AS rls_forced,
  p.polname AS policy_name,
  CASE p.polcmd
    WHEN 'r' THEN 'SELECT'
    WHEN 'a' THEN 'INSERT'
    WHEN 'w' THEN 'UPDATE'
    WHEN 'd' THEN 'DELETE'
    WHEN '*' THEN 'ALL'
    ELSE p.polcmd::text
  END AS command,
  pg_get_expr(p.polqual, p.polrelid) AS using_expression,
  pg_get_expr(p.polwithcheck, p.polrelid) AS with_check_expression,
  ARRAY(
    SELECT CASE WHEN role_oid = 0 THEN 'PUBLIC' ELSE (SELECT rolname FROM pg_roles WHERE oid = role_oid) END
    FROM unnest(p.polroles) AS role_oid
  ) AS applies_to
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_policy p ON p.polrelid = c.oid
WHERE n.nspname = 'public'
  AND c.relname IN (
    'roster',
    'schedule_versions',
    'schedules',
    'schedule_activities',
    'leave_requests',
    'agent_activity_state',
    'agent_activity_events',
    'agent_activity_intervals',
    'agent_login_events',
    'user_branches',
    'profiles'
  )
ORDER BY c.relname, p.polname;
