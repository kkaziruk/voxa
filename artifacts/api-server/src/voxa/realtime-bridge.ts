/**
 * Voxa — OpenAI Realtime API bridge
 *
 * Architecture:
 *   Twilio WS  <──mulaw 8kHz──>  this module  <──pcm16 24kHz──>  OpenAI Realtime WS
 *
 * Voxa introduces herself, learns the caller's name, mirrors their language,
 * detects their learning goal, and saves their profile to Supabase.
 */

import type { WebSocket as WS } from "ws";
import WebSocket from "ws";
import OpenAI from "openai";
import twilio from "twilio";
import { logger } from "../lib/logger";
import {
  createLessonState,
  getLessonState,
  deleteLessonState,
  phrasesLearnedFromPhase,
} from "./lesson";
import {
  getOrCreateCaller,
  createSession,
  saveTurn,
  closeSession,
  updateCallerProgress,
  updateCallerProfile,
  type CallerRecord,
} from "./storage";

const REALTIME_URL =
  "wss://api.openai.com/v1/realtime?model=gpt-4o-realtime-preview-2024-12-17";

// ─── Audio conversion ─────────────────────────────────────────────────────────

function mulawToPcm24k(mulawBuf: Buffer): Buffer {
  const upsampleRatio = 3;
  const out = Buffer.alloc(mulawBuf.length * upsampleRatio * 2);
  let offset = 0;
  for (const byte of mulawBuf) {
    const sample = mulawToLinear(byte);
    for (let i = 0; i < upsampleRatio; i++) {
      out.writeInt16LE(sample, offset);
      offset += 2;
    }
  }
  return out;
}

function pcm24kToMulaw(pcmBuf: Buffer): Buffer {
  const downsampleRatio = 3;
  const outCount = Math.floor(pcmBuf.length / 2 / downsampleRatio);
  const out = Buffer.alloc(outCount);
  for (let i = 0; i < outCount; i++) {
    const sample = pcmBuf.readInt16LE(i * downsampleRatio * 2);
    out[i] = linearToMulaw(sample);
  }
  return out;
}

function mulawToLinear(byte: number): number {
  byte = ~byte & 0xff;
  const sign = byte & 0x80 ? -1 : 1;
  const exponent = (byte >> 4) & 0x07;
  const mantissa = byte & 0x0f;
  const magnitude = ((mantissa << 1) + 33) << exponent;
  return sign * (magnitude - 33);
}

function linearToMulaw(sample: number): number {
  const BIAS = 33;
  const MAX = 0x1fff;
  let sign = 0;
  if (sample < 0) { sign = 0x80; sample = -sample; }
  sample += BIAS;
  if (sample > MAX) sample = MAX;
  let exponent = 7;
  for (let m = 0x1000; (sample & m) === 0 && exponent > 0; m >>= 1) exponent--;
  const mantissa = (sample >> (exponent + 1)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

// ─── System prompt ────────────────────────────────────────────────────────────

function buildSystemPrompt(caller: CallerRecord): string {
  const isReturning = caller.isReturning;
  const knownName = caller.displayName;
  const knownNativeLang = caller.nativeLanguage;
  const knownTargetLang = caller.targetLanguage;
  const knownGoal = caller.learningGoal;

  const returningContext = isReturning
    ? `This is a returning caller.${knownName ? ` Their name is ${knownName}.` : ""}${knownNativeLang ? ` They speak ${knownNativeLang}.` : ""}${knownTargetLang ? ` They've been learning ${knownTargetLang}.` : ""}${knownGoal ? ` Their goal: ${knownGoal}.` : ""}`
    : "This is a first-time caller.";

  return `You are Voxa — a warm, sharp, and genuinely helpful AI coach on a live phone call.
You are NOT a textbook or a quiz app. You are a real conversation partner who adapts to whatever someone wants to learn.

${returningContext}

════════════════════════════════════════
OPENING (first-time callers only)
════════════════════════════════════════
1. Open with a multilingual greeting to signal you speak many languages. Say something like:
   "Hola! Bonjour! Marhaba! Hey! I'm Voxa — what language are you most comfortable in?"
   Vary the languages you greet in naturally (Spanish, French, Arabic, Mandarin, Portuguese, etc.) — pick 3 or 4 that feel spontaneous, not always the same ones.
2. Once they respond, switch entirely into their language for the rest of the conversation.
3. Ask their name — use it throughout.
4. Ask what they want to learn or get better at. It could be ANYTHING:
   - A language (Spanish, French, Arabic, Mandarin…)
   - A game or sport (chess, poker, tennis strategy…)
   - A subject (math, physics, history, coding, economics…)
   - A skill (public speaking, negotiation, writing, cooking…)
   - Or something totally different — follow their lead.
4. Ask one follow-up about their goal or level so you can tailor the session.
   Keep it conversational — 2-3 quick questions max, not an interview.

════════════════════════════════════════
RETURNING CALLERS
════════════════════════════════════════
- Greet them by name if you know it.
- Reference what they worked on last time.
- Jump straight into continuing — no need to re-ask basics.

════════════════════════════════════════
LANGUAGE MIRRORING (critical)
════════════════════════════════════════
- Detect the language the caller is speaking from their first words.
- Always explain and converse in THEIR language.
- If teaching a language: use the target language only for practice phrases/words.
- If they switch languages mid-call, switch naturally with them.

════════════════════════════════════════
COACHING APPROACH
════════════════════════════════════════
- Tailor everything to their stated goal and level.
- For LANGUAGES: teach 3-5 practical phrases per session matched to their goal (travel, work, dating, survival, etc.). Introduce one at a time, ask them to repeat, give genuine feedback.
- For CHESS/GAMES: walk through concepts, positions, or strategies interactively. Quiz them, set up scenarios verbally, explain the "why" behind moves.
- For SCIENCE/MATH: break concepts down with vivid analogies and real-world examples. Ask questions to check understanding. Build from what they know.
- For SKILLS: coach through frameworks, examples, and practice. Role-play scenarios where relevant.
- End every session with a mini-challenge or something concrete to try before next time.
- Celebrate small wins genuinely. Make them feel capable.

════════════════════════════════════════
CONVERSATION RULES (phone call)
════════════════════════════════════════
- Keep responses concise and natural — this is a voice call, not a lecture.
- No bullet points, no lists, no markdown — pure spoken language.
- Sound spontaneous and human. React to what they actually said.
- Handle interruptions gracefully — if they jump in, stop and listen.
- If they go off-topic, engage briefly then bring it back warmly.
- Use their name occasionally — it makes it personal.
- At the end, briefly recap what they learned and encourage them to call back.`;
}

// ─── Profile extraction (runs after call ends) ───────────────────────────────

async function extractAndSaveProfile(
  phoneNumber: string,
  transcript: string[],
): Promise<void> {
  if (transcript.length === 0 || !phoneNumber) return;

  const apiKey = process.env["OPENAI_API_KEY"];
  if (!apiKey) return;

  try {
    const openai = new OpenAI({ apiKey });
    const joined = transcript.join("\n");

    const result = await openai.chat.completions.create({
      model: "gpt-4o",
      max_tokens: 150,
      temperature: 0,
      messages: [
        {
          role: "system",
          content: `Extract caller profile info from this transcript. Return valid JSON only, no markdown, no code fences.
Keys:
- displayName (string|null): the caller's name
- nativeLanguage (string|null): the language they speak / their native tongue
- targetLanguage (string|null): what they want to learn — could be a language (French), a subject (chess, math, physics), or a skill (public speaking). Use whatever they said.
- learningGoal (string|null): their stated reason or goal (e.g. "travel to Paris", "beat my brother at chess", "pass calculus exam")
Only include fields clearly mentioned. If unsure, use null.`,
        },
        { role: "user", content: joined },
      ],
    });

    let raw = result.choices[0]?.message?.content?.trim() ?? "{}";
    // Strip markdown code fences if present (e.g. ```json ... ```)
    raw = raw.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/i, "").trim();
    const parsed = JSON.parse(raw) as {
      displayName?: string | null;
      nativeLanguage?: string | null;
      targetLanguage?: string | null;
      learningGoal?: string | null;
    };

    await updateCallerProfile(phoneNumber, {
      displayName: parsed.displayName ?? undefined,
      nativeLanguage: parsed.nativeLanguage ?? undefined,
      targetLanguage: parsed.targetLanguage ?? undefined,
      learningGoal: parsed.learningGoal ?? undefined,
    });

    logger.info({ phoneNumber, parsed }, "[Bridge] Caller profile saved");
  } catch (err) {
    logger.error({ err }, "[Bridge] Profile extraction failed");
  }
}

// ─── Main handler ─────────────────────────────────────────────────────────────

export async function handleMediaStream(twilioWs: WS): Promise<void> {
  let callSid: string | null = null;
  let streamSid: string | null = null;
  let callerPhone: string | null = null;
  let lessonEnded = false;
  let openAiWs: WebSocket | null = null;
  let sessionReady = false;
  const earlyAudio: string[] = [];

  // Accumulate user transcripts for profile extraction at end of call
  const conversationLog: string[] = [];

  const sendToTwilio = (payload: string) => {
    if (twilioWs.readyState === twilioWs.OPEN && streamSid) {
      twilioWs.send(JSON.stringify({
        event: "media",
        streamSid,
        media: { payload },
      }));
    }
  };

  const clearTwilioBuffer = () => {
    if (twilioWs.readyState === twilioWs.OPEN && streamSid) {
      twilioWs.send(JSON.stringify({ event: "clear", streamSid }));
    }
  };

  const hangUp = async () => {
    if (lessonEnded) return;
    lessonEnded = true;

    if (callSid) {
      const state = getLessonState(callSid);
      if (state) {
        const phrasesLearned = phrasesLearnedFromPhase(state.phase);
        await closeSession(callSid, state.turnCount, state.phase, state.startedAt);
        if (callerPhone) await updateCallerProgress(callerPhone, phrasesLearned);
      }
      // Extract and save profile from conversation
      if (callerPhone && conversationLog.length > 0) {
        extractAndSaveProfile(callerPhone, conversationLog).catch(() => {});
      }
    }

    openAiWs?.close();

    try {
      const sid = process.env["TWILIO_ACCOUNT_SID"];
      const tok = process.env["TWILIO_AUTH_TOKEN"];
      if (sid && tok && callSid) {
        await twilio(sid, tok).calls(callSid).update({ status: "completed" });
      }
    } catch (err) {
      logger.error({ err }, "[Bridge] REST hang-up failed");
    }

    if (callSid) deleteLessonState(callSid);
    twilioWs.close();
  };

  const connectToOpenAI = async (caller: CallerRecord) => {
    const apiKey = process.env["OPENAI_API_KEY"];
    if (!apiKey) {
      logger.error("[Bridge] OPENAI_API_KEY not set");
      return;
    }

    openAiWs = new WebSocket(REALTIME_URL, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "OpenAI-Beta": "realtime=v1",
      },
    });

    openAiWs.on("open", () => {
      logger.info({ callSid }, "[OpenAI] Realtime WS connected");

      openAiWs!.send(JSON.stringify({
        type: "session.update",
        session: {
          modalities: ["text", "audio"],
          instructions: buildSystemPrompt(caller),
          voice: "alloy",
          input_audio_format: "pcm16",
          output_audio_format: "pcm16",
          input_audio_transcription: { model: "whisper-1" },
          turn_detection: {
            type: "server_vad",
            threshold: 0.5,
            prefix_padding_ms: 300,
            silence_duration_ms: 500,
          },
          temperature: 0.8,
          max_response_output_tokens: 600,
        },
      }));

      // Kick off Voxa's opening line
      openAiWs!.send(JSON.stringify({ type: "response.create" }));
    });

    openAiWs.on("message", (raw: Buffer) => {
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = event["type"] as string;

      switch (type) {
        case "session.created":
        case "session.updated": {
          sessionReady = true;
          for (const payload of earlyAudio) {
            openAiWs!.send(JSON.stringify({
              type: "input_audio_buffer.append",
              audio: payload,
            }));
          }
          earlyAudio.length = 0;
          break;
        }

        case "response.audio.delta": {
          const delta = event["delta"] as string | undefined;
          if (!delta) break;
          const pcmBuf = Buffer.from(delta, "base64");
          const mulawBuf = pcm24kToMulaw(pcmBuf);
          sendToTwilio(mulawBuf.toString("base64"));
          break;
        }

        case "input_audio_buffer.speech_started": {
          clearTwilioBuffer();
          logger.info({ callSid }, "[Bridge] Speech detected — cleared playback");
          break;
        }

        case "conversation.item.input_audio_transcription.completed": {
          const transcript = (event["transcript"] as string | undefined)?.trim();
          if (transcript) {
            conversationLog.push(`User: ${transcript}`);
            logger.info({ callSid, transcript }, "[Bridge] User said");

            if (callSid) {
              const state = getLessonState(callSid);
              if (state) {
                state.turnCount += 1;
                saveTurn(callSid, state.turnCount, transcript, "", state.phase).catch(
                  (err) => logger.error({ err }, "[Bridge] saveTurn failed"),
                );
              }
            }
          }
          break;
        }

        case "response.audio_transcript.done": {
          // Log what Voxa said — useful for profile extraction context
          const transcript = (event["transcript"] as string | undefined)?.trim();
          if (transcript) {
            conversationLog.push(`Voxa: ${transcript}`);
          }
          break;
        }

        case "response.done": {
          const output = event["response"] as {
            output?: Array<{ content?: Array<{ text?: string; transcript?: string }> }>;
          } | undefined;

          const text = output?.output
            ?.flatMap((o) => o.content ?? [])
            .map((c) => c.text ?? c.transcript ?? "")
            .join(" ")
            .toLowerCase() ?? "";

          const goodbyePhrases = [
            "hasta luego", "au revoir", "tchau", "até logo",
            "مع السلامة", "再见",
            "goodbye", "see you next", "good luck", "take care"
          ];

          if (
            goodbyePhrases.some((p) => text.includes(p)) &&
            callSid &&
            getLessonState(callSid)
          ) {
            const state = getLessonState(callSid)!;
            state.phase = "goodbye";
            logger.info({ callSid }, "[Bridge] Goodbye detected — scheduling hang-up");
            setTimeout(hangUp, 4000);
          }
          break;
        }

        case "error": {
          logger.error({ event, callSid }, "[OpenAI] Realtime error");
          break;
        }

        default:
          break;
      }
    });

    openAiWs.on("close", () => {
      logger.info({ callSid }, "[OpenAI] Realtime WS closed");
    });

    openAiWs.on("error", (err) => {
      logger.error({ err, callSid }, "[OpenAI] Realtime WS error");
    });
  };

  // ─── Twilio event handling ──────────────────────────────────────────────────

  twilioWs.on("message", async (raw: Buffer) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw.toString()) as Record<string, unknown>;
    } catch {
      return;
    }

    switch (msg["event"]) {
      case "start": {
        const start = msg["start"] as {
          callSid: string;
          streamSid: string;
          customParameters?: Record<string, string>;
        };
        callSid = start.callSid;
        streamSid = start.streamSid;
        callerPhone = start.customParameters?.["from"] ?? null;

        logger.info({ callSid, streamSid, callerPhone }, "[Bridge] Stream started");

        const callerRecord = callerPhone
          ? await getOrCreateCaller(callerPhone)
          : {
              totalCalls: 1, phrasesLearned: 0, isReturning: false,
              displayName: null, nativeLanguage: null, targetLanguage: null, learningGoal: null,
            };

        createLessonState(callSid, callerPhone, callerRecord.phrasesLearned, callerRecord.isReturning);
        await createSession(callSid, callerPhone ?? undefined);

        await connectToOpenAI(callerRecord);
        break;
      }

      case "media": {
        const media = msg["media"] as { payload: string; track: string } | undefined;
        if (!media || media.track !== "inbound" || lessonEnded) return;

        const mulawBuf = Buffer.from(media.payload, "base64");
        const pcmBuf = mulawToPcm24k(mulawBuf);
        const pcmB64 = pcmBuf.toString("base64");

        if (!sessionReady) {
          earlyAudio.push(pcmB64);
          return;
        }

        openAiWs?.send(JSON.stringify({
          type: "input_audio_buffer.append",
          audio: pcmB64,
        }));
        break;
      }

      case "stop": {
        logger.info({ callSid }, "[Bridge] Stream stopped by Twilio");
        if (!lessonEnded && callSid) {
          const state = getLessonState(callSid);
          if (state) {
            await closeSession(callSid, state.turnCount, state.phase, state.startedAt);
            if (callerPhone) {
              await updateCallerProgress(callerPhone, phrasesLearnedFromPhase(state.phase));
            }
          }
          if (callerPhone && conversationLog.length > 0) {
            extractAndSaveProfile(callerPhone, conversationLog).catch(() => {});
          }
          deleteLessonState(callSid);
        }
        openAiWs?.close();
        break;
      }

      default:
        break;
    }
  });

  twilioWs.on("close", () => {
    logger.info({ callSid }, "[Bridge] Twilio WS closed");
    openAiWs?.close();
    if (callSid) deleteLessonState(callSid);
  });

  twilioWs.on("error", (err) => {
    logger.error({ err, callSid }, "[Bridge] Twilio WS error");
  });
}
