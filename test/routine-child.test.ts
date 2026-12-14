import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { Agent } from "../src/agent/agent.ts";
import { type FakeModel, type FakeRequest, startFakeModel } from "./support/fake-model.ts";

// A routine's child, started by the agent itself: its model is checked again at each run, with a deadline, and while
// the routine's earlier child works, that comes first, also when the model is refused now.

// A minute is 0.6 s here, so the check's deadline (20 s) is 0.2 s. Read when Pots' modules load: they are imported
// after this.
process.env.POTS_TEST_TIME_SCALE = "0.01";

/** Only the children have the model fake/helper. */
const isChild = (request: FakeRequest) => request.model === "helper";

/** How pi's check of a provider's sign-in answers now. */
type Check = "signed in" | "signed out" | "hangs";

describe("a routine's child", { timeout: 60_000 }, () => {
  const dirs: string[] = [];
  let model: FakeModel | undefined;
  let agent: Agent | undefined;
  let close: (() => Promise<void>) | undefined;
  let release: (() => void) | undefined;

  afterEach(async () => {
    release?.();
    await agent?.close();
    await close?.();
    await model?.close();
    agent = close = model = release = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** An agent whose children wait for release() before their model answers; check: how the sign-in check answers. */
  async function setUp(): Promise<{ check: (how: Check) => void }> {
    const { Agent, openDatabase } = await import("../src/agent/agent.ts");
    const { createCodemode } = await import("../src/agent/codemode.ts");
    const { openModels } = await import("../src/agent/models.ts");
    const dir = mkdtempSync(join(tmpdir(), "pots-routine-child-"));
    dirs.push(dir);
    const workspace = join(dir, "workspace");
    mkdirSync(workspace);
    const answered = new Promise<void>((resolve) => (release = resolve));
    model = await startFakeModel(async (request) => {
      if (isChild(request)) await answered;
      return { text: "done" };
    });
    const pi = join(dir, "pi");
    mkdirSync(pi);
    const ids = ["coworker", "helper"].map((id) => ({ id, contextWindow: 128_000 }));
    const config = { providers: { fake: { baseUrl: model.url, api: "openai-completions", apiKey: "fake", compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: ids } } };
    writeFileSync(join(pi, "models.json"), JSON.stringify(config));
    const before = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = pi;
    let how: Check = "signed in";
    try {
      const real = await openModels();
      const models = new Proxy(real, {
        get(target, property) {
          if (property === "getAvailable")
            return (provider?: string, options?: { signal?: AbortSignal }) =>
              how === "hangs" ? new Promise(() => {}) : how === "signed out" ? Promise.resolve([]) : target.getAvailable(provider, options);
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as Models;
      const database = await openDatabase(join(dir, "bot.sqlite"));
      close = () => database.close();
      agent = await Agent.open({
        database,
        models,
        model: "fake/coworker",
        thinking: "off",
        compaction: () => ({}),
        workspace,
        shellEnv: process.env,
        screen: { current: () => ({ key: "none", label: "no screen", env: {} }), bot: dir, name: () => "Test" },
        sections: [{ name: "identity", render: () => "You are a test bot." }],
        children: { max: () => 2, sections: [{ name: "child", render: () => "You are a child." }], place: () => undefined, failed: async () => "0" },
        codemode: createCodemode(),
        actions: { send: async () => ({ message: "test:#general/1" }), react: async () => {}, call: async () => null },
        log: () => {},
      });
      await agent.resume();
    } finally {
      if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = before;
    }
    return { check: (next) => (how = next) };
  }

  it("refuses a model whose check does not answer in time, when the routine is added and when it runs", async () => {
    const { check } = await setUp();
    check("hangs");
    const late = "the check of fake/helper did not end in 0.2 s: its provider did not answer.";
    expect(await agent!.childChoiceProblem({ model: "fake/helper" })).toBe(late);
    expect(await agent!.startChild("digest", "sum up the day", { model: "fake/helper" })).toEqual({ refused: late });
    check("signed in");
    expect(await agent!.startChild("digest", "sum up the day", { model: "fake/helper" })).toEqual({ id: "c1" });
  });

  it("finds the routine's earlier child working before it refuses a model signed out since", async () => {
    const { check } = await setUp();
    expect(await agent!.startChild("digest", "sum up the day", { model: "fake/helper" })).toEqual({ id: "c1" });
    while (!model!.requests.some(isChild)) await new Promise((resolve) => setTimeout(resolve, 20));
    for (const how of ["signed out", "hangs"] as const) {
      check(how);
      expect(await agent!.startChild("digest", "sum up the day", { model: "fake/helper" })).toEqual({ working: "c1" });
    }
    // Another routine has no child that works: it is refused.
    check("signed out");
    expect(await agent!.startChild("other", "look around", { model: "fake/helper" })).toEqual({
      refused: 'fake/helper is not signed in on this computer: pi has no login or key for "fake". A person signs in with pots login in their terminal; a codemode script lists the models you can use with models.getAvailableOfType("chat").',
    });
  });
});
