WORKSYNC — CURRENT SOURCE PACKAGE
=================================

CURRENT ITERATION
- Built from the supplied WorkSync_Separate_Operations_HTML_Preview.zip.
- Completes the separate Operations HTML interface implementation.
- index.html remains the authenticated entry point and routes Operations users
  using their Supabase user_branches assignments.
- ccac.html is the independent CCAC / CMIP / CDI Operations interface.
- ignite.html is the independent IGNITE Operations interface.
- css/operations-ccac.css and css/operations-ignite.css provide branch-specific
  styling while shared layout styles remain in css/.

PRESERVED SOURCE
- The shared Supabase client, sign-in/session restoration, application logic,
  API calls, Sentry monitoring, Live AUX monitoring, and shared modules remain.
- Existing API handlers, JWT verification, database SQL, schema, RLS-related
  source, and Neon sandbox implementation were not modified in this iteration.
- The supplied performance and IGNITE LOB-scope fixes are retained.

READ NEXT
- README_SEPARATE_OPERATIONS_HTML.txt — routing, interface differences,
  backend preservation, validation results, and Preview deployment checks.
- SEPARATION_BUILD_AUDIT.txt — source-integrity and local validation record.

DEPLOYMENT BOUNDARY
This is a local source build, not a Vercel deployment. Live Supabase schema/RLS,
authenticated account tests, Preview routing, and cross-LOB denial must be
verified in Vercel Preview before Production deployment.
