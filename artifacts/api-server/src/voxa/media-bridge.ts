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
} from "./lesson";
import { logger } from "../lib/logger";

// Twilio sends 20ms chunks of mulaw 8kHz. Collect until silence.
const MIN_CHUNKS = 15; // ~300ms minimum utterance before we consider it real speech
const MAX_CHUNKS = 200; // ~4 seconds max before forcing transcription
const SILENCE_TIMEOUT_MS = 700; // 700ms of no audio = end of speech

interface TwilioMessage {
  event: string;
  sequenceNumber?: string;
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
  };
  stop?: { callSid: string; accountSid: string };
  dtmf?: { digit: string };
}

/**
 * Handle one Twilio Media Stream WebSocket connection.
 * One connection = one phone call.
 */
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
        media: {
          payload: audioBuffer.toString("base64"),
        },
      }),
    );
  };

  const sendClear = () => {
    if (ws.readyState !== ws.OPEN || !streamSid) return;
    ws.send(JSON.stringify({ event: "clear", streamSid }));
  };

  const hangUp = async () => {
    if (!callSid) return;
    try {
      const accountSid = process.env["TWILIO_ACCOUNT_SID"];
      const authToken = process.env["TWILIO_AUTH_TOKEN"];
      if (accountSid && authToken) {
        const client = twilio(accountSid, authToken);
        await client.calls(callSid).update({ status: "completed" });
      }
    } catch (err) {
      logger.error({ err }, "[Bridge] Failed to hang up call via REST");
    }
    if (callSid) deleteLessonState(callSid);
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

      // Skip very short clips (background noise, breathing)
      if (audioBuffer.length < MIN_CHUNKS * 160) {
        isProcessing = false;
        return;
      }

      const { text } = await transcribeAudio(audioBuffer);

      if (!text) {
        logger.info({ callSid }, "[Bridge] Empty transcription, skipping turn");
        isProcessing = false;
        return;
      }

      logger.info({ callSid, text }, "[Bridge] Transcription");

      const state = getLessonState(callSid);
      if (!state) {
        isProcessing = false;
        return;
      }

      // Advance to next phase before generating response
      const nextPhase = advancePhase(callSid);
      const updatedState = getLessonState(callSid)!;

      const reply = await orchestrate(text, updatedState);
      logger.info({ callSid, reply, phase: nextPhase }, "[Bridge] AI reply");

      // Convert reply to speech and stream it back
      const speechBuffer = await synthesizeSpeech(reply);
      if (speechBuffer.length > 0) {
        sendClear();
        sendAudio(speechBuffer);
      }

      // End the call after the goodbye message plays
      if (isLessonOver(nextPhase)) {
        lessonEnded = true;
        // Give the audio 5 seconds to play before hanging up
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
        logger.info({ callSid, streamSid }, "[Bridge] Media stream started");

        createLessonState(callSid);

        // Send welcome greeting immediately
        const welcome = getWelcomeMessage();
        const welcomeAudio = await synthesizeSpeech(welcome);
        if (welcomeAudio.length > 0) {
          sendAudio(welcomeAudio);
        }
        break;
      }

      case "media": {
        if (!callSid || isProcessing || lessonEnded) return;
        if (msg.media?.track !== "inbound") return; // only process caller audio

        const chunk = Buffer.from(msg.media.payload, "base64");
        audioChunks.push(chunk);

        // Force-process if we hit the max chunk limit
        if (audioChunks.length >= MAX_CHUNKS) {
          clearSilenceTimer();
          await processTurn();
          return;
        }

        // Start silence timer once we have enough audio to be meaningful
        if (audioChunks.length >= MIN_CHUNKS) {
          clearSilenceTimer();
          silenceTimer = setTimeout(processTurn, SILENCE_TIMEOUT_MS);
        }
        break;
      }

      case "stop": {
        logger.info({ callSid }, "[Bridge] Media stream stopped");
        clearSilenceTimer();
        if (callSid) deleteLessonState(callSid);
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
