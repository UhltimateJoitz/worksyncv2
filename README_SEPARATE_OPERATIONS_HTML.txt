WORKSYNC — SEPARATE OPERATIONS HTML INTERFACES
================================================

ENTRY / ROUTING
- index.html remains the canonical login and application entry point for Agents,
  Team Leaders, Workforce, Admin, and Operations users before authentication.
- After Supabase authentication, the app reads the Operations profile's
  user_branches assignments and routes Operations users to the matching page.
- CCAC, CMIP, and CDI Operations assignments route to ccac.html.
- IGNITE-only Operations assignments route to ignite.html.
- Mixed IGNITE + CCAC-family assignments are denied and signed out locally.
- Unsupported Operations LOB assignments are denied.
- An Agent, Team Leader, Workforce, or Admin account that opens ccac.html or
  ignite.html is returned to index.html after profile authentication.
- An Operations profile with no branch assignment retains the existing
  fail-closed no-scope behavior; no branch is inferred.

SEPARATE INTERFACES
- ccac.html is a separate CCAC-family Operations document. It retains the
  Published Schedule Staffing section, CET/CAT/CIT Voice/CIT Digital staffing
  columns, and CIT Channel detail.
- ignite.html is a separate IGNITE Operations document. Its Daily Staffing DOM
  omits Published Schedule Staffing, its Team Leader staffing table omits the
  CCAC-only CET/CAT/CIT Voice/CIT Digital columns, and its scheduled-agent and
  My TLs detail tables omit CIT Channel.
- css/operations-ccac.css and css/operations-ignite.css are loaded only by their
  respective pages. Shared layout and role styles remain in css/base.css,
  css/om.css, and the other existing shared stylesheets.

SHARED APPLICATION / BACKEND
- Both Operations pages retain the shared Supabase client, login/session
  restoration, view handlers, shared JavaScript, Sentry, Live AUX polling,
  reporting, and API calls.
- Existing api/, database/, SQL, Supabase JWT verification, and Neon sandbox
  sources were not modified by this separation build.
- HTML routing and CSS/DOM separation are presentation controls, not a security
  boundary. Existing API authorization and database RLS remain authoritative.

VALIDATION
- Source-level structural checks confirm index.html, ccac.html, and ignite.html
  are no longer identical.
- Branch-specific CSS links are present only on their matching page.
- IGNITE OM markup no longer contains the CCAC-only staffing block or the
  removed legacy/channel table headers; row renderers and empty-state colspans
  match the remaining column counts.
- JavaScript syntax and ZIP integrity checks are run on the completed package.
- No live Supabase/Vercel Preview login or cross-LOB authorization test can be
  certified from this local build environment.

DEPLOYMENT
- Deploy to Vercel Preview first.
- Test an IGNITE-only Operations profile and a CCAC-family Operations profile.
- Test all three CCAC-family values (CCAC, CMIP, CDI), mixed-scope denial,
  unsupported-scope denial, and no-assignment fail-closed behavior.
- Open each Operations URL with Agent, TL, WFM, and Admin accounts and verify
  they return to index.html.
- Directly test unauthorized LOB requests against Activity, Attendance,
  Productivity, Sandbox, and export endpoints.
- Run and review the read-only RLS inspection query before Production rollout.

No Production deployment or database write was performed by this build.
