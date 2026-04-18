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
 * Stream TTS audio back as 160-byte mulaw chunks (20ms each) in real-time.
 * Yields chunks as they arrive from OpenAI — first audio reaches the caller
 * in ~300ms instead of waiting for the full synthesis.
 *
 * Pass an AbortSignal to stop streaming mid-way (interruption handling).
 */
export async function* streamSpeech(
  text: string,
  signal: AbortSignal,
): AsyncGenerator<Buffer> {
  if (!text.trim()) return;

  let response: Response;
  try {
    const r = await getClient().audio.speech.create({
      model: "tts-1",
      voice: "nova",
      input: text,
      response_format: "pcm", // 24kHz signed 16-bit LE
    });
    // The OpenAI SDK returns a Response-like object; cast via unknown
    response = r as unknown as Response;
  } catch (err) {
    logger.error({ err }, "[TTS] Speech synthesis failed");
    return;
  }

  // 160 output mulaw samples per packet (20ms @ 8kHz)
  // = 160 × 3 × 2 = 960 bytes of input 24kHz PCM
  const PCM_BYTES_PER_PACKET = 960;
  let carry = Buffer.alloc(0);

  for await (const raw of (response.body as unknown) as AsyncIterable<Uint8Array>) {
    if (signal.aborted) return;

    const incoming = Buffer.from(raw);
    const combined = carry.length > 0 ? Buffer.concat([carry, incoming]) : incoming;

    let offset = 0;
    while (offset + PCM_BYTES_PER_PACKET <= combined.length) {
      const pcmChunk = combined.subarray(offset, offset + PCM_BYTES_PER_PACKET);
      offset += PCM_BYTES_PER_PACKET;
      yield pcm24kChunkToMulaw8k(pcmChunk);
    }

    carry = combined.subarray(offset);
  }

  // Flush any remainder
  if (carry.length >= 2 && !signal.aborted) {
    yield pcm24kChunkToMulaw8k(carry);
  }
}

/**
 * Non-streaming version used only for the very first greeting
 * (before any WebSocket state is ready to stream into).
 */
export async function synthesizeSpeech(text: string): Promise<Buffer> {
  if (!text.trim()) return Buffer.alloc(0);
  try {
    const response = await getClient().audio.speech.create({
      model: "tts-1",
      voice: "nova",
      input: text,
      response_format: "pcm",
    });
    const pcm24k = Buffer.from(await response.arrayBuffer());
    return convertPcmToMulaw8k(pcm24k);
  } catch (err) {
    logger.error({ err }, "[TTS] Speech synthesis failed");
    return Buffer.alloc(0);
  }
}

function pcm24kChunkToMulaw8k(pcm: Buffer): Buffer {
  const samples = Math.floor(pcm.length / 6); // 3 × 2 bytes per output sample
  const out = Buffer.alloc(samples);
  for (let i = 0; i < samples; i++) {
    const byteOffset = i * 6;
    const sample = pcm.readInt16LE(byteOffset);
    out[i] = linearToMulaw(sample);
  }
  return out;
}

function convertPcmToMulaw8k(pcm24k: Buffer): Buffer {
  const ratio = 3;
  const sampleCount = Math.floor(pcm24k.length / 2);
  const outCount = Math.floor(sampleCount / ratio);
  const mulaw = Buffer.alloc(outCount);
  for (let i = 0; i < outCount; i++) {
    const byteOffset = i * ratio * 2;
    const sample = pcm24k.readInt16LE(byteOffset);
    mulaw[i] = linearToMulaw(sample);
  }
  return mulaw;
}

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
