import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export const TOKEN = "EAAG-test-token-that-must-not-leak";
export const APP_SECRET = "test-app-secret";
export const PHONE_ID = "123456789012345";
export const VERIFY_TOKEN = "test-verify-token";
export const WA = "5511999999999";
export const BSUID = "BR.13491208655302741918";

export interface Call {
  method: string;
  path: string;
  body: Record<string, any>;
  authorization: string | undefined;
}

type Answer = { status?: number; json?: unknown; bytes?: Uint8Array; hang?: boolean; after?: Promise<void> };

export async function fakeWhatsApp() {
  const calls: Call[] = [];
  const files = new Map<string, Uint8Array>();
  const scripted: Answer[] = [];
  let nextMessage = 1;

  const answer = (call: Call): Answer => {
    const next = scripted.shift();
    if (next) return next;
    const pathname = call.path.split("?")[0]!;
    if (call.method === "GET" && pathname === `/v25.0/${PHONE_ID}`) return { json: { id: PHONE_ID, display_phone_number: "+55 11 99999-9999", verified_name: "Pots" } };
    if (call.method === "POST" && /^\/v25\.0\/\d+\/messages$/.test(pathname)) {
      const to = call.body.to ?? call.body.recipient;
      if (typeof call.body.type === "string" && call.body.status === undefined && (typeof to !== "string" || !/^(\+?[\d\s().-]+|[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]+)$/.test(to))) {
        return { status: 400, json: { error: { message: "(#100) Invalid parameter", code: 100, error_data: { details: "Missing or invalid recipient" } } } };
      }
      const contact = call.body.to !== undefined ? { input: to, wa_id: to } : { input: to, user_id: to };
      if (call.body.type === "text") return { json: { messaging_product: "whatsapp", contacts: [contact], messages: [{ id: `wamid.out.${nextMessage++}` }] } };
      if (call.body.type === "reaction") return { json: { messaging_product: "whatsapp", messages: [{ id: `wamid.reaction.${nextMessage++}` }] } };
      if (call.body.status === "read") return { json: { success: true } };
      if (typeof call.body.type === "string") return { json: { messaging_product: "whatsapp", messages: [{ id: `wamid.out.${nextMessage++}` }] } };
      return { status: 400, json: { error: { message: "Unsupported message type", code: 100 } } };
    }
    const media = /^\/v25\.0\/([^/?]+)$/.exec(pathname)?.[1];
    if (call.method === "GET" && media) return { json: { url: `${base}/media/${media}`, mime_type: "image/jpeg", file_size: files.get(media)?.length ?? 0, id: media } };
    const file = /^\/media\/(.+)$/.exec(pathname)?.[1];
    if (call.method === "GET" && file) return { bytes: files.get(file) ?? new Uint8Array(), status: 200 };
    return { status: 404, json: { error: { message: `no route ${call.method} ${call.path}`, code: 100 } } };
  };

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(request.url ?? "/", "http://localhost");
      const call: Call = {
        method: request.method ?? "GET",
        path: `${url.pathname}${url.search}`,
        body: raw.length ? (JSON.parse(raw.toString("utf8")) as Record<string, any>) : {},
        authorization: request.headers.authorization,
      };
      calls.push(call);
      const result = answer(call);
      if (result.hang) return;
      await result.after;
      response.writeHead(result.status ?? 200, { "content-type": result.bytes ? "application/octet-stream" : "application/json" });
      response.end(result.bytes ?? JSON.stringify(result.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url: base,
    calls,
    script(answer: Answer) {
      scripted.push(answer);
    },
    file(id: string, bytes: Uint8Array) {
      files.set(id, bytes);
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function textMessage(text: string, options: { id?: string; replyTo?: string; at?: number } = {}) {
  return {
    message: {
      id: options.id ?? "wamid.in.1",
      from: WA,
      timestamp: String(Math.floor((options.at ?? 1793080400000) / 1000)),
      type: "text",
      text: { body: text },
      ...(options.replyTo ? { context: { id: options.replyTo } } : {}),
    },
    contact: { wa_id: WA, profile: { name: "Alice" } },
  };
}

export function reactionMessage(messageId: string, emoji: string) {
  return {
    message: { id: `wamid.reaction.${messageId}.${emoji}`, from: WA, timestamp: "1793080400", type: "reaction", reaction: { message_id: messageId, emoji } },
    contact: { wa_id: WA, profile: { name: "Alice" } },
  };
}

export function imageMessage(mediaId: string, caption: string) {
  return {
    message: { id: `wamid.image.${mediaId}`, from: WA, timestamp: "1793080400", type: "image", image: { id: mediaId, mime_type: "image/jpeg", caption } },
    contact: { wa_id: WA, profile: { name: "Alice" } },
  };
}

export function webhook(messages: { message: Record<string, unknown>; contact?: Record<string, unknown> }[], phoneNumberId = PHONE_ID) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "102290129340398",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "5511999999999", phone_number_id: phoneNumberId },
              contacts: messages.map((entry) => entry.contact ?? { wa_id: WA, profile: { name: "Alice" } }),
              messages: messages.map((entry) => entry.message),
            },
          },
        ],
      },
    ],
  };
}

export function changes(...changes: { field: string; value: Record<string, unknown> }[]) {
  return { object: "whatsapp_business_account", entry: [{ id: "102290129340398", changes }] };
}

export function statusUpdate(...statuses: Record<string, unknown>[]) {
  return changes({
    field: "messages",
    value: {
      messaging_product: "whatsapp",
      metadata: { display_phone_number: "5511999999999", phone_number_id: PHONE_ID },
      contacts: [{ wa_id: WA, profile: { name: "Alice" } }],
      statuses: statuses.map((status) => ({ id: "wamid.out.1", timestamp: "1793080400", recipient_id: WA, ...status })),
    },
  });
}

export function signature(body: string, secret = APP_SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}
