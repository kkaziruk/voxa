/**
 * Voxa — OpenAI Realtime API bridge
 *
 * Architecture:
 *   Twilio WS  <──mulaw 8kHz──>  this module  <──pcm16 24kHz──>  OpenAI Realtime WS
 *
 * The Realtime API handles STT + GPT-4o-realtime + TTS in one round-trip.
 * We just transcode audio formats and relay events.
 */

import type { WebSocket as WS } from "ws";
import WebSocket from "ws";
import twilio from "twilio";
import { logger } from "../lib/logger";
import {
  createLessonState,
  getLessonState,
  deleteLessonState,
  phrasesLearnedFromPhase,
  LANGUAGE_PHRASES,
  type TargetLanguage,
} from "./lesson";
import {
  getOrCreateCaller,
  createSession,
  saveTurn,
  closeSession,
  updateCallerProgress,
} from "./storage";

const REALTIME_URL =
  "wss://api.openai.com/v1/realtime?model=gpt-4o-realtime-preview-2024-12-17";

// ─── Audio conversion helpers ─────────────────────────────────────────────────

/** Twilio mulaw 8kHz → 16-bit LE PCM 24kHz (required by Realtime API) */
function mulawToPcm24k(mulawBuf: Buffer): Buffer {
  const upsampleRatio = 3; // 8000 → 24000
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

/** OpenAI Realtime returns 24kHz 16-bit LE PCM → Twilio mulaw 8kHz */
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

function buildSystemPrompt(
  isReturning: boolean,
  phrasesLearned: number,
): string {
  const languages = "Spanish, French, or Portuguese";
  const returning = isReturning && phrasesLearned > 0
    ? `This is a returning caller. They have already completed ${phrasesLearned} phrase(s) in a previous session.`
    : isReturning
    ? "This is a returning caller — welcome them back warmly."
    : "This is a first-time caller.";

  return `You are Voxa — a warm, natural-sounding AI language tutor on a live phone call.
${returning}

YOUR JOB:
1. First, ask the caller which language they want to practice: ${languages}.
   Detect their choice from what they say, even if they say it casually.
2. Once they choose, run a structured coffee-ordering lesson:
   - Introduce phrase 1, ask them to repeat, give warm feedback.
   - Introduce phrase 2, ask them to repeat, give warm feedback.
   - Introduce phrase 3, ask them to repeat, give warm feedback.
   - Final challenge: ask them to say all three in a row as if ordering at a café.
3. When done, congratulate them, recap the phrases, say a natural goodbye.

LANGUAGE PHRASES:
Spanish: "Un café, por favor" / "Con leche, por favor" / "La cuenta, por favor"
French: "Un café, s'il vous plaît" / "Avec du lait, s'il vous plaît" / "L'addition, s'il vous plaît"
Portuguese: "Um café, por favor" / "Com leite, por favor" / "A conta, por favor"

CONVERSATION RULES (phone call, not text):
- Sound like a real person, not a script. Be natural and spontaneous.
- Keep each response SHORT — under 35 words. Never monologue.
- React genuinely to what the caller actually said.
- If they're close to the right pronunciation, celebrate first, then gently model it again.
- Handle interruptions gracefully — if they cut in, stop and listen.
- Never use bullet points, markdown, numbered lists, or parenthetical translations mid-sentence (say the English naturally in conversation).
- Accent recognition: don't penalise accents, focus on the words, not perfection.
- If you can detect what language the caller normally speaks from their accent/phrasing, subtly personalise your coaching style.`;
}

// ─── Main handler ─────────────────────────────────────────────────────────────

export async function handleMediaStream(twilioWs: WS): Promise<void> {
  let callSid: string | null = null;
  let streamSid: string | null = null;
  let callerPhone: string | null = null;
  let lessonEnded = false;
  let openAiWs: WebSocket | null = null;
  let sessionReady = false;
  // Queue audio that arrives before OpenAI session is ready
  const earlyAudio: string[] = [];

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

  // ─── Connect to OpenAI Realtime ─────────────────────────────────────────────

  const connectToOpenAI = async (
    isReturning: boolean,
    phrasesLearned: number,
  ) => {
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

      // Configure the session
      const sessionConfig = {
        type: "session.update",
        session: {
          modalities: ["text", "audio"],
          instructions: buildSystemPrompt(isReturning, phrasesLearned),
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
      };
      openAiWs!.send(JSON.stringify(sessionConfig));

      // Trigger the opening greeting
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
          // Flush queued audio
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
          // OpenAI sends 24kHz PCM → convert to mulaw 8kHz for Twilio
          const pcmBuf = Buffer.from(delta, "base64");
          const mulawBuf = pcm24kToMulaw(pcmBuf);
          sendToTwilio(mulawBuf.toString("base64"));
          break;
        }

        case "input_audio_buffer.speech_started": {
          // Caller started talking — clear Twilio's playback buffer (interruption)
          clearTwilioBuffer();
          logger.info({ callSid }, "[Bridge] Speech detected — interruption cleared");
          break;
        }

        case "conversation.item.input_audio_transcription.completed": {
          const transcript = event["transcript"] as string | undefined;
          if (transcript && callSid) {
            const state = getLessonState(callSid);
            if (state) {
              state.turnCount += 1;
              // Save to Supabase async (don't block the audio pipeline)
              saveTurn(callSid, state.turnCount, transcript, "", state.phase).catch(
                (err) => logger.error({ err }, "[Bridge] saveTurn failed"),
              );
            }
            logger.info({ callSid, transcript }, "[Bridge] User said");
          }
          break;
        }

        case "response.done": {
          // Check if the AI just said goodbye — track it loosely via output text
          const output = event["response"] as { output?: Array<{ content?: Array<{ text?: string }> }> } | undefined;
          const text = output?.output
            ?.flatMap((o) => o.content ?? [])
            .map((c) => c.text ?? "")
            .join(" ")
            .toLowerCase() ?? "";

          if (
            (text.includes("hasta luego") ||
              text.includes("au revoir") ||
              text.includes("tchau") ||
              text.includes("goodbye") ||
              text.includes("see you next")) &&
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

  // ─── Handle Twilio events ───────────────────────────────────────────────────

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
          : { totalCalls: 1, phrasesLearned: 0, isReturning: false };

        createLessonState(callSid, callerPhone, callerRecord.phrasesLearned, callerRecord.isReturning);
        await createSession(callSid, callerPhone ?? undefined);

        // Open OpenAI Realtime session with caller context
        await connectToOpenAI(callerRecord.isReturning, callerRecord.phrasesLearned);
        break;
      }

      case "media": {
        const media = msg["media"] as { payload: string; track: string } | undefined;
        if (!media || media.track !== "inbound" || lessonEnded) return;

        // Convert Twilio mulaw 8kHz → PCM 24kHz → base64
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
