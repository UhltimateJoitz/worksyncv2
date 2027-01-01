WORKSYNC IGNITE OPERATIONS SCOPE + THEME FIX
============================================

BASE
- Current Live AUX Retrieval Fix full-source package.
- Approved IGNITE theme CSS and branding preserved in the merged index.html.
- Approved theme CSS block was verified byte-for-byte against WorkSync_Ignite_Theme_Fix.html.

APPLICATION CHANGES
1) index.html
- Adds IGNITE to the canonical WorkSync branch registry.
- Resolves Operations branch scope from public.user_branches.
- Fails closed in the Operations dashboard when no branch is assigned.
- Applies exact-value server-side PostgREST LOB filters to Operations schedule-version and roster reads (avoids overlapping CCAC-prefixed LOB labels).
- Builds the Team Leader name dictionary only from the already scoped roster.
- Applies LOB filtering to Operations leave-request reads and decision updates.
- Keeps IGNITE orange theme and replaces Concepcion Carrier branding with IGNITE for IGNITE Operations users.
2) api/worksync-activity.js
- Normalizes roster LOB labels before comparing to user_branches.
- Rejects Operations requests with no assigned branch.
3) api/worksync-attendance.js
- Adds IGNITE to allowed Operations branches and roster branch normalization.
4) api/worksync-sandbox.js
- Adds IGNITE to Operations branch resolution and SQL branch normalization.
5) api/worksync-productivity-report.js
- Supports CCAC, CMIP, CDI and IGNITE.
- Operations scope is based on user_branches; WFM/TL retain their profile scope.
- Server-side scope is applied to report data and export.
6) database/Inspect_Operations_RLS_Policies.sql
- Read-only inspection of RLS status and policies for sensitive workforce tables.

SECURITY NOTE
- The Operations dashboard now sends LOB-filtered roster and schedule-version reads to Supabase instead of fetching the full roster and filtering it only in browser memory.
- API handlers enforce Operations LOB scope for Activity, Attendance, Productivity and Sandbox routes.
- This patch does NOT replace or alter existing Supabase Row Level Security policies. The included SQL is read-only and is required to inspect whether direct table access is also protected at database level.
- Do not treat frontend filters as the final security boundary. Review RLS policies before Production rollout.
- No database SQL or RLS policies were changed by this package.
- No Production data/schema was modified.

VALIDATION
- Node syntax checks passed for all API JavaScript files and all inline scripts.
- Static checks passed for branch allow-lists, fail-closed Operations scope, and server-side LOB filters.
- ZIP integrity passed.
- No live Vercel/Supabase runtime tests performed.

DEPLOYMENT
- Deploy Preview first.
- Test Wilbert, Winzel, Camille and Raquel.
- Verify IGNITE-only dashboard records and exports.
- Test a direct unauthorized CCAC request against every relevant endpoint.
- Run the read-only RLS inspection query and review results.
- Do not deploy Production until Preview and RLS checks pass.

COMMIT
Enforce IGNITE Operations scope across dashboard and APIs
