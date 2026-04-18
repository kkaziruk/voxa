import { Pool } from "pg";
import { logger } from "../lib/logger";

let _pool: Pool | null = null;

export function getPool(): Pool {
  if (!_pool) {
    _pool = new Pool({
      connectionString: process.env["DATABASE_URL"],
      ssl: { rejectUnauthorized: false },
      max: 10,
    });

    _pool.on("error", (err) => {
      logger.error({ err }, "[DB] Unexpected pool error");
    });
  }
  return _pool;
}

/**
 * Run SQL and return all rows.
 */
export async function query<T = Record<string, unknown>>(
  sql: string,
  params?: unknown[],
): Promise<T[]> {
  const { rows } = await getPool().query(sql, params);
  return rows as T[];
}

/**
 * Create the sessions and turns tables if they don't exist.
 * Called once at server startup.
 */
export async function ensureSchema(): Promise<void> {
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id            SERIAL PRIMARY KEY,
      call_sid      VARCHAR(64) UNIQUE NOT NULL,
      started_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ended_at      TIMESTAMPTZ,
      duration_seconds INTEGER,
      total_turns   INTEGER DEFAULT 0,
      final_phase   VARCHAR(20)
    );

    CREATE TABLE IF NOT EXISTS turns (
      id            SERIAL PRIMARY KEY,
      call_sid      VARCHAR(64) NOT NULL REFERENCES sessions(call_sid) ON DELETE CASCADE,
      turn_number   INTEGER NOT NULL,
      user_transcript TEXT,
      ai_response   TEXT,
      phase         VARCHAR(20),
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  logger.info("[DB] Schema ready");
}
