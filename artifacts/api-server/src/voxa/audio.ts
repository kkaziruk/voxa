/**
 * Audio conversion between the phone network and the OpenAI Realtime API.
 *
 *   Twilio:  8 kHz, 8-bit G.711 mu-law
 *   OpenAI: 24 kHz, 16-bit linear PCM (little endian)
 */

const RATIO = 3; // 24 kHz / 8 kHz
const BIAS = 0x84;
const CLIP = 32635;

/** Decode one G.711 mu-law byte to a 16-bit sample. */
export function mulawToLinear(byte: number): number {
  const b = ~byte & 0xff;
  const exponent = (b >> 4) & 0x07;
  const mantissa = b & 0x0f;
  const magnitude = (((mantissa << 3) + BIAS) << exponent) - BIAS;
  return b & 0x80 ? -magnitude : magnitude;
}

/** Encode one 16-bit sample as a G.711 mu-law byte. */
export function linearToMulaw(sample: number): number {
  const sign = sample < 0 ? 0x80 : 0;
  const magnitude = Math.min(Math.abs(sample), CLIP) + BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; mask >>= 1) {
    exponent--;
  }
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/** Phone to model: decode mu-law and repeat each sample to reach 24 kHz. */
export function mulawToPcm24k(mulaw: Buffer): Buffer {
  const out = Buffer.alloc(mulaw.length * RATIO * 2);
  let offset = 0;
  for (const byte of mulaw) {
    const sample = mulawToLinear(byte);
    for (let i = 0; i < RATIO; i++) {
      offset = out.writeInt16LE(sample, offset);
    }
  }
  return out;
}

/**
 * Model to phone. Speech arrives in chunks of any length, so bytes that do not
 * fill a whole group of three samples are kept for the next chunk.
 */
export class Pcm24kToMulaw {
  private pending: Buffer = Buffer.alloc(0);

  convert(chunk: Buffer): Buffer {
    const pcm = Buffer.concat([this.pending, chunk]);
    const groupBytes = RATIO * 2;
    const groups = Math.floor(pcm.length / groupBytes);
    const out = Buffer.alloc(groups);
    for (let i = 0; i < groups; i++) {
      const at = i * groupBytes;
      // Averaging the group is a simple low-pass filter. Keeping only every
      // third sample would fold frequencies above 4 kHz back into the speech.
      const sum = pcm.readInt16LE(at) + pcm.readInt16LE(at + 2) + pcm.readInt16LE(at + 4);
      out[i] = linearToMulaw(Math.round(sum / RATIO));
    }
    this.pending = pcm.subarray(groups * groupBytes);
    return out;
  }

  reset(): void {
    this.pending = Buffer.alloc(0);
  }
}
