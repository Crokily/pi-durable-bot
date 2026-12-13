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

/** A classifier judge whose service answers with this status and error, as pi gives them. */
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

/** A solid PNG of this size. */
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

function crc32(bytes: Buffer): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** An uncompressed RGB TIFF of this size, little-endian, one strip. */
function tiff(width: number, height: number): Buffer {
  const entries: [number, number, number, number][] = [
    [256, 3, 1, width],
    [257, 3, 1, height],
    [258, 3, 3, 0], // bits per sample: offset filled below
    [259, 3, 1, 1],
    [262, 3, 1, 2],
    [273, 4, 1, 0], // strip offset: filled below
    [277, 3, 1, 3],
    [278, 3, 1, height],
    [279, 4, 1, width * height * 3],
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
    const v = tag === 258 ? bitsAt : tag === 273 ? dataAt : value;
    if (type === 3 && count === 1) out.writeUInt16LE(v, at + 8);
    else out.writeUInt32LE(v, at + 8);
  });
  out.writeUInt32LE(0, ifdAt + 2 + entries.length * 12);
  for (let i = 0; i < 3; i++) out.writeUInt16LE(8, bitsAt + i * 2);
  return out;
}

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
      // Fitted into 1568 a side, it is 1568 x 156: under 280 on one side.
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
    // Only the headers: a decoder would fail on them, so it is the size that refuses them.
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
    // Any number of 0xff may come before a marker.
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
    // APP1 "Exif\0\0", little-endian TIFF, one IFD entry: orientation 6 (turned a quarter to the right).
    const app1 = Buffer.from([
      0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x12, 0x01, 0x03, 0x00, 0x01, 0x00,
      0x00, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    const path = join(dir, "turned.jpg");
    await writeFile(path, Buffer.concat([plain.subarray(0, 2), app1, plain.subarray(2)]));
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
    // A quarter of a window this small is left for the answer.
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
    // A chat model with a small window leaves at most a quarter of it.
    expect(fitsModel("a".repeat(6_000), [], 4_096)).toBe(true);
  });

  it("reads a JPEG's EXIF orientation, so the image is given upright", () => {
    // SOI, then APP1 "Exif\0\0" with a little-endian TIFF header and one IFD entry: orientation 6.
    const exif = Buffer.from([
      0xff, 0xd8, 0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x12, 0x01, 0x03,
      0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    expect(exifOrientation(exif)).toBe(6);
    expect(exifOrientation(png(10, 10))).toBe(1);
    expect(exifOrientation(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2]))).toBe(1);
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
});
