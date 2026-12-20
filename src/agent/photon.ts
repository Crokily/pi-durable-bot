import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";

let images: Promise<ImageProcessor> | undefined;

export const photonImages = () =>
  (images ??= createNodePhotonImages().then((photon) => ({ prepare: (bytes, mimeType, limits) => photon.prepare(firstFrame(bytes), mimeType, limits) })));

// OpenAI takes non-animated GIFs only (https://developers.openai.com/api/docs/guides/images-vision#image-input-requirements).
// Block layout from the GIF89a specification (https://www.w3.org/Graphics/GIF/spec-gif89a.txt), sections 15 to 27.
const GIF_EXTENSION = 0x21;
const GIF_IMAGE = 0x2c;
const GIF_TRAILER = 0x3b;

function firstFrame(bytes: Uint8Array): Uint8Array {
  if (Buffer.from(bytes.subarray(0, 4)).toString("latin1") !== "GIF8") return bytes;
  let at = 13 + colorTableBytes(bytes[10] ?? 0);
  let firstEnd: number | undefined;
  while (at < bytes.length) {
    if (bytes[at] === GIF_EXTENSION) at = afterSubBlocks(bytes, at + 2);
    else if (bytes[at] !== GIF_IMAGE) return bytes;
    else if (firstEnd !== undefined) return Buffer.concat([bytes.subarray(0, firstEnd), Uint8Array.of(GIF_TRAILER)]);
    else at = firstEnd = afterSubBlocks(bytes, at + 11 + colorTableBytes(bytes[at + 9] ?? 0));
  }
  return bytes;
}

const colorTableBytes = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);

function afterSubBlocks(bytes: Uint8Array, at: number): number {
  while (at < bytes.length && bytes[at] !== 0) at += bytes[at]! + 1;
  return at + 1;
}
