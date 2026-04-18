import OpenAI from "openai";
import { logger } from "../lib/logger";

let _openai: OpenAI | null = null;
function getClient(): OpenAI {
  if (!_openai) {
    _openai = new OpenAI({ apiKey: process.env["OPENAI_API_KEY"] });
  }
  return _openai;
}

export interface TranscriptionResult {
  text: string;
  durationMs: number;
}

/**
 * Transcribe a buffer of raw mulaw 8kHz mono audio (as sent by Twilio)
 * using OpenAI Whisper. Builds a minimal WAV header around the raw bytes.
 */
export async function transcribeAudio(
  audioBuffer: Buffer,
): Promise<TranscriptionResult> {
  const start = Date.now();

  const wavBuffer = buildMulawWav(audioBuffer);
  // Use Uint8Array to satisfy BlobPart's strict ArrayBuffer requirement
  const blob = new Blob([new Uint8Array(wavBuffer)], { type: "audio/wav" });
  const file = new File([blob], "audio.wav", { type: "audio/wav" });

  try {
    const result = await getClient().audio.transcriptions.create({
      model: "whisper-1",
      file,
      response_format: "text",
    });

    const text = (typeof result === "string" ? result : "").trim();
    return { text, durationMs: Date.now() - start };
  } catch (err) {
    logger.error({ err }, "[STT] Whisper transcription failed");
    return { text: "", durationMs: Date.now() - start };
  }
}

/**
 * Build a minimal WAVE file header around raw mulaw 8kHz mono PCM data.
 * Twilio Media Streams send 8-bit mulaw, 8000 Hz, mono.
 */
function buildMulawWav(pcmData: Buffer): Buffer {
  const sampleRate = 8000;
  const numChannels = 1;
  const bitsPerSample = 8;
  const audioFormat = 7; // WAVE_FORMAT_MULAW
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = pcmData.length;
  const headerSize = 44;

  const buf = Buffer.alloc(headerSize + dataSize);
  let offset = 0;

  const str = (s: string) => {
    buf.write(s, offset, "ascii");
    offset += s.length;
  };
  const u16 = (v: number) => {
    buf.writeUInt16LE(v, offset);
    offset += 2;
  };
  const u32 = (v: number) => {
    buf.writeUInt32LE(v, offset);
    offset += 4;
  };

  str("RIFF");
  u32(36 + dataSize);
  str("WAVE");
  str("fmt ");
  u32(16);
  u16(audioFormat);
  u16(numChannels);
  u32(sampleRate);
  u32(byteRate);
  u16(blockAlign);
  u16(bitsPerSample);
  str("data");
  u32(dataSize);
  pcmData.copy(buf, headerSize);

  return buf;
}
