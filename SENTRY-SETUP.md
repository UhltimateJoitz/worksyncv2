# WorkSync Sentry integration

This branch adds browser and Vercel API monitoring. It does not change Supabase/Neon data routing or database behavior.

## 1. Sentry project setup

- The browser loader uses the public project loader key already shown in the WorkSync GitHub editor. Public browser keys are expected to be visible in page source.
- In Sentry, enable Performance Monitoring for the browser loader/project. The browser SDK initializes at a 5% trace sample rate.
- Create/use a Node.js project (or the same project if you intentionally want combined events) and copy its DSN.

## 2. Vercel environment variables

Add `SENTRY_DSN` to the Vercel **Preview** environment for the `sentry-integration-work` deployment, then redeploy. Add it separately to Production only after Preview validation and approval. Do not put the server DSN in `index.html`, source control, or client-side environment variables.

The browser loader key is a public client identifier; `SENTRY_DSN` is a server-side environment variable.

## 3. Install dependency

Run `npm install` (or let Vercel install from `package.json`) so `@sentry/node` is installed. Commit the generated lockfile if your repository uses one; this ZIP did not include a lockfile.

## 4. Verification in Preview

1. Open the Preview deployment and confirm the page loads with no Sentry-related JavaScript errors.
2. In DevTools Network, verify the loader and Sentry ingest requests are not blocked.
3. In Sentry, confirm browser events show `environment=preview` and release `worksync@BD-DEMO-R6-OVERLAP-RECOVERY-20261215`.
4. Exercise the Neon Sandbox health check. Confirm normal requests do not expose payloads or bearer tokens in Sentry breadcrumbs.
5. Test a controlled 5xx in Preview only and confirm a backend event arrives. Do not introduce a deliberate failure in Production.
6. Check event volume and latency before changing sampling rates or enabling Production.

## 5. Privacy and operational notes

- The browser integration captures unhandled browser errors and selected `console.error` calls.
- The Neon API client records endpoint, status and duration breadcrumbs; it does not record request/response bodies or authorization headers.
- Backend Sentry captures unexpected 5xx exceptions only; expected 4xx authentication/validation responses are not sent as exceptions.
- `sendDefaultPii` is disabled and request data/cookies/auth headers/query strings are stripped from events. This is a safeguard, not a guarantee that arbitrary application data can never enter an exception message. Do not place agent/customer PII in thrown error messages.
- Sentry diagnoses issues; it does not make WorkSync faster or increase concurrency. Performance improvements still require profiling and load tests.
- The browser loader key in the HTML is public by design. Never place the server DSN or any secret token in client code.
