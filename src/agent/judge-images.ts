// Images for the judge's model, prepared as TypeSafe's Jev takes them (https://docs.typesafe.ai/images.md): PNG or JPEG,
// 280 to 1568 pixels on each side, upright (the service does not apply EXIF orientation), re-encoded (no progressive
// JPEG, no metadata). An image that cannot be made so is not given: its file stays in the input as facts.
import { readFile } from "node:fs/promises";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { JudgeImageFile } from "../core/judge.ts";

/** The longest side an image is given at. */
const MAX_SIDE = 1568;
/** The shortest side an image may have: smaller ones are refused, not enlarged. */
const MIN_SIDE = 280;
/** A file larger than this is not read. */
const MAX_FILE_BYTES = 16 * 1024 * 1024;

let compiled: Promise<WebAssembly.Module> | undefined;

/** pi's image library, compiled once. */
async function images() {
  const lib = await import("@earendil-works/pi-images");
  compiled ??= readFile(new URL(import.meta.resolve("@earendil-works/pi-images/pi-images.wasm"))).then((bytes) => lib.compileImages(bytes));
  return { lib, module: await compiled };
}

/** Each file as an image the judge's model takes, or undefined for one that cannot be given. Never rejects. */
export async function judgeImages(files: readonly JudgeImageFile[]): Promise<(ImageContent | undefined)[]> {
  if (files.length === 0) return [];
  let job: (Job & { close(): void }) | undefined;
  try {
    const { lib, module } = await images();
    job = await lib.openImageJob(module);
    const out: (ImageContent | undefined)[] = [];
    for (const file of files) out.push(await prepare(job, file).catch(() => undefined));
    return out;
  } catch {
    return files.map(() => undefined);
  } finally {
    job?.close();
  }
}

type Job = Parameters<typeof prepareBytes>[0];

async function prepare(job: Job, file: JudgeImageFile): Promise<ImageContent | undefined> {
  const bytes = new Uint8Array(await readFile(file.path));
  if (bytes.byteLength > MAX_FILE_BYTES) return undefined;
  const direct = prepareBytes(job, bytes);
  if (direct !== undefined) return direct;
  // A format pi's image library does not read, such as TIFF: through pi's PNG conversion first.
  const { convertToPng } = await import("@earendil-works/pi-coding-agent");
  const png = await convertToPng(Buffer.from(bytes).toString("base64"), "application/octet-stream");
  return png ? prepareBytes(job, new Uint8Array(Buffer.from(png.data, "base64"))) : undefined;
}

/** The bytes fitted, upright, and encoded: PNG stays PNG, the rest becomes JPEG. */
function prepareBytes(
  job: { fit(bytes: Uint8Array, w: number, h: number, orientation: number): { width: number; height: number } | undefined; png(): Uint8Array | undefined; jpeg(quality: number): Uint8Array | undefined },
  bytes: Uint8Array,
): ImageContent | undefined {
  const fitted = job.fit(bytes, MAX_SIDE, MAX_SIDE, exifOrientation(bytes));
  if (!fitted || fitted.width < MIN_SIDE || fitted.height < MIN_SIDE) return undefined;
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const encoded = isPng ? job.png() : job.jpeg(85);
  if (!encoded) return undefined;
  return { type: "image", mimeType: isPng ? "image/png" : "image/jpeg", data: Buffer.from(encoded).toString("base64") };
}

/** A JPEG's EXIF orientation (1 to 8), or 1. */
export function exifOrientation(bytes: Uint8Array): number {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    const length = view.getUint16(at + 2);
    if (marker === 0xda) break;
    // APP1 with "Exif\0\0".
    if (marker === 0xe1 && at + 10 <= bytes.length && view.getUint32(at + 4) === 0x45786966) {
      const tiff = at + 10;
      if (tiff + 8 > bytes.length) return 1;
      const little = view.getUint16(tiff) === 0x4949;
      const ifd = tiff + view.getUint32(tiff + 4, little);
      if (ifd + 2 > bytes.length) return 1;
      const count = view.getUint16(ifd, little);
      for (let i = 0; i < count; i++) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > bytes.length) return 1;
        if (view.getUint16(entry, little) === 0x0112) {
          const value = view.getUint16(entry + 8, little);
          return value >= 1 && value <= 8 ? value : 1;
        }
      }
      return 1;
    }
    at += 2 + length;
  }
  return 1;
}
