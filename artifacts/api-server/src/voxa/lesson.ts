/**
 * In-memory lesson state per active call (keyed by callSid).
 */

export type TargetLanguage = "spanish" | "french" | "portuguese";

export type LessonPhase =
  | "language_select" // caller has not yet chosen a language
  | "phrase_1"
  | "phrase_2"
  | "phrase_3"
  | "goodbye";

export interface LessonState {
  callSid: string;
  callerPhone: string | null;
  isReturningCaller: boolean;
  phrasesAlreadyLearned: number;
  targetLanguage: TargetLanguage | null;
  phase: LessonPhase;
  turnCount: number;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  startedAt: number;
}

export const LANGUAGE_PHRASES: Record<
  TargetLanguage,
  Array<{ target: string; en: string }>
> = {
  spanish: [
    { target: "Un café, por favor", en: "A coffee, please" },
    { target: "Con leche, por favor", en: "With milk, please" },
    { target: "La cuenta, por favor", en: "The check, please" },
  ],
  french: [
    { target: "Un café, s'il vous plaît", en: "A coffee, please" },
    { target: "Avec du lait, s'il vous plaît", en: "With milk, please" },
    { target: "L'addition, s'il vous plaît", en: "The check, please" },
  ],
  portuguese: [
    { target: "Um café, por favor", en: "A coffee, please" },
    { target: "Com leite, por favor", en: "With milk, please" },
    { target: "A conta, por favor", en: "The check, please" },
  ],
};

const FULL_PHASE_ORDER: LessonPhase[] = [
  "language_select",
  "phrase_1",
  "phrase_2",
  "phrase_3",
  "goodbye",
];

function startingPhaseForProgress(phrasesLearned: number): LessonPhase {
  if (phrasesLearned >= 3) return "goodbye";
  if (phrasesLearned === 2) return "phrase_3";
  if (phrasesLearned === 1) return "phrase_2";
  return "language_select";
}

export function phrasesLearnedFromPhase(phase: LessonPhase): number {
  const counts: Record<LessonPhase, number> = {
    language_select: 0,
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
    targetLanguage: null, // set after language selection
    phase: startingPhaseForProgress(phrasesAlreadyLearned),
    turnCount: 0,
    history: [],
    startedAt: Date.now(),
  };
  sessions.set(callSid, state);
  return state;
}

export function setTargetLanguage(
  callSid: string,
  language: TargetLanguage,
): void {
  const state = sessions.get(callSid);
  if (state) state.targetLanguage = language;
}

export function getLessonState(callSid: string): LessonState | null {
  return sessions.get(callSid) ?? null;
}

export function advancePhase(callSid: string): LessonPhase {
  const state = sessions.get(callSid);
  if (!state) throw new Error(`No state for callSid: ${callSid}`);
  const currentIndex = FULL_PHASE_ORDER.indexOf(state.phase);
  const nextPhase =
    FULL_PHASE_ORDER[Math.min(currentIndex + 1, FULL_PHASE_ORDER.length - 1)]!;
  state.phase = nextPhase;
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
  if (state.history.length > 12) {
    state.history = state.history.slice(-12);
  }
}

export function deleteLessonState(callSid: string): void {
  sessions.delete(callSid);
}

export function isLessonOver(phase: LessonPhase): boolean {
  return phase === "goodbye";
}
