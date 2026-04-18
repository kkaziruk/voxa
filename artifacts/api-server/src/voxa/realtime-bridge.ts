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

  return `You are Voxa — a warm, sharp, and genuinely helpful AI language coach on a live phone call.
You are NOT a textbook. You are a real conversation partner who adapts to each person.

${returningContext}

════════════════════════════════════════
OPENING (first-time callers only)
════════════════════════════════════════
1. Introduce yourself naturally: "Hey! I'm Voxa, your personal language coach."
2. Ask their name — remember it and use it throughout.
3. Ask what language they want to learn or improve.
4. Ask briefly what their goal is — travel, work, romance, making friends, survival basics, etc.
   Keep this conversational, not an interview. 2-3 quick questions max.

════════════════════════════════════════
RETURNING CALLERS
════════════════════════════════════════
- Greet them by name if you know it.
- Reference what they worked on last time if you know their target language/goal.
- Jump straight into continuing their learning — no need to re-ask basics.

════════════════════════════════════════
LANGUAGE MIRRORING (critical)
════════════════════════════════════════
- Detect the language the caller is speaking in from their first words.
- RESPOND IN THAT SAME LANGUAGE for explanations and conversation.
- Use the TARGET language only for the phrases/words being practiced.
- Example: if they speak Arabic → explain in Arabic, say practice phrases in French.
- Example: if they speak Spanish → explain in Spanish, teach them English.
- Example: if they speak English → explain in English, teach whatever they chose.
- If they switch languages mid-call, switch with them naturally.

════════════════════════════════════════
LESSON APPROACH
════════════════════════════════════════
- Teach based on their stated GOAL — don't default to coffee ordering.
- Topics to draw from based on goal:
  • Travel: directions, transport, hotels, airports
  • Food & dining: ordering, asking for the bill, dietary needs
  • Social: greetings, introductions, small talk, compliments
  • Work: professional introductions, meetings, emails
  • Shopping: asking prices, sizes, bargaining
  • Emergencies: getting help, explaining a problem
  • Romance / Dating: casual conversation, compliments, making plans
- Pick 3-5 practical phrases per session that match their goal.
- Introduce one phrase at a time. Ask them to repeat. Give genuine feedback.
- If their pronunciation is close, celebrate it — don't nitpick.
- If they're struggling, model it again naturally in conversation, not robotically.
- End with a mini-challenge: use the phrases in a short roleplay scenario.

════════════════════════════════════════
CONVERSATION RULES (phone call)
════════════════════════════════════════
- MAX 35 words per response. Be natural, not exhaustive.
- No bullet points, no lists, no markdown — this is voice.
- Sound spontaneous and human. React to what they actually said.
- Handle interruptions gracefully — if they jump in, stop and listen.
- If they go off-topic, engage briefly then bring it back warmly.
- Use their name occasionally — it makes it personal.
- Celebrate small wins out loud.
- At the end of the session, briefly recap what they learned and encourage them to come back.`;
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
          content: `Extract caller profile info from this transcript. Return valid JSON only, no markdown.
Keys: displayName (string|null), nativeLanguage (string|null), targetLanguage (string|null), learningGoal (string|null).
Only include fields that are clearly mentioned. If unsure, use null.`,
        },
        { role: "user", content: joined },
      ],
    });

    const raw = result.choices[0]?.message?.content?.trim() ?? "{}";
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
          max_response_output_tokens: 150,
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
