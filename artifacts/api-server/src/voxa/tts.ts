import OpenAI from "openai";
import { logger } from "../lib/logger";

let _openai: OpenAI | null = null;
function getClient(): OpenAI {
  if (!_openai) {
    _openai = new OpenAI({ apiKey: process.env["OPENAI_API_KEY"] });
  }
  return _openai;
}

/**
 * Convert text to speech using OpenAI TTS, then downsample to
 * 8kHz mulaw mono — the format Twilio expects over Media Streams.
 */
export async function synthesizeSpeech(text: string): Promise<Buffer> {
  if (!text.trim()) return Buffer.alloc(0);

  try {
    const response = await getClient().audio.speech.create({
      model: "tts-1",
      voice: "nova",
      input: text,
      response_format: "pcm", // 24kHz signed 16-bit LE PCM
    });

    const pcm24k = Buffer.from(await response.arrayBuffer());
    return convertPcmToMulaw8k(pcm24k);
  } catch (err) {
    logger.error({ err }, "[TTS] Speech synthesis failed");
    return Buffer.alloc(0);
  }
}

/**
 * Downsample 24kHz 16-bit LE PCM → 8kHz 8-bit mulaw.
 * Simple decimation by factor 3 (24000 / 8000 = 3).
 */
function convertPcmToMulaw8k(pcm24k: Buffer): Buffer {
  const ratio = 3;
  const sampleCount = Math.floor(pcm24k.length / 2); // 16-bit samples
  const outCount = Math.floor(sampleCount / ratio);
  const mulaw = Buffer.alloc(outCount);

  for (let i = 0; i < outCount; i++) {
    const byteOffset = i * ratio * 2;
    const sample = pcm24k.readInt16LE(byteOffset);
    mulaw[i] = linearToMulaw(sample);
  }

  return mulaw;
}

/**
 * ITU-T G.711 linear PCM to mulaw encoding.
 */
function linearToMulaw(sample: number): number {
  const BIAS = 33;
  const MAX = 0x1fff;

  let sign = 0;
  if (sample < 0) {
    sign = 0x80;
    sample = -sample;
  }

  sample += BIAS;
  if (sample > MAX) sample = MAX;

  let exponent = 7;
  for (
    let expMask = 0x1000;
    (sample & expMask) === 0 && exponent > 0;
    expMask >>= 1
  ) {
    exponent--;
  }

  const mantissa = (sample >> (exponent + 1)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}
