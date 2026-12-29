const RATE = 16_000;
const SYLLABLE = 0.16;
const PITCH = 150;
const PHRASE = 3;
const BREATH = 0.6;
export const PHRASES_MS = 3 * (PHRASE + BREATH) * 1_000;
const VOWELS = [
  [730, 1090, 2440],
  [270, 2290, 3010],
  [570, 840, 2410],
  [530, 1840, 2480],
  [300, 870, 2240],
] as const;
const WIDTHS = [80, 100, 140] as const;
const GAINS = [1, 0.8, 0.6] as const;

export function voice(ms: number): Float32Array<ArrayBuffer> {
  const out = new Float32Array((ms / 1_000) * RATE);
  const filters = VOWELS[0].map(() => [0, 0] as [number, number]);
  let seed = 7;
  let phase = 0;
  let before = 0;
  let loudest = 0;
  for (let n = 0; n < out.length; n++) {
    const t = n / RATE;
    const syllable = t / SYLLABLE + 1;
    const part = syllable % 1;
    const from = VOWELS[Math.floor(syllable) % VOWELS.length]!;
    const to = VOWELS[(Math.floor(syllable) + 1) % VOWELS.length]!;
    const moved = Math.max(0, part - 0.6) / 0.4;
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    const breath = seed / 2 ** 30 - 1;
    phase = (phase + (PITCH * (1 - (0.25 * (t % (PHRASE + BREATH))) / PHRASE + 0.12 * Math.sin(2 * Math.PI * 0.7 * t + 1) + 0.02 * Math.sin(2 * Math.PI * 5 * t) + 0.02 * breath)) / RATE) % 1;
    const throat = phase < 0.6 ? Math.sin((Math.PI * phase) / 0.6) ** 2 : 0;
    const pulse = throat - before + 0.02 * breath;
    before = throat;
    let sum = 0;
    for (const [at, filter] of filters.entries()) {
      const r = Math.exp((-Math.PI * WIDTHS[at]!) / RATE);
      const tone = from[at]! + (to[at]! - from[at]!) * moved;
      const sample = (1 - r) * pulse * GAINS[at]! + 2 * r * Math.cos((2 * Math.PI * tone) / RATE) * filter[0] - r * r * filter[1];
      filter[1] = filter[0];
      filter[0] = sample;
      sum += sample;
    }
    out[n] = t % (PHRASE + BREATH) >= PHRASE ? 0 : sum * (0.35 + 0.65 * Math.sin(Math.PI * Math.min(1, part / 0.95)));
    loudest = Math.max(loudest, Math.abs(out[n]!));
  }
  return out.map((sample) => (sample / loudest) * 0.5);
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
