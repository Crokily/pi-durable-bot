// Hears whether someone speaks in a sound, however loud everything else in it is: Silero VAD
// (https://github.com/snakers4/silero-vad, MIT, silero-LICENSE.txt) at 16 kHz, in plain JavaScript. Its numbers are in
// voices.f16, 16 bits each, in the order in which they are taken here.
// It takes sound with its time and says since when someone speaks, so a recording can be run through it.
globalThis.potsVoices = (weights, { begins = 0.5, ends = 0.35 } = {}) => {
  const RATE = 16_000;
  const PIECE = 512;
  const half = new Uint16Array(weights.buffer, weights.byteOffset, weights.byteLength / 2);
  const numbers = Float32Array.from(half, (h) => {
    const exponent = (h >> 10) & 31;
    const rest = (h & 1023) / 1024;
    return (h >> 15 ? -1 : 1) * (exponent ? 2 ** (exponent - 15) * (1 + rest) : 2 ** -14 * rest);
  });
  let taken = 0;
  const take = (count) => numbers.subarray(taken, (taken += count));
  const layers = [[129, 128, 1], [128, 64, 2], [64, 64, 2], [64, 128, 1]].map(([from, to, stride]) => ({ from, to, stride, weight: take(from * to * 3), bias: take(to) }));
  const [input, hidden, inputBias, hiddenBias, last, lastBias] = [take(512 * 128), take(512 * 128), take(512), take(512), take(128), take(1)];
  const window = Float32Array.from({ length: 256 }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / 256));
  const cos = Float32Array.from({ length: 256 }, (_, n) => Math.cos((2 * Math.PI * n) / 256));
  const sin = Float32Array.from({ length: 256 }, (_, n) => Math.sin((2 * Math.PI * n) / 256));
  const sigmoid = (v) => 1 / (1 + Math.exp(-v));
  // The last 64 samples of the piece before, the piece, and its end mirrored.
  const x = new Float32Array(64 + PIECE + 64);
  const gates = new Float32Array(512);
  let state = new Float32Array(128);
  let memory = new Float32Array(128);

  const spectrum = () => {
    const out = new Float32Array(129 * 4);
    const re = new Float32Array(256);
    const im = new Float32Array(256);
    for (let f = 0; f < 4; f++) {
      for (let n = 0; n < 256; n++) {
        let reversed = 0;
        for (let bit = 0, v = n; bit < 8; bit++, v >>= 1) reversed = (reversed << 1) | (v & 1);
        re[reversed] = x[f * 128 + n] * window[n];
        im[reversed] = 0;
      }
      for (let size = 2; size <= 256; size *= 2) {
        const step = 256 / size;
        for (let start = 0; start < 256; start += size) {
          for (let k = 0; k < size / 2; k++) {
            const a = start + k;
            const b = a + size / 2;
            const tr = re[b] * cos[k * step] + im[b] * sin[k * step];
            const ti = im[b] * cos[k * step] - re[b] * sin[k * step];
            re[b] = re[a] - tr;
            im[b] = im[a] - ti;
            re[a] += tr;
            im[a] += ti;
          }
        }
      }
      for (let k = 0; k < 129; k++) out[k * 4 + f] = Math.hypot(re[k], im[k]);
    }
    return out;
  };

  // The chance that the piece in x is a voice.
  const chance = () => {
    let data = spectrum();
    let wide = 4;
    for (const { from, to, stride, weight, bias } of layers) {
      const width = Math.floor((wide - 1) / stride) + 1;
      const next = new Float32Array(to * width);
      for (let o = 0; o < to; o++) {
        for (let t = 0; t < width; t++) {
          let sum = bias[o];
          for (let k = 0; k < 3; k++) {
            const at = t * stride - 1 + k;
            if (at < 0 || at >= wide) continue;
            for (let i = 0, w = o * from * 3 + k, d = at; i < from; i++, w += 3, d += wide) sum += weight[w] * data[d];
          }
          next[o * width + t] = Math.max(0, sum);
        }
      }
      [data, wide] = [next, width];
    }
    for (let g = 0; g < 512; g++) {
      let sum = inputBias[g] + hiddenBias[g];
      for (let i = 0, w = g * 128; i < 128; i++, w++) sum += input[w] * data[i * wide] + hidden[w] * state[i];
      gates[g] = sum;
    }
    const nextState = new Float32Array(128);
    const nextMemory = new Float32Array(128);
    let sum = lastBias[0];
    for (let i = 0; i < 128; i++) {
      nextMemory[i] = sigmoid(gates[128 + i]) * memory[i] + sigmoid(gates[i]) * Math.tanh(gates[256 + i]);
      nextState[i] = sigmoid(gates[384 + i]) * Math.tanh(nextMemory[i]);
      sum += last[i] * Math.max(0, nextState[i]);
    }
    [state, memory] = [nextState, nextMemory];
    return sigmoid(sum);
  };

  let filled = 0;
  let owed = 0;
  let sum = 0;
  let count = 0;
  const heard = { since: undefined, at: -Infinity };
  const judge = (end) => {
    for (let i = 0; i < 64; i++) x[64 + PIECE + i] = x[64 + PIECE - 2 - i];
    const voice = chance() >= (heard.since === undefined ? begins : ends);
    x.copyWithin(0, PIECE, PIECE + 64);
    if (voice) {
      heard.since ??= end - (PIECE / RATE) * 1000;
      heard.at = end;
    } else heard.since = undefined;
  };
  // Samples of any rate that end at that time. Each of 16 kHz is the mean of those it stands for.
  const hear = (samples, rate, until) => {
    for (let i = 0; i < samples.length; i++) {
      sum += samples[i];
      count++;
      owed += RATE / rate;
      if (owed < 1) continue;
      const mean = sum / count;
      [sum, count] = [0, 0];
      for (; owed >= 1; owed--) {
        x[64 + filled++] = mean;
        if (filled < PIECE) continue;
        filled = 0;
        judge(until - ((samples.length - 1 - i) / rate) * 1000);
      }
    }
  };
  // Since when someone speaks now, if someone does, and when a voice was last heard.
  return { hear, heard: () => ({ ...heard }) };
};
