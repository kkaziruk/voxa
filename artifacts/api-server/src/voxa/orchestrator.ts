import OpenAI from "openai";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { logger } from "../lib/logger";
import {
  type LessonState,
  type LessonPhase,
  LESSON_PHRASES,
  appendToHistory,
} from "./lesson";

let _openai: OpenAI | null = null;
function getClient(): OpenAI {
  if (!_openai) {
    _openai = new OpenAI({ apiKey: process.env["OPENAI_API_KEY"] });
  }
  return _openai;
}

const FALLBACK_RESPONSES: Record<LessonPhase, string> = {
  welcome:
    "Hi! Welcome to Voxa. Today we practice ordering coffee in Spanish. Listen: Un café, por favor — A coffee, please. Now you try!",
  phrase_1:
    "Nice try! Now listen: Con leche, por favor — With milk, please. Repeat after me!",
  phrase_2:
    "Great effort! Next phrase: La cuenta, por favor — The bill, please. Give it a go!",
  phrase_3:
    "Almost there! Try putting it together: Un café con leche, por favor.",
  goodbye:
    "Wonderful work today! You learned three key phrases for ordering coffee in Spanish. ¡Hasta luego! — See you next time! Goodbye!",
};

/**
 * Given the user's spoken input and the current lesson state,
 * return the AI tutor's next response.
 */
export async function orchestrate(
  userInput: string,
  state: LessonState,
): Promise<string> {
  const { phase, history } = state;

  appendToHistory(state.callSid, "user", userInput);

  const systemPrompt = buildSystemPrompt(phase, state);

  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: systemPrompt },
    ...history.map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
    })),
  ];

  try {
    const completion = await getClient().chat.completions.create({
      model: "gpt-4o",
      max_tokens: 120,
      temperature: 0.7,
      messages,
    });

    const reply =
      completion.choices[0]?.message?.content?.trim() ??
      FALLBACK_RESPONSES[phase];

    appendToHistory(state.callSid, "assistant", reply);
    return reply;
  } catch (err) {
    logger.error({ err }, "[Orchestrator] GPT request failed");
    return FALLBACK_RESPONSES[phase];
  }
}

/**
 * Generate the first AI message — personalised for returning callers.
 */
export function getWelcomeMessage(state?: LessonState): string {
  if (!state) return FALLBACK_RESPONSES["welcome"];

  if (state.isReturningCaller && state.phrasesAlreadyLearned > 0) {
    const learned = state.phrasesAlreadyLearned;
    const nextPhrase = LESSON_PHRASES[learned];
    if (!nextPhrase) {
      // They've done all 3 — full review
      return "Welcome back! You've already learned all three coffee phrases. Let's do a quick review together. Ready?";
    }
    const known = LESSON_PHRASES.slice(0, learned)
      .map((p) => `"${p.es}"`)
      .join(", ");
    return `Welcome back! You already know ${known}. Today we continue with "${nextPhrase.es}" — ${nextPhrase.en}. Give it a try!`;
  }

  if (state.isReturningCaller) {
    return "Welcome back to Voxa! Great to have you again. Let's pick up your Spanish coffee lesson right where we left off. Ready?";
  }

  return FALLBACK_RESPONSES["welcome"];
}

function buildSystemPrompt(phase: LessonPhase, state: LessonState): string {
  const returning = state.isReturningCaller
    ? `This is a returning caller. They have already learned ${state.phrasesAlreadyLearned} of 3 phrases in previous sessions.`
    : "This is a first-time caller.";

  const base = `You are Voxa — a friendly, encouraging Spanish language tutor on a phone call.
${returning}
CRITICAL rules for phone:
- Keep every response under 40 words. Short and natural.
- Never use bullet points, markdown, or lists.
- Speak in complete, conversational sentences.
- Be warm and encouraging even when correcting.
- Always say the Spanish phrase out loud, then translate it in English in parentheses.`;

  const phaseInstructions: Record<LessonPhase, string> = {
    welcome: `${base}

This is the start of the call. ${state.isReturningCaller && state.phrasesAlreadyLearned > 0
  ? `Welcome them back warmly, remind them of what they already know, then introduce the next new phrase: "${LESSON_PHRASES[state.phrasesAlreadyLearned]?.es}" (${LESSON_PHRASES[state.phrasesAlreadyLearned]?.en}). Ask them to repeat it.`
  : `Welcome them to Voxa. Tell them you'll practice ordering coffee in Spanish. Introduce the first phrase: "${LESSON_PHRASES[0]!.es}" (${LESSON_PHRASES[0]!.en}). Ask them to repeat it.`
}`,

    phrase_1: `${base}

The user just attempted to say: "${LESSON_PHRASES[0]!.es}" (${LESSON_PHRASES[0]!.en}).
Give brief, kind feedback on their attempt.
Then introduce the next phrase: "${LESSON_PHRASES[1]!.es}" (${LESSON_PHRASES[1]!.en}).
Ask them to repeat it.`,

    phrase_2: `${base}

The user just attempted to say: "${LESSON_PHRASES[1]!.es}" (${LESSON_PHRASES[1]!.en}).
Give brief, kind feedback. Introduce the next phrase: "${LESSON_PHRASES[2]!.es}" (${LESSON_PHRASES[2]!.en}).
Ask them to repeat it.`,

    phrase_3: `${base}

The user just attempted to say: "${LESSON_PHRASES[2]!.es}" (${LESSON_PHRASES[2]!.en}).
Give brief, encouraging feedback. Then challenge them to order a full coffee with milk:
"Un café con leche, por favor" (A coffee with milk, please). Ask them to try.`,

    goodbye: `${base}

The lesson is ending. Congratulate the user warmly.
${state.isReturningCaller
  ? "Acknowledge their ongoing progress across multiple sessions."
  : "Briefly recap the 3 phrases they learned today."
}
Say goodbye in Spanish (Hasta luego!) and in English. Keep it warm and brief.`,
  };

  return phaseInstructions[phase];
}
