import { readFile } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import type { ImageContent, Message, UserMessage } from "@earendil-works/pi-ai";

const NEWEST = 40;

const MARK = /^The call right now: (.+?\.jpg)(?: \(no file.*\))?$/m;

export const callPictureLine = (picture: string) => `The call right now: ${picture}${isAbsolute(picture) ? "" : " (no file: sound and picture of this call are not kept)"}`;

export interface CallPictures {
  readonly folder: string;
  unkept(name: string): Uint8Array | undefined;
}

function pictureOf(message: Message): string | undefined {
  if (message.role !== "user") return undefined;
  const texts = typeof message.content === "string" ? [message.content] : message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  for (const text of texts) {
    if (!text.startsWith("[wake] ") && !text.startsWith("[new events] ")) continue;
    const picture = MARK.exec(text)?.[1];
    if (picture) return picture;
  }
  return undefined;
}

function hasNewerInSameStep(messages: readonly Message[], index: number): boolean {
  for (let next = index + 1; next < messages.length && messages[next]!.role !== "assistant"; next++) if (pictureOf(messages[next]!)) return true;
  return false;
}

async function bytesOf(picture: string, { folder, unkept }: CallPictures): Promise<Uint8Array | undefined> {
  if (!isAbsolute(picture)) return unkept(picture);
  const inside = relative(folder, picture);
  return inside && !inside.startsWith("..") && !isAbsolute(inside) ? readFile(picture).catch(() => undefined) : undefined;
}

export async function withCallPictures(messages: readonly Message[], from: CallPictures): Promise<readonly Message[] | undefined> {
  const pictures = messages.map((message, index) => (hasNewerInSameStep(messages, index) ? undefined : pictureOf(message)));
  const count = pictures.filter((picture) => picture !== undefined).length;
  if (count === 0) return undefined;
  const hidden = Math.max(0, Math.floor(count / NEWEST) - 1) * NEWEST;
  let seen = 0;
  return Promise.all(
    messages.map(async (message, index): Promise<Message> => {
      const picture = pictures[index];
      if (picture === undefined || seen++ < hidden) return message;
      const bytes = await bytesOf(picture, from);
      if (!bytes) return message;
      const user = message as UserMessage;
      const image: ImageContent = { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: "image/jpeg" };
      return { ...user, content: [...(typeof user.content === "string" ? [{ type: "text" as const, text: user.content }] : user.content), image] };
    }),
  );
}
