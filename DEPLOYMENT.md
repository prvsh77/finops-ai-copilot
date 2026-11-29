# Production Deployment Guide

The frontend is a static Vite build (Vercel). The API is a Node.js (≥ 22.9, declared in `package.json` `engines`) service (Render) backed by **PostgreSQL**.
Database operations — migrations, rollback, the JSON import, backups — are in [database/README.md](database/README.md).

---

## Environment variables (API)

| Variable | Required | Notes |
|---|---|---|
| `NODE_ENV` | yes | `production` |
| `JWT_SECRET` | yes | ≥ 32 random characters. The API refuses to start without it in production. |
| `DATABASE_URL` | yes | Pooled connection string used by the running API. |
| `DATABASE_URL_UNPOOLED` | required with a pooler | **Direct (non-pooler)** connection used by migrations and the JSON import tool (the migration runner's advisory lock needs a real session). Falls back to `DATABASE_URL` only when unset — never point it at a pooler host. |
| `DATABASE_SSL_MODE` | no | `require` (default in production: TLS with certificate verification), `no-verify` (TLS without CA check — only if your provider's certificate cannot be verified), `disable` (refused in production). `sslmode` inside the URL is ignored. |
| `DATABASE_CA_CERT` | no | PEM text or file path for a private CA. |
| `DATABASE_POOL_MAX` | no | Default 10. Keep `instances × pool max` below the database's connection limit. |
| `DATABASE_CONNECT_TIMEOUT_MS` / `DATABASE_STATEMENT_TIMEOUT_MS` / `DATABASE_IDLE_TIMEOUT_MS` | no | Defaults 5000 / 15000 / 30000. `DATABASE_STATEMENT_TIMEOUT_MS=0` stops sending the server-side timeout as a startup parameter (for poolers that reject it). |
| `CORS_ORIGIN` | yes | The exact frontend origin, e.g. `https://<your-app>.vercel.app`. |
| `DATA_BACKEND` | no | Leave unset when `DATABASE_URL` is set. Set `json` only to deliberately run the single-instance file store; production refuses to start on the file store otherwise. |

Frontend (Vercel): `VITE_API_BASE_URL=https://<your-api>.onrender.com/api/v1`.

**Where variables come from:** on Render they are injected into the environment. Locally, the `api:*` and `db:*` npm scripts load a `.env` file if one exists (`node --env-file-if-exists=.env`); variables already present in the environment always win over the file, so a stray `.env` can never override Render's settings. Running `node` directly does not read `.env` unless you pass `--env-file=.env`.

---

## Connecting PostgreSQL to the existing Render service

1. **Create the database.** Render dashboard → New → PostgreSQL (same region as the API). Note the *Internal* and *External* connection strings. (Any managed PostgreSQL ≥ 14 works, e.g. Neon; use its pooled URL for `DATABASE_URL` and direct URL for `DATABASE_URL_UNPOOLED`.)
2. **Take stock of the current data.** The current Render service runs on the file store. Render's filesystem is ephemeral, so whatever is on the running instance is lost on the next deploy anyway; export it first if you need it (see *Importing existing JSON data* in [database/README.md](database/README.md)).
3. **Set environment variables** on the API service (table above). For a Render database in the same region use the *Internal* URL; check the TLS mode with your provider (`require` is the safe default; use `no-verify` only if certificate verification fails and you accept that risk).
4. **Run migrations before the new code serves traffic.** Either:
   - Render *Pre-Deploy Command*: `npm run db:migrate` (recommended), or
   - Start command: `npm run db:migrate && npm run api:start` (safe with several instances: the runner takes a PostgreSQL advisory lock).
5. **Optional demo data:** `npm run api:seed` (idempotent — does nothing if any organization exists).
6. **Health checks.** Set Render's health check path to `/api/v1/ready`. It returns 503 until the database is reachable and every migration is applied. `/api/v1/health` is liveness only (no dependencies).
7. **Deploy** and verify: `GET /api/v1/ready` → `{"status":"ready","database":{"ok":true,...},"migrations":{"pending":0}}`, then log in.

### Using Neon

1. Create a project at console.neon.tech (choose the region closest to the Render service). It creates a `neondb` database and an owner role.
2. In the project dashboard open **Connect** and copy two connection strings:
   - with **Connection pooling ON** (host contains `-pooler`) → `DATABASE_URL`
   - with **Connection pooling OFF** (direct host, no `-pooler` in the hostname) → `DATABASE_URL_UNPOOLED` (migrations need a direct connection for the advisory lock). Both strings must use the same branch, database and role; they differ only in the hostname.
3. Keep `DATABASE_SSL_MODE` unset (production default `require`): Neon's certificates verify against the public CA store.
4. If the API cannot connect through the pooled URL with an error about an *unsupported startup parameter*, set `DATABASE_STATEMENT_TIMEOUT_MS=0`: the server-side `statement_timeout` startup parameter is then not sent (the client-side query timeout still applies). On Neon staging (2026-11) the pooled connection accepted the default, so this was not needed.
5. For tests against Neon, create a separate branch (e.g. `ci-test`) and use its direct URL as `TEST_DATABASE_URL`; tests create and drop their own temporary schemas but never use your main branch data.

### Deployment order (every release)
1. Back up (managed snapshot) if the release contains migrations.
2. Apply migrations (`npm run db:migrate`) — migrations are additive/backward-compatible with the previous release.
3. Deploy the API.
4. Deploy the frontend.

### What happens on failure
- Database unreachable or schema missing at startup → the process exits with a redacted error (no fallback to the file store).
- Database lost while running → affected requests return `503 DATABASE_UNAVAILABLE`; `/ready` returns 503 so the platform can stop routing traffic; the pool reconnects automatically when the database returns.
- SIGTERM → the server stops accepting connections, finishes in-flight requests and closes the pool (10 s limit).

---

## Docker Compose (local)

```bash
docker compose up -d --build
```

The compose file still runs the API on the JSON file store. To use PostgreSQL locally, set `DATABASE_URL` for the `api` service and run `npm run db:migrate` (not yet wired into compose — see PROJECT_STATUS.md).

## Manual build

```bash
npm run build          # frontend -> dist/
npm run db:migrate     # uses DATABASE_URL_UNPOOLED (from the environment or .env)
npm run api:start      # API (DATABASE_URL)
```
