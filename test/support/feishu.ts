import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type WebSocket, WebSocketServer } from "ws";

// A small Feishu on this computer: the OpenAPI under /open-apis, the long connection's endpoint discovery
// (POST /callback/ws/endpoint) and its WebSocket, which speaks the SDK's pbbp2 frames (protobuf). The frames are
// encoded and decoded here by hand, from the schema in @larksuiteoapi/node-sdk's lib/index.js, so the real WSClient
// connects, takes events and acks them as it does with Feishu.

/** A request the fake got. */
export interface FakeRequest {
  method: string;
  /** The path, without the query. */
  path: string;
  query: URLSearchParams;
  /** Parsed JSON, or the raw text of another body (a multipart upload). */
  body: any;
  auth: string | undefined;
  type: string | undefined;
}

/** An answer with a status other than 200, for example new Reply(400, { code: 230002, msg: "bot not in chat" }). */
export class Reply {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Record<string, string>;

  constructor(status: number, body?: unknown, headers: Record<string, string> = {}) {
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

/** Bytes to send as they are, with a content type: a file's content. */
export class Bytes {
  readonly data: Uint8Array;
  readonly type: string;

  constructor(data: Uint8Array, type = "application/octet-stream") {
    this.data = data;
    this.type = type;
  }
}

/** An answer that starts, HTTP 200 with the first part of a JSON body, and then never goes on. */
export class Stall {
  readonly head: string;

  constructor(head: string) {
    this.head = head;
  }
}

type Answer = (request: FakeRequest, match: RegExpExecArray) => unknown;

interface Header {
  key: string;
  value: string;
}

interface Frame {
  SeqID: number;
  LogID: number;
  service: number;
  method: number;
  headers: Header[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  LogIDNew?: string;
}

// ---- pbbp2, by hand ----

function varint(value: number): number[] {
  const out: number[] = [];
  let v = BigInt(value);
  if (v < 0n) v += 1n << 64n;
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return out;
}

function bytesField(field: number, data: Uint8Array): number[] {
  return [...varint((field << 3) | 2), ...varint(data.length), ...data];
}

function encodeHeader(header: Header): Uint8Array {
  const text = new TextEncoder();
  return Uint8Array.from([...bytesField(1, text.encode(header.key)), ...bytesField(2, text.encode(header.value))]);
}

function encodeFrame(frame: Frame): Uint8Array {
  const text = new TextEncoder();
  const out = [...varint(1 << 3), ...varint(frame.SeqID), ...varint(2 << 3), ...varint(frame.LogID), ...varint(3 << 3), ...varint(frame.service), ...varint(4 << 3), ...varint(frame.method)];
  for (const header of frame.headers) out.push(...bytesField(5, encodeHeader(header)));
  if (frame.payloadEncoding !== undefined) out.push(...bytesField(6, text.encode(frame.payloadEncoding)));
  if (frame.payloadType !== undefined) out.push(...bytesField(7, text.encode(frame.payloadType)));
  if (frame.payload !== undefined) out.push(...bytesField(8, frame.payload));
  if (frame.LogIDNew !== undefined) out.push(...bytesField(9, text.encode(frame.LogIDNew)));
  return Uint8Array.from(out);
}

/** The fields of a protobuf message: field number, wire type, and a number or bytes. */
function fields(data: Uint8Array): { field: number; value: number | Uint8Array }[] {
  const out: { field: number; value: number | Uint8Array }[] = [];
  let at = 0;
  const readVarint = () => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      const byte = data[at++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) break;
      shift += 7n;
    }
    return result;
  };
  while (at < data.length) {
    const tag = Number(readVarint());
    const wire = tag & 7;
    if (wire === 0) {
      let value = readVarint();
      // A negative int32, as a 64-bit varint.
      if (value >= 1n << 63n) value -= 1n << 64n;
      out.push({ field: tag >> 3, value: Number(value) });
    } else if (wire === 2) {
      const length = Number(readVarint());
      out.push({ field: tag >> 3, value: data.subarray(at, at + length) });
      at += length;
    } else throw new Error(`wire type ${wire} not used by pbbp2`);
  }
  return out;
}

function decodeFrame(data: Uint8Array): Frame {
  const text = new TextDecoder();
  const frame: Frame = { SeqID: 0, LogID: 0, service: 0, method: 0, headers: [] };
  for (const { field, value } of fields(data)) {
    if (field === 1) frame.SeqID = value as number;
    else if (field === 2) frame.LogID = value as number;
    else if (field === 3) frame.service = value as number;
    else if (field === 4) frame.method = value as number;
    else if (field === 5) {
      const header: Header = { key: "", value: "" };
      for (const part of fields(value as Uint8Array)) {
        if (part.field === 1) header.key = text.decode(part.value as Uint8Array);
        if (part.field === 2) header.value = text.decode(part.value as Uint8Array);
      }
      frame.headers.push(header);
    } else if (field === 6) frame.payloadEncoding = text.decode(value as Uint8Array);
    else if (field === 7) frame.payloadType = text.decode(value as Uint8Array);
    else if (field === 8) frame.payload = value as Uint8Array;
    else if (field === 9) frame.LogIDNew = text.decode(value as Uint8Array);
  }
  return frame;
}

/** What the client answered to an event frame: the code (200 or 500) and the data it gave back, parsed. */
export interface Ack {
  code: number;
  data?: unknown;
}

/**
 * A small Feishu. The tenant token, the bot's info and the endpoint discovery answer by themselves; tests give the
 * other answers per route. A route with no answer gets 404 with Feishu's error shape.
 */
export class FakeFeishu {
  readonly requests: FakeRequest[] = [];
  appId = "cli_a1b2c3d4e5f60718";
  appSecret = "fake-app-secret-value";
  /** The tenant token the fake gives out; tests change it to see a refresh. */
  token = "t-fake-tenant-token-1";
  /** How long a token lives, in seconds. */
  expire = 7200;
  bot = { open_id: "ou_bot", app_name: "Pots", activate_status: 2 };
  /** How many times a client opened the long connection. */
  connections = 0;
  readonly #routes: { method: string; path: RegExp; answer: Answer }[] = [];
  readonly #server: Server;
  readonly #socketServer: WebSocketServer;
  #socket?: WebSocket;
  #sequence = 0;
  readonly #acks = new Map<string, (ack: Ack) => void>();
  /** Every ack, by frame message ID, in order. */
  readonly acks: { id: string; ack: Ack }[] = [];

  private constructor(server: Server) {
    this.#server = server;
    this.#socketServer = new WebSocketServer({ server, path: "/ws" });
    this.#socketServer.on("connection", (socket) => this.#connected(socket));
  }

  static async start(): Promise<FakeFeishu> {
    let fake: FakeFeishu | undefined;
    const server = createServer((request, response) => void fake!.#http(request, response));
    fake = new FakeFeishu(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return fake;
  }

  get #origin(): string {
    return `127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  /** The base URL, as bot.json's "domain" takes it. */
  get url(): string {
    return `http://${this.#origin}`;
  }

  /** Answer requests whose method and path (anchored, after /open-apis) match. A later route wins over an earlier one. */
  route(method: string, path: string, answer: Answer): void {
    this.#routes.unshift({ method, path: new RegExp(`^${path}$`), answer });
  }

  requested(method: string, path: string): FakeRequest[] {
    const pattern = new RegExp(`^${path}$`);
    return this.requests.filter((request) => request.method === method && pattern.test(request.path));
  }

  /** Requests that count against Feishu's monthly quota: all but the token, the bot's info and contacts. */
  get counted(): FakeRequest[] {
    return this.requests.filter((request) => !/^\/(auth|contact)\//.test(request.path) && request.path !== "/bot/v3/info" && request.path !== "/callback/ws/endpoint");
  }

  get connected(): boolean {
    return this.#socket !== undefined && this.#socket.readyState === 1;
  }

  /**
   * Push an event over the long connection, as Feishu does: a data frame of type "event" with the JSON as its
   * payload. Resolves with the client's answer to that frame. parts: split the payload into this many frames.
   */
  push(event: unknown, parts = 1): Promise<Ack> {
    const socket = this.#socket;
    if (!socket) throw new Error("no long connection");
    const id = `msg-${++this.#sequence}`;
    const payload = new TextEncoder().encode(JSON.stringify(event));
    const size = Math.ceil(payload.length / parts);
    const acked = new Promise<Ack>((resolve) => this.#acks.set(id, resolve));
    for (let seq = 0; seq < parts; seq++) {
      const headers = [
        { key: "type", value: "event" },
        { key: "message_id", value: id },
        { key: "sum", value: String(parts) },
        { key: "seq", value: String(seq) },
        { key: "trace_id", value: `trace-${this.#sequence}` },
      ];
      socket.send(encodeFrame({ SeqID: this.#sequence, LogID: this.#sequence, service: 1, method: 1, headers, payload: payload.subarray(seq * size, (seq + 1) * size) }));
    }
    return acked;
  }

  /** Close the long connection from Feishu's side; the client connects again. */
  drop(): void {
    this.#socket?.terminate();
    this.#socket = undefined;
  }

  async close(): Promise<void> {
    for (const client of this.#socketServer.clients) client.terminate();
    this.#socketServer.close();
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #connected(socket: WebSocket): void {
    this.connections++;
    this.#socket = socket;
    socket.on("message", (data: Buffer) => {
      const frame = decodeFrame(new Uint8Array(data));
      const header = (key: string) => frame.headers.find((each) => each.key === key)?.value;
      if (frame.method === 0) {
        // A ping: answer with a pong that keeps the client's settings.
        if (header("type") === "ping") {
          const pong = { PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 1, ReconnectNonce: 0 };
          socket.send(encodeFrame({ ...frame, headers: [{ key: "type", value: "pong" }], payload: new TextEncoder().encode(JSON.stringify(pong)) }));
        }
        return;
      }
      const id = header("message_id");
      if (!id || !frame.payload) return;
      const answer = JSON.parse(new TextDecoder().decode(frame.payload)) as { code: number; data?: string };
      const ack: Ack = { code: answer.code, ...(answer.data ? { data: JSON.parse(Buffer.from(answer.data, "base64").toString()) } : {}) };
      this.acks.push({ id, ack });
      this.#acks.get(id)?.(ack);
      this.#acks.delete(id);
    });
  }

  async #http(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString();
    const url = new URL(request.url ?? "/", `http://${this.#origin}`);
    const path = url.pathname.replace(/^\/open-apis/, "");
    const type = request.headers["content-type"];
    const recorded: FakeRequest = {
      method: request.method ?? "GET",
      path,
      query: url.searchParams,
      body: type?.startsWith("application/json") && text ? JSON.parse(text) : text,
      auth: request.headers.authorization,
      type,
    };
    this.requests.push(recorded);
    let answer: unknown = new Reply(404, { code: 404, msg: "404 page not found" });
    let routed = false;
    for (const route of this.#routes) {
      const match = route.method === recorded.method ? route.path.exec(path) : null;
      if (match) {
        // An answer can be a promise: a slow Feishu.
        answer = await route.answer(recorded, match);
        routed = true;
        break;
      }
    }
    if (!routed) answer = this.#builtIn(recorded) ?? answer;
    if (answer instanceof Stall) {
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.write(answer.head);
      return;
    }
    if (answer instanceof Bytes) {
      response.writeHead(200, { "content-type": answer.type, "content-length": String(answer.data.length) }).end(answer.data);
      return;
    }
    const reply = answer instanceof Reply ? answer : new Reply(200, { code: 0, msg: "success", data: answer ?? {} });
    response.writeHead(reply.status, { ...reply.headers, "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(reply.body ?? {}));
  }

  /** The answers that need no route: the token, the bot's info, and the long connection's endpoint. */
  #builtIn(request: FakeRequest): unknown {
    if (request.method === "POST" && request.path === "/auth/v3/tenant_access_token/internal") {
      if (request.body?.app_id !== this.appId || request.body?.app_secret !== this.appSecret) {
        return new Reply(400, { code: 10014, msg: "app secret invalid" });
      }
      return new Reply(200, { code: 0, msg: "ok", tenant_access_token: this.token, expire: this.expire });
    }
    if (request.method === "GET" && request.path === "/bot/v3/info") {
      if (request.auth !== `Bearer ${this.token}`) return new Reply(400, { code: 99991663, msg: "Invalid access token for authorization. Please make a request with token attached." });
      return new Reply(200, { code: 0, msg: "ok", bot: this.bot });
    }
    if (request.method === "POST" && request.path === "/callback/ws/endpoint") {
      if (request.body?.AppID !== this.appId || request.body?.AppSecret !== this.appSecret) return new Reply(200, { code: 514, msg: "auth failed" });
      return new Reply(200, {
        code: 0,
        msg: "ok",
        data: { URL: `ws://${this.#origin}/ws?device_id=device-1&service_id=1&ticket=secret-ticket`, ClientConfig: { PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 1, ReconnectNonce: 0 } },
      });
    }
    return undefined;
  }
}
