# WorkSync Sentry integration

This branch adds browser error monitoring, sampled browser API spans, and Vercel API error monitoring. It does not change WorkSync's Supabase/Neon data routing, authentication, authorization, or database behavior.

## 1. Browser environment classification

The browser environment is generated at build time from Vercel's `VERCEL_ENV` value. This avoids treating every `*.vercel.app` hostname as Preview (which incorrectly labels Production deployments on Vercel domains).

In Vercel, set the Build Command to `npm run build` and the Output Directory to `.` for this static-root deployment. The build creates `sentry-env.js` containing only `production`, `preview`, or `development`. Do not hand-edit the generated file; it is recreated on each build.

## 2. Sentry project setup

- The browser loader uses the existing public Sentry loader key in `index.html`. Browser loader identifiers are public by design.
- Browser sampling is set to 5%. The app creates sampled spans around its Neon Sandbox API fetches using `Sentry.startSpan`; this is targeted API timing instrumentation, not automatic page-load/navigation tracing.
- The Node/Vercel API uses `@sentry/node` and initializes Sentry before loading the Neon client dependency.
- Create/use a Node.js project (or the same project if combined events are intentional) and copy its DSN.

## 3. Vercel environment variables

Add `SENTRY_DSN` to the Vercel **Preview** environment for the integration branch, then redeploy. Add it separately to Production only after Preview validation and approval. Do not put the server DSN in `index.html`, `sentry-env.js`, source control, or client-side environment variables.

The browser loader key is a public client identifier; `SENTRY_DSN` is server-side configuration.

## 4. Install dependency

Vercel should install dependencies from `package.json`. Commit a lockfile if the repository uses one; this source ZIP did not include one. Use Node.js 20 or later.

## 5. Verification in Preview

1. Confirm the deployment build log shows `Generated Sentry browser environment: preview`.
2. Open the Preview deployment and confirm the page loads with no Sentry-related JavaScript errors.
3. In DevTools Network, verify the loader and Sentry ingest requests are not blocked.
4. In Sentry, confirm browser events show `environment=preview` and release `worksync@BD-DEMO-R6-OVERLAP-RECOVERY-20261215`.
5. Exercise the Neon Sandbox health check and a normal API operation. Confirm browser API spans appear when sampled and contain method/status/timing metadata only.
6. Test a controlled 5xx in Preview only and confirm a backend event arrives. Do not introduce a deliberate failure in Production.
7. Confirm the backend event uses `environment=preview`; check event volume and latency before changing sampling rates or enabling Production.

## 6. Privacy and operational notes

- Browser monitoring captures unhandled browser errors and selected `console.error` calls.
- Browser API spans are limited to the WorkSync Neon API request. They do not record request/response bodies or authorization headers.
- The Neon API client records endpoint, status and duration breadcrumbs; it does not record request/response bodies or authorization headers.
- Backend Sentry captures unexpected 5xx exceptions only; expected 4xx authentication/validation responses are not sent as exceptions.
- `sendDefaultPii` is disabled and request data/cookies/auth headers/query strings are stripped from events. This is a safeguard, not a guarantee that arbitrary application data can never enter an exception message. Do not place agent/customer PII in thrown error messages.
- Sentry diagnoses issues; it does not make WorkSync faster or increase concurrency. Performance improvements still require profiling and load tests.
