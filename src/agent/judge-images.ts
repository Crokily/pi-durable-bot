/*
 * TypeSafe's Jev takes images (https://docs.typesafe.ai/images.md) as PNG or JPEG, 280 to 1568 pixels on each side,
 * upright (the service does not apply EXIF orientation), re-encoded (no progressive JPEG, no metadata).
 */
import { readFile } from "node:fs/promises";
import type { ImageContent } from "@earendil-works/pi-ai";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import type { ImageLimits } from "@earendil-works/pi-durable/tools";
import type { JudgeImageFile } from "../core/judge.ts";
import { photonImages } from "./photon.ts";

const MAX_SIDE = 1568;
const MIN_SIDE = 280;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_PIXELS = 40_000_000;
const MAX_PNG_BASE64_LENGTH = 6 * 1024 * 1024;

export interface PreparedImage {
  readonly image: ImageContent;
  readonly width: number;
  readonly height: number;
}

let compiled: Promise<WebAssembly.Module> | undefined;

async function images() {
  const lib = await import("@earendil-works/pi-images");
  compiled ??= readFile(new URL(import.meta.resolve("@earendil-works/pi-images/pi-images.wasm"))).then((bytes) => lib.compileImages(bytes));
  return { lib, module: await compiled };
}

export async function judgeImages(files: readonly JudgeImageFile[]): Promise<(PreparedImage | undefined)[]> {
  if (files.length === 0) return [];
  let job: (Job & { close(): void }) | undefined;
  try {
    const { lib, module } = await images();
    job = await lib.openImageJob(module);
    const out: (PreparedImage | undefined)[] = [];
    for (const file of files) out.push(await prepare(job, file).catch(() => undefined));
    return out;
  } catch {
    return files.map(() => undefined);
  } finally {
    job?.close();
  }
}

export async function modelImages(files: readonly JudgeImageFile[], limits: ImageLimits, types?: readonly string[]): Promise<(PreparedImage | undefined)[]> {
  const out: (PreparedImage | undefined)[] = [];
  for (const file of files) out.push(await fitted(file, limits, types).catch(() => undefined));
  return out;
}

async function fitted(file: JudgeImageFile, limits: ImageLimits, types: readonly string[] | undefined): Promise<PreparedImage | undefined> {
  const bytes = new Uint8Array(await readFile(file.path));
  if (bytes.byteLength > MAX_FILE_BYTES) return undefined;
  const size = imageSize(bytes);
  if (!size || size.width * size.height > MAX_PIXELS) return undefined;
  let result = await fitImage(bytes, file.type ?? "application/octet-stream", limits, await photonImages());
  if (result.kind === "fitted" && types && !types.includes(result.image.mimeType)) {
    const { convertToPng } = await import("@earendil-works/pi-coding-agent");
    const png = await convertToPng(result.image.data, result.image.mimeType);
    if (!png) return undefined;
    result = await fitImage(new Uint8Array(Buffer.from(png.data, "base64")), png.mimeType, limits, await photonImages());
  }
  if (result.kind !== "fitted") return undefined;
  const sent = imageSize(Buffer.from(result.image.data, "base64"));
  return sent && { image: result.image, ...sent };
}

type Job = Parameters<typeof prepareBytes>[0];

async function prepare(job: Job, file: JudgeImageFile): Promise<PreparedImage | undefined> {
  const bytes = new Uint8Array(await readFile(file.path));
  if (bytes.byteLength > MAX_FILE_BYTES) return undefined;
  const size = imageSize(bytes);
  if (!size || size.width * size.height > MAX_PIXELS) return undefined;
  const direct = prepareBytes(job, bytes);
  if (direct !== "not read") return direct;
  const { convertToPng } = await import("@earendil-works/pi-coding-agent");
  const png = await convertToPng(Buffer.from(bytes).toString("base64"), "application/octet-stream");
  if (!png) return undefined;
  const converted = prepareBytes(job, new Uint8Array(Buffer.from(png.data, "base64")));
  return converted === "not read" ? undefined : converted;
}

function prepareBytes(
  job: { fit(bytes: Uint8Array, w: number, h: number, orientation: number): { width: number; height: number } | undefined; png(): Uint8Array | undefined; jpeg(quality: number): Uint8Array | undefined },
  bytes: Uint8Array,
): PreparedImage | undefined | "not read" {
  const fitted = job.fit(bytes, MAX_SIDE, MAX_SIDE, exifOrientation(bytes));
  if (!fitted) return "not read";
  if (fitted.width < MIN_SIDE || fitted.height < MIN_SIDE) return undefined;
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const png = isPng ? job.png() : undefined;
  const data = png ? Buffer.from(png).toString("base64") : undefined;
  if (data !== undefined && data.length <= MAX_PNG_BASE64_LENGTH) return { image: { type: "image", mimeType: "image/png", data }, width: fitted.width, height: fitted.height };
  const jpeg = job.jpeg(85);
  if (!jpeg) return undefined;
  return { image: { type: "image", mimeType: "image/jpeg", data: Buffer.from(jpeg).toString("base64") }, width: fitted.width, height: fitted.height };
}

export function imageSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const has = (n: number) => bytes.length >= n;
  const ascii = (at: number, text: string) => has(at + text.length) && [...text].every((ch, i) => bytes[at + i] === ch.charCodeAt(0));
  if (ascii(1, "PNG") && has(24)) return { width: view.getUint32(16), height: view.getUint32(20) };
  if (ascii(0, "GIF8") && has(10)) return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  if (ascii(0, "BM") && has(26)) return { width: Math.abs(view.getInt32(18, true)), height: Math.abs(view.getInt32(22, true)) };
  if (ascii(0, "RIFF") && ascii(8, "WEBP") && has(30)) {
    if (ascii(12, "VP8X")) return { width: 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)), height: 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) };
    if (ascii(12, "VP8 ")) return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    if (ascii(12, "VP8L")) {
      const bits = view.getUint32(21, true);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
    return undefined;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (const { marker, at } of jpegSegments(bytes)) {
      // Start of frame is 0xc0 to 0xcf but DHT, JPG and DAC; its header holds its length, the precision, the height, the width (ITU-T T.81 Table B.1, B.2.2): https://www.w3.org/Graphics/JPEG/itu-t81.pdf
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return at + 7 <= bytes.length ? { width: view.getUint16(at + 5), height: view.getUint16(at + 3) } : undefined;
      }
    }
    return undefined;
  }
  if ((ascii(0, "II") || ascii(0, "MM")) && has(8)) {
    const little = bytes[0] === 0x49;
    const ifd = view.getUint32(4, little);
    if (ifd + 2 > bytes.length) return undefined;
    let width: number | undefined;
    let height: number | undefined;
    for (let i = 0; i < view.getUint16(ifd, little); i++) {
      const entry = ifd + 2 + i * 12;
      if (entry + 12 > bytes.length) break;
      const tag = view.getUint16(entry, little);
      const value = view.getUint16(entry + 2, little) === 3 ? view.getUint16(entry + 8, little) : view.getUint32(entry + 8, little);
      if (tag === 256) width = value;
      if (tag === 257) height = value;
    }
    return width && height ? { width, height } : undefined;
  }
  return undefined;
}

// Fill bytes (0xff) may come before a JPEG marker, and RSTn and TEM have no length (ITU-T T.81 B.1.1.2, Table B.1): https://www.w3.org/Graphics/JPEG/itu-t81.pdf
function* jpegSegments(bytes: Uint8Array): Generator<{ marker: number; at: number }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 2;
  while (at < bytes.length && bytes[at] === 0xff) {
    while (at < bytes.length && bytes[at] === 0xff) at++;
    const marker = bytes[at++];
    if (marker === undefined || marker === 0xd9 || marker === 0xda) return;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (at + 2 > bytes.length) return;
    yield { marker, at };
    at += view.getUint16(at);
  }
}

export function exifOrientation(bytes: Uint8Array): number {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const { marker, at } of jpegSegments(bytes)) {
    // Exif data is an APP1 segment that starts with "Exif\0\0": https://www.cipa.jp/std/documents/e/DC-008-2012_E.pdf
    if (marker !== 0xe1 || at + 8 > bytes.length || view.getUint32(at + 2) !== 0x45786966) continue;
    const tiff = at + 8;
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
  return 1;
}
