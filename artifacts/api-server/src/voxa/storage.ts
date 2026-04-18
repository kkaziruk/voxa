import { query } from "./db";
import { logger } from "../lib/logger";

export interface CallerRecord {
  totalCalls: number;
  phrasesLearned: number;
  isReturning: boolean;
  displayName: string | null;
  nativeLanguage: string | null;
  targetLanguage: string | null;
  learningGoal: string | null;
}

export interface CallerProfile {
  displayName?: string;
  nativeLanguage?: string;
  targetLanguage?: string;
  learningGoal?: string;
}

/**
 * Look up a caller by phone number.
 * Increments their call count and returns their current progress.
 * If they're new, creates the row.
 */
export async function getOrCreateCaller(
  phoneNumber: string,
): Promise<CallerRecord> {
  try {
    const rows = await query<{
      total_calls: number;
      phrases_learned: number;
      display_name: string | null;
      native_language: string | null;
      target_language: string | null;
      learning_goal: string | null;
    }>(
      `INSERT INTO callers (phone_number, total_calls)
       VALUES ($1, 1)
       ON CONFLICT (phone_number) DO UPDATE
         SET total_calls  = callers.total_calls + 1,
             last_call_at = NOW()
       RETURNING total_calls, phrases_learned, display_name, native_language, target_language, learning_goal`,
      [phoneNumber],
    );
    const row = rows[0];
    const totalCalls = row?.total_calls ?? 1;
    const phrasesLearned = row?.phrases_learned ?? 0;
    return {
      totalCalls,
      phrasesLearned,
      isReturning: totalCalls > 1,
      displayName: row?.display_name ?? null,
      nativeLanguage: row?.native_language ?? null,
      targetLanguage: row?.target_language ?? null,
      learningGoal: row?.learning_goal ?? null,
    };
  } catch (err) {
    logger.error({ err, phoneNumber }, "[Storage] Failed to get/create caller");
    return { totalCalls: 1, phrasesLearned: 0, isReturning: false, displayName: null, nativeLanguage: null, targetLanguage: null, learningGoal: null };
  }
}

/**
 * Update caller profile fields learned during a conversation.
 * Only overwrites fields that are explicitly provided.
 */
export async function updateCallerProfile(
  phoneNumber: string,
  profile: CallerProfile,
): Promise<void> {
  const updates: string[] = [];
  const values: unknown[] = [];
  let idx = 1;

  if (profile.displayName) {
    updates.push(`display_name = $${idx++}`);
    values.push(profile.displayName);
  }
  if (profile.nativeLanguage) {
    updates.push(`native_language = $${idx++}`);
    values.push(profile.nativeLanguage);
  }
  if (profile.targetLanguage) {
    updates.push(`target_language = $${idx++}`);
    values.push(profile.targetLanguage);
  }
  if (profile.learningGoal) {
    updates.push(`learning_goal = $${idx++}`);
    values.push(profile.learningGoal);
  }

  if (updates.length === 0) return;

  values.push(phoneNumber);
  try {
    await query(
      `UPDATE callers SET ${updates.join(", ")} WHERE phone_number = $${idx}`,
      values,
    );
  } catch (err) {
    logger.error({ err, phoneNumber }, "[Storage] Failed to update caller profile");
  }
}

/**
 * After a call ends, update how many phrases the caller has learned.
 * Only moves forward — never reduces their progress.
 */
export async function updateCallerProgress(
  phoneNumber: string,
  phrasesLearned: number,
): Promise<void> {
  try {
    await query(
      `UPDATE callers
       SET phrases_learned = GREATEST(phrases_learned, $1)
       WHERE phone_number = $2`,
      [phrasesLearned, phoneNumber],
    );
  } catch (err) {
    logger.error({ err, phoneNumber }, "[Storage] Failed to update caller progress");
  }
}

/**
 * Insert a new session row when a call starts.
 */
export async function createSession(
  callSid: string,
  callerPhone?: string,
): Promise<void> {
  try {
    await query(
      `INSERT INTO sessions (call_sid, caller_phone)
       VALUES ($1, $2)
       ON CONFLICT (call_sid) DO NOTHING`,
      [callSid, callerPhone ?? null],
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
       SET ended_at          = NOW(),
           duration_seconds  = $1,
           total_turns       = $2,
           final_phase       = $3
       WHERE call_sid = $4`,
      [durationSeconds, totalTurns, finalPhase, callSid],
    );
  } catch (err) {
    logger.error({ err, callSid }, "[Storage] Failed to close session");
  }
}
