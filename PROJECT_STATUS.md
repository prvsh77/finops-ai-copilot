# Project Status

Last updated: 2026-11-30

This file tracks engineering milestones for FinOps AI Copilot. Each milestone is marked complete only when its tests pass. Priorities follow P0 (security, financial integrity, tenant isolation, data loss) → P5 (docs, ops).

## Milestones

| ID | Priority | Milestone | Status |
|----|----------|-----------|--------|
| M1 | P0 | Security & financial-integrity fixes on the existing JSON-store backend | **Complete** |
| M2 | P1 | PostgreSQL persistence (repositories on `pg`, migrations, transactions, pooling) | **Complete — verified on PostgreSQL 16 in CI** (run 46299449545) **and on Neon staging** (see M2.2); Render staging pending |
| M3 | P1 | Auth hardening II (MFA secret encryption, invitations, last-admin guard, OAuth or remove stub) | Pending |
| M4 | P1 | Decimal-safe money (NUMERIC + integer minor units end to end), ledger & reconciliation | Pending |
| M5 | P2 | AI gateway reliability (timeouts, retries, fallback, no silent mock in prod, per-tenant metrics) | Pending |
| M6 | P2 | RAG (ingestion, embeddings, org-isolated retrieval, citations, evaluation) | Pending |
| M7 | P2 | Deterministic financial intelligence (real KPIs replacing hardcoded dashboard numbers) | Pending |
| M8 | P3 | Frontend decomposition of the 3.3k-line `App.tsx`, token storage, error states | Pending |
| M9 | P4 | Observability (structured logs, request logging without secrets, graceful shutdown), frontend tests, e2e | Pending |
| M10 | P5 | Documentation brought in line with implemented behaviour | Pending |

## M2.2 — Neon staging validation (**complete**; smoke-test cleanup pending)

All on the Neon `staging` branch (database `neondb`, server PostgreSQL 18.7), local API started with `.env`, 2026-11-29/30.

- **Migrations:** 3 applied, 0 pending. `/api/v1/ready` → status `ready`, backend `postgres`, migrations 3 applied / 0 pending. Client connection: TLS 1.3 with certificate verification.
- **Direct connection fixed and re-verified:** the migrations were originally applied while `DATABASE_URL_UNPOOLED` pointed at the pooler (a single runner, so no harm). It now points at the direct endpoint (same endpoint id, database and role as the pooled URL); `migrate.mjs status` over the direct connection reports 3 applied / 0 pending with all checksums matching the repository files.
- **Live integration smoke test** (tag `SMOKE-M21-20261129T195648Z`): registered two dedicated organizations, logged in, created a transaction (123.45 INR) and read it back — **25/25 checks**; every stored field verified; the Neon row holds `amount` NUMERIC `123.4500`.
- **Cross-tenant isolation:** Org B receives 404 for Org A's transaction and 0 search results — before and after restart.
- **Duplicate import protection:** re-importing the same `external_id` → 409 `ALREADY_IMPORTED`; Neon still holds exactly one row; the rejected row was not written.
- **Persistence across an actual API restart** (new process, PID changed): login and all 13 recorded transaction fields unchanged — **18/18 checks**.
- **JSON store unchanged:** `apps/api/storage/dev-data.json` sha256 and mtime identical before/after and free of the tag; backend `postgres` throughout (no fallback). Post-checks **16/16**. Staging held no pre-existing business data, and nothing outside the two smoke-test organizations was written.
- **Smoke-test data remains in staging and has not been cleaned up:** organizations `org_e67700a6-90d6-4914-ac12-2a5059f2e62f` and `org_a9ede5a5-e287-43d1-a87e-df18fb0e88ec`; users `usr_059b5dc3-10d0-43f3-99c9-9c69452eb8b4` and `usr_e41306e1-54ec-4fd5-b38a-f4c304c92a56`; transaction `txn_0c559aac-1a5c-4654-ba00-07ca955c49bb`; plus 5 sessions with refresh tokens and their audit entries. Cleanup SQL (scoped to these two org ids) awaits approval.
- **Tooling found and fixed:** neither the app nor the npm scripts loaded `.env`. The `api:*` and `db:*` scripts now use `node --env-file-if-exists=.env` (shell/platform variables win; no effect on Render, which injects variables) and `engines.node >=22.9.0` is declared. Test scripts never load `.env`, and the JSON-mode test helper now clears `DATABASE_URL`/`DATABASE_URL_UNPOOLED` and forces the file store, so a `DATABASE_URL` exported in a developer shell can no longer receive test writes (previously it would have; caught by a failing test first).

## M2.1 — Real PostgreSQL validation (**complete**: verified on PostgreSQL 16 in CI)

### Result
| Item | Value |
|---|---|
| GitHub Actions run | [46299449545](https://github.com/prvsh77/finops-ai-copilot/actions/runs/46299449545) (2026-11-30) |
| Commit | `1c3bf15` — "M1 security fixes and M2 PostgreSQL persistence" |
| Branch | `m1-m2-postgres` (pushed; not merged) |
| Jobs | `API tests (PostgreSQL 16)` ✅ · `API tests (JSON store + PGlite)` ✅ · `Frontend build` ✅ — all three passed |

Verified on a real PostgreSQL 16 server (`postgres:16` service; the job fails unless `EXPECT_PG_MAJOR=16` matches the server):
- **Integration suites:** `pnpm test:pg` (every HTTP suite on PostgreSQL 16) and `pnpm test` (PostgreSQL-specific suites on the real server) passed. Each step fails on any test failure.
- **Concurrency:** concurrent treasury transfers (no overdraft), simultaneous opposing transfers (no deadlock, balances conserved), concurrent same-key idempotent payments (exactly one created) and concurrent writes (none lost) — passed. This is the row-locking evidence PGlite could not provide.
- **Rollback & migrations:** transaction rollback, aborted updates, rollback of a failing migration, checksum tamper detection, per-schema migrations, and the migration CLI run twice + status — passed.
- **Tenant isolation:** HTTP isolation tests and composite-FK rejection of cross-organization references — passed.
- **Connection loss:** 503 during outage, readiness 503, liveness 200, automatic recovery — passed.
- **Node 22:** compatibility verified (CI runtime; local development used Node 26).
- Exact test counts and the server minor version are in the job log (visible when signed in to GitHub; the public API does not expose logs).

**M2.1 real-server verification is complete.**

### Remaining work
1. ~~**Neon staging validation**~~ — **done** (M2.2). The pooled connection worked with the default `statement_timeout` startup parameter, so `DATABASE_STATEMENT_TIMEOUT_MS=0` was not needed.
2. **Render staging configuration:** set `NODE_ENV`, `JWT_SECRET` (≥ 32 chars), `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `CORS_ORIGIN`; pre-deploy command `npm run db:migrate`; health check `/api/v1/ready` (DEPLOYMENT.md). Note: the current Render service will not start on this code without these (or an explicit `DATA_BACKEND=json`).
3. **GitHub Actions deprecation warning:** `actions/checkout`, `actions/setup-node` and `pnpm/action-setup` v4 run on the deprecated Node 20 action runtime; bump to newer majors when available. Not failing today.
4. **Pull request and merge:** open a PR from `m1-m2-postgres` into `main`, review, merge after Render staging works.
5. **Smoke-test cleanup on Neon staging** (or keep the tagged rows) — needs approval; SQL scoped to the two smoke-test org ids.

### History (for context)
- Git audit before commit: only the M1 `dev-data.json` removal was staged; all changes were M1/M2 work; secret scan clean (placeholders, CI throwaway credentials, test fixtures only); `.env` absent and ignored; `apps/api/storage/*.json` ignored.
- No `DATABASE_URL` / `DATABASE_URL_UNPOOLED` / `TEST_DATABASE_URL` existed locally, so real-server validation moved to CI. A disposable local PostgreSQL 16.15 server was attempted (binaries in the session scratch directory only) but starting it was blocked by the tool permission policy and was not pursued.
- Found and fixed: `pg` sends `statement_timeout` as a startup parameter, which poolers may reject; `DATABASE_STATEMENT_TIMEOUT_MS=0` now omits it (client-side query timeout still applies). Neon behaviour still to confirm.
- Added before the CI run: opposing-transfers deadlock test, server-version assertion, IPv4-explicit outage proxy, CI trigger for pushes to `m1-m2-postgres`. Local (PGlite) before push: 65/65 on both backends; lockfile verified with `pnpm install --frozen-lockfile`.

## M2 — PostgreSQL persistence (implemented; production cut-over pending a database)

Built and first tested against **PGlite 0.5.15 (PostgreSQL 18.6 compiled to WASM)** through the real `pg`
driver; subsequently verified on a real PostgreSQL 16 server in CI (see M2.1). No staging/production
database has been provisioned yet.

### Architecture
- **Declarative repository contract** (`apps/api/src/db/query.mjs`, `core/repository.mjs`): `find / list / page / insert / update / updateMany / delete / transaction` with `where` objects (equality, `null`, `ne/gt/gte/lt/lte/in`). The 64 closure-predicate call sites and 34 direct store accesses were converted; business logic is unchanged.
- **Two backends, selected by config, no runtime fallback:** `JsonBackend` (file store, kept for dev/tests/single instance) and `PgBackend` (`pg` pool, parameterized SQL only; identifiers validated against the live `information_schema` catalog, so unknown columns fail loudly instead of being silently stored).
- **Tenant guard:** queries on tenant tables must include `organization_id`; the few deliberate exceptions (login by email, token/session lookups, admin user ops after an org check) pass `{ unscoped: true }` and are commented.
- **Transactions** via `AsyncLocalStorage`: repository calls inside `db().transaction()` join it automatically. `update()` locks the row (`SELECT … FOR UPDATE`) and applies the JS updater, so state-machine checks stay in the service. Treasury transfers lock both accounts in id order (no deadlocks). Idempotency: reservation + handler + stored response commit in one transaction, backed by a unique index.
- **Events publish after commit** (never for rolled-back work) and outside the transaction context.
- **Config** (`config.mjs#resolveDatabaseConfig`): `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, TLS `require` (default in production) / `no-verify` / `disable` (refused in production), pool size and timeouts. Production refuses to start on the file store unless `DATA_BACKEND=json` is explicit.
- **Operations:** `/api/v1/ready` (503 until DB reachable and no pending migrations), graceful SIGTERM shutdown, DB errors mapped to 400/409/503 without leaking SQL, redacted DB error logging.

### Migrations (`database/migrations`, runner `apps/api/src/db/migrate.mjs`)
- `00001` identity (revised before first application — no database had ever applied it), `00002` finance core, `00003` intelligence/AI/engagement. 23 tables derived from the fields the code actually writes (verified by running both HTTP suites on PostgreSQL); `forecasts` and other never-written collections deliberately have no table.
- Composite `(organization_id, id)` foreign keys make cross-tenant references impossible at the database level. NUMERIC(19,4) money; CHECK constraints for currency codes, positive payment/transfer amounts, payment states; unique keys listed in `database/README.md`.
- Runner: contiguous versions, per-migration transaction recorded atomically, SHA-256 checksum tamper detection, advisory lock, `status` / `--dry-run` / `validate`.

### Data migration (`apps/api/src/db/import-json.mjs`)
Dry-run (full insert, then rollback), validation report, id/tenant preservation, idempotent `ON CONFLICT DO NOTHING`, all-or-nothing by default, source file hash verified unchanged, no record values in reports, deterministic repairs of known legacy defects. Dry run of the current `dev-data.json`: 59/59 records valid (1 duplicate slug renamed, 4 audit correlation ids backfilled).

### Bugs found and fixed during M2
| # | Bug | How it surfaced | Fix |
|---|---|---|---|
| 1 | Mass assignment: `PATCH /vendors|/customers|/transactions` copied the whole body, so `organization_id` could be changed (cross-tenant move) | Code review during conversion; test written first, failed | Per-entity field allowlists (`core/pick.mjs`) |
| 2 | Clients could choose vendor/customer ids | Same | Server-generated ids |
| 3 | Invoice upload defaulted `vendor_id` to the demo org's `vnd_1` for every tenant | PostgreSQL composite FK rejected it | `vendor_id` null unless provided; provided vendor must belong to the org (404) |
| 4 | Audit service never set `correlation_id` | PostgreSQL NOT NULL constraint | Set from request correlation/request id |
| 5 | Soft-deleted vendors/customers still listed (store only set `status`) | Refactor; regression test added | Soft delete always sets `deleted_at` |
| 6 | Transaction import was not atomic and allowed duplicate `external_id`s | Test written first, failed on both backends | Batch + existing-row duplicate check inside one transaction → 409, nothing imported |
| 7 | Registration could leave an org without an owner on failure; duplicate company names collided | Review | Registration in one transaction; unique slug generation |
| 8 | Event handlers would run inside (and for rolled-back) transactions | Review of `AsyncLocalStorage` propagation through `setImmediate` | `afterCommit` publishing |
| 9 | Organization update accepted any values (would be 500s on constraints) | Review | Validation mirroring DB constraints |
| 10 | **Introduced by M2, caught by its security review:** operator injection — JSON body objects such as `{"conversation_id":{"ne":"x"}}` were read as query operators (cross-tenant AI message read/write and a treasury overdraft on the JSON backend; PostgreSQL blocked both only via FKs) | Independent security-review subagent; HTTP test written first, failed | Operators are a private class created only via `op.*`; any other object in a `where` is rejected; id fields validated as strings at the routes; treasury rejects non-string ids |

### Test results (M2)
- `npm test` (HTTP suites on JSON + PostgreSQL suites on PGlite): **62/62 passing**, 2 consecutive runs (+1 unit test added afterwards: 63 in total, unit file re-run 7/7).
- `npm run test:pg` (HTTP suites on PostgreSQL/PGlite): **62/62 passing**, 2 consecutive runs.
- Security review (independent subagent, `security-review` method) of the M2 diff: 1 finding (#10), fixed with tests. SQL-injection, tenant-isolation, mass-assignment, disclosure, TLS and race checks found no other issue at the confidence bar. Noted below the bar: a non-production URL containing `sslmode=require` without `DATABASE_SSL_MODE` connects without TLS (the setting, not the URL, decides — documented).
- New suites: `postgres.test.mjs` (16: config/TLS, migrations incl. failure rollback and checksum tamper, schema constraints, backend guards, transactions, import), `db-outage.test.mjs` (1: 503 + readiness + recovery via a cut TCP proxy); concurrency tests for transfers and idempotency in `security.test.mjs`.
- CLI smoke on PGlite: validate / status / dry-run / migrate / re-run (no-op) / seed twice (idempotent) / import dry runs — all as expected.
- Frontend production build: passing.
- **Not yet run:** anything against a real PostgreSQL server (CI `api-postgres` job, Render). Concurrency tests on PGlite verify final state but not row locking under true parallelism.
- TDD exceptions: the concurrency tests, readiness/outage tests and PostgreSQL-suite tests were written alongside or after the code they cover (the code paths were new infrastructure). Bugs 1, 2, 3, 6 and the importer repairs had failing tests first.

### Pending (needs you or a database)
- Provision PostgreSQL, set the env vars, run migrations, deploy with `/api/v1/ready` as health check (DEPLOYMENT.md).
- Push a branch so CI runs the PostgreSQL 16 job.
- Docker Compose still uses the file store (Docker was not available to verify a change).
- Decide whether to import any production JSON data (Render's disk is ephemeral; there may be nothing worth keeping).

## M1 — P0 security & integrity (complete)

Every fix was driven by a test written first and watched fail (exceptions noted below).

| # | Issue (verified in code) | Fix | Files |
|---|---|---|---|
| 1 | JSON store re-read the file on every repository call; **24 of 25 concurrent writes were lost** in the reproduction test | Load once; in-memory data is the source of truth; saves serialized and atomic (temp file + rename); `BaseRepository.mutate()` for atomic multi-record changes; corrupt data file now fails loudly instead of being silently replaced | `store.mjs`, `core/repository.mjs` |
| 2 | Logout did not invalidate the access token | Access tokens are valid only while their session is live; logout revokes the session and its refresh tokens | `server.mjs`, `auth.service.mjs`, `session.repository.mjs` |
| 3 | Any user could read/append another tenant's AI conversation | Conversation ownership checked on `/ai/history` and `/ai/chat`/`/ai/stream` | `ai/routes/ai.routes.mjs` |
| 4 | MFA accepted hardcoded `123456` | RFC 6238 TOTP (Node crypto, no deps), base32 secrets, ±1 step window, replay protection via last-used counter, lockout respected, rate-limited verify, setup blocked once enrolled | `totp.mjs`, `auth.service.mjs`, `user.service.mjs` |
| 5 | Finance endpoints only required login; API keys were treated as role `developer` regardless of scopes (a `dashboard:read` key could mint new keys) | Permission model for all finance modules; permissions resolved per request from the user's **current** role or the key's scopes; every finance router enforces read/write/approve permissions | `contracts.mjs`, `authz.mjs`, `server.mjs`, all `*.routes.mjs` |
| 6 | **Found during M1:** `PATCH/DELETE /users/:id` were not org-scoped (cross-tenant suspend/delete/re-role) and accepted any role incl. `super_admin` | Target user must be in caller's org (404 otherwise); role and status allowlists | `admin.routes.mjs` |
| 7 | **Found during M1:** `GET /users` and MFA confirm "hid" password hashes by mutating live store records (would have wiped hashes once the store stopped reloading) | `publicUser()` copies and strips `password_hash`, `mfa_secret`, lockout fields | `authz.mjs`, auth/admin routes |
| 8 | API keys could be created with arbitrary/wildcard scopes | Scopes must be known permissions the creator already holds; key hashes no longer returned by list; expired keys rejected | `admin.routes.mjs`, `apikey.service.mjs`, `server.mjs` |
| 9 | Treasury transfers accepted negative/NaN/excess-precision amounts, same account, currency mismatch; check-then-debit race; transfer never persisted | Amount validation (positive, ≤2 dp, upper bound), distinct accounts, currency must match both accounts; check+debit+credit+record in one atomic block using integer minor units; transfers stored in `treasury_transfers`; client-supplied account ids ignored | `treasury.service.mjs`, `money.mjs` |
| 10 | Payments: any status transition allowed; client could create a payment as `settled`; amount unvalidated | State machine (`pending→held/released/cancelled`, `held→released/cancelled`, terminal otherwise) checked atomically; status server-controlled; amount/currency validated | `payment.service.mjs` |
| 11 | No idempotency for money movement | `Idempotency-Key` on `POST /payments` and `POST /treasury/transfers`: org-scoped, body-hash checked, concurrent duplicates rejected, 24 h TTL | `idempotency.mjs`, `payment.routes.mjs` |
| 12 | Refresh tokens: rotation created a new session each time, and reuse was not detected | Rotation keeps the session and rotates its access-token jti; atomic consume; reuse of a rotated token revokes the whole session | `auth.service.mjs`, `session.repository.mjs` |
| 13 | Password reset left existing sessions alive | Reset atomically consumes the token, clears lockout and revokes all the user's sessions | `auth.service.mjs` |
| 14 | Hardcoded JWT secret fallback | Production refuses to start unless `JWT_SECRET` ≥ 32 chars (dev keeps a fallback) | `config.mjs` |
| 15 | Malformed JSON → 500; unbounded body | 400 `INVALID_JSON`; non-object bodies rejected; 1 MiB limit → 413; 4xx no longer logged as errors | `http.mjs` |
| 16 | Rate limiter never evicted windows | Per-key fixed windows with periodic sweep | `rate-limit.mjs` |
| 17 | User query interpolated into router system prompt; free-form router output trusted | Query only in the user message; router output must exactly match a specialist; tool/RAG data fenced as untrusted data; query length capped at 4000 | `agent-orchestrator.mjs`, `ai.routes.mjs` |
| 18 | Frontend SSE and export used relative `/api/v1` URLs (broken on Vercel→Render); SSE/export responses lacked CORS headers | Use `API_BASE`; shared `corsHeaders()` on streamed/file responses; export `resource`/`format` allowlisted (they reach `Content-Disposition`) | `App.tsx`, `http.mjs`, `ai.routes.mjs`, `reports.routes.mjs` |
| 19 | **Found during M1:** `fraud_alerts` missing from store defaults → 500 on fraud page for existing data files | Added collection; test asserts every repository collection exists | `store.mjs` |
| 20 | `apps/api/storage/dev-data.json` (password hashes, token hashes, a personal email) tracked in Git | Removed from the index (file kept locally) and gitignored | `.gitignore` |
| 22 | **Found by security review of M1:** API-key requests used the org admin's user id, so any key (even `dashboard:read`) could enrol MFA on the admin and revoke the admin's sessions — made exploitable by fixes #2/#4 | Keys get a synthetic principal (`apikey:<id>`); API keys are rejected (403) on `/auth/*` and `/sessions` routes | `server.mjs`, `auth.routes.mjs` |
| 21 | No CI | GitHub Actions: API tests, frontend build, dependency audit (report-only) | `.github/workflows/ci.yml` |

TDD exceptions: the CORS-on-SSE/export and export allowlist tests were written after the fix; the CORS test was then verified to fail with the fix removed.

### Test results (M1)

- Baseline before M1: 9/9 passing (`node --test apps/api/test/*.test.mjs`, Node 26.13.1).
- After M1: **36/36 passing**, stable across repeated runs. New suites: `security.test.mjs` (21 HTTP-level tests), `units.test.mjs` (6 unit tests).
- Frontend production build (`vite build`) passes. Note: on Windows, run it from an uppercase `C:\` working directory — a lowercase `c:\` cwd triggers a Vite inline-CSS proxy error unrelated to the code. Bundle is 745 kB (M8: code-split).
- Security review (`security-review` skill, independent subagent) of the M1 diff: 1 finding (#22), fixed with a regression test. No other issues met the confidence bar.
- Smoke test against a copy of the legacy `dev-data.json`: demo login, dashboard, transactions, payments, invoices, bank accounts, fraud alerts, users → 200; logout → token rejected (401).

## Known issues / risks (carried forward)

- **Git history still contains `dev-data.json`.** Removing it requires a history rewrite + force push (not done; needs owner decision). Treat the hashes/emails in it as exposed; rotate any real passwords used there.
- **Next Render deploy will not start as-is:** with `NODE_ENV=production` the API now requires either `DATABASE_URL` (PostgreSQL) or an explicit `DATA_BACKEND=json`, plus `JWT_SECRET` ≥ 32 chars. Until PostgreSQL is provisioned, set `DATA_BACKEND=json` deliberately (and run `npm run api:seed` for demo data — the file store on Render is ephemeral).
- **Production startup now requires `JWT_SECRET` ≥ 32 chars when `NODE_ENV=production`.** Verify the Render environment before the next deploy.
- The JSON backend remains single-process only; scale horizontally only on PostgreSQL.
- Money is still JS numbers at rest (transfers use integer minor units internally). Full decimal safety in M4.
- MFA secrets are stored in plaintext in the data file (M3: encrypt at rest).
- `/ai/evaluate` exposes process-wide AI usage counters (no tenant data) to any user with `ai:use` (M5: per-tenant metrics).
- AI gateway silently falls back to the mock provider when `AI_PROVIDER` is unset or unknown (M5).
- `GET /auth/oauth/:provider` is a stub returning a fake URL (M3).
- `/dashboard/summary` returns hardcoded KPIs (M7).
- Debug `console.log` of every request path in routers (M9).
- Frontend stores tokens in `localStorage` and pre-fills demo credentials (M8).
- An admin can demote themselves / the last admin (M3).
- CSV export does not neutralise spreadsheet formula injection (M4/M7).

## Architectural decisions

- **ADR-001 (M1):** Fix P0 issues on the JSON store before migrating to PostgreSQL, so the security fixes ship independently of the larger M2 change and the tests written now become the regression suite for M2.
- **ADR-002 (M1):** Authorization is evaluated from live state (session row, current role) on every request rather than trusting JWT claims, trading one lookup per request for immediate revocation and role changes.
- **ADR-003 (M1):** No new runtime dependencies for TOTP or idempotency; both are small and fully tested against reference vectors.
- **ADR-004 (M2):** `pg` with hand-written parameterized SQL instead of an ORM. The repository layer already existed; a small declarative query vocabulary covered every call site, kept both backends behaviourally identical (one test suite runs on both), and avoided a large dependency. Identifiers are validated against the live catalog.
- **ADR-005 (M2):** Keep the JSON backend behind the same contract until PostgreSQL is validated in production, but never fall back to it at runtime; production must choose it explicitly.
- **ADR-006 (M2):** Migrations are forward-only, transactional per file, checksum-verified and backward compatible with the previous release; recovery is by compensating migration or backup restore.
- **ADR-007 (M2):** Tenant isolation is enforced twice: an application guard that rejects unscoped queries on tenant tables, and composite `(organization_id, id)` foreign keys in the database.
- **ADR-008 (M2):** PGlite (PostgreSQL in WASM) as the zero-setup test database, with a real PostgreSQL service in CI for concurrency guarantees PGlite cannot provide.

## Deployment readiness

Not production-ready. PostgreSQL support is verified on a real PostgreSQL 16 server in CI and on Neon staging (migrations, readiness, live smoke test, restart persistence). Blocking items: Render staging configuration (env vars `NODE_ENV`, `JWT_SECRET`, `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `CORS_ORIGIN`; pre-deploy `npm run db:migrate`; health check `/api/v1/ready` — DEPLOYMENT.md), PR review and merge of `m1-m2-postgres`, M5 (no silent mock AI in production).
