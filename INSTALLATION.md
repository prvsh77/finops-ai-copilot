# Installation Guide

Set up FinOps AI Copilot locally.

## Prerequisites
* **Node.js ≥ 22.9** (required by `--env-file-if-exists` in the npm scripts)
* **pnpm 10** (the repository uses `pnpm-lock.yaml`; `npx pnpm@10 …` works without a global install)
* Optional: a PostgreSQL database (e.g. a Neon branch). Without one, the API uses the local JSON file store.

---

## 1. Configuration

```bash
git clone https://github.com/prvsh77/finops-ai-copilot.git
cd finops-ai-copilot
cp .env.example .env     # .env is gitignored — never commit it
```

Edit `.env` (all variables are documented in `.env.example` and [DEPLOYMENT.md](DEPLOYMENT.md)):
* `JWT_SECRET` — at least 32 random characters.
* For PostgreSQL: `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` (direct, non-pooler — used by migrations). Leave both unset to use the JSON file store.

The `api:*` and `db:*` npm scripts load `.env` automatically when it exists (`node --env-file-if-exists=.env`). Variables already set in the shell take precedence over the file. The test scripts never load `.env`.

---

## 2. Install dependencies

```bash
pnpm install
```

---

## 3. Database (PostgreSQL only)

```bash
pnpm db:migrate:status   # applied / pending
pnpm db:migrate          # apply pending migrations
pnpm api:seed            # optional demo data (does nothing if data exists)
```

See [database/README.md](database/README.md) for migrations, rollback, importing JSON data and backups.

---

## 4. Run

```bash
pnpm api:dev   # REST API  → http://localhost:8080/api/v1  (readiness: /api/v1/ready)
pnpm dev       # Vite app  → http://localhost:5173
```

---

## 5. Tests

```bash
pnpm test      # HTTP suites on a temporary JSON store + PostgreSQL suites on in-process PGlite
pnpm test:pg   # HTTP suites on PostgreSQL (PGlite, or TEST_DATABASE_URL for a real server)
```

Tests never use `DATABASE_URL`: they run on throwaway stores even if your shell exports one. Use `TEST_DATABASE_URL` (a disposable database or branch) to run them against a real PostgreSQL server.
