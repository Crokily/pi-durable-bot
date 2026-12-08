import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, ClassifierApi, ClassifierModel, Model, Models } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openModels } from "../src/agent/models.ts";

// A request outside a conversation (the judge, a login's check, the availability ping) has no session of pi-durable.
// OpenCode refuses one without its x-opencode-session header (400 MissingSessionID), which pi-ai sends only with a
// session ID: the bot's models give such a request one there, and leave other providers' requests as they were.
// pi's opencode-go and openrouter providers, pointed at a server here that answers every request with an error.

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let dir: string;
let server: Server;
let requests: IncomingHttpHeaders[];

beforeEach(async () => {
  requests = [];
  server = createServer((request, response) => {
    requests.push(request.headers);
    response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "not here" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  dir = mkdtempSync(join(tmpdir(), "pots-request-session-"));
  mkdirSync(join(dir, "pi"), { recursive: true });
  writeFileSync(join(dir, "pi", "models.json"), JSON.stringify({ providers: { "opencode-go": { baseUrl, apiKey: "fake" }, openrouter: { baseUrl, apiKey: "fake" } } }));
  vi.stubEnv("PI_CODING_AGENT_DIR", join(dir, "pi"));
  vi.stubEnv("PI_OFFLINE", "1");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

const chat = (models: Models, provider: string, api: Api) => models.getAllModels(provider).find((model): model is Model<Api> => model.type === "chat" && model.api === api)!;

const say = (models: Models, model: Model<Api>, sessionId?: string) =>
  models.completeSimple(model, { messages: [{ role: "user", content: "Say OK.", timestamp: Date.now() }] }, { maxRetries: 0, ...(sessionId ? { sessionId } : {}) });

describe("requests outside a conversation", () => {
  it("give OpenCode Go's chat models and classifiers the session header it requires, a new one each", async () => {
    const models = await openModels();
    await say(models, chat(models, "opencode-go", "anthropic-messages"));
    const classifier = models.getModelOfType("classifier", "opencode-go", "jev-1.14") as ClassifierModel<ClassifierApi>;
    await models.classify(classifier, { state: { text: "hello" }, questions: { ok: { type: "bool", instructions: "Is it a greeting?", criteria: { true: "yes", false: "no" } } } });
    const sessions = requests.map((headers) => headers["x-opencode-session"]);
    expect(sessions).toEqual([expect.stringMatching(UUID_V7), expect.stringMatching(UUID_V7)]);
    expect(sessions[0]).not.toBe(sessions[1]);
  });

  it("keep the session a conversation gave", async () => {
    const models = await openModels();
    await say(models, chat(models, "opencode-go", "anthropic-messages"), "conversation-session");
    expect(requests.map((headers) => headers["x-opencode-session"])).toEqual(["conversation-session"]);
  });

  it("give other providers no session", async () => {
    const models = await openModels();
    const openrouter = chat(models, "openrouter", "openai-completions");
    await say(models, openrouter);
    await say(models, openrouter, "conversation-session");
    // OpenRouter's session affinity header shows the session ID pi-ai was given.
    expect(requests.map((headers) => headers["x-session-id"])).toEqual([undefined, "conversation-session"]);
  });
});
