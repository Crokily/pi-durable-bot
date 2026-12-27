import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { NotSent } from "../../core/channel.ts";

/*
 * imsg (https://github.com/openclaw/imsg) reads the Messages database of this Mac and sends through Messages.app.
 * One `imsg rpc` runs as long as the channel and speaks JSON-RPC over its stdin and stdout, a line for each message:
 * https://github.com/openclaw/imsg/blob/main/docs/rpc.md
 */

interface ImsgAttachment {
  transfer_name?: string;
  mime_type?: string;
  total_bytes?: number;
  original_path?: string;
  missing?: boolean;
}

export interface ImsgMessage {
  id: number;
  guid: string;
  chat_guid: string;
  chat_identifier?: string;
  chat_name?: string;
  participants?: string[];
  is_from_me?: boolean;
  sender?: string;
  sender_name?: string;
  text?: string;
  created_at: string;
  type?: "edited" | "unsent";
  edited_at?: string;
  unsent_at?: string;
  item_type?: number;
  group_title?: string | null;
  reply_to_guid?: string;
  reply_to_text?: string;
  reply_to_sender?: string;
  attachments?: ImsgAttachment[];
  is_reaction?: boolean;
  is_reaction_add?: boolean;
  reaction_emoji?: string;
  reacted_to_guid?: string;
  poll?: { kind?: string; question?: string; options?: { id?: string; text?: string }[] };
}

export interface ImsgStatus {
  database: { ready: boolean; error?: string };
  methods: string[];
}

interface Refusal {
  code: number;
  message: string;
  data?: string | { disposition?: string; retry_safe?: boolean; detail?: string };
}

interface Line {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: Refusal;
}

interface Asked {
  readonly resolve: (result: never) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

/** The codes of a request that imsg did not begin: https://github.com/openclaw/imsg/blob/main/docs/rpc.md#transport */
const NOT_BEGUN = new Set([-32600, -32601, -32602, -32000, -32002, -32003, -32004]);

interface Events {
  readonly told: (method: string, params: Record<string, unknown>) => void;
  readonly ended: (why: string) => void;
  readonly log: (line: string) => void;
}

export class Imsg {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #command: string;
  readonly #events: Events;
  readonly #asked = new Map<number, Asked>();
  #next = 1;
  #closing?: string;
  #ended = false;

  constructor(command: string, events: Events) {
    this.#command = command;
    this.#events = events;
    this.#child = spawn(command, ["rpc"], { stdio: "pipe" });
    this.#child.on("error", (error) => this.#end(`${command} did not start: ${error.message}`));
    this.#child.on("close", (code, signal) => this.#end(this.#closing ?? `${command} rpc ended (${signal ?? `exit code ${code}`})`));
    this.#child.stdin.on("error", () => {});
    createInterface({ input: this.#child.stderr }).on("line", events.log);
    createInterface({ input: this.#child.stdout }).on("line", (text) => this.#heard(text));
  }

  #heard(text: string): void {
    let line: Line;
    try {
      line = JSON.parse(text) as Line;
    } catch {
      return this.#end(`${this.#command} rpc wrote a line that is not JSON: ${text.slice(0, 200)}`);
    }
    if (line.method !== undefined) return this.#events.told(line.method, line.params ?? {});
    const asked = this.#asked.get(line.id!);
    if (!asked) return;
    this.#asked.delete(line.id!);
    clearTimeout(asked.timer);
    if (line.error) asked.reject(errorOf(line.error));
    else asked.resolve(line.result as never);
  }

  ask<T>(method: string, params: Record<string, unknown> = {}, ms = 30_000): Promise<T> {
    if (this.#closing !== undefined) return Promise.reject(new NotSent(this.#closing));
    return new Promise<T>((resolve, reject) => {
      const id = this.#next++;
      const timer = setTimeout(() => {
        this.#asked.delete(id);
        reject(new Error(`imsg did not answer ${method} within ${ms / 1_000} s`));
      }, ms);
      this.#asked.set(id, { resolve, reject, timer });
      this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  /** At the end of its input imsg finishes what it has begun, then exits: https://github.com/openclaw/imsg/blob/main/docs/rpc.md#lifecycle */
  close(why: string): void {
    this.#closing ??= why;
    this.#child.stdin.end();
  }

  #end(why: string): void {
    if (this.#ended) return;
    this.#ended = true;
    this.close(why);
    for (const { reject, timer } of this.#asked.values()) {
      clearTimeout(timer);
      reject(new Error(why));
    }
    this.#asked.clear();
    this.#events.ended(why);
  }
}

function errorOf({ code, message, data }: Refusal): Error {
  const { disposition, detail } = typeof data === "object" ? data : { disposition: undefined, detail: data };
  const why = `imsg: ${detail ?? message}`;
  return disposition === "not_started" || (disposition === undefined && NOT_BEGUN.has(code)) ? new NotSent(why) : new Error(why);
}
