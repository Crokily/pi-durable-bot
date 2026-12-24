import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type { ClassifierContext, ClassifierOptions, ClassifierResult, Context, Models } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exifOrientation, imageSize, judgeImages, MAX_PIXELS } from "../src/agent/judge-images.ts";
import { createJudge, fitsModel } from "../src/agent/judge.ts";
import { type JudgeInput, JudgeRefused } from "../src/core/judge.ts";

const INPUT: JudgeInput = { name: "Probe", responsibilities: "Pots", now: "2026-12-02 10:14", place: { name: "dev", kind: "channel" }, placeView: [], events: [] };

function failingJudge(status: number | undefined, errorMessage: string) {
  const models = {
    getModelOfType: () => ({ type: "classifier", id: "jev-latest", provider: "typesafe", api: "typesafe-system-one", input: ["text", "image"] }),
    refresh: async () => {},
    classify: async (_model: unknown, _context: unknown, options?: ClassifierOptions): Promise<ClassifierResult> => {
      if (status !== undefined) await options?.onResponse?.({ status, headers: {} }, _model as never);
      return { api: "typesafe-system-one", provider: "typesafe", model: "jev-latest", answers: {}, stopReason: "error", errorMessage, timestamp: 0 };
    },
  } as unknown as Models;
  return createJudge("typesafe/jev-latest", models, () => "anthropic/claude")!;
}

const refusal = async (status: number | undefined, errorMessage: string) => {
  const error = await failingJudge(status, errorMessage).judge(INPUT).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  return error instanceof JudgeRefused ? { tooLong: error.tooLong } : error instanceof Error ? "may pass" : error;
};

describe("a judge that fails", () => {
  it("says the input is too long for its model, from pi's overflow patterns and TypeSafe's error", async () => {
    expect(await refusal(400, 'System One API error (400): {"detail":{"error_type":"max_tokens_exceeded"}}')).toEqual({ tooLong: true });
    expect(await refusal(400, "the request exceeds the available context size, try increasing it")).toEqual({ tooLong: true });
  });

  it("says asking again cannot change a client error, and may pass for a timeout, a conflict, too many requests, a server error or no answer", async () => {
    expect(await refusal(402, 'System One API error (402): {"detail":{"error_type":"billing_error"}}')).toEqual({ tooLong: false });
    expect(await refusal(401, "System One API error (401): invalid key")).toEqual({ tooLong: false });
    for (const status of [408, 409, 429, 500, 529]) expect(await refusal(status, `System One API error (${status})`)).toBe("may pass");
    expect(await refusal(undefined, "fetch failed: connect ECONNREFUSED")).toBe("may pass");
  });
});

describe("the bot's own model as the judge of a call", () => {
  const asked: Context[] = [];
  const judge = (reply: string) => {
    const model = { type: "chat", id: "claude", provider: "anthropic", api: "x", input: ["text"], contextWindow: 200_000 };
    const models = { getModel: () => model, refresh: async () => {}, completeSimple: async (_: unknown, context: Context) => (asked.push(context), { content: [{ type: "text", text: reply }], stopReason: "stop" }) } as unknown as Models;
    return createJudge("main", models, () => "anthropic/claude")!;
  };
  const call: JudgeInput = { ...INPUT, place: { name: "plan", kind: "call" } };

  it("says when it wants to be asked again and at which words, and is asked for that only in a call", async () => {
    const answer = '{"related": 0.1, "respond": 0, "again": {"in_seconds": 20, "words": ["Pots", "抛弃", ""]}}';
    expect(await judge(answer).judge(call)).toEqual({ related: 0.1, respond: 0, again: { inMs: 20_000, words: ["Pots", "抛弃"] } });
    expect(await judge('{"related": 0.1, "respond": 0}').judge(INPUT)).toEqual({ related: 0.1, respond: 0 });
    expect(asked.map((each) => /asked again/.test((each as unknown as { systemPrompt: string }).systemPrompt))).toEqual([true, false]);
  });

  it("goes on in one conversation in a call: a later question has only what is new, until it is twice as long as the first", async () => {
    const own = judge('{"related": 0.1, "respond": 0}');
    const line = (n: number, extra = {}) => ({ id: `m${n}`, time: "2026-12-24 10:00", author: "Ann", text: `line ${n}`, ...extra });
    const ask = async (input: Partial<JudgeInput>) => {
      await own.judge({ ...call, ...input });
      const { messages } = asked.at(-1)!;
      return { messages: messages.length, last: JSON.parse(messages.at(-1)!.content as string) };
    };
    const view = Array.from({ length: 20 }, (_, n) => line(n));
    const first = await ask({ placeView: view });
    expect(first).toMatchObject({ messages: 1, last: { state: { team_member: "Probe", place_view: { length: 20 } }, questions: {} } });
    const second = await ask({ now: "2026-12-24 10:01", placeView: [...view.slice(1), line(20)].map((each, n) => ({ ...each, id: `m${n}`, ...(n === 19 ? { new: true } : {}) })) });
    expect(second).toEqual({ messages: 3, last: { state: { now: "2026-12-24 10:01", place_view: [{ id: "m19", new: true, time: "2026-12-24 10:00", author: "Ann", text: "line 20" }], new_events: [] } } });
    const changed = await ask({ now: "2026-12-24 10:01", place: { ...call.place, description: "In it now: Ann and Bo" }, placeView: [...view.slice(2), line(20, { text: "line 20, no", edited: true })] });
    expect(changed).toMatchObject({ messages: 5, last: { state: { place: { description: "In it now: Ann and Bo" }, place_view: [{ text: "line 20, no", edited: true }] } } });
    expect(changed.last.state).not.toHaveProperty("what_this_team_member_is_responsible_for");
    const back = await ask({ placeView: [...view.slice(2), line(20)], events: [{ what: "edited a message", message: "m20", where: "", author: "Ann", time: "2026-12-24 10:01" }] });
    expect(back.last.state).toMatchObject({ place: call.place, place_view: [{ id: "m20", text: "line 20" }], new_events: [{ message: "m20" }] });
    await ask({ placeView: [...view.slice(3), line(21, { text: "x".repeat(6_000) })] });
    expect((await ask({ placeView: view.slice(4) })).messages).toBe(1);
    expect((await ask({ placeView: [line(99)] })).messages).toBe(1);
    await own.judge(INPUT);
    expect(asked.at(-1)!.messages).toHaveLength(1);
  });

  it("is asked at the next thing said when it gives no time", async () => {
    for (const again of ['"again": {"in_seconds": 0, "words": []}', '"again": "later"', '"again": null']) expect(await judge(`{"related": 0.1, "respond": 0, ${again}}`).judge(call)).toEqual({ related: 0.1, respond: 0 });
  });
});

function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x80)]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]);
}

function noisyPng(width: number, height: number): Buffer {
  const header = png(width, height);
  const end = header.indexOf("IDAT") - 4;
  const rows = Array.from({ length: height }, () => Buffer.concat([Buffer.from([0]), randomBytes(width * 3)]));
  const data = deflateSync(Buffer.concat(rows));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from("IDAT"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([header.subarray(0, end), length, body, crc, header.subarray(header.indexOf("IEND") - 4)]);
}

function animatedGif(...colors: number[]): { file: Buffer; frames: Buffer[] } {
  const side = 4;
  const screen = Buffer.alloc(7);
  screen.writeUInt16LE(side, 0);
  screen.writeUInt16LE(side, 2);
  screen[4] = 0x81;
  const palette = Buffer.from([0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 255]);
  const loop = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from("NETSCAPE2.0"), Buffer.from([3, 1, 0, 0, 0])]);
  const frames = colors.map((color) => {
    const descriptor = Buffer.alloc(10);
    descriptor[0] = 0x2c;
    descriptor.writeUInt16LE(side, 5);
    descriptor.writeUInt16LE(side, 7);
    const data = lzw(color, side * side);
    return Buffer.concat([Buffer.from([0x21, 0xf9, 4, 0, 20, 0, 0, 0]), descriptor, Buffer.from([2, data.length]), data, Buffer.from([0])]);
  });
  return { file: Buffer.concat([Buffer.from("GIF89a"), screen, palette, loop, ...frames, Buffer.from([0x3b])]), frames };
}

function lzw(color: number, pixels: number): Buffer {
  const clear = 4;
  const end = 5;
  const codes: number[] = [];
  for (let pixel = 0; pixel < pixels; pixel += 2) codes.push(clear, color, ...(pixel + 1 < pixels ? [color] : []));
  codes.push(end);
  const bytes = Buffer.alloc(Math.ceil((codes.length * 3) / 8));
  codes.forEach((code, index) => {
    for (let bit = 0; bit < 3; bit++) {
      const at = index * 3 + bit;
      bytes[at >> 3]! |= ((code >> bit) & 1) << (at & 7);
    }
  });
  return bytes;
}

function crc32(bytes: Buffer): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

// TIFF tags (https://www.loc.gov/preservation/digital/formats/content/tiff_tags.shtml).
const TIFF_TAG = {
  imageWidth: 256,
  imageLength: 257,
  bitsPerSample: 258,
  compression: 259,
  photometricInterpretation: 262,
  stripOffsets: 273,
  samplesPerPixel: 277,
  rowsPerStrip: 278,
  stripByteCounts: 279,
} as const;
const SHORT = 3;
const LONG = 4;

function tiff(width: number, height: number): Buffer {
  const entries: [number, number, number, number][] = [
    [TIFF_TAG.imageWidth, SHORT, 1, width],
    [TIFF_TAG.imageLength, SHORT, 1, height],
    [TIFF_TAG.bitsPerSample, SHORT, 3, 0],
    [TIFF_TAG.compression, SHORT, 1, 1],
    [TIFF_TAG.photometricInterpretation, SHORT, 1, 2],
    [TIFF_TAG.stripOffsets, LONG, 1, 0],
    [TIFF_TAG.samplesPerPixel, SHORT, 1, 3],
    [TIFF_TAG.rowsPerStrip, SHORT, 1, height],
    [TIFF_TAG.stripByteCounts, LONG, 1, width * height * 3],
  ];
  const ifdAt = 8;
  const ifdSize = 2 + entries.length * 12 + 4;
  const bitsAt = ifdAt + ifdSize;
  const dataAt = bitsAt + 6;
  const out = Buffer.alloc(dataAt + width * height * 3, 0x40);
  out.write("II", 0, "latin1");
  out.writeUInt16LE(42, 2);
  out.writeUInt32LE(ifdAt, 4);
  out.writeUInt16LE(entries.length, ifdAt);
  entries.forEach(([tag, type, count, value], i) => {
    const at = ifdAt + 2 + i * 12;
    out.writeUInt16LE(tag, at);
    out.writeUInt16LE(type, at + 2);
    out.writeUInt32LE(count, at + 4);
    const v = tag === TIFF_TAG.bitsPerSample ? bitsAt : tag === TIFF_TAG.stripOffsets ? dataAt : value;
    if (type === SHORT && count === 1) out.writeUInt16LE(v, at + 8);
    else out.writeUInt32LE(v, at + 8);
  });
  out.writeUInt32LE(0, ifdAt + 2 + entries.length * 12);
  for (let i = 0; i < 3; i++) out.writeUInt16LE(8, bitsAt + i * 2);
  return out;
}

const APP1_ORIENTATION_6 = Buffer.from([
  0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x12, 0x01, 0x03, 0x00, 0x01, 0x00,
  0x00, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

const size = (data: string) => {
  const bytes = Buffer.from(data, "base64");
  return bytes[0] === 0x89 ? [bytes.readUInt32BE(16), bytes.readUInt32BE(20)] : "jpeg";
};

describe("the images the judge is given", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pots-judge-images-"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it("fits them into 1568 pixels a side as PNG or JPEG, converts what TypeSafe does not take, and leaves out what is under 280 pixels a side", async () => {
    const file = async (name: string, bytes: Buffer) => {
      const path = join(dir, name);
      await writeFile(path, bytes);
      return { path, name };
    };
    const [big, ok, small, thin, converted, broken] = await judgeImages([
      await file("big.png", png(3136, 1000)),
      await file("ok.png", png(400, 300)),
      await file("small.png", png(100, 100)),
      await file("thin.png", png(4000, 400)),
      await file("scan.tiff", tiff(320, 300)),
      await file("broken.jpg", Buffer.from("not an image")),
    ]);
    expect(big?.image.mimeType).toBe("image/png");
    expect(size(big!.image.data)).toEqual([1568, 500]);
    expect([big!.width, big!.height]).toEqual([1568, 500]);
    expect(size(ok!.image.data)).toEqual([400, 300]);
    expect(small).toBeUndefined();
    expect(thin).toBeUndefined();
    expect(converted?.image.mimeType).toBe("image/png");
    expect(size(converted!.image.data)).toEqual([320, 300]);
    expect(broken).toBeUndefined();
  });

  it("decodes nothing whose header says it has more than MAX_PIXELS pixels, and converts no format it cannot measure", async () => {
    const huge = png(1, 1);
    huge.writeUInt32BE(20_000, 16);
    huge.writeUInt32BE(20_000, 20);
    expect(imageSize(huge)).toEqual({ width: 20_000, height: 20_000 });
    expect(20_000 * 20_000).toBeGreaterThan(MAX_PIXELS);
    const scan = tiff(320, 300);
    scan.writeUInt16LE(20_000, 8 + 2 + 8);
    scan.writeUInt16LE(20_000, 8 + 2 + 12 + 8);
    expect(imageSize(scan)).toEqual({ width: 20_000, height: 20_000 });
    const path = (name: string) => join(dir, name);
    await writeFile(path("huge.png"), huge);
    await writeFile(path("huge.tiff"), scan);
    expect(await judgeImages([{ path: path("huge.png") }, { path: path("huge.tiff") }])).toEqual([undefined, undefined]);
  });

  it("measures a JPEG with fill bytes before its markers, so the pixel limit holds for it too", async () => {
    const lib = await import("@earendil-works/pi-images");
    const { readFile } = await import("node:fs/promises");
    const job = await lib.openImageJob(await lib.compileImages(await readFile(new URL(import.meta.resolve("@earendil-works/pi-images/pi-images.wasm")))));
    job.fit(png(400, 300), 400, 300, 1);
    const plain = Buffer.from(job.jpeg(90)!);
    job.close();
    const padded = Buffer.concat([plain.subarray(0, 2), Buffer.from([0xff, 0xff, 0xff]), plain.subarray(2)]);
    expect(imageSize(padded)).toEqual({ width: 400, height: 300 });
    const sof = padded.indexOf(Buffer.from([0xff, 0xc0]));
    const huge = Buffer.from(padded);
    huge.writeUInt16BE(20_000, sof + 5);
    huge.writeUInt16BE(20_000, sof + 7);
    expect(imageSize(huge)).toEqual({ width: 20_000, height: 20_000 });
    await writeFile(join(dir, "padded.jpg"), padded);
    await writeFile(join(dir, "huge.jpg"), huge);
    const [fine, refused] = await judgeImages([{ path: join(dir, "padded.jpg") }, { path: join(dir, "huge.jpg") }]);
    expect([fine?.width, fine?.height]).toEqual([400, 300]);
    expect(refused).toBeUndefined();
  });

  it("gives a JPEG upright by its EXIF orientation", async () => {
    const lib = await import("@earendil-works/pi-images");
    const { readFile } = await import("node:fs/promises");
    const job = await lib.openImageJob(await lib.compileImages(await readFile(new URL(import.meta.resolve("@earendil-works/pi-images/pi-images.wasm")))));
    job.fit(png(400, 300), 400, 300, 1);
    const plain = Buffer.from(job.jpeg(90)!);
    job.close();
    const path = join(dir, "turned.jpg");
    await writeFile(path, Buffer.concat([plain.subarray(0, 2), APP1_ORIENTATION_6, plain.subarray(2)]));
    const [turned] = await judgeImages([{ path }]);
    expect(turned?.image.mimeType).toBe("image/jpeg");
    expect([turned!.width, turned!.height]).toEqual([300, 400]);
    expect(imageSize(Buffer.from(turned!.image.data, "base64"))).toEqual({ width: 300, height: 400 });
  });

  it("estimates whether a request fits the model's context window: Chinese text a token a character, images by their pixels", () => {
    const image = { image: { type: "image" as const, mimeType: "image/png", data: "" }, width: 1568, height: 1568 };
    expect(fitsModel("a".repeat(3_000), [], 0)).toBe(true);
    expect(fitsModel("a".repeat(3_000), [], 8_192)).toBe(true);
    expect(fitsModel("字".repeat(3_000), [], 8_192)).toBe(true);
    expect(fitsModel("字".repeat(5_500), [], 8_192)).toBe(true);
    expect(fitsModel("字".repeat(6_000), [], 8_192)).toBe(false);
    expect(fitsModel("a", [image], 8_192)).toBe(true);
    expect(fitsModel("a", [image, image], 8_192)).toBe(false);
  });

  it("a classifier with a small window takes a short input: what is left for its answer is bounded by the window", async () => {
    const classifier = createJudge(
      "typesafe/jev-latest",
      {
        getModelOfType: () => ({ type: "classifier", id: "jev-latest", provider: "typesafe", api: "typesafe-system-one", input: ["text"], contextWindow: 4_096 }),
        refresh: async () => {},
      } as unknown as Models,
      () => "",
    )!;
    expect(await classifier.fits!({ ...INPUT, placeView: [{ id: "m1", new: true, time: "2026-12-02 10:14", author: "Ann", text: "hi" }] })).toBe(true);
    expect(fitsModel("a".repeat(6_000), [], 4_096)).toBe(true);
  });

  it("reads a JPEG's EXIF orientation, so the image is given upright", () => {
    expect(exifOrientation(Buffer.concat([Buffer.from([0xff, 0xd8]), APP1_ORIENTATION_6]))).toBe(6);
    expect(exifOrientation(png(10, 10))).toBe(1);
    expect(exifOrientation(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2]))).toBe(1);
  });

  it("gives the chat judge's model its images within that model's limits, also one smaller than TypeSafe takes", async () => {
    const shot = join(dir, "noisy.png");
    const icon = join(dir, "icon.png");
    await writeFile(shot, noisyPng(1568, 900));
    await writeFile(icon, png(100, 100));
    const claude = {
      id: "claude",
      provider: "anthropic",
      api: "anthropic-messages",
      input: ["text", "image"],
      reasoning: false,
      contextWindow: 1_000_000,
      inputLimits: { images: { resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592 } } },
    };
    let sent: Context | undefined;
    const chat = createJudge(
      "main",
      {
        getModel: () => claude,
        refresh: async () => {},
        completeSimple: async (_model: unknown, context: Context) => {
          sent = context;
          return { role: "assistant", content: [{ type: "text", text: '{"related": 0.9, "respond": 0.8}' }], stopReason: "stop" };
        },
      } as unknown as Models,
      () => "anthropic/claude",
    )!;
    const input: JudgeInput = {
      ...INPUT,
      placeView: [{ id: "m1", new: true, time: "2026-12-02 10:14", author: "Ann", text: "see", files: [{ name: "noisy.png", image: 0 }, { name: "icon.png", image: 1 }] }],
      images: [{ path: shot, type: "image/png" }, { path: icon, type: "image/png" }],
    };
    expect(await chat.fits!(input)).toBe(true);
    await chat.judge(input);
    const images = (sent!.messages[0]!.content as { type: string; data?: string }[]).filter((part) => part.type === "image");
    expect(images).toHaveLength(2);
    for (const image of images) expect(image.data!.length).toBeLessThanOrEqual(claude.inputLimits.images.resize.maxBytes);
    expect(size(images[1]!.data!)).toEqual([100, 100]);
  });

  it("gives the chat judge's model an animated GIF as a still image of its first frame, as OpenAI takes no animated GIF", async () => {
    const path = join(dir, "loop.gif");
    const { file, frames } = animatedGif(1, 2);
    await writeFile(path, file);
    const gpt = { id: "gpt", provider: "openai", api: "openai-responses", input: ["text", "image"], reasoning: false, contextWindow: 400_000 };
    let sent: Context | undefined;
    const chat = createJudge(
      "main",
      {
        getModel: () => gpt,
        refresh: async () => {},
        completeSimple: async (_model: unknown, context: Context) => {
          sent = context;
          return { role: "assistant", content: [{ type: "text", text: '{"related": 0.1, "respond": 0.1}' }], stopReason: "stop" };
        },
      } as unknown as Models,
      () => "openai/gpt",
    )!;
    await chat.judge({
      ...INPUT,
      placeView: [{ id: "m1", new: true, time: "2026-12-02 10:14", author: "Ann", text: "lunch", files: [{ name: "loop.gif", image: 0 }] }],
      images: [{ path, type: "image/gif" }],
    });
    const images = (sent!.messages[0]!.content as { type: string; data?: string }[]).filter((part) => part.type === "image");
    expect(images).toHaveLength(1);
    const still = Buffer.from(images[0]!.data!, "base64");
    expect(still.includes(frames[0]!)).toBe(true);
    expect(still.includes(frames[1]!)).toBe(false);
  });

  it("gives the classifier the images it takes, and the chat judge too, with each file saying which image it is", async () => {
    const path = join(dir, "shot.png");
    await writeFile(path, png(600, 400));
    const input: JudgeInput = {
      ...INPUT,
      placeView: [{ id: "m1", new: true, time: "2026-12-02 10:14", author: "Ann", text: "see", files: [{ name: "tiny.png", image: 0 }, { name: "shot.png", image: 1 }] }],
      images: [{ path: join(dir, "missing.png") }, { path, type: "image/png" }],
    };
    let asked: ClassifierContext | undefined;
    const classifier = (takes: string[]) =>
      createJudge(
        "typesafe/jev-latest",
        {
          getModelOfType: () => ({ type: "classifier", id: "jev-latest", provider: "typesafe", api: "typesafe-system-one", input: takes }),
          refresh: async () => {},
          classify: async (_model: unknown, context: ClassifierContext): Promise<ClassifierResult> => {
            asked = context;
            return {
              api: "typesafe-system-one",
              provider: "typesafe",
              model: "jev-latest",
              answers: { related: { type: "bool", probability: 0.4 }, respond: { type: "bool", probability: 0.6 } },
              stopReason: "stop",
              timestamp: 0,
            };
          },
        } as unknown as Models,
        () => "",
      )!;
    expect(await classifier(["text", "image"]).judge(input)).toEqual({ related: 0.4, respond: 0.6 });
    expect(asked!.images?.map((image) => image.mimeType)).toEqual(["image/png"]);
    expect((asked!.state.place_view as { files: unknown[] }[])[0]!.files).toEqual([{ name: "tiny.png" }, { name: "shot.png", shown_as_image: 1 }]);
    await classifier(["text"]).judge(input);
    expect(asked!.images).toBeUndefined();
    expect((asked!.state.place_view as { files: unknown[] }[])[0]!.files).toEqual([{ name: "tiny.png" }, { name: "shot.png" }]);

    let sent: Context | undefined;
    const chat = createJudge(
      "main",
      {
        getModel: () => ({ id: "m", provider: "p", api: "x", input: ["text", "image"], reasoning: false, contextWindow: 1000 }),
        refresh: async () => {},
        completeSimple: async (_model: unknown, context: Context) => {
          sent = context;
          return { role: "assistant", content: [{ type: "text", text: '{"related": 0.9, "respond": 0.8}' }], stopReason: "stop" };
        },
      } as unknown as Models,
      () => "p/m",
    )!;
    expect(await chat.judge(input)).toEqual({ related: 0.9, respond: 0.8 });
    const content = sent!.messages[0]!.content as { type: string }[];
    expect(content.map((part) => part.type)).toEqual(["text", "image"]);
  });

  const MiB = 1024 * 1024;
  const answered: ClassifierResult = {
    api: "typesafe-system-one",
    provider: "nace",
    model: "drex-latest",
    answers: { related: { type: "bool", probability: 0.4 }, respond: { type: "bool", probability: 0.6 } },
    stopReason: "stop",
    timestamp: 0,
  };
  const statedClassifier = (inputLimits: object | undefined, onAsk: (context: ClassifierContext) => void, contextWindow = 262_144) =>
    createJudge(
      "nace/drex-latest",
      {
        getModelOfType: () => ({ type: "classifier", id: "drex-latest", provider: "nace", api: "typesafe-system-one", input: ["text", "image"], contextWindow, inputLimits }),
        refresh: async () => {},
        classify: async (_model: unknown, context: ClassifierContext): Promise<ClassifierResult> => {
          onAsk(context);
          return answered;
        },
      } as unknown as Models,
      () => "",
    )!;
  const DREX_LIMITS = { maxRequestBytes: 4 * MiB, images: { maxPerRequest: 8, resize: { maxWidth: 1280, maxHeight: 1280, maxBytes: 3 * MiB, jpegQuality: 80 } } };

  it("gives a classifier that states its limits its images within them as PNG or JPEG, also one smaller than TypeSafe takes; one that states none gets TypeSafe's", async () => {
    const shot = join(dir, "shot-noisy.png");
    const icon = join(dir, "icon-small.png");
    const gif = join(dir, "still.gif");
    await writeFile(shot, noisyPng(1568, 900));
    await writeFile(icon, png(100, 100));
    await writeFile(gif, animatedGif(1).file);
    const input: JudgeInput = {
      ...INPUT,
      placeView: [
        { id: "m1", new: true, time: "2026-12-02 10:14", author: "Ann", text: "see", files: [{ name: "shot.png", image: 0 }, { name: "icon.png", image: 1 }, { name: "still.gif", image: 2 }] },
      ],
      images: [{ path: shot, type: "image/png" }, { path: icon, type: "image/png" }, { path: gif, type: "image/gif" }],
    };
    let asked: ClassifierContext | undefined;
    const drex = statedClassifier(DREX_LIMITS, (context) => (asked = context));
    expect(await drex.fits!(input)).toBe(true);
    expect(await drex.judge(input)).toEqual({ related: 0.4, respond: 0.6 });
    const sent = asked!.images!.map((image) => ({ mimeType: image.mimeType, base64: image.data.length, ...imageSize(Buffer.from(image.data, "base64")) }));
    expect(sent).toHaveLength(3);
    for (const image of sent) {
      expect(["image/png", "image/jpeg"]).toContain(image.mimeType);
      expect(image.base64).toBeLessThanOrEqual(3 * MiB);
      expect(Math.max(image.width!, image.height!)).toBeLessThanOrEqual(1280);
    }
    expect([sent[1]!.width, sent[1]!.height]).toEqual([100, 100]);
    expect(Buffer.byteLength(JSON.stringify(asked))).toBeLessThanOrEqual(4 * MiB);

    await statedClassifier(undefined, (context) => (asked = context)).judge(input);
    expect(asked!.images!.map((image) => [image.mimeType, ...size(image.data)])).toEqual([["image/png", 1568, 900]]);
  });

  it("keeps a judge's request within the size and the number of images its model states, for a classifier and for the chat model", async () => {
    const shots = await Promise.all(
      [1, 2, 3].map(async (n) => {
        const path = join(dir, `noisy-${n}.png`);
        await writeFile(path, noisyPng(1000, 1000));
        return { path, type: "image/png" };
      }),
    );
    const withShots: JudgeInput = {
      ...INPUT,
      placeView: [{ id: "m1", new: true, time: "2026-12-02 10:14", author: "Ann", text: "see", files: shots.map((_, image) => ({ name: `noisy-${image}.png`, image })) }],
      images: shots,
    };
    let asked: ClassifierContext | undefined;
    const drex = statedClassifier(DREX_LIMITS, (context) => (asked = context));
    expect(await drex.fits!(withShots)).toBe(true);
    await drex.judge(withShots);
    expect(asked!.images!.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(asked))).toBeLessThanOrEqual(4 * MiB);

    await statedClassifier({ images: { maxPerRequest: 2 } }, (context) => (asked = context)).judge(withShots);
    expect(asked!.images).toHaveLength(2);

    const long: JudgeInput = { ...INPUT, placeView: [{ id: "m1", new: true, time: "2026-12-02 10:14", author: "Ann", text: "a".repeat(4 * MiB) }] };
    expect(await statedClassifier(undefined, () => {}, 10_000_000).fits!(long)).toBe(true);
    expect(await statedClassifier({ maxRequestBytes: 4 * MiB }, () => {}, 10_000_000).fits!(long)).toBe(false);
    let sent: Context | undefined;
    const chat = (inputLimits: object) =>
      createJudge(
        "main",
        {
          getModel: () => ({ id: "g", provider: "google", api: "google-generative-ai", input: ["text", "image"], reasoning: false, contextWindow: 10_000_000, inputLimits }),
          refresh: async () => {},
          completeSimple: async (_model: unknown, context: Context) => {
            sent = context;
            return { role: "assistant", content: [{ type: "text", text: '{"related": 0.1, "respond": 0.1}' }], stopReason: "stop" };
          },
        } as unknown as Models,
        () => "google/g",
      )!;
    expect(await chat({}).fits!(long)).toBe(true);
    expect(await chat({ maxRequestBytes: 4 * MiB }).fits!(long)).toBe(false);

    const quoted: JudgeInput = { ...INPUT, placeView: [{ id: "m1", new: true, time: "2026-12-02 10:14", author: "Ann", text: '"'.repeat(300_000) }] };
    await chat({ maxRequestBytes: MiB }).judge(quoted);
    expect(Buffer.byteLength(JSON.stringify(sent))).toBeGreaterThan(MiB);
    expect(await chat({ maxRequestBytes: MiB }).fits!(quoted)).toBe(false);
  });
});
