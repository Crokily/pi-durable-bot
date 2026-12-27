import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { io } from "socket.io-client";
import { type ConnectionChange, NotSent, Unclear } from "../../core/channel.ts";
import { notConnected } from "../../core/not-connected.ts";
import { download, either, request, within } from "../../core/request.ts";

/*
 * Photon's API 2.0, by the version 2026-07-01: requests over HTTPS, and events over one outgoing Socket.IO connection
 * (https://photon.codes/docs/beta/message-delivery/websocket). Each event has a cursor. Photon sends again what came
 * after the cursor the channel subscribes with, for 7 days, and says nothing when there was more
 * (https://photon.codes/docs/beta/api-reference/websocket/cursors), so a connection that is back is never sure to have it all.
 */

export const PHOTON = "https://api.photon.codes";
const API_VERSION = "2026-07-01";
const REQUEST_MS = 30_000;
const UPLOAD_MS = 5 * 60_000;
const SUBSCRIBE_MS = 10_000;
const TAKE_AGAIN_MS = 2_000;

export interface PhotonUser {
  id: string;
  handle?: string;
  kind?: string;
}

export interface PhotonContent {
  type: string;
  format?: string;
  text?: string;
  attachmentId?: string;
  kind?: string;
  reaction?: string;
  parts?: PhotonContent[];
  question?: string;
  options?: { id?: string; text?: string }[];
  votes?: { optionIds?: string[] }[];
  url?: string;
  fallbackText?: string;
  layout?: Record<string, string>;
}

export interface PhotonSpace {
  id: string;
  kind?: string;
  name?: string | null;
}

export interface PhotonMessage {
  id: string;
  platform?: string;
  parentMessageId?: string;
  content: PhotonContent;
  createdAt: string;
  updatedAt?: string;
  deletedAt?: string | null;
  metadata?: { transport?: string };
  sentBy?: PhotonUser;
  receivedBy?: PhotonUser;
  addressedTo?: PhotonUser;
  space: PhotonSpace;
  timestamps?: { receivedAt?: string };
  failure?: { code?: string; message?: string };
}

export interface PhotonAttachment {
  id: string;
  filename?: string;
  contentType?: string;
  sizeBytes?: number;
}

interface Problem {
  code?: string;
  fatal?: boolean;
  title?: string;
  detail?: string;
  message?: string;
  issues?: { message?: string }[];
}

export interface PhotonEvent {
  id?: string;
  type: string;
  source?: string;
  timestamp: string;
  data: {
    object?: PhotonMessage | PhotonSpace;
    actorId?: string;
    spaceId?: string;
    read?: { userId?: string; lastReadMessageId?: string };
    error?: Problem;
    target?: { messageId?: string; spaceId?: string };
  };
}

export interface Events {
  readonly cursor: () => number;
  readonly passed: (cursor: number) => void;
  readonly take: (event: PhotonEvent) => Promise<void>;
  readonly changed: (change: ConnectionChange) => void;
  readonly log: (message: string, data?: Record<string, unknown>) => void;
}

export class NotThere extends NotSent {}

type Subscribed = { ok: true; startSeq: number } | { ok: false; error: Problem };

export const problemText = ({ code, title, detail, message, issues = [] }: Problem = {}): string =>
  `${[...new Set([detail ?? message ?? title ?? "no reason given", ...issues.flatMap((issue) => issue.message ?? [])])].join(" ")}${code ? ` (${code})` : ""}`;

export class Photon {
  readonly #api: string;
  readonly #project: string;
  readonly #key: string;
  readonly #stopping: AbortSignal;

  constructor({ api, project, key, stopping }: { api: string; project: string; key: string; stopping: AbortSignal }) {
    this.#api = api;
    this.#project = `/v1/projects/${project}`;
    this.#key = key;
    this.#stopping = stopping;
  }

  url(path: string): string {
    return `${this.#api}${this.#project}${path && `/${path}`}`;
  }

  get<T>(path: string, query: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    const given = Object.entries(query).map(([key, value]) => [key, String(value)]);
    return this.#request<T>("GET", given.length ? `${path}?${new URLSearchParams(given)}` : path, signal ? { signal } : {});
  }

  change<T>(method: string, path: string, body: unknown, options: { sendId?: string; signal?: AbortSignal } = {}): Promise<T> {
    const { sendId, signal } = options;
    return this.#request<T>(method, path, {
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(sendId === undefined ? {} : { "idempotency-key": `pots-${createHash("sha256").update(sendId).digest("hex").slice(0, 32)}` }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    });
  }

  /** https://photon.codes/docs/beta/api-reference/attachments/upload-attachment */
  async upload(path: string, contentType: string): Promise<PhotonAttachment> {
    const bytes = await readFile(path);
    const boundary = `pots-${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}`;
    const part = (type: string) => `--${boundary}\r\nContent-Type: ${type}\r\n\r\n`;
    const metadata = JSON.stringify({ filename: basename(path), contentType, sizeBytes: bytes.length });
    const body = Buffer.concat([Buffer.from(`${part("application/json")}${metadata}\r\n${part(contentType)}`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    return this.#request("POST", "attachments", { headers: { "content-type": `multipart/related; boundary=${boundary}` }, body, ms: UPLOAD_MS });
  }

  download(url: string, signal: AbortSignal): Promise<Response> {
    return download("Photon", url, REQUEST_MS, { headers: this.#headers, signal: AbortSignal.any([signal, this.#stopping]) });
  }

  get #headers(): Record<string, string> {
    return { authorization: `Bearer ${this.#key}`, "photon-version": API_VERSION };
  }

  async #request<T>(method: string, path: string, { ms = REQUEST_MS, signal, headers, body }: { ms?: number; signal?: AbortSignal; headers?: Record<string, string>; body?: BodyInit } = {}): Promise<T> {
    const stopped = () => (this.#stopping.reason as Error).message;
    if (this.#stopping.aborted) throw new NotSent(stopped());
    const limit = within(ms);
    let response: Response;
    let text: string;
    try {
      response = await request(this.url(path), { method, headers: { ...this.#headers, ...headers }, ...(body === undefined ? {} : { body }), signal: either(limit, this.#stopping, signal) });
      text = await response.text();
    } catch (error) {
      if (signal?.aborted) throw error;
      const why = this.#stopping.aborted
        ? stopped()
        : limit.aborted
          ? `Photon did not answer within ${Math.ceil(ms / 1_000)} s`
          : `Photon did not answer: ${String((error as { cause?: unknown }).cause ?? error)}`;
      throw method === "GET" || notConnected(error) ? new NotSent(why, { cause: error }) : new Unclear(why, { cause: error });
    }
    const answer = jsonOf(text);
    if (response.ok) return answer as T;
    const why = `Photon answered ${response.status}: ${problemText(answer as Problem | undefined)}`;
    if (response.status === 404) throw new NotThere(why);
    // Another try with the same key still runs: https://photon.codes/docs/beta/api-client/retries-and-timeouts#replay-header-and-problem-codes
    const mayRun = response.status >= 500 || response.status === 408 || (answer as Problem | undefined)?.code === "IDEMPOTENCY_REQUEST_IN_PROGRESS";
    throw method !== "GET" && mayRun ? new Unclear(why) : new NotSent(why);
  }

  /** https://photon.codes/docs/beta/api-reference/websocket/session */
  listen(events: Events): Promise<void> {
    const socket = io(this.#api, {
      path: `${this.#project}/events/ws`,
      addTrailingSlash: false,
      transports: ["websocket"],
      extraHeaders: { authorization: `Bearer ${this.#key}` },
      forceNew: true,
      autoConnect: false,
    });
    const stopping = this.#stopping;
    stopping.addEventListener("abort", () => void socket.close(), { once: true });
    const opened = Promise.withResolvers<void>();
    let up = false;
    let everUp = false;
    let refused: string | undefined;
    const failed = (why: string) => {
      if (stopping.aborted) return opened.reject(stopping.reason);
      const reason = `Photon's event stream: ${refused ?? why}`;
      if (!everUp) {
        socket.close();
        return opened.reject(new Error(reason));
      }
      // Socket.IO does not connect again by itself after the server ended the session: https://socket.io/docs/v4/client-socket-instance/#disconnect
      if (up || !socket.active) events.changed({ state: socket.active ? "dropped" : "gave up", reason });
      up = false;
    };

    socket.on("connect", () => {
      refused = undefined;
      const from = events.cursor();
      socket.timeout(SUBSCRIBE_MS).emit("subscribe", { startSeq: from, apiVersion: API_VERSION }, (late: Error | null, answer: Subscribed) => {
        if (late) {
          refused = `no answer to subscribe within ${SUBSCRIBE_MS / 1_000} s`;
          return void socket.io.engine.close();
        }
        if (!answer.ok) return void (refused = problemText(answer.error));
        if (from === 0) events.passed(answer.startSeq);
        up = true;
        if (everUp) return events.changed({ state: "back", replayed: false });
        everUp = true;
        opened.resolve();
      });
    });
    socket.on("connect_error", (error: Error & { description?: { message?: string } }) => failed(error.description?.message ?? error.message));
    socket.on("disconnect", (why) => failed(why));
    socket.on("delivery_error", (error: Problem) => {
      if (error.fatal) refused = problemText(error);
      events.log("Photon's event stream reports an error", { error: problemText(error) });
    });

    let queue = Promise.resolve();
    socket.on("delivery", (event: PhotonEvent, { seq }: { seq: number }) => {
      queue = queue.then(async () => {
        while (!stopping.aborted && seq > events.cursor()) {
          try {
            await events.take(event);
            if (!stopping.aborted) events.passed(seq);
          } catch (error) {
            events.log("iMessage event not stored; trying again", { error: String(error) });
            await sleep(TAKE_AGAIN_MS, undefined, { signal: stopping }).catch(() => {});
          }
        }
      });
    });
    socket.connect();
    return opened.promise;
  }
}

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
