-- ============================================================
-- Voxa — Database Schema
-- ============================================================
-- Run this in your Supabase SQL Editor to set up or reset the
-- full schema. All statements are idempotent (safe to re-run).
-- ============================================================


-- ============================================================
-- EXTENSIONS
-- ============================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";  -- for gen_random_uuid()


-- ============================================================
-- TABLE: callers
-- One row per unique phone number.
-- Stores the caller's identity, language profile, and
-- cumulative learning progress across all sessions.
-- ============================================================

CREATE TABLE IF NOT EXISTS callers (
  id               SERIAL          PRIMARY KEY,
  phone_number     VARCHAR(20)     NOT NULL UNIQUE,

  -- Profile (populated after first conversation via AI extraction)
  display_name     VARCHAR(100),
  native_language  VARCHAR(50),                        -- language they speak, e.g. "Arabic"
  target_language  VARCHAR(50),                        -- language they want to learn, e.g. "French"
  learning_goal    TEXT,                               -- e.g. "travel to Paris next summer"

  -- Engagement stats
  total_calls      INTEGER         NOT NULL DEFAULT 0,
  phrases_learned  INTEGER         NOT NULL DEFAULT 0, -- cumulative high watermark

  -- Timestamps
  first_call_at    TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
  last_call_at     TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_callers_phone ON callers (phone_number);
CREATE INDEX IF NOT EXISTS idx_callers_target_language ON callers (target_language);

-- Ensure new columns exist on older installs
ALTER TABLE callers ADD COLUMN IF NOT EXISTS display_name     VARCHAR(100);
ALTER TABLE callers ADD COLUMN IF NOT EXISTS native_language  VARCHAR(50);
ALTER TABLE callers ADD COLUMN IF NOT EXISTS target_language  VARCHAR(50);
ALTER TABLE callers ADD COLUMN IF NOT EXISTS learning_goal    TEXT;


-- ============================================================
-- TABLE: sessions
-- One row per phone call.
-- Tracks the lifecycle and outcome of each individual call.
-- ============================================================

CREATE TABLE IF NOT EXISTS sessions (
  id               SERIAL          PRIMARY KEY,
  call_sid         VARCHAR(64)     NOT NULL UNIQUE,    -- Twilio CallSid
  caller_phone     VARCHAR(20),                        -- FK to callers.phone_number (soft)
  stream_sid       VARCHAR(64),                        -- Twilio StreamSid

  -- Timing
  started_at       TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
  ended_at         TIMESTAMPTZ,
  duration_seconds INTEGER,                            -- computed on close

  -- Lesson outcome
  total_turns      INTEGER         NOT NULL DEFAULT 0,
  final_phase      VARCHAR(30),                        -- last lesson phase reached
  target_language  VARCHAR(50),                        -- language practiced this session

  -- Metadata
  created_at       TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_sessions_call_sid     ON sessions (call_sid);
CREATE INDEX IF NOT EXISTS idx_sessions_caller_phone ON sessions (caller_phone);
CREATE INDEX IF NOT EXISTS idx_sessions_started_at   ON sessions (started_at DESC);

-- Ensure new columns exist on older installs
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS caller_phone    VARCHAR(20);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS stream_sid      VARCHAR(64);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS target_language VARCHAR(50);


-- ============================================================
-- TABLE: turns
-- One row per conversational exchange within a session.
-- Stores the full transcript of every user + AI turn.
-- ============================================================

CREATE TABLE IF NOT EXISTS turns (
  id               SERIAL          PRIMARY KEY,
  call_sid         VARCHAR(64)     NOT NULL REFERENCES sessions (call_sid) ON DELETE CASCADE,

  turn_number      INTEGER         NOT NULL,           -- 1-indexed within the session
  phase            VARCHAR(30),                        -- lesson phase at time of turn

  -- Content
  user_transcript  TEXT,                               -- what the caller said (Whisper)
  ai_response      TEXT,                               -- what Voxa said back

  -- Timestamps
  created_at       TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_turns_call_sid   ON turns (call_sid);
CREATE INDEX IF NOT EXISTS idx_turns_created_at ON turns (created_at DESC);

-- Enforce uniqueness of turn numbers within a session
CREATE UNIQUE INDEX IF NOT EXISTS idx_turns_call_turn ON turns (call_sid, turn_number);


-- ============================================================
-- VIEWS (optional, helpful in Supabase dashboard)
-- ============================================================

-- Latest call per caller with their profile
CREATE OR REPLACE VIEW caller_summary AS
SELECT
  c.phone_number,
  c.display_name,
  c.native_language,
  c.target_language,
  c.learning_goal,
  c.total_calls,
  c.phrases_learned,
  c.first_call_at,
  c.last_call_at,
  s.call_sid        AS last_call_sid,
  s.duration_seconds AS last_call_duration_seconds,
  s.total_turns     AS last_call_turns,
  s.final_phase     AS last_call_final_phase
FROM callers c
LEFT JOIN LATERAL (
  SELECT *
  FROM sessions
  WHERE caller_phone = c.phone_number
  ORDER BY started_at DESC
  LIMIT 1
) s ON TRUE;


-- Full transcript for a session (joined)
CREATE OR REPLACE VIEW session_transcript AS
SELECT
  t.call_sid,
  s.caller_phone,
  c.display_name,
  t.turn_number,
  t.phase,
  t.user_transcript,
  t.ai_response,
  t.created_at
FROM turns t
JOIN sessions s ON s.call_sid = t.call_sid
LEFT JOIN callers c ON c.phone_number = s.caller_phone
ORDER BY t.call_sid, t.turn_number;
