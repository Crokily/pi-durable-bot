import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

// A model server for tests: it speaks the OpenAI chat completions API, so a real gateway process uses it through pi's
// model layer like any OpenAI-compatible endpoint. Its answers come from a script, not from a model. It is also a judge
// with TypeSafe's System One API, for pi's provider "typesafe" pointed at it in models.json.

export interface FakeRequest {
  /** When it came (Unix ms). */
  readonly at: number;
  /** The model the request names, without its provider. */
  readonly model: string;
  /** The system prompt: every system message, joined. */
  readonly system: string;
  /** The leading system message alone, which a model that takes later system messages keeps as it was. */
  readonly prompt: string;
  /** images: how many images the message carries. */
  readonly messages: readonly { role: string; content: string; images: number; toolCalls?: readonly string[] }[];
  readonly tools: readonly string[];
  /** The provider session the request names (the session_id header), which providers use to find their cache. */
  readonly session?: string;
  /** The longest answer the request asks for, in tokens, when it says: 1 for a prompt cache warm. */
  readonly maxTokens?: number;
  /** The prompt cache retention the request asks for (prompt_cache_retention), when it asks: "24h" for pi-ai's long one. */
  readonly cacheRetention?: string;
  /** The thinking level the request asks for (reasoning_effort), when it asks. */
  readonly thinking?: string;
  /** The app the request names to OpenRouter (X-OpenRouter-Title and HTTP-Referer), when it names one. */
  readonly app?: { readonly title?: string; readonly referer?: string };
}

export type FakeReply =
  | { readonly text: string }
  /** finish: how the stream ends instead of tool_calls, such as content_filter for a provider that cut the answer off. */
  | { readonly call: { readonly name: string; readonly arguments: Record<string, unknown> }; readonly finish?: string }
  /** Several tool calls in one answer, in this order, as a model that calls tools in parallel. */
  | { readonly calls: readonly { readonly name: string; readonly arguments: Record<string, unknown> }[] }
  /** An HTTP error, such as 401 for a login that expired; headers, such as the usage limit that a 429 is for. */
  | { readonly fail: { readonly status: number; readonly message: string; readonly headers?: Record<string, string> } };

export interface FakeModel {
  /** The base URL, for models.json. */
  readonly url: string;
  /** Every request so far, in order. */
  readonly requests: FakeRequest[];
  close(): Promise<void>;
}

/**
 * delayMs: wait this long before each answer, like a slow model. memory: the answers to the memory passes and tidies,
 * which may wait; by default a pass answers "Nothing to save." and a tidy "Nothing changed.". promptTokens: the prompt
 * size each answer reports, 100 by default, four fifths of it read from the cache; a function is asked at each answer.
 */
export async function startFakeModel(
  script: (request: FakeRequest) => FakeReply | Promise<FakeReply> = coworker,
  options: { delayMs?: number; memory?: (request: FakeRequest) => FakeReply | Promise<FakeReply>; promptTokens?: number | (() => number) } = {},
): Promise<FakeModel> {
  const requests: FakeRequest[] = [];
  let calls = 0;
  const server = createServer((req, res) => {
    void (async () => {
      if (req.method === "POST" && req.url?.endsWith("/systemone")) {
        systemOne(req.headers.authorization, await readBody(req), res);
        return;
      }
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      const body = JSON.parse(await readBody(req)) as Parameters<typeof toRequest>[0] & { stream?: boolean };
      const session = req.headers["session_id"];
      const [title, referer] = [req.headers["x-openrouter-title"], req.headers["http-referer"]].map((value) => (typeof value === "string" ? value : undefined));
      const app = title !== undefined || referer !== undefined ? { app: { ...(title ? { title } : {}), ...(referer ? { referer } : {}) } } : {};
      const request = { ...toRequest(body), ...(typeof session === "string" ? { session } : {}), ...app };
      requests.push(request);
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      const reply = isMemoryPass(request) || isTidy(request) ? await (options.memory ?? noMemory)(request) : await script(request);
      // A gateway that died while it waited for this answer.
      if (res.destroyed) return;
      if ("fail" in reply) {
        res.writeHead(reply.fail.status, { "content-type": "application/json", ...reply.fail.headers });
        res.end(JSON.stringify({ error: { message: reply.fail.message, type: "invalid_request_error" } }));
        return;
      }
      const id = `fake-${++calls}`;
      const toolCalls = "calls" in reply ? reply.calls : "call" in reply ? [reply.call] : [];
      const delta = "text" in reply
        ? { role: "assistant", content: reply.text }
        : {
            role: "assistant",
            tool_calls: toolCalls.map((call, index) => ({
              index,
              id: `call_${calls}${index ? `_${index}` : ""}`,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.arguments) },
            })),
          };
      const finish = "text" in reply ? "stop" : "call" in reply ? (reply.finish ?? "tool_calls") : "tool_calls";
      // As a provider whose prompt cache served most of the input.
      const prompt = (typeof options.promptTokens === "function" ? options.promptTokens() : options.promptTokens) ?? 100;
      const usage = { prompt_tokens: prompt, completion_tokens: 10, total_tokens: prompt + 10, prompt_tokens_details: { cached_tokens: (prompt * 4) / 5 } };
      // As OpenAI's API, the answer names the model that served it: the asked one.
      if (body.stream === false) {
        const { role, ...rest } = delta;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id, object: "chat.completion", created: 0, model: body.model, choices: [{ index: 0, message: { role, content: null, ...rest }, finish_reason: finish }], usage }));
        return;
      }
      const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) =>
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model: body.model, choices, ...extra })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(chunk([{ index: 0, delta, finish_reason: null }]));
      res.write(chunk([{ index: 0, delta: {}, finish_reason: finish }]));
      res.write(chunk([], { usage }));
      res.end("data: [DONE]\n\n");
    })().catch((error: unknown) => {
      res.writeHead(500).end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/**
 * A System One judge, like TypeSafe's Jev: yes to events about pricing, as the coworker's judge. A key that starts with
 * "wrong" gets TypeSafe's 401.
 */
function systemOne(authorization: string | undefined, body: string, res: ServerResponse): void {
  if (authorization?.startsWith("Bearer wrong")) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ detail: { error_type: "authentication_error", message: "Cannot authenticate with the server. Please check your API key and try again." } }));
    return;
  }
  const request = JSON.parse(body) as { state: unknown; questions: Record<string, unknown> };
  const yes = /pricing/i.test(JSON.stringify(request.state)) ? 0.9 : 0.1;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ answers: Object.fromEntries(Object.keys(request.questions).map((id) => [id, { type: "noul", noul: yes }])) }));
}

/** The first line of a wake message, which says why the bot was woken: "[wake] someone mentioned you". */
export function wakeLine(text: string): string {
  return text.split("\n")[0]!;
}

/** Requests that came from the judge. */
export function judgeRequests(model: FakeModel): FakeRequest[] {
  return model.requests.filter(isJudge);
}

/** Requests that came from the main agent or a child, not from the judge, a memory pass, a tidy or a ping. */
export function agentRequests(model: FakeModel): FakeRequest[] {
  return model.requests.filter((request) => !isJudge(request) && !isMemoryPass(request) && !isTidy(request) && !isPing(request));
}

/** Pots' tiny request to a model that runs wait for: no system prompt, no tools, one message. */
export function isPing(request: FakeRequest): boolean {
  return request.system === "" && request.tools.length === 0 && request.messages.length === 1;
}

/** The last message of a person or the bot's code: in a memory fork, its message, also after its tool calls. */
export function lastUser(request: FakeRequest): string {
  return request.messages.findLast((message) => message.role === "user")?.content ?? "";
}

/** A memory extraction pass: a fork of the main conversation, asked to update the memory. */
export function isMemoryPass(request: FakeRequest): boolean {
  return lastUser(request).startsWith("You are now acting as the memory extraction subagent");
}

/** A request of a child agent, which the task tool started. */
export function isChild(request: FakeRequest): boolean {
  return request.system.includes("You are a child agent of");
}

/** A tidy: a fork of the main conversation, asked to tidy the memory. */
export function isTidy(request: FakeRequest): boolean {
  return lastUser(request).startsWith("# Memory tidy");
}

function noMemory(request: FakeRequest): FakeReply {
  return { text: isTidy(request) ? "Nothing changed." : "Nothing to save." };
}

/** The wake messages the agent got, in order: the last user message of each agent request that starts a run. */
export function wakes(model: FakeModel): string[] {
  return agentRequests(model)
    .map((request) => request.messages.at(-1))
    .filter((message) => message?.role === "user")
    .map((message) => message!.content);
}

/**
 * A plain coworker. The judge says yes to new events that talk about pricing. The agent answers a wake with one message
 * in the wake's place, "ack: <first line of the wake>", and then stops.
 */
export function coworker(request: FakeRequest): FakeReply {
  if (isJudge(request)) {
    const yes = newTexts(request).some((text) => /pricing/i.test(text));
    return { text: JSON.stringify({ related: yes ? 0.9 : 0.1, respond: yes ? 0.9 : 0.1 }) };
  }
  const last = request.messages.at(-1);
  if (last?.role !== "user") return { text: "done" };
  // The first address of a place in the wake, for example "test:#general", or "teams:#19:abc@thread.v2" with Teams' ":",
  // "@" and "." inside it, but not at its end.
  const place = /\b[a-z0-9][a-z0-9-]*:#[\w-]+(?:[:@.][\w-]+)*/.exec(last.content)?.[0];
  if (!place) return { text: "nothing to do" };
  return { call: { name: "send", arguments: { to: place, text: `ack: ${wakeLine(last.content)}` } } };
}

/** The texts of the new messages a chat judge's request shows: in the place view, under its messages, and in the open thread. */
export function newTexts(request: FakeRequest): string[] {
  type Shown = { new?: boolean; text?: string; parts?: { text?: string }[]; thread_replies?: Shown[]; replies?: unknown };
  const state = JSON.parse(request.messages.at(-1)?.content ?? "{}") as { state?: { place_view?: Shown[]; thread_pane?: { replies?: Shown[] } } };
  const all = (items: Shown[] = []): Shown[] => items.flatMap((item) => [item, ...all(item.thread_replies)]);
  return [...all(state.state?.place_view), ...all(state.state?.thread_pane?.replies)]
    .filter((message) => message.new === true)
    .map((message) => message.text ?? message.parts?.map((part) => part.text ?? "").join(" ") ?? "");
}

function isJudge(request: FakeRequest): boolean {
  return request.system.startsWith("You judge events");
}

interface OpenAiMessage {
  role: string;
  content: string | { type: string; text?: string }[] | null;
  tool_calls?: { function: { name: string } }[];
}

function toRequest(body: { model: string; messages: OpenAiMessage[]; tools?: { function: { name: string } }[]; max_tokens?: number; max_completion_tokens?: number; prompt_cache_retention?: string; reasoning_effort?: string }): FakeRequest {
  const text = (content: OpenAiMessage["content"]) =>
    typeof content === "string" ? content : (content ?? []).map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
  const isSystem = (message: OpenAiMessage | undefined) => message?.role === "system" || message?.role === "developer";
  const system = body.messages.filter(isSystem).map((message) => text(message.content)).join("\n");
  return {
    at: Date.now(),
    model: body.model,
    system,
    prompt: isSystem(body.messages[0]) ? text(body.messages[0]!.content) : "",
    messages: body.messages
      .filter((message) => message.role !== "system" && message.role !== "developer")
      .map((message) => ({
        role: message.role,
        content: text(message.content),
        images: typeof message.content === "string" ? 0 : (message.content ?? []).filter((part) => part.type === "image_url").length,
        ...(message.tool_calls ? { toolCalls: message.tool_calls.map((call) => call.function.name) } : {}),
      })),
    tools: (body.tools ?? []).map((tool) => tool.function.name),
    ...(body.max_tokens !== undefined || body.max_completion_tokens !== undefined ? { maxTokens: body.max_tokens ?? body.max_completion_tokens } : {}),
    ...(body.prompt_cache_retention !== undefined ? { cacheRetention: body.prompt_cache_retention } : {}),
    ...(body.reasoning_effort !== undefined ? { thinking: body.reasoning_effort } : {}),
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
