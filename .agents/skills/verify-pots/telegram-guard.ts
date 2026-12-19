// Loaded into every Node process of a run (NODE_OPTIONS --import, lib.ts): the gateway's Telegram calls, `pots call
// telegram` among them, reach only the run's test group, and every message they post there is noted, so that down
// deletes it even when the bot's log missed it. A call that would change another chat, such as a person's private chat,
// gets Telegram's kind of refusal and never leaves this computer. Reads (get*) go through.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const run = process.env.POTS_VERIFY_RUN;
const API = /^https:\/\/api\.telegram\.org\/bot[^/]+\/(\w+)/;

/** The test group of the run, written by telegram connect; none: every chat is refused. */
function testGroup(): string | undefined {
  try {
    return (JSON.parse(readFileSync(join(run!, "telegram.json"), "utf8")) as { chat: string }).chat;
  } catch {
    return undefined;
  }
}

/** The chats a call names: where it posts, and where it copies or forwards from. */
async function chats(input: string | URL | Request, init: RequestInit | undefined): Promise<{ chat?: string; from?: string }> {
  const body = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined);
  const field = (name: string): string | undefined => {
    if (typeof body === "string") {
      try {
        const value = (JSON.parse(body) as Record<string, unknown>)[name];
        return value === undefined ? undefined : String(value);
      } catch {
        return new URLSearchParams(body).get(name) ?? undefined;
      }
    }
    if (body instanceof FormData || body instanceof URLSearchParams) return body.get(name)?.toString();
    return undefined;
  };
  return { chat: field("chat_id"), from: field("from_chat_id") };
}

function guarded(inner: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = API.exec(url)?.[1];
    if (!method || method.startsWith("get")) return inner(input, init);
    const group = testGroup();
    const { chat, from } = await chats(input, init);
    const other = [chat, from].find((id) => id !== undefined && id !== group);
    if (other !== undefined) {
      const description = `Forbidden: verify-pots: this run posts on Telegram only in its test group (${group ?? "none: telegram <id> connect"}), not in chat ${other}`;
      return Response.json({ ok: false, error_code: 403, description }, { status: 403 });
    }
    const response = await inner(input, init);
    const result = ((await response.clone().json().catch(() => ({}))) as { result?: unknown }).result;
    const posted = (Array.isArray(result) ? result : [result]).filter((message): message is { message_id: number; chat?: { id: number } } => typeof (message as { message_id?: unknown })?.message_id === "number");
    for (const message of posted) appendFileSync(join(run!, "telegram-posts.jsonl"), `${JSON.stringify({ chat: String(message.chat?.id ?? chat), message: message.message_id })}\n`);
    return response;
  };
}

if (run) {
  // Also when a library sets its own fetch later. A fetch that an earlier --import keeps (a fake Telegram's, say)
  // still gets the new one, and the guard wraps what it then gives.
  const earlier = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  let current = guarded(globalThis.fetch);
  const set = (value: typeof fetch) => {
    if (!earlier?.set || !earlier.get) return void (current = guarded(value));
    earlier.set.call(globalThis, value);
    current = guarded(earlier.get.call(globalThis) as typeof fetch);
  };
  Object.defineProperty(globalThis, "fetch", { configurable: true, enumerable: true, get: () => current, set });
}
