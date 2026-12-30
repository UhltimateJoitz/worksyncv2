# WorkSync backend JWT verification optimization

## What changed

- Added `api/_lib/supabase-jwt.js` to verify Supabase access-token signatures locally.
- Updated the Attendance, Activity, Neon Sandbox, and Usage APIs to use local JWT verification instead of calling `/auth/v1/user` for every request.
- Kept the existing Supabase profile and branch lookups, role checks, scope checks, database queries, and authorization behavior unchanged.
- Kept `api/worksync-auth.js` unchanged. Supabase remains responsible for password sign-in, refresh, logout, and user-session operations.
- Added an Activity API metric named `auth_local_verify_ms`.

## Vercel environment

The verifier uses the existing `SUPABASE_URL` setting. For asymmetric Supabase signing keys (ES256 or RS256), it retrieves the public JWKS from the project's standard Auth JWKS endpoint and caches the keys in each warm function instance for 10 minutes. No private signing key is stored in WorkSync.

For projects still using legacy HS256 signing, add `SUPABASE_JWT_SECRET` to the Preview environment using the project's JWT secret from Supabase. Never use the publishable/anon key or service-role key as the JWT secret. The verifier fails closed if an HS256 token is received and this secret is not configured.

Configure the same required setting for Production only after Preview validation. Do not change the production environment as part of the Preview test.

## Validation performed

- Node syntax checks passed for the JWT helper and all four modified API files.
- Local ES256 verification test passed for a valid token.
- Expired token, wrong audience, and invalid signature tests were rejected with HTTP 401.
- `npm run build` completed successfully.

## Deployment note

This change optimizes backend API token validation. It does not change the browser's Supabase password-login, refresh-token, or logout flow. Existing profile/authorization lookups remain in place, and no RLS policy or database permission was modified.
