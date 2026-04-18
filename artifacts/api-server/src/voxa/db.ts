import { Pool } from "pg";
import { logger } from "../lib/logger";

let _pool: Pool | null = null;

export function getPool(): Pool {
  if (!_pool) {
    _pool = new Pool({
      connectionString: process.env["SUPABASE_DATABASE_URL"] || process.env["DATABASE_URL"],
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
    CREATE TABLE IF NOT EXISTS callers (
      id               SERIAL PRIMARY KEY,
      phone_number     VARCHAR(20) UNIQUE NOT NULL,
      display_name     VARCHAR(100),
      native_language  VARCHAR(30),
      target_language  VARCHAR(30),
      learning_goal    TEXT,
      total_calls      INTEGER NOT NULL DEFAULT 0,
      phrases_learned  INTEGER NOT NULL DEFAULT 0,
      first_call_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_call_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE callers ADD COLUMN IF NOT EXISTS display_name    VARCHAR(100);
    ALTER TABLE callers ADD COLUMN IF NOT EXISTS native_language VARCHAR(30);
    ALTER TABLE callers ADD COLUMN IF NOT EXISTS target_language VARCHAR(30);
    ALTER TABLE callers ADD COLUMN IF NOT EXISTS learning_goal   TEXT;

    CREATE TABLE IF NOT EXISTS sessions (
      id               SERIAL PRIMARY KEY,
      call_sid         VARCHAR(64) UNIQUE NOT NULL,
      caller_phone     VARCHAR(20),
      started_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ended_at         TIMESTAMPTZ,
      duration_seconds INTEGER,
      total_turns      INTEGER DEFAULT 0,
      final_phase      VARCHAR(20)
    );

    CREATE TABLE IF NOT EXISTS turns (
      id              SERIAL PRIMARY KEY,
      call_sid        VARCHAR(64) NOT NULL REFERENCES sessions(call_sid) ON DELETE CASCADE,
      turn_number     INTEGER NOT NULL,
      user_transcript TEXT,
      ai_response     TEXT,
      phase           VARCHAR(20),
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS caller_phone VARCHAR(20);
  `);
  logger.info("[DB] Schema ready");
}
