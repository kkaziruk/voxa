/**
 * In-memory lesson state. No database, no Redis.
 * One LessonState per active call, keyed by callSid.
 */

export type LessonPhase =
  | "welcome"
  | "phrase_1"
  | "phrase_2"
  | "phrase_3"
  | "goodbye";

export interface LessonState {
  callSid: string;
  phase: LessonPhase;
  turnCount: number;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  startedAt: number;
}

const PHASE_ORDER: LessonPhase[] = [
  "welcome",
  "phrase_1",
  "phrase_2",
  "phrase_3",
  "goodbye",
];

/** Phrases taught during the lesson, in order. */
export const LESSON_PHRASES = [
  { es: "Un café, por favor", en: "A coffee, please" },
  { es: "Con leche, por favor", en: "With milk, please" },
  { es: "La cuenta, por favor", en: "The bill, please" },
];

const sessions = new Map<string, LessonState>();

export function createLessonState(callSid: string): LessonState {
  const state: LessonState = {
    callSid,
    phase: "welcome",
    turnCount: 0,
    history: [],
    startedAt: Date.now(),
  };
  sessions.set(callSid, state);
  return state;
}

export function getLessonState(callSid: string): LessonState | null {
  return sessions.get(callSid) ?? null;
}

export function advancePhase(callSid: string): LessonPhase {
  const state = sessions.get(callSid);
  if (!state) throw new Error(`No state for callSid: ${callSid}`);

  const currentIndex = PHASE_ORDER.indexOf(state.phase);
  const nextPhase =
    PHASE_ORDER[Math.min(currentIndex + 1, PHASE_ORDER.length - 1)];
  state.phase = nextPhase;
  state.turnCount += 1;
  return nextPhase;
}

export function appendToHistory(
  callSid: string,
  role: "user" | "assistant",
  content: string,
): void {
  const state = sessions.get(callSid);
  if (!state) return;
  state.history.push({ role, content });
  // Keep last 10 messages to avoid blowing up token counts
  if (state.history.length > 10) {
    state.history = state.history.slice(-10);
  }
}

export function deleteLessonState(callSid: string): void {
  sessions.delete(callSid);
}

export function isLessonOver(phase: LessonPhase): boolean {
  return phase === "goodbye";
}
