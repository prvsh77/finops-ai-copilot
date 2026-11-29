// Runs the whole API suite with the PostgreSQL backend (cross-platform alternative to
// `TEST_DATA_BACKEND=postgres node --test ...`). Uses TEST_DATABASE_URL if set, else PGlite.
import { spawnSync } from "node:child_process";

const result = spawnSync(process.execPath, ["--test", "--test-force-exit", "apps/api/test/*.test.mjs"], {
  stdio: "inherit",
  env: { ...process.env, TEST_DATA_BACKEND: "postgres" },
});
process.exit(result.status ?? 1);
