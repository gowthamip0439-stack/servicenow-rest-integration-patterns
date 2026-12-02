#!/usr/bin/env node
'use strict';

/**
 * HR -> ServiceNow user sync (dry run by default).
 *
 *   HR_API_BASE_URL=http://localhost:4010 HR_API_TOKEN=<token> node src/syncJob.js --existing data/existing_users.json
 *
 * Outputs a JSON change plan. In ServiceNow the same plan is applied by the
 * HRUserSync Script Include (servicenow/HRUserSync.js) inside a scheduled job.
 */
const fs = require('fs');
const { RestClient } = require('./restClient');
const { transformAll } = require('./transform');
const { reconcile } = require('./reconcile');

async function runSync({ client, existing, logger = console }) {
  const workers = await client.getAllPages('/v1/workers', { pageSize: 5 });
  const { users, skipped } = transformAll(workers);
  const plan = reconcile(users, existing);
  const summary = {
    fetched: workers.length,
    skipped: skipped.length,
    create: plan.create.length,
    update: plan.update.length,
    deactivate: plan.deactivate.length,
    unchanged: plan.unchanged,
    warnings: plan.warnings.length,
  };
  logger.info?.(JSON.stringify({ event: 'sync_summary', ...summary }));
  return { summary, plan, skipped };
}

async function main() {
  const base = process.env.HR_API_BASE_URL;
  if (!base) {
    console.error('HR_API_BASE_URL is not set. Copy .env.example and export the variables.');
    process.exit(1);
  }
  const idx = process.argv.indexOf('--existing');
  const existingFile = idx > -1 ? process.argv[idx + 1] : 'data/existing_users.json';
  try {
    const existing = JSON.parse(fs.readFileSync(existingFile, 'utf8'));
    const client = new RestClient({ baseUrl: base, getToken: () => process.env.HR_API_TOKEN, logger: { info() {}, warn: console.error } });
    const result = await runSync({ client, existing, logger: { info: (m) => console.error(m) } });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch (err) {
    console.error(`[sync] FAILED: ${err.message}`);
    process.exit(2);
  }
}

if (require.main === module) main();

module.exports = { runSync };
