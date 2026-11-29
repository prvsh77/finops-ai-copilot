// Provisions a fresh, migrated PostgreSQL database for one test process.
//
//   TEST_DATABASE_URL set  -> real PostgreSQL: a uniquely named schema is created, migrated,
//                             and dropped afterwards (only that schema is ever touched).
//   otherwise              -> PGlite (PostgreSQL compiled to WASM) behind a local socket.
//                             Real SQL, constraints and transactions, but a single backend:
//                             it cannot prove row-lock behaviour under true concurrency.
import { randomBytes } from "node:crypto";

export async function provisionPostgres() {
  const pg = (await import("pg")).default;
  const { migrate } = await import("../src/db/migrate.mjs");

  if (process.env.TEST_DATABASE_URL) {
    const url = process.env.TEST_DATABASE_URL;
    const schema = `test_${process.pid}_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.query(`SET search_path TO "${schema}"`);
    await migrate(admin);
    await admin.end();
    return {
      kind: "postgres",
      env: { DATA_BACKEND: "postgres", DATABASE_URL: url, DATABASE_SCHEMA: schema, DATABASE_SSL_MODE: process.env.TEST_DATABASE_SSL_MODE ?? "disable" },
      async cleanup() {
        const c = new pg.Client({ connectionString: url });
        await c.connect();
        await c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await c.end();
      },
    };
  }

  const { PGlite } = await import("@electric-sql/pglite");
  const { PGLiteSocketServer } = await import("@electric-sql/pglite-socket");
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 20 });
  await server.start();
  const url = `postgres://postgres@127.0.0.1:${server.port}/postgres`;
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await migrate(client);
  await client.end();
  return {
    kind: "pglite",
    env: { DATA_BACKEND: "postgres", DATABASE_URL: url, DATABASE_SSL_MODE: "disable" },
    async cleanup() {
      await server.stop();
      await db.close();
    },
  };
}
