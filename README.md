# ServiceNow REST Integration Patterns

![CI](https://github.com/gowthamip0439-stack/servicenow-rest-integration-patterns/actions/workflows/ci.yml/badge.svg)

Reference implementation of the patterns a production ServiceNow integration needs: retries with backoff, throttling (`429` / `Retry-After`), timeouts, cursor pagination, Transform-Map-style validation, idempotent reconciliation, and an inbound Scripted REST API that does not create duplicates on retry.

The worked example is an **HR system to ServiceNow user sync** (the common Workday-style provisioning flow), run against a local mock API with synthetic data.

> Representative portfolio project. Synthetic data only; no employer or client code, endpoints, or credentials. Built with AI-assisted development.

## Business problem

User provisioning integrations fail quietly: a throttled API call drops a page of workers, a bad email blocks an import, terminated employees keep access, or a retry creates duplicate users. Access reviews and audits then find the gaps. The goal is an integration that is safe to re-run, explains every skipped record, and never logs a secret.

## Architecture

```mermaid
sequenceDiagram
  participant Job as Scheduled Job / syncJob.js
  participant HR as HR API (mock)
  participant T as Transform (validate + normalise)
  participant R as Reconcile (diff vs sys_user)
  participant SN as sys_user
  Job->>HR: GET /v1/workers?limit&cursor (Bearer token)
  HR-->>Job: 429 Retry-After
  Job->>HR: retry with backoff
  HR-->>Job: page of workers + next_cursor
  Job->>T: workers
  T-->>Job: users + skipped (with reasons)
  Job->>R: users, existing users
  R-->>Job: plan {create, update, deactivate, warnings}
  Job->>SN: apply plan (dry run by default)
```

## What is in the repo

| Path | Purpose |
|---|---|
| `src/restClient.js` | Outbound client: retry on 408/429/5xx and network errors, exponential backoff with jitter, `Retry-After`, timeout via `AbortController`, idempotency key, pagination, header redaction in logs |
| `src/transform.js` | Transform-Map equivalent: coalesce on `worker_id`, validate email/name/status, normalise phone (E.164) and email |
| `src/reconcile.js` | Idempotent diff: create / update (field-level changes) / deactivate leavers; flags duplicate IDs and unresolved managers |
| `src/syncJob.js` | Orchestrates fetch, transform, reconcile; prints a JSON change plan |
| `src/mockHrServer.js` | Local mock API with auth and fault injection (429 / 503) |
| `servicenow/HRUserSync.js` | Script Include using `sn_ws.RESTMessageV2` with a stored auth profile, retry, and plan application |
| `servicenow/ScriptedREST_incident_create.js` | Inbound Scripted REST resource with payload validation and dedup on `correlation_id` |

## Quick start

```bash
git clone https://github.com/gowthamip0439-stack/servicenow-rest-integration-patterns.git
cd servicenow-rest-integration-patterns
npm test                      # 12 tests, no dependencies
npm run mock &                # mock HR API on :4010
cp .env.example .env          # placeholders only
HR_API_BASE_URL=http://localhost:4010 HR_API_TOKEN=demo-token npm run sync
```

## Sample output

```json
{"event":"sync_summary","fetched":13,"skipped":2,"create":4,"update":2,"deactivate":1,"unchanged":5,"warnings":1}
```

Skipped records carry a reason (`invalid work_email "not-an-email"`, `missing worker_id (coalesce field)`), so data owners can fix them at the source. Full plan: [docs/sample-plan.json](docs/sample-plan.json)

## Tests

`npm test` covers backoff bounds, `Retry-After` parsing, header redaction, retry on 429/503, no retry on 401, retry exhaustion, network errors, idempotency headers, transform validation, reconciliation (including running twice with no changes), and an end-to-end sync against the mock server with an injected 429.

## Security considerations

- Tokens come from environment variables locally and from a ServiceNow auth profile in the instance; nothing is hard-coded. `.env` is git-ignored.
- `Authorization`, `Cookie`, and API-key headers are redacted before logging.
- The inbound API is meant for a dedicated integration user with a single narrow role.
- The sync only manages users it owns (`source = hr_sync`) and defaults to dry run.

## Limitations and next steps

- Reference fields (department, location, manager) are compared by display value; a production build resolves them to sys_ids.
- Plan application is shown inline; a production build would stage into an Import Set table for transform history and auditability.
- Next: Integration Hub spoke version of the outbound call, and an ATF suite for the Scripted REST resource.

## License

MIT
