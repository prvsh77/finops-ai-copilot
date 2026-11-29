# Database operations

PostgreSQL schema, migrations and data-migration runbook for the API. Deployment steps live in [DEPLOYMENT.md](../DEPLOYMENT.md).

## Schema overview

| Migration | Contents |
|---|---|
| `00001_phase1_identity_foundation.sql` | organizations, organization_settings, users, sessions, refresh_tokens, password_reset_tokens, invitations, api_keys, audit_logs |
| `00002_finance_core.sql` | vendors, customers, bank_accounts, treasury_transfers, invoices, transactions, payments, idempotency_keys |
| `00003_intelligence_ai_engagement.sql` | fraud_alerts, reports, documents, ai_conversations, ai_messages, notifications, notification_preferences |

Design rules:
- **Money** is `NUMERIC(19,4)`. The API currently exposes amounts as JS numbers (exact for the 2-decimal amounts it accepts, up to 10¹²); full decimal handling is milestone M4.
- **Tenant isolation in the database:** child rows reference parents through composite `(organization_id, id)` foreign keys, so a row can never point at another organization's row, whatever the application does.
- **Uniqueness:** emails (case-insensitive, active users), organization slugs, session JTIs, token hashes, API key hashes, one transaction `external_id` per organization (duplicate import prevention), one idempotency key per `(organization, scope, key)`, one notification preference row per user.
- **Deliberately not unique:** invoice numbers (fraud detection flags duplicates instead of rejecting them).
- Payment `status` is constrained to the API's state machine (`pending`, `held`, `released`, `cancelled`).

## Migrations

```bash
npm run db:migrate:validate   # check files only (no database needed)
npm run db:migrate:status     # applied / pending
npm run db:migrate:dry-run    # list what would be applied
npm run db:migrate            # apply pending migrations
```

Uses `DATABASE_URL_UNPOOLED` — the **direct, non-pooler** connection (falls back to `DATABASE_URL` only when unset) — and the same TLS settings as the API. These scripts load `.env` automatically if present (shell variables win); when calling the files directly use `node --env-file=.env apps/api/src/db/migrate.mjs status`.

How the runner works (`apps/api/src/db/migrate.mjs`):
- Files must be named `NNNNN_name.sql`, numbered contiguously from `00001`, and must not contain `BEGIN`/`COMMIT`.
- Each migration runs in its own transaction **together with** its row in `schema_migrations`, so a failure leaves neither a partial migration nor a false record.
- A PostgreSQL advisory lock prevents two instances migrating at the same time.
- Each applied file's SHA-256 is stored. If an applied file is later edited, every command refuses to continue — write a new migration instead.

### Writing a migration
1. Add the next numbered file. Never edit an applied one.
2. Keep it backward compatible with the currently deployed API (add columns as nullable or with defaults; drop/rename only after the code no longer uses them, in a later release).
3. Run `npm test` — the PostgreSQL suites apply all migrations to a fresh database.

### Rollback strategy
Migrations are **forward-only**; there are no automatic down migrations.
- **Failed migration:** nothing to roll back — it was rolled back by its transaction and not recorded. Fix the file (it was never applied) and rerun.
- **Bad migration already applied:** write a new compensating migration (e.g. restore a dropped default) and deploy it.
- **Data damage:** restore from backup / point-in-time recovery (below), then re-apply migrations up to the last good version.
- **Code rollback:** because migrations are kept backward compatible, the previous API release keeps working on the newer schema.

## Importing existing JSON data

`apps/api/src/db/import-json.mjs` copies a JSON file-store snapshot (e.g. `apps/api/storage/dev-data.json`) into a migrated database.

```bash
# 1. Always start with a dry run: the whole import runs against the real constraints, then rolls back.
npm run db:import -- --source path/to/data.json --dry-run --report import-report.json

# 2. Real run (all-or-nothing: any error rolls everything back)
npm run db:import -- --source path/to/data.json --report import-report.json
```

Options: `--null-orphans` sets *optional* references that point at missing or other-tenant rows to NULL (counted in the report) instead of rejecting the row; `--allow-partial` commits the valid rows even if some fail (not recommended).

Guarantees:
- The source file is read-only; the report records its SHA-256 and confirms it is unchanged afterwards.
- Identifiers and tenant ownership are preserved. Rows are inserted with `ON CONFLICT (id) DO NOTHING`: re-running is idempotent and **never overwrites** rows already in the database.
- Records are validated first (required fields, organization exists, same-tenant references), then every database constraint is exercised. Reports list ids, field names and error codes only — never record values.
- Collections with no table (e.g. `forecasts`, `budgets`) and unknown fields are reported, not imported.
- Known legacy defects are repaired deterministically and counted under `repairs`: duplicate organization slugs get `-<org id>` appended (names unchanged), audit entries missing a correlation id get `legacy:<audit id>`, emails are lower-cased.

A dry run of the repository's current `dev-data.json` (4 organizations, 59 records) validates cleanly with 1 slug repair and 4 correlation-id backfills.

## Backups and recovery

- **Managed backups:** enable daily backups and point-in-time recovery on the provider (Render paid plans / Neon). Keep at least 7 days.
- **Before every migration release:** take an on-demand snapshot.
- **Logical backup:** `pg_dump --format=custom --no-owner "$DATABASE_URL_UNPOOLED" > finops-$(date +%F).dump`; restore with `pg_restore --no-owner --dbname "$TARGET_URL" finops-YYYY-MM-DD.dump`.
- **Test restores** periodically into a scratch database and run `npm run db:migrate:status` plus a login against it.
- Dumps contain password hashes, token hashes and financial data: store them encrypted and access-controlled.

## Tests

| Command | What runs |
|---|---|
| `npm test` | HTTP suites on the JSON store; PostgreSQL suites (migrations, constraints, import, outage) on **PGlite** (in-process PostgreSQL, no setup) |
| `npm run test:pg` | the same HTTP suites on PostgreSQL (PGlite) |
| `TEST_DATABASE_URL=postgres://... npm run test:pg` | everything on a real server; each test process uses its own temporary schema |

PGlite is real PostgreSQL but has a single backend, so it cannot prove row-lock behaviour under true concurrency; CI's `api-postgres` job runs the suites on PostgreSQL 16 for that.
