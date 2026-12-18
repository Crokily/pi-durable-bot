import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { addLocalModel, aiChoices, literalKey, localProblem, serverModels } from "../src/agent/ai-choices.ts";
import { usable } from "../src/cli/ai.ts";
import { SETUP_WORDS } from "../src/pages/setup-words.ts";

// The AIs Pots offers and how a local server is added to pi (src/agent/ai-choices.ts), which pots init, pots login and
// the setup page share: a second address gets a provider ID of its own, the key is kept as typed, models.json is
// written owner-only, long values are refused, and the server's list is read within bounds.

const dirs: string[] = [];
const servers: Server[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-ai-"));
  dirs.push(dir);
  return dir;
};
afterAll(async () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
});

/** A server of the test: GET /v1/models answers as handle says. */
async function server(handle: (request: { authorization?: string }) => { status: number; body: string; headers?: Record<string, string> }): Promise<string> {
  const http = createServer((request, response) => {
    const answer = handle({ ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}) });
    response.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
    response.end(answer.body);
  });
  servers.push(http);
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(http.address() as { port: number }).port}/v1`;
}

describe("the AIs pi can use", () => {
  /**
   * pi's models with a provider of the test, before it has a key, and the key it gets: pi takes a moment to check it,
   * as for a key on a slow disk.
   */
  const runtime = async () => {
    const dir = temp();
    const models = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json") });
    const key: { value?: string } = {};
    const faux = fauxProvider({ provider: "fake-key", models: [{ id: "fake-key-large" }, { id: "fake-key-small" }] });
    const check = async () => {
      if (!key.value) return undefined;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { type: "api_key" as const, source: "test" };
    };
    const resolve = async () => (key.value ? { auth: { apiKey: key.value }, source: "test" } : undefined);
    models.registerNativeProvider({ ...faux.provider, id: "fake-key", name: "Fake Key", auth: { apiKey: { name: "Fake Key API key", check, resolve } } });
    await models.refresh({ allowNetwork: false });
    return { models, key };
  };
  /** Only the provider of the test: a key in the environment of whoever runs the tests makes others ready too. */
  const ready = (offered: { ready: { id: string }[] }) => offered.ready.filter((item) => item.id === "fake-key");

  it("are what pi can use now for each that asks, also when two ask at the same time", async () => {
    let { models, key } = await runtime();
    expect(ready(await aiChoices(models, SETUP_WORDS.en))).toEqual([]);
    // A key comes, and two ask at once, as the setup page, pots init and pots login --list may.
    key.value = "key-for-test";
    const both = await Promise.all([aiChoices(models, SETUP_WORDS.en), aiChoices(models, SETUP_WORDS.en)]);
    for (const offered of both) expect(ready(offered)).toEqual([{ id: "fake-key", name: "Fake Key", signedIn: false }]);
    ({ models, key } = await runtime());
    key.value = "key-for-test";
    for (const listed of await Promise.all([Effect.runPromise(usable(models)), Effect.runPromise(usable(models))])) {
      expect(listed.models.filter((ref) => ref.startsWith("fake-key/"))).toEqual(["fake-key/fake-key-large", "fake-key/fake-key-small"]);
    }
  });
});

describe("a local server", () => {
  let agent: string;
  let before: string | undefined;
  beforeEach(() => {
    agent = temp();
    before = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agent;
  });
  afterEach(() => {
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
  });

  const runtime = () => ModelRuntime.create({ authPath: join(agent, "auth.json"), modelsPath: join(agent, "models.json"), refreshOnCreate: false });

  it("gets a provider ID of its own at a new address, keeps the other fields, and its key as typed", async () => {
    const file = join(agent, "models.json");
    writeFileSync(file, JSON.stringify({ note: "kept", providers: { ollama: { baseUrl: "http://first:11434/v1", api: "openai-completions", apiKey: "none", headers: { "x-kept": "1" }, models: [{ id: "a", contextWindow: 32768 }] } } }));
    const models = await runtime();
    const added = await addLocalModel(models, { provider: "ollama", baseUrl: "http://second:11434/v1", apiKey: "!rm -rf $HOME", modelId: "b", contextWindow: 65536 });
    expect(added.provider).toBe("ollama-2");
    expect(added.model?.id).toBe("b");
    const written = JSON.parse(readFileSync(file, "utf8")) as { note: string; providers: Record<string, { baseUrl: string; apiKey: string; headers?: unknown; models: { id: string }[] }> };
    expect(written.note).toBe("kept");
    expect(written.providers.ollama).toMatchObject({ baseUrl: "http://first:11434/v1", headers: { "x-kept": "1" }, models: [{ id: "a" }] });
    expect(written.providers["ollama-2"]).toMatchObject({ baseUrl: "http://second:11434/v1", apiKey: literalKey("!rm -rf $HOME"), models: [{ id: "b" }] });
    expect(written.providers["ollama-2"]!.apiKey).toBe("$!rm -rf $$HOME");
    if (process.platform !== "win32") expect((statSync(file).mode & 0o777).toString(8)).toBe("600");
    // The same address again adds the model to its provider; replace points the first one at the new address.
    expect((await addLocalModel(models, { provider: "ollama", baseUrl: "http://second:11434/v1/", apiKey: "", modelId: "c", contextWindow: 32768 })).provider).toBe("ollama-2");
    const replaced = await addLocalModel(models, { provider: "ollama", baseUrl: "http://third:11434/v1", apiKey: "", modelId: "d", contextWindow: 32768, replace: true });
    expect(replaced.provider).toBe("ollama");
    const after = JSON.parse(readFileSync(file, "utf8")) as { providers: Record<string, { baseUrl: string; headers?: unknown; models: { id: string }[] }> };
    expect(after.providers.ollama).toMatchObject({ baseUrl: "http://third:11434/v1", headers: { "x-kept": "1" } });
    expect(after.providers.ollama!.models.map((model) => model.id)).toEqual(["a", "d"]);
    expect(after.providers["ollama-2"]!.models.map((model) => model.id)).toEqual(["b", "c"]);
  });

  it("never changes a provider other bots use: no key typed keeps its key, a model keeps its settings, another key gets its own ID", async () => {
    const file = join(agent, "models.json");
    const custom = { id: "a", contextWindow: 131072, maxTokens: 4096, reasoning: true };
    writeFileSync(file, JSON.stringify({ providers: { ollama: { baseUrl: "http://first:11434/v1", api: "openai-completions", apiKey: "secret-1", models: [custom] } } }));
    const models = await runtime();
    const read = () => (JSON.parse(readFileSync(file, "utf8")) as { providers: Record<string, { apiKey: string; models: Record<string, unknown>[] }> }).providers;
    // The same address, no key typed, the same model without a context window: nothing of it changes.
    expect((await addLocalModel(models, { provider: "ollama", baseUrl: "http://first:11434/v1", apiKey: "", modelId: "a" })).provider).toBe("ollama");
    expect(read().ollama).toMatchObject({ apiKey: "secret-1", models: [custom] });
    // A new model there gets the default context window.
    await addLocalModel(models, { provider: "ollama", baseUrl: "http://first:11434/v1", apiKey: "", modelId: "b" });
    expect(read().ollama!.models).toEqual([custom, { id: "b", contextWindow: 32768 }]);
    // The same address with another key: a provider of its own, and the first keeps its key.
    expect((await addLocalModel(models, { provider: "ollama", baseUrl: "http://first:11434/v1", apiKey: "secret-2", modelId: "a" })).provider).toBe("ollama-2");
    expect(read().ollama!.apiKey).toBe("secret-1");
    expect(read()["ollama-2"]).toMatchObject({ apiKey: "secret-2", models: [{ id: "a", contextWindow: 32768 }] });
    // The same key as the provider has is the same server.
    expect((await addLocalModel(models, { provider: "ollama", baseUrl: "http://first:11434/v1", apiKey: "secret-1", modelId: "c" })).provider).toBe("ollama");
  });

  it("names a ready local server by its server and model, never by pi's provider ID", async () => {
    const models = await runtime();
    await addLocalModel(models, { provider: "local", baseUrl: "http://cedar.lan:8000/v1", apiKey: "", modelId: "cedar-8b" });
    await addLocalModel(models, { provider: "ollama", baseUrl: "http://localhost:11434/v1", apiKey: "", modelId: "qwen3:8b" });
    await addLocalModel(models, { provider: "ollama", baseUrl: "http://box:11434/v1", apiKey: "", modelId: "llama3" });
    const { ready } = await aiChoices(models, SETUP_WORDS.en);
    expect(ready.filter((item) => ["local", "ollama", "ollama-2"].includes(item.id))).toEqual(
      expect.arrayContaining([
        { id: "local", name: "cedar.lan:8000", detail: "cedar-8b", icon: "vllm-color", signedIn: false },
        { id: "ollama", name: "Ollama", detail: "qwen3:8b", icon: "ollama", signedIn: false },
        { id: "ollama-2", name: "Ollama · box:11434", detail: "llama3", icon: "ollama", signedIn: false },
      ]),
    );
  });

  it("refuses values that are too long or not on one line, with the reason, and writes nothing", async () => {
    expect(localProblem({ baseUrl: `http://x/${"a".repeat(3000)}` })).toBe("The address is longer than 2048 characters.");
    expect(localProblem({ baseUrl: "file:///etc" })).toBe("The address must start with http:// or https://.");
    expect(localProblem({ baseUrl: "http://x", apiKey: "k".repeat(9000) })).toBe("The key is longer than 8192 characters.");
    expect(localProblem({ baseUrl: "http://x", modelId: "m".repeat(300) })).toBe("The model ID is longer than 256 characters.");
    expect(localProblem({ baseUrl: "http://x", modelId: "a\nb" })).toBe("A value has a line break or another control character.");
    expect(localProblem({ baseUrl: "http://x", modelId: "m", contextWindow: 100 })).toContain("context window");
    await expect(addLocalModel(await runtime(), { provider: "local", baseUrl: "http://x", apiKey: "", modelId: "m".repeat(300), contextWindow: 32768 })).rejects.toThrow("longer than 256");
  });

  it("lists the server's models, and tells a refused key, no list and no answer apart", async () => {
    const listed = await server((request) => (request.authorization === "Bearer good" ? { status: 200, body: JSON.stringify({ data: [{ id: "m1" }, { id: "m2" }, { id: 3 }] }) } : { status: 401, body: "{}" }));
    expect(await serverModels(listed, "good")).toEqual({ ok: true, models: ["m1", "m2"] });
    expect(await serverModels(listed, "bad")).toEqual({ ok: false, code: "unauthorized" });
    const moved = await server(() => ({ status: 302, body: "", headers: { location: `${listed}/models` } }));
    expect(await serverModels(moved, "good")).toEqual({ ok: false, code: "no-list" });
    const huge = await server(() => ({ status: 200, body: JSON.stringify({ data: [{ id: "x".repeat(2 * 1024 * 1024) }] }) }));
    expect(await serverModels(huge, "good")).toEqual({ ok: false, code: "no-list" });
    expect(await serverModels("http://127.0.0.1:1/v1", "good")).toEqual({ ok: false, code: "unreachable" });
  });
});
