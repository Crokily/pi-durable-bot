import { readFileSync } from "node:fs";

const RATE = 16_000;
const BREATH = 0.4;
const HEADER = 44;

/**
 * One sentence of a machine's voice (Pokka Mini, https://huggingface.co/bgub/pokka), and a breath. A voice made of sines
 * is no stand-in for it: after 10 seconds or more of one, Silero VAD can stay deaf to it for as long as it goes on.
 */
const sentence = (() => {
  const file = readFileSync(new URL("voice.wav", import.meta.url));
  const samples = Float32Array.from({ length: (file.length - HEADER) / 2 }, (_, n) => file.readInt16LE(HEADER + 2 * n) / 32_768);
  const loudest = samples.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0);
  const out = new Float32Array(samples.length + BREATH * RATE);
  out.set(samples.map((sample) => (sample / loudest) * 0.5));
  return out;
})();

export const PHRASES_MS = Math.floor((sentence.length / RATE) * 1_000);

export function voice(ms: number): Float32Array<ArrayBuffer> {
  return Float32Array.from({ length: Math.round((ms / 1_000) * RATE) }, (_, n) => sentence[n % sentence.length]!);
}

export function wav(samples: Float32Array): Buffer {
  const out = Buffer.alloc(44 + 2 * samples.length);
  out.write("RIFF", 0);
  out.writeUInt32LE(out.length - 8, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(RATE, 24);
  out.writeUInt32LE(2 * RATE, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(2 * samples.length, 40);
  samples.forEach((sample, at) => out.writeInt16LE(Math.round(sample * 32_767), 44 + 2 * at));
  return out;
}
