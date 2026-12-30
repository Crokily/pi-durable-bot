import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server, type Socket } from "socket.io";

export const KEY = "pho_sk_test_key_that_must_not_leak";
export const PROJECT = "pho_prj_01k9yq3m7d2c8x4v6b5n0p1r2s";
export const ALICE = "alice@example.com";
export const SPACE = "pho_spc_01k9yq3m7d2c8x4v6b5n0p1alc";
export const LINE = { id: "pho_usr_01k9yq3m7d2c8x4v6b5n0plne1", kind: "agent", handle: "+14155550188", platform: "imessage" };
export const PERSON = { id: "pho_usr_01k9yq3m7d2c8x4v6b5n0palc1", kind: "human", handle: ALICE, platform: "imessage" };

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

type Answer = { status: number; json?: unknown } | "lose the answer" | "never answer";

const problem = (status: number, code: string, detail: string) => ({ status, json: { code, status, title: code, detail, type: `https://photon.codes/docs/problems/${code}` } });
export const REFUSED = problem(403, "SHARED_LINE_INBOUND_REQUIRED", "The person must message this line first.");
export const BROKEN = problem(503, "UPSTREAM_UNAVAILABLE", "Try again later.");

export async function fakePhoton() {
  const calls: Call[] = [];
  const events: { seq: number; event: Record<string, any> }[] = [];
  const messages: Record<string, any>[] = [];
  const files = new Map<string, { filename: string; contentType: string; bytes: Buffer }>();
  const scripted: Answer[] = [];
  const lookups: Answer[] = [];
  const answered = new Map<string, Record<string, any>>();
  const subscribed: { startSeq: number; apiVersion: string }[] = [];
  let seq = 100;
  let next = 1;
  let accepted = KEY;

  const route = ({ method, path, query, body, headers }: Call): { status: number; json?: unknown; bytes?: Buffer } => {
    if (headers.authorization !== `Bearer ${accepted}`) return problem(401, "NOT_AUTHENTICATED", "The key is not valid.");
    if (method === "GET" && path === "") return { status: 200, json: { projectId: PROJECT } };
    if (method === "GET" && path === "messages") {
      const { direction, updatedSince = "" } = query;
      if (direction !== undefined && direction !== "received" && direction !== "sent") return problem(422, "VALIDATION_FAILED", `query /direction: Invalid option: ${direction}`);
      return { status: 200, json: { items: messages.filter(({ sentBy, updatedAt }) => updatedAt >= updatedSince && (direction === undefined || (sentBy.kind === "agent") === (direction === "sent"))), nextPageToken: null } };
    }
    if (method === "POST" && path === "messages") {
      const key = headers["idempotency-key"] as string | undefined;
      const known = key && answered.get(key);
      if (known) return { status: 202, json: known };
      const { spaceId, senderId, parentMessageId, content } = body;
      const message = { ...said(content, { id: `pho_msg_sent${next++}`, parentMessageId }), space: { ...said(content).space, id: spaceId }, status: "dispatched", metadata: {}, sentBy: { ...LINE, id: senderId }, receivedBy: undefined, addressedTo: PERSON };
      if (content.type !== "typing") messages.unshift(message);
      if (key) answered.set(key, message);
      return { status: 202, json: message };
    }
    if (method === "POST" && path === "attachments") {
      const [, metadata, bytes] = /\r\n\r\n(\{.*?\})\r\n--[^\r]+\r\nContent-Type: [^\r]+\r\n\r\n([\s\S]*)\r\n--[^\r]+--\r\n$/.exec(body as string) ?? [];
      const id = `pho_att_${files.size + 1}`;
      const { filename, contentType } = JSON.parse(metadata!);
      files.set(id, { filename, contentType, bytes: Buffer.from(bytes!, "latin1") });
      return { status: 201, json: { id, filename, contentType, sizeBytes: bytes!.length } };
    }
    const [, id, content] = /^attachments\/(\w+)(\/content)?$/.exec(path) ?? [];
    const file = id && files.get(id);
    if (file) return content ? { status: 200, bytes: file.bytes } : { status: 200, json: { id, filename: file.filename, contentType: file.contentType, sizeBytes: file.bytes.length } };
    const message = method === "GET" && messages.find((each) => path === `messages/${each.id}`);
    if (message) return { status: 200, json: message };
    if (/^messages\/\w+$/.test(path) && (method === "DELETE" || method === "PATCH")) return { status: 202 };
    return problem(404, "NOT_FOUND", `no route ${method} ${path}`);
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://localhost");
    const raw = Buffer.concat(await request.toArray());
    const json = request.headers["content-type"] === "application/json";
    const call = {
      method: request.method!,
      path: url.pathname.replace(new RegExp(`^/v1/projects/${PROJECT}/?`), ""),
      query: Object.fromEntries(url.searchParams),
      headers: request.headers,
      body: raw.length ? (json ? JSON.parse(raw.toString()) : raw.toString("latin1")) : undefined,
    };
    calls.push(call);
    const script = call.method !== "GET" ? scripted.shift() : /^messages\//.test(call.path) ? lookups.shift() : undefined;
    const { status, json: answer, bytes } = typeof script === "object" ? (script as { status: number; json?: unknown; bytes?: Buffer }) : route(call);
    if (script === "lose the answer") return void response.socket!.destroy();
    if (script === "never answer") return;
    response.writeHead(status, { "content-type": bytes ? "application/octet-stream" : "application/json" }).end(bytes ?? (answer === undefined ? "" : JSON.stringify(answer)));
  });

  const sockets = new Server(server, { path: `/v1/projects/${PROJECT}/events/ws`, addTrailingSlash: false, transports: ["websocket"], serveClient: false, allowRequest: (request, done) => done(null, request.headers.authorization === `Bearer ${accepted}`) });
  const live = new Set<Socket>();
  let refusal: Record<string, unknown> | undefined;
  sockets.on("connection", (socket) => {
    socket.on("subscribe", (asked: { startSeq: number; apiVersion: string }, done: (answer: unknown) => void) => {
      subscribed.push(asked);
      if (refusal) {
        done({ ok: false, error: refusal });
        socket.emit("delivery_error", refusal);
        return void socket.disconnect(true);
      }
      done({ ok: true, startSeq: asked.startSeq || seq });
      if (asked.startSeq) for (const each of events) if (each.seq > asked.startSeq) socket.emit("delivery", each.event, { seq: each.seq });
      live.add(socket);
    });
    socket.on("disconnect", () => live.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    subscribed,
    messages,
    files,
    posted: () => calls.filter(({ method, path }) => method === "POST" && path === "messages").map(({ body }) => body),
    script: (...answers: Answer[]) => void scripted.push(...answers),
    scriptLookup: (...answers: Answer[]) => void lookups.push(...answers),
    push(...more: Record<string, any>[]) {
      for (const event of more) {
        const { object } = event.data;
        const known = messages.findIndex(({ id }) => id === object?.id);
        if (known >= 0 && messages[known]!.updatedAt < object.updatedAt) messages[known] = object;
        if (known < 0 && object?.content && object.content.type !== "typing") messages.push(object);
        events.push({ seq: ++seq, event });
        for (const socket of live) socket.emit("delivery", event, { seq });
      }
      return seq;
    },
    acceptKey: (key: string) => void (accepted = key),
    refuse: (error: Record<string, unknown> | undefined) => void (refusal = error),
    cut() {
      for (const socket of live) socket.conn.close();
    },
    end(error: Record<string, unknown>) {
      for (const socket of live) {
        socket.emit("delivery_error", error);
        socket.disconnect(true);
      }
    },
    async close() {
      await sockets.close();
      server.closeAllConnections();
    },
  };
}

const AT = "2026-12-26T11:19:28.266Z";
export const SAID_AT = "2026-12-26T11:19:27.020Z";

export function said(content: string | Record<string, unknown>, more: Record<string, unknown> = {}): Record<string, any> {
  return {
    id: "pho_msg_in1",
    platform: "imessage",
    projectId: PROJECT,
    content: typeof content === "string" ? { type: "text", format: "plain", text: content } : content,
    createdAt: AT,
    updatedAt: AT,
    deletedAt: null,
    metadata: { transport: "imessage" },
    sentBy: PERSON,
    receivedBy: LINE,
    space: { id: SPACE, kind: "direct", name: null, participantIds: [PERSON.id, LINE.id], platform: "imessage" },
    status: "received",
    timestamps: { receivedAt: SAID_AT },
    ...more,
  };
}

let events = 1;
export function event(type: string, object: Record<string, unknown> | undefined, data: Record<string, unknown> = {}, source = "imessage.photon") {
  return { id: `pho_evt_${events++}`, apiVersion: "2026-07-01", type, source, timestamp: SAID_AT, data: { projectId: PROJECT, ...(object ? { object } : {}), ...data } };
}

export const LATER = "2026-12-26T11:19:58.000Z";
export const edited = (content: string | Record<string, unknown>, more: Record<string, unknown> = {}, actorId = PERSON.id) => event("message.updated", { ...said(content), updatedAt: LATER, ...more }, { actorId });
export const deleted = (content: string | Record<string, unknown>, more: Record<string, unknown> = {}) => event("message.deleted", { ...said(content), updatedAt: LATER, deletedAt: LATER, ...more }, { actorId: PERSON.id });

export const received = (content: string | Record<string, unknown>, more: Record<string, unknown> = {}) => event("message.received", said(content, more));

export const ours = (content: string | Record<string, unknown>, more: Record<string, unknown> = {}) =>
  said(content, { id: "pho_msg_out1", sentBy: LINE, receivedBy: undefined, addressedTo: PERSON, status: "delivered", ...more });
