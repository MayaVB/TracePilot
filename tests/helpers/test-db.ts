import pg from "pg";
import { createPool, migrate } from "../../src/db/schema";

const ADMIN_URL = process.env.DATABASE_URL ?? "postgres://tracepilot:tracepilot@localhost:5433/tracepilot";
const TEST_DB = "tracepilot_test";

/** A separate database so tests never touch the real index. Requires `npm run db:up`. */
export async function createTestPool(): Promise<pg.Pool> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  try {
    const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [TEST_DB]);
    if (!rowCount) await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end();
  }
  const url = new URL(ADMIN_URL);
  url.pathname = `/${TEST_DB}`;
  const pool = createPool(url.toString());
  await migrate(pool);
  return pool;
}

export async function resetTestDb(pool: pg.Pool): Promise<void> {
  await pool.query("TRUNCATE repositories, snapshots, chunks RESTART IDENTITY CASCADE");
}
