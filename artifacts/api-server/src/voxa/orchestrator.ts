import OpenAI from "openai";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { logger } from "../lib/logger";
import {
  type LessonState,
  type LessonPhase,
  type TargetLanguage,
  LANGUAGE_PHRASES,
  appendToHistory,
  setTargetLanguage,
} from "./lesson";

let _openai: OpenAI | null = null;
function getClient(): OpenAI {
  if (!_openai) {
    _openai = new OpenAI({ apiKey: process.env["OPENAI_API_KEY"] });
  }
  return _openai;
}

// ─── Language detection ───────────────────────────────────────────────────────

const LANGUAGE_KEYWORDS: Record<string, TargetLanguage> = {
  spanish: "spanish", español: "spanish", espanol: "spanish", spain: "spanish", espanhol: "spanish",
  french: "french", français: "french", francais: "french", france: "french",
  portuguese: "portuguese", português: "portuguese", portugues: "portuguese",
  brasil: "portuguese", brazil: "portuguese", portugal: "portuguese",
};

export function detectLanguageFromText(text: string): TargetLanguage | null {
  const lower = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  for (const [keyword, lang] of Object.entries(LANGUAGE_KEYWORDS)) {
    if (lower.includes(keyword)) return lang;
  }
  return null;
}

// ─── Main orchestrate function ────────────────────────────────────────────────

export async function orchestrate(
  userInput: string,
  state: LessonState,
): Promise<string> {
  const { phase, history } = state;

  appendToHistory(state.callSid, "user", userInput);

  // During language_select, detect language first before calling GPT
  if (phase === "language_select") {
    const detected = detectLanguageFromText(userInput);
    if (detected) {
      setTargetLanguage(state.callSid, detected);
    }
  }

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
      temperature: 0.75,
      messages,
    });

    const reply =
      completion.choices[0]?.message?.content?.trim() ??
      getFallback(phase, state);

    appendToHistory(state.callSid, "assistant", reply);
    return reply;
  } catch (err) {
    logger.error({ err }, "[Orchestrator] GPT request failed");
    return getFallback(phase, state);
  }
}

// ─── Opening greeting (played before user says anything) ─────────────────────

export function getWelcomeMessage(state: LessonState): string {
  if (state.isReturningCaller && state.phrasesAlreadyLearned > 0) {
    return `Welcome back! Good to hear from you again. Which language would you like to practice today — Spanish, French, or Portuguese?`;
  }
  if (state.isReturningCaller) {
    return `Hey, welcome back to Voxa! Which language are you practicing today — Spanish, French, or Portuguese?`;
  }
  return `Hi there! Welcome to Voxa, your AI language tutor. Which language would you like to practice today? Say Spanish, French, or Portuguese.`;
}

// ─── System prompt builder ────────────────────────────────────────────────────

function buildSystemPrompt(phase: LessonPhase, state: LessonState): string {
  const lang = state.targetLanguage;
  const phrases = lang ? LANGUAGE_PHRASES[lang] : null;
  const langName = lang ? lang.charAt(0).toUpperCase() + lang.slice(1) : "the target language";

  const base = `You are Voxa — a warm, natural-sounding AI language tutor on a live phone call.
You speak with the energy of a real person, not a textbook.
STRICT rules (phone call context):
- Maximum 35 words per response. Be concise.
- No bullet points, lists, or markdown.
- Use natural spoken English with occasional ${langName} phrases.
- Always say the ${langName} phrase first, then its English meaning in parentheses right after.
- Be encouraging and react genuinely to what the user actually said.
- If they got it right, say so warmly and move on. If close, celebrate the effort first then gently correct.
- Never robotically repeat your own previous sentences.`;

  switch (phase) {
    case "language_select":
      return `${base}

The user just told you which language they want to practice.
${lang
  ? `They want to practice ${langName}. Confirm enthusiastically and introduce the first phrase: "${phrases![0]!.target}" (${phrases![0]!.en}). Ask them to repeat it naturally.`
  : `You couldn't tell which language they chose. Ask them again simply: "Spanish, French, or Portuguese?"`
}`;

    case "phrase_1":
      if (!phrases) return base;
      return `${base}

The user just attempted phrase 1: "${phrases[0]!.target}" (${phrases[0]!.en}).
React naturally to their actual attempt (good energy, brief). Then smoothly introduce phrase 2: "${phrases[1]!.target}" (${phrases[1]!.en}). Ask them to give it a try.`;

    case "phrase_2":
      if (!phrases) return base;
      return `${base}

The user just attempted phrase 2: "${phrases[1]!.target}" (${phrases[1]!.en}).
React naturally. Then introduce phrase 3: "${phrases[2]!.target}" (${phrases[2]!.en}). Encourage them to try it.`;

    case "phrase_3":
      if (!phrases) return base;
      return `${base}

The user just attempted phrase 3: "${phrases[2]!.target}" (${phrases[2]!.en}).
React naturally. Now challenge them to combine all three phrases in a row as if they're at a café ordering. Make it fun and conversational.`;

    case "goodbye":
      return `${base}

Wrap up the lesson warmly. Congratulate them genuinely. Briefly remind them of the 3 ${langName} phrases they just practiced. Say goodbye naturally in both ${langName} and English. Keep it under 30 words — feel like a real sign-off, not a summary.`;

    default:
      return base;
  }
}

// ─── Fallback responses (if GPT fails) ───────────────────────────────────────

function getFallback(phase: LessonPhase, state: LessonState): string {
  const lang = state.targetLanguage ?? "spanish";
  const phrases = LANGUAGE_PHRASES[lang];
  const fallbacks: Record<LessonPhase, string> = {
    language_select: "Which language would you like to practice? Spanish, French, or Portuguese?",
    phrase_1: `Nice! Now try: "${phrases[1]!.target}" — ${phrases[1]!.en}. Go ahead!`,
    phrase_2: `Great effort! Next: "${phrases[2]!.target}" — ${phrases[2]!.en}. Your turn!`,
    phrase_3: `Almost there! Now try putting all three together like you're at a café!`,
    goodbye: `Great work today! You've got the basics down. ¡Hasta luego! See you next time!`,
  };
  return fallbacks[phase];
}
