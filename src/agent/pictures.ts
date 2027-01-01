import { readFile } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import { CALL_PICTURE } from "../core/channel.ts";

const NEWEST = 40;

const MENTIONED = /"(The call right now|New on screen, |On screen now, )/;

const LEFT: TextContent = { type: "text", text: "(A picture was here; it has left your context.)" };

export interface CallPictures {
  readonly folder: string;
  unkept(name: string): Uint8Array | undefined;
}

interface Named {
  readonly of: string;
  readonly picture: string;
}

const named = (line: string): Named[] => {
  const found = CALL_PICTURE.exec(line);
  return found ? [{ of: found[1]!, picture: found[2]! }] : [];
};

const textsOf = (message: Message): string[] => {
  if (message.role === "assistant" || message.role === "system") return [];
  return typeof message.content === "string" ? [message.content] : message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
};

function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value !== null && typeof value === "object" ? Object.values(value).flatMap(stringsIn) : [];
}

function answerOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function callPicturesIn(message: Message): Named[] {
  if (message.role === "user") return textsOf(message).flatMap((text) => (text.startsWith("[wake] ") || text.startsWith("[new events] ") ? text.split("\n").flatMap(named) : []));
  if (message.role === "toolResult" && message.toolName === "call") return textsOf(message).flatMap((text) => (MENTIONED.test(text) ? stringsIn(answerOf(text)).flatMap(named) : []));
  return [];
}

const imagesIn = (message: Message) => (message.role === "user" || message.role === "toolResult") && typeof message.content !== "string" ? message.content.filter((part) => part.type === "image").length : 0;

function newestOfStep(found: readonly (readonly Named[])[], messages: readonly Message[], index: number): Named[] {
  const later = new Set<string>();
  for (let next = index + 1; next < messages.length && messages[next]!.role !== "assistant"; next++) for (const { of } of found[next]!) later.add(of);
  return found[index]!.filter(({ of }) => !later.has(of));
}

async function bytesOf(picture: string, { folder, unkept }: CallPictures): Promise<Uint8Array | undefined> {
  if (!isAbsolute(picture)) return unkept(picture);
  const inside = relative(folder, picture);
  return inside && !inside.startsWith("..") && !isAbsolute(inside) ? readFile(picture).catch(() => undefined) : undefined;
}

export async function withPictures(messages: readonly Message[], from: CallPictures): Promise<readonly Message[] | undefined> {
  const found = messages.map(callPicturesIn);
  const calls = messages.map((_, index) => newestOfStep(found, messages, index));
  const count = messages.reduce((sum, message, index) => sum + imagesIn(message) + calls[index]!.length, 0);
  const hidden = Math.max(0, Math.floor(count / NEWEST) - 1) * NEWEST;
  let seen = 0;
  const stays = () => seen++ >= hidden;
  const plans = messages.map((message, index) => {
    if (message.role !== "user" && message.role !== "toolResult") return undefined;
    const own = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
    const kept = own.map((part) => (part.type !== "image" || stays() ? part : LEFT));
    const attached = calls[index]!.filter(stays).map(({ picture }) => picture);
    return { own, kept, attached };
  });
  let changed = false;
  const shown = await Promise.all(
    messages.map(async (message, index): Promise<Message> => {
      const plan = plans[index];
      if (!plan) return message;
      const images = (await Promise.all(plan.attached.map((picture) => bytesOf(picture, from)))).flatMap((bytes): ImageContent[] => (bytes ? [{ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: "image/jpeg" }] : []));
      if (images.length === 0 && plan.kept.every((part, at) => part === plan.own[at])) return message;
      changed = true;
      return { ...message, content: [...plan.kept, ...images] } as Message;
    }),
  );
  return changed ? shown : undefined;
}
