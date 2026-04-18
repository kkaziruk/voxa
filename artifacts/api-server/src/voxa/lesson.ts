/**
 * In-memory lesson state. Keyed by callSid.
 * Caller progress (across calls) lives in Supabase — this is per-call runtime state.
 */

export type LessonPhase =
  | "welcome"
  | "phrase_1"
  | "phrase_2"
  | "phrase_3"
  | "goodbye";

export interface LessonState {
  callSid: string;
  callerPhone: string | null;
  isReturningCaller: boolean;
  phrasesAlreadyLearned: number; // 0-3: how many phrases this caller knew before this call
  phase: LessonPhase;
  turnCount: number;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  startedAt: number;
}

/** Full ordered phase list. */
const FULL_PHASE_ORDER: LessonPhase[] = [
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

/**
 * Map phrases already learned to the first "new" phase.
 * e.g. if they've learned 1 phrase already, they skip phrase_1 and start at phrase_2.
 */
function startingPhaseForProgress(phrasesLearned: number): LessonPhase {
  if (phrasesLearned >= 3) return "goodbye"; // full review — all done
  if (phrasesLearned === 2) return "phrase_3";
  if (phrasesLearned === 1) return "phrase_2";
  return "welcome";
}

/**
 * Map a final phase to how many phrases the caller completed this call.
 */
export function phrasesLearnedFromPhase(phase: LessonPhase): number {
  const counts: Record<LessonPhase, number> = {
    welcome: 0,
    phrase_1: 1,
    phrase_2: 2,
    phrase_3: 3,
    goodbye: 3,
  };
  return counts[phase];
}

const sessions = new Map<string, LessonState>();

export function createLessonState(
  callSid: string,
  callerPhone: string | null,
  phrasesAlreadyLearned: number,
  isReturningCaller: boolean,
): LessonState {
  const state: LessonState = {
    callSid,
    callerPhone,
    isReturningCaller,
    phrasesAlreadyLearned,
    phase: startingPhaseForProgress(phrasesAlreadyLearned),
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

  const currentIndex = FULL_PHASE_ORDER.indexOf(state.phase);
  const nextPhase =
    FULL_PHASE_ORDER[Math.min(currentIndex + 1, FULL_PHASE_ORDER.length - 1)];
  state.phase = nextPhase!;
  state.turnCount += 1;
  return state.phase;
}

export function appendToHistory(
  callSid: string,
  role: "user" | "assistant",
  content: string,
): void {
  const state = sessions.get(callSid);
  if (!state) return;
  state.history.push({ role, content });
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
