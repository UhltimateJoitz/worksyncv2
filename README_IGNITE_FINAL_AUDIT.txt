WorkSync IGNITE LOB separation — source audit package

What this package implements
- Adds IGNITE to the WorkSync branch registry and branch normalization.
- Applies the approved IGNITE orange theme and IGNITE-specific workspace labels.
- Scopes Operations roster, schedule-version, leave-request and related views using the authenticated profile's user_branches assignments.
- Adds IGNITE support to attendance and activity API LOB normalization/authorization.
- Adds IGNITE support to the productivity report's allowed LOBs and Operations branch resolution.
- Adds IGNITE support to the Neon sandbox branch authorization and canonical LOB SQL expression.
- Corrects sandbox schedule_versions and schedule_activities scope expressions so prefixed CCAC LOB labels resolve consistently to their canonical LOB.
- Updates Live AUX schedule enrichment to resolve schedule versions per visible LOB instead of hard-coding CCAC only. Live AUX still displays actual state rows if schedule enrichment is unavailable, and marks compliance as unavailable rather than verified.

Important deployment boundary
- This is a source-level patch package, not a production deployment.
- No Supabase Production writes, schema changes, or Vercel deployment were performed.
- Do not run Provision_IGNITE_LOB_Under_HGS.sql until the read-only preflight confirms exactly one active public.accounts row with account_key='hgs'. The script intentionally aborts if that is not true.
- Do not assign users by guessed UUID. The relevant IGNITE profile IDs must be confirmed in Supabase Auth/Profiles and explicitly assigned in user_branches / account membership tables.
- The current source code requires an HGS account membership in the Neon sandbox. Verify that the sandbox has the canonical account_key='hgs' and active IGNITE account_lobs + lob_assignments for the intended profiles. The existing older foundation script in the project seeds 'hgs-ccac', which does not match the current worksync-sandbox.js runtime lookup for 'hgs'. Resolve that schema/membership mismatch before relying on the Neon sandbox path.

Validation completed
- JavaScript syntax checks: all API JavaScript files and extracted inline index.html scripts.
- Static branch-scope assertions for IGNITE in frontend, attendance, activity, productivity and sandbox code.
- ZIP integrity check.
- Compared changed API files against the supplied 2026-12-31 prodbackup source archive.

Not completed / cannot be truthfully certified from this environment
- Live Supabase schema and RLS policy inspection.
- Live Vercel Preview deployment and browser workflow tests.
- Authenticated positive/negative tests for each IGNITE-only user and cross-LOB denial.
- Live production-vs-Neon routing verification.

Therefore this package is suitable for controlled Preview validation after the database preflight, but is not certified production-ready until those live checks pass.
