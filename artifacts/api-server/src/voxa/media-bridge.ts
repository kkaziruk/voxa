import type { WebSocket } from "ws";
import twilio from "twilio";
import { transcribeAudio } from "./stt";
import { streamSpeech, synthesizeSpeech } from "./tts";
import { orchestrate, getWelcomeMessage } from "./orchestrator";
import {
  createLessonState,
  getLessonState,
  advancePhase,
  deleteLessonState,
  isLessonOver,
  phrasesLearnedFromPhase,
} from "./lesson";
import {
  getOrCreateCaller,
  createSession,
  saveTurn,
  closeSession,
  updateCallerProgress,
} from "./storage";
import { logger } from "../lib/logger";

const MIN_CHUNKS = 10;       // ~200ms minimum audio before processing
const MAX_CHUNKS = 250;      // hard cap
const SILENCE_MS = 400;      // faster response than before
const INTERRUPT_CHUNKS = 8;  // chunks of inbound audio needed to count as interruption

/**
 * Mulaw 0xFF = silence. If most bytes are 0xFF the audio is silence.
 * Returns true if there's meaningful voice energy.
 */
function hasVoiceEnergy(chunks: Buffer[]): boolean {
  let nonSilent = 0;
  let total = 0;
  for (const chunk of chunks) {
    for (const byte of chunk) {
      if (byte !== 0xff && byte !== 0x7f) nonSilent++;
      total++;
    }
  }
  return total > 0 && nonSilent / total > 0.15;
}

export async function handleMediaStream(ws: WebSocket): Promise<void> {
  let callSid: string | null = null;
  let streamSid: string | null = null;
  let audioChunks: Buffer[] = [];
  let silenceTimer: NodeJS.Timeout | null = null;
  let isProcessing = false;
  let lessonEnded = false;

  // AbortController for the current TTS stream — allows interruption
  let ttsController: AbortController | null = null;
  let isSpeaking = false;

  // Chunks received while AI was speaking (for interruption)
  let interruptBuffer: Buffer[] = [];

  const clearSilenceTimer = () => {
    if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
  };

  const sendAudio = (chunk: Buffer) => {
    if (ws.readyState !== ws.OPEN || !streamSid) return;
    ws.send(JSON.stringify({
      event: "media",
      streamSid,
      media: { payload: chunk.toString("base64") },
    }));
  };

  const sendClear = () => {
    if (ws.readyState !== ws.OPEN || !streamSid) return;
    ws.send(JSON.stringify({ event: "clear", streamSid }));
  };

  /**
   * Stream TTS response back to Twilio in real-time.
   * First chunk plays in ~300ms. Abortable mid-stream.
   */
  const streamReply = async (text: string): Promise<void> => {
    if (!text) return;
    ttsController = new AbortController();
    isSpeaking = true;
    try {
      for await (const chunk of streamSpeech(text, ttsController.signal)) {
        if (ttsController.signal.aborted) break;
        sendAudio(chunk);
      }
    } finally {
      isSpeaking = false;
      ttsController = null;
    }
  };

  /**
   * Interrupt ongoing TTS if the caller starts speaking.
   */
  const interruptIfSpeaking = (): boolean => {
    if (!isSpeaking) return false;
    if (ttsController) {
      ttsController.abort();
      ttsController = null;
    }
    sendClear();
    isSpeaking = false;
    logger.info({ callSid }, "[Bridge] Interrupted by caller");
    return true;
  };

  const hangUp = async () => {
    if (!callSid) return;
    const state = getLessonState(callSid);
    if (state) {
      const phrasesLearned = phrasesLearnedFromPhase(state.phase);
      await closeSession(callSid, state.turnCount, state.phase, state.startedAt);
      if (state.callerPhone) {
        await updateCallerProgress(state.callerPhone, phrasesLearned);
      }
    }
    try {
      const accountSid = process.env["TWILIO_ACCOUNT_SID"];
      const authToken = process.env["TWILIO_AUTH_TOKEN"];
      if (accountSid && authToken) {
        await twilio(accountSid, authToken).calls(callSid).update({ status: "completed" });
      }
    } catch (err) {
      logger.error({ err }, "[Bridge] Failed to hang up via REST");
    }
    deleteLessonState(callSid);
    ws.close();
  };

  const processTurn = async (chunks: Buffer[]) => {
    if (!callSid || isProcessing || lessonEnded || chunks.length === 0) return;
    if (!hasVoiceEnergy(chunks)) return;

    isProcessing = true;
    clearSilenceTimer();

    try {
      const audioBuffer = Buffer.concat(chunks);
      const { text, detectedLanguage } = await transcribeAudio(audioBuffer);

      if (!text) {
        logger.info({ callSid }, "[Bridge] Empty transcription, skipping");
        return;
      }

      logger.info({ callSid, text, detectedLanguage }, "[Bridge] Transcription");

      const state = getLessonState(callSid);
      if (!state) return;

      const nextPhase = advancePhase(callSid);
      const updatedState = getLessonState(callSid)!;

      const reply = await orchestrate(text, updatedState);
      logger.info({ callSid, reply, phase: nextPhase }, "[Bridge] AI reply");

      await saveTurn(callSid, updatedState.turnCount, text, reply, nextPhase);

      // Stream TTS back in real-time
      await streamReply(reply);

      if (isLessonOver(nextPhase)) {
        lessonEnded = true;
        setTimeout(hangUp, 5000);
      }
    } catch (err) {
      logger.error({ err }, "[Bridge] Turn processing error");
    } finally {
      isProcessing = false;

      // If caller spoke while we were thinking/responding, process it now
      if (interruptBuffer.length >= MIN_CHUNKS && !lessonEnded) {
        const buffered = interruptBuffer.splice(0);
        await processTurn(buffered);
      }
    }
  };

  ws.on("message", async (raw: Buffer) => {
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
        const callerPhone = start.customParameters?.["from"] ?? null;

        logger.info({ callSid, streamSid, callerPhone }, "[Bridge] Stream started");

        const callerRecord = callerPhone
          ? await getOrCreateCaller(callerPhone)
          : { totalCalls: 1, phrasesLearned: 0, isReturning: false };

        const state = createLessonState(
          callSid,
          callerPhone,
          callerRecord.phrasesLearned,
          callerRecord.isReturning,
        );

        await createSession(callSid, callerPhone ?? undefined);

        // Use non-streaming for the welcome (no user turn yet)
        const welcome = getWelcomeMessage(state);
        const welcomeAudio = await synthesizeSpeech(welcome);
        if (welcomeAudio.length > 0) sendAudio(welcomeAudio);
        break;
      }

      case "media": {
        const media = msg["media"] as {
          payload: string;
          track: string;
        } | undefined;

        if (!callSid || lessonEnded) return;
        if (media?.track !== "inbound") return;

        const chunk = Buffer.from(media.payload, "base64");

        // If AI is currently speaking, accumulate for potential interruption
        if (isSpeaking) {
          interruptBuffer.push(chunk);
          if (
            interruptBuffer.length >= INTERRUPT_CHUNKS &&
            hasVoiceEnergy(interruptBuffer)
          ) {
            interruptIfSpeaking();
            // Move interrupt buffer to main audio for processing
            audioChunks.push(...interruptBuffer.splice(0));
          }
          return;
        }

        // Normal accumulation
        if (isProcessing) {
          interruptBuffer.push(chunk);
          return;
        }

        audioChunks.push(chunk);

        if (audioChunks.length >= MAX_CHUNKS) {
          clearSilenceTimer();
          const chunks = audioChunks.splice(0);
          await processTurn(chunks);
          return;
        }

        if (audioChunks.length >= MIN_CHUNKS) {
          clearSilenceTimer();
          silenceTimer = setTimeout(async () => {
            const chunks = audioChunks.splice(0);
            await processTurn(chunks);
          }, SILENCE_MS);
        }
        break;
      }

      case "stop": {
        logger.info({ callSid }, "[Bridge] Stream stopped");
        clearSilenceTimer();
        if (ttsController) ttsController.abort();
        if (callSid) {
          const state = getLessonState(callSid);
          if (state) {
            const phrasesLearned = phrasesLearnedFromPhase(state.phase);
            await closeSession(callSid, state.turnCount, state.phase, state.startedAt);
            if (state.callerPhone) {
              await updateCallerProgress(state.callerPhone, phrasesLearned);
            }
          }
          deleteLessonState(callSid);
        }
        break;
      }

      default:
        break;
    }
  });

  ws.on("close", () => {
    logger.info({ callSid }, "[Bridge] WebSocket closed");
    clearSilenceTimer();
    if (ttsController) ttsController.abort();
    if (callSid) deleteLessonState(callSid);
  });

  ws.on("error", (err) => {
    logger.error({ err, callSid }, "[Bridge] WebSocket error");
  });
}
