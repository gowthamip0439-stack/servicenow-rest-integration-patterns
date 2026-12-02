'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { RestClient, HttpError, backoffDelay, parseRetryAfter, redactHeaders } = require('../src/restClient');
const { transformWorker, transformAll, normalisePhone } = require('../src/transform');
const { reconcile } = require('../src/reconcile');
const { runSync } = require('../src/syncJob');
const { createServer } = require('../src/mockHrServer');

const quiet = { info() {}, warn() {} };
const noSleep = async () => {};

async function withServer(opts, fn) {
  const server = createServer(opts);
  await new Promise((r) => server.listen(0, r));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`, server);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test('backoff is bounded and jittered', () => {
  assert.equal(backoffDelay(0, { random: () => 0.999, baseMs: 100 }), 99);
  assert.equal(backoffDelay(10, { random: () => 0.999, baseMs: 100, maxMs: 1000 }), 999);
  assert.equal(backoffDelay(3, { random: () => 0 }), 0);
});

test('Retry-After supports seconds and HTTP dates', () => {
  assert.equal(parseRetryAfter('2'), 2000);
  assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 4_000), 6000);
  assert.equal(parseRetryAfter('garbage'), null);
});

test('secret headers are redacted from logs', () => {
  assert.deepEqual(redactHeaders({ Authorization: 'Bearer abc', Accept: 'x' }), { Authorization: '***', Accept: 'x' });
});

test('client retries 429/503 and then succeeds', async () => {
  await withServer({ faults: [429, 503] }, async (url, server) => {
    const client = new RestClient({ baseUrl: url, getToken: () => 'demo-token', logger: quiet, sleep: noSleep });
    const items = await client.getAllPages('/v1/workers', { pageSize: 100 });
    assert.equal(items.length, 13);
    assert.equal(server.stats.requests, 3);
  });
});

test('client does not retry 401 and surfaces HttpError', async () => {
  await withServer({}, async (url, server) => {
    const client = new RestClient({ baseUrl: url, getToken: () => 'wrong', logger: quiet, sleep: noSleep });
    await assert.rejects(client.get('/v1/workers'), (e) => e instanceof HttpError && e.status === 401 && !e.retryable);
    assert.equal(server.stats.requests, 1);
  });
});

test('client gives up after maxRetries', async () => {
  await withServer({ faults: [503, 503, 503] }, async (url) => {
    const client = new RestClient({ baseUrl: url, getToken: () => 'demo-token', logger: quiet, sleep: noSleep, maxRetries: 2 });
    await assert.rejects(client.get('/v1/workers'), /HTTP 503/);
  });
});

test('network errors are retried then reported', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    throw new TypeError('connect ECONNREFUSED');
  };
  const client = new RestClient({ baseUrl: 'http://x', fetchImpl, logger: quiet, sleep: noSleep, maxRetries: 2 });
  await assert.rejects(client.get('/'), /Network error/);
  assert.equal(calls, 3);
});

test('idempotency key and bearer token are sent', async () => {
  let seen;
  const fetchImpl = async (_url, init) => {
    seen = init.headers;
    return new Response('{}', { status: 201 });
  };
  const client = new RestClient({ baseUrl: 'http://x', getToken: () => 't', fetchImpl, logger: quiet });
  await client.post('/users', { a: 1 }, { idempotencyKey: 'E1000-v1' });
  assert.equal(seen['Idempotency-Key'], 'E1000-v1');
  assert.equal(seen.Authorization, 'Bearer t');
});

test('transform validates and normalises workers', () => {
  assert.equal(normalisePhone('(555) 010-0000'), '+15550100000');
  const ok = transformWorker({ worker_id: 'E1', legal_name: { first: 'A', last: 'B' }, preferred_name: { first: 'Al' }, work_email: ' A.B@Example.com ', employment_status: 'Active' });
  assert.equal(ok.ok, true);
  assert.equal(ok.user.email, 'a.b@example.com');
  assert.equal(ok.user.first_name, 'Al');
  assert.equal(ok.user.active, true);
  assert.match(transformWorker({ worker_id: 'E2', legal_name: { first: 'A', last: 'B' }, work_email: 'bad', employment_status: 'active' }).reason, /invalid work_email/);
  assert.match(transformWorker({ legal_name: {} }).reason, /coalesce/);
  assert.match(transformWorker({ worker_id: 'E3', legal_name: { first: 'A', last: 'B' }, work_email: 'a@b.co', employment_status: 'contractor' }).reason, /employment_status/);
});

test('reconcile is idempotent and handles deactivation, duplicates, and bad managers', () => {
  const incoming = [
    { employee_number: 'E1', first_name: 'A', last_name: 'B', email: 'a@x.com', active: true, manager_employee_number: 'E404' },
    { employee_number: 'E1', first_name: 'Dup', last_name: 'B', email: 'a@x.com', active: true },
    { employee_number: 'E2', first_name: 'C', last_name: 'D', email: 'c@x.com', active: true },
  ];
  const existing = [
    { employee_number: 'E2', first_name: 'C', last_name: 'Old', email: 'c@x.com', active: true },
    { employee_number: 'E3', first_name: 'Gone', last_name: 'X', email: 'g@x.com', active: true },
  ];
  const plan = reconcile(incoming.map((u) => ({ ...u })), existing);
  assert.equal(plan.create.length, 1);
  assert.equal(plan.create[0].manager_employee_number, '');
  assert.deepEqual(plan.update[0].changes.last_name, { from: 'Old', to: 'D' });
  assert.deepEqual(plan.deactivate, ['E3']);
  assert.equal(plan.warnings.length, 2);

  // Applying the plan and re-running yields no changes.
  const after = [plan.create[0], { ...existing[0], last_name: 'D' }, { ...existing[1], active: false }];
  const again = reconcile([plan.create[0], { ...incoming[2] }], after);
  assert.equal(again.create.length + again.update.length + again.deactivate.length, 0);
});

test('end-to-end sync against the mock API with injected 429', async () => {
  const existing = require('../data/existing_users.json');
  await withServer({ faults: [429] }, async (url) => {
    const client = new RestClient({ baseUrl: url, getToken: () => 'demo-token', logger: quiet, sleep: noSleep });
    const { summary, skipped } = await runSync({ client, existing, logger: quiet });
    assert.deepEqual(summary, { fetched: 13, skipped: 2, create: 4, update: 2, deactivate: 1, unchanged: 5, warnings: 1 });
    assert.equal(skipped.length, 2);
  });
});

test('transformAll separates valid and rejected records', () => {
  const r = transformAll(require('../data/workers.json'));
  assert.equal(r.users.length, 11);
  assert.equal(r.skipped.length, 2);
});
