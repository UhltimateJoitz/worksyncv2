// Generate a tiny public runtime config from Vercel's build environment.
// VERCEL_ENV is a deployment classification (production, preview, development), not a secret.
const fs = require('node:fs');
const path = require('node:path');
const allowed = new Set(['production', 'preview', 'development']);
const environment = allowed.has(process.env.VERCEL_ENV) ? process.env.VERCEL_ENV : 'development';
const output = path.join(__dirname, '..', 'sentry-env.js');
fs.writeFileSync(output, `window.WORKSYNC_SENTRY_ENV = ${JSON.stringify(environment)};\n`, 'utf8');
process.stdout.write(`Generated Sentry browser environment: ${environment}\n`);
