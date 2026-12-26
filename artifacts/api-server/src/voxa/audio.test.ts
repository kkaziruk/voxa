import assert from "node:assert/strict";
import { test } from "node:test";
import { Pcm24kToMulaw, linearToMulaw, mulawToLinear, mulawToPcm24k } from "./audio.ts";

function tone(hz: number, samples: number, amplitude = 12000): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    pcm.writeInt16LE(Math.round(amplitude * Math.sin((2 * Math.PI * hz * i) / 24000)), i * 2);
  }
  return pcm;
}

const peak = (mulaw: Buffer) => Math.max(...[...mulaw].map((b) => Math.abs(mulawToLinear(b))));

test("decodes the G.711 reference points", () => {
  assert.equal(mulawToLinear(0x00), -32124);
  assert.equal(mulawToLinear(0x80), 32124);
  assert.equal(mulawToLinear(0xff), 0);
});

test("every mu-law code survives a decode and encode", () => {
  for (let code = 0; code < 256; code++) {
    if (code === 0x7f) continue; // negative zero encodes as positive zero
    assert.equal(linearToMulaw(mulawToLinear(code)), code);
  }
});

test("loud speech keeps its level instead of clipping", () => {
  for (const sample of [1000, 8000, 12000, 20000, 30000, -20000]) {
    const decoded = mulawToLinear(linearToMulaw(sample));
    assert.ok(Math.abs(decoded - sample) <= Math.abs(sample) * 0.04, `${sample} became ${decoded}`);
  }
});

test("chunk boundaries do not change the output", () => {
  const pcm = tone(440, 2400);
  const whole = new Pcm24kToMulaw().convert(pcm);
  const converter = new Pcm24kToMulaw();
  const parts: Buffer[] = [];
  for (let at = 0; at < pcm.length; at += 101) parts.push(converter.convert(pcm.subarray(at, at + 101)));
  assert.deepEqual(Buffer.concat(parts), whole);
  assert.equal(whole.length, 800);
});

test("speech frequencies pass and frequencies above 4 kHz are reduced", () => {
  assert.ok(peak(new Pcm24kToMulaw().convert(tone(440, 2400))) > 11000);
  assert.ok(peak(new Pcm24kToMulaw().convert(tone(7000, 2400))) < 4000);
});

test("phone audio is upsampled three times", () => {
  const pcm = mulawToPcm24k(Buffer.from([0x80, 0x00]));
  assert.deepEqual([0, 2, 4, 6, 8, 10].map((at) => pcm.readInt16LE(at)), [32124, 32124, 32124, -32124, -32124, -32124]);
});
