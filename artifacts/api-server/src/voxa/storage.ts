import { query } from "./db";
import { logger } from "../lib/logger";

/**
 * Insert a new session row when a call starts.
 */
export async function createSession(callSid: string): Promise<void> {
  try {
    await query(
      `INSERT INTO sessions (call_sid) VALUES ($1) ON CONFLICT (call_sid) DO NOTHING`,
      [callSid],
    );
  } catch (err) {
    logger.error({ err, callSid }, "[Storage] Failed to create session");
  }
}

/**
 * Save one conversation turn (user speech + AI response).
 */
export async function saveTurn(
  callSid: string,
  turnNumber: number,
  userTranscript: string,
  aiResponse: string,
  phase: string,
): Promise<void> {
  try {
    await query(
      `INSERT INTO turns (call_sid, turn_number, user_transcript, ai_response, phase)
       VALUES ($1, $2, $3, $4, $5)`,
      [callSid, turnNumber, userTranscript, aiResponse, phase],
    );
  } catch (err) {
    logger.error({ err, callSid }, "[Storage] Failed to save turn");
  }
}

/**
 * Mark the session as ended and record final stats.
 */
export async function closeSession(
  callSid: string,
  totalTurns: number,
  finalPhase: string,
  startedAt: number,
): Promise<void> {
  try {
    const durationSeconds = Math.round((Date.now() - startedAt) / 1000);
    await query(
      `UPDATE sessions
       SET ended_at = NOW(),
           duration_seconds = $1,
           total_turns = $2,
           final_phase = $3
       WHERE call_sid = $4`,
      [durationSeconds, totalTurns, finalPhase, callSid],
    );
  } catch (err) {
    logger.error({ err, callSid }, "[Storage] Failed to close session");
  }
}
