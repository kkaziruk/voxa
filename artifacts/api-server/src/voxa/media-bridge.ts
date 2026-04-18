import type { WebSocket } from "ws";
import twilio from "twilio";
import { transcribeAudio } from "./stt";
import { synthesizeSpeech } from "./tts";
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

const MIN_CHUNKS = 15;
const MAX_CHUNKS = 200;
const SILENCE_TIMEOUT_MS = 700;

interface TwilioMessage {
  event: string;
  media?: {
    payload: string;
    track: string;
    timestamp: string;
    chunk: string;
  };
  start?: {
    callSid: string;
    streamSid: string;
    accountSid: string;
    customParameters?: Record<string, string>;
  };
  stop?: { callSid: string };
}

export async function handleMediaStream(ws: WebSocket): Promise<void> {
  let callSid: string | null = null;
  let streamSid: string | null = null;
  let audioChunks: Buffer[] = [];
  let silenceTimer: NodeJS.Timeout | null = null;
  let isProcessing = false;
  let lessonEnded = false;

  const clearSilenceTimer = () => {
    if (silenceTimer) {
      clearTimeout(silenceTimer);
      silenceTimer = null;
    }
  };

  const sendAudio = (audioBuffer: Buffer) => {
    if (ws.readyState !== ws.OPEN || !streamSid) return;
    ws.send(
      JSON.stringify({
        event: "media",
        streamSid,
        media: { payload: audioBuffer.toString("base64") },
      }),
    );
  };

  const sendClear = () => {
    if (ws.readyState !== ws.OPEN || !streamSid) return;
    ws.send(JSON.stringify({ event: "clear", streamSid }));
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
        const client = twilio(accountSid, authToken);
        await client.calls(callSid).update({ status: "completed" });
      }
    } catch (err) {
      logger.error({ err }, "[Bridge] Failed to hang up via REST");
    }
    deleteLessonState(callSid);
    ws.close();
  };

  const processTurn = async () => {
    if (!callSid || isProcessing || lessonEnded || audioChunks.length === 0)
      return;
    isProcessing = true;

    const chunks = audioChunks.splice(0);
    clearSilenceTimer();

    try {
      const audioBuffer = Buffer.concat(chunks);

      if (audioBuffer.length < MIN_CHUNKS * 160) {
        isProcessing = false;
        return;
      }

      const { text } = await transcribeAudio(audioBuffer);

      if (!text) {
        logger.info({ callSid }, "[Bridge] Empty transcription, skipping");
        isProcessing = false;
        return;
      }

      logger.info({ callSid, text }, "[Bridge] Transcription");

      const state = getLessonState(callSid);
      if (!state) {
        isProcessing = false;
        return;
      }

      const nextPhase = advancePhase(callSid);
      const updatedState = getLessonState(callSid)!;

      const reply = await orchestrate(text, updatedState);
      logger.info({ callSid, reply, phase: nextPhase }, "[Bridge] AI reply");

      await saveTurn(callSid, updatedState.turnCount, text, reply, nextPhase);

      const speechBuffer = await synthesizeSpeech(reply);
      if (speechBuffer.length > 0) {
        sendClear();
        sendAudio(speechBuffer);
      }

      if (isLessonOver(nextPhase)) {
        lessonEnded = true;
        setTimeout(hangUp, 5000);
      }
    } catch (err) {
      logger.error({ err }, "[Bridge] Turn processing error");
    } finally {
      isProcessing = false;
    }
  };

  ws.on("message", async (raw: Buffer) => {
    let msg: TwilioMessage;
    try {
      msg = JSON.parse(raw.toString()) as TwilioMessage;
    } catch {
      return;
    }

    switch (msg.event) {
      case "start": {
        callSid = msg.start!.callSid;
        streamSid = msg.start!.streamSid;
        const callerPhone = msg.start!.customParameters?.["from"] ?? null;

        logger.info({ callSid, streamSid, callerPhone }, "[Bridge] Stream started");

        // Look up or create caller record in Supabase
        const callerRecord = callerPhone
          ? await getOrCreateCaller(callerPhone)
          : { totalCalls: 1, phrasesLearned: 0, isReturning: false };

        logger.info(
          { callerPhone, ...callerRecord },
          "[Bridge] Caller loaded",
        );

        // Build lesson state using their stored progress
        const state = createLessonState(
          callSid,
          callerPhone,
          callerRecord.phrasesLearned,
          callerRecord.isReturning,
        );

        // Create session row in Supabase
        await createSession(callSid, callerPhone ?? undefined);

        // Personalised welcome greeting
        const welcome = getWelcomeMessage(state);
        const welcomeAudio = await synthesizeSpeech(welcome);
        if (welcomeAudio.length > 0) {
          sendAudio(welcomeAudio);
        }
        break;
      }

      case "media": {
        if (!callSid || isProcessing || lessonEnded) return;
        if (msg.media?.track !== "inbound") return;

        const chunk = Buffer.from(msg.media.payload, "base64");
        audioChunks.push(chunk);

        if (audioChunks.length >= MAX_CHUNKS) {
          clearSilenceTimer();
          await processTurn();
          return;
        }

        if (audioChunks.length >= MIN_CHUNKS) {
          clearSilenceTimer();
          silenceTimer = setTimeout(processTurn, SILENCE_TIMEOUT_MS);
        }
        break;
      }

      case "stop": {
        logger.info({ callSid }, "[Bridge] Stream stopped");
        clearSilenceTimer();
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
    if (callSid) deleteLessonState(callSid);
  });

  ws.on("error", (err) => {
    logger.error({ err, callSid }, "[Bridge] WebSocket error");
  });
}
