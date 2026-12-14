import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { botPaths } from "../src/bot/definition.ts";
import { MODEL_NOTES, notedModels, paidBy } from "../src/bot/model-notes.ts";
import { childSection, modelNotes, type PromptFacts, workSection } from "../src/bot/prompt.ts";
import { firstWake } from "../src/bot/new-bot.ts";

/** A check that throws, or never answers. */
type Fails = "throws" | "hangs";

/**
 * pi's models: the catalog, and how each provider is signed in (none: not signed in). checks: a provider whose
 * getAvailable or checkAuth throws or never answers.
 */
function fakeModels(
  catalog: { provider: string; id: string; cost?: number }[],
  auth: Record<string, { type: "oauth" | "api_key"; subscription?: string; source?: string }>,
  checks: Record<string, { available?: Fails; auth?: Fails }> = {},
): Models {
  const models = catalog.map(
    ({ provider, id, cost = 0 }) => ({ provider, id, cost: { input: cost, output: cost * 5, cacheRead: 0, cacheWrite: 0 } }) as unknown as Model<Api>,
  );
  const answer = <T>(how: Fails | undefined, value: T): Promise<T> =>
    how === "throws" ? Promise.reject(new Error("check failed")) : how === "hangs" ? new Promise<T>(() => {}) : Promise.resolve(value);
  return {
    getModels: () => models,
    getAvailable: (provider: string) => answer(checks[provider]?.available, auth[provider] ? models.filter((model) => model.provider === provider) : []),
    checkAuth: (provider: string) => answer(checks[provider]?.auth, auth[provider] ? { type: auth[provider].type, ...(auth[provider].source ? { source: auth[provider].source } : {}) } : undefined),
    getProvider: (provider: string) =>
      auth[provider] ? { auth: { oauth: { name: auth[provider].subscription ?? "", isSubscription: auth[provider].subscription !== undefined } } } : undefined,
  } as unknown as Models;
}

describe("Pots' notes on models", () => {
  it("lists only the signed-in models that have a note, with how each is paid, in the order of the notes", async () => {
    const models = fakeModels(
      [
        { provider: "openai-codex", id: "gpt-6.2-sol" },
        { provider: "anthropic", id: "claude-opus-5-5" },
        { provider: "anthropic", id: "claude-fable-5-2" },
        { provider: "anthropic", id: "claude-opus-4-8" },
        { provider: "google", id: "gemini-4-neon", cost: 3 },
        { provider: "agy", id: "claude-opus-5-5" },
        { provider: "openrouter", id: "anthropic/claude-opus-5-5", cost: 4 },
        { provider: "ollama", id: "qwen3:8b" },
        { provider: "my-endpoint", id: "gemini-4-neon" },
        // pi's Google AI Ultra login, which Pots does not offer: signed in with the pi command line, it gets no note.
        { provider: "google-ai-ultra", id: "gemini-4-neon" },
      ],
      {
        anthropic: { type: "oauth", subscription: "Anthropic (Claude Pro/Max)" },
        "openai-codex": { type: "oauth", subscription: "OpenAI (ChatGPT Plus/Pro)" },
        agy: { type: "oauth", subscription: "Google AI subscription (Antigravity)" },
        openrouter: { type: "api_key" },
        "my-endpoint": { type: "api_key" },
        "google-ai-ultra": { type: "oauth", subscription: "Google AI Ultra plan" },
      },
    );
    const noted = await notedModels(models);
    expect(noted.map(({ models }) => models)).toEqual([
      [{ ref: "anthropic/claude-fable-5-2", provider: "anthropic", paid: { subscription: "Anthropic (Claude Pro/Max)" } }],
      [
        { ref: "anthropic/claude-opus-5-5", provider: "anthropic", paid: { subscription: "Anthropic (Claude Pro/Max)" } },
        { ref: "agy/claude-opus-5-5", provider: "agy", paid: { subscription: "Google AI subscription (Antigravity)" } },
        { ref: "openrouter/anthropic/claude-opus-5-5", provider: "openrouter", paid: { input: 4, output: 20 } },
      ],
      [{ ref: "openai-codex/gpt-6.2-sol", provider: "openai-codex", paid: { subscription: "OpenAI (ChatGPT Plus/Pro)" } }],
      [{ ref: "my-endpoint/gemini-4-neon", provider: "my-endpoint", paid: undefined }],
    ]);
    const text = modelNotes(noted);
    expect(text).toContain("What people say about models, in AGENTS.md, comes first.");
    // The same model through two subscriptions: each is named, so the agent knows whose limits a choice uses.
    expect(text).toContain(
      "Subscriptions, by provider: anthropic = Anthropic (Claude Pro/Max), agy = Google AI subscription (Antigravity), openai-codex = OpenAI (ChatGPT Plus/Pro); each has usage limits of its own, which every bot here shares.",
    );
    expect(text).toContain("A price after a model is per million tokens in / out, paid with an API key.");
    expect(text).toContain("  - anthropic/claude-opus-5-5, agy/claude-opus-5-5, openrouter/anthropic/claude-opus-5-5 ($4 / $20): Anthropic's everyday model");
    expect(text).toContain("  - my-endpoint/gemini-4-neon: Google's model");
    expect(text.match(/anthropic = /g)).toHaveLength(1);
    expect(text).not.toContain("google/gemini-4-neon");
    expect(text).not.toContain("claude-opus-4-8");
    expect(text).not.toContain("qwen3");
  });

  it("says nothing of subscriptions or prices that none of the listed models has", async () => {
    const text = modelNotes(await notedModels(fakeModels([{ provider: "my-endpoint", id: "gpt-6.2-sol" }], { "my-endpoint": { type: "api_key" } })));
    expect(text).toContain("  - my-endpoint/gpt-6.2-sol: OpenAI's everyday model");
    expect(text).not.toContain("Subscriptions");
    expect(text).not.toContain("A price after a model");
  });

  it("leaves out only the models of a provider whose check fails or never answers, and names no payment it cannot tell", async () => {
    const catalog = [
      { provider: "anthropic", id: "claude-opus-5-5", cost: 4 },
      { provider: "openai-codex", id: "gpt-6.2-sol", cost: 2 },
      { provider: "agy", id: "gemini-4-neon" },
      { provider: "openrouter", id: "openai/gpt-6.3-astra", cost: 8 },
    ];
    const auth = {
      anthropic: { type: "oauth" as const, subscription: "Anthropic (Claude Pro/Max)" },
      "openai-codex": { type: "oauth" as const, subscription: "OpenAI (ChatGPT Plus/Pro)" },
      agy: { type: "oauth" as const, subscription: "Google AI subscription (Antigravity)" },
      openrouter: { type: "api_key" as const },
    };
    const noted = await notedModels(
      fakeModels(catalog, auth, { anthropic: { auth: "throws" }, "openai-codex": { available: "hangs" }, agy: { available: "throws" } }),
      undefined,
      50,
    );
    expect(noted.flatMap(({ models }) => models)).toEqual([
      // Its sign-in could not be checked: not taken for a model paid by the token.
      { ref: "anthropic/claude-opus-5-5", provider: "anthropic", paid: undefined },
      { ref: "openrouter/openai/gpt-6.3-astra", provider: "openrouter", paid: { input: 8, output: 40 } },
    ]);
  });

  it("gives a price as the catalog has it", () => {
    const text = modelNotes([{ note: "A note.", models: [{ ref: "my/gpt-6-luna", provider: "my", paid: { input: 0.004, output: 12.34 } }] }]);
    expect(text).toContain("  - my/gpt-6-luna ($0.004 / $12.34): A note.");
  });

  it("matches a model's ID as other providers write it, and not its neighbours", () => {
    const note = (id: string) => MODEL_NOTES.filter(({ match }) => match.test(id)).map(({ note }) => note.split(".")[0]);
    expect(note("claude-opus-5.5")).toEqual(["Anthropic's everyday model for coding and knowledge work"]);
    expect(note("us.anthropic.claude-opus-5-5-v1:0")).toHaveLength(1);
    expect(note("claude-opus-5-5-20260922")).toHaveLength(1);
    expect(note("claude-opus-5")).toEqual([]);
    expect(note("claude-opus-4-5")).toEqual([]);
    expect(note("gpt-6.1-sol")).toEqual([]);
    expect(note("gpt-5.6-luna")).toEqual([]);
    expect(note("openai/gpt-6.3-astra")).toHaveLength(1);
    expect(note("gpt-6.2-astra")).toEqual([]);
    expect(note("claude-sonnet-5-5")).toEqual(["Anthropic's faster, cheaper models"]);
    expect(note("anthropic/claude-haiku-5.5:batch")).toEqual(["Anthropic's faster, cheaper models"]);
    expect(note("gpt-6.2-sol")).toEqual(["OpenAI's everyday model"]);
    expect(note("openai/gpt-6.2-sol-fast")).toEqual(["OpenAI's everyday model"]);
    expect(note("openai/gpt-6.2-sol:batch")).toEqual(["OpenAI's everyday model"]);
    expect(note("us.openai.gpt-6.2-sol")).toEqual(["OpenAI's everyday model"]);
    expect(note("openai/gpt-6.2-sol-pro")).toEqual([]);
    expect(note("openai/gpt-6.3-astra-pro:batch")).toEqual([]);
    expect(note("gpt-6-luna")).toEqual(["OpenAI's smallest model, for focused, high-volume tasks; far weaker than Sol"]);
    expect(note("openai/gpt-6-luna-decisions")).toEqual([]);
    expect(note("agy/gemini-4-neon")).toEqual(["Google's model for complex coding and analysis"]);
    expect(note("google/gemini-4-neon-fast")).toEqual(["Google's model for complex coding and analysis"]);
    expect(note("gemini-4-neon-lite")).toEqual([]);
    expect(note("gemini-pro-orchestrator-neon")).toEqual([]);
  });

  it("is in the main agent's and the children's prompt only when a noted model is signed in", () => {
    const work = join(tmpdir(), "pots-notes");
    const facts: PromptFacts = {
      id: "ada",
      name: "Ada",
      paths: botPaths(join(work, "bots", "ada")),
      botsDir: join(work, "bots"),
      pots: "pots",
      machine: { os: "Linux 6.8 (arm64)", hostname: "box", user: "ada", shell: "bash" },
      secretsDir: join(work, "secrets"),
      sharedMemory: join(work, "memory"),
    };
    const noted = [{ note: "A note.", models: [{ ref: "anthropic/claude-opus-5-5", provider: "anthropic", paid: { subscription: "Anthropic (Claude Pro/Max)" } }] }];
    for (const section of [workSection(facts, noted), childSection(facts, noted)]) expect(section).toContain("  - anthropic/claude-opus-5-5: A note.\n");
    for (const section of [workSection(facts), childSection(facts)]) expect(section).not.toContain("Pots' notes on the models");
    expect(workSection(facts)).toContain("Keep what a person says about which model or command line does which work in your AGENTS.md.");
  });

  it("has the first start ask about models and coding agents' command lines, when there is a choice", () => {
    expect(firstWake({ id: "ada" }, { person: "ada", command: "pots init" }, [])).toContain(
      "If this computer has two or more AI providers signed in, or a coding agent's command line such as Claude Code or Codex, then also ask ada in plain words whether they want particular ones for particular work; they can skip it.",
    );
  });
});

describe("how a provider is paid", () => {
  it("names the subscription, says an API key, and nothing when pi's check fails or does not answer, or cannot tell", async () => {
    const models = fakeModels(
      [],
      {
        anthropic: { type: "oauth", subscription: "Anthropic (Claude Pro/Max)" },
        openai: { type: "api_key", source: "OPENAI_API_KEY" },
        // pi calls a subscription's token from the environment an API key too.
        claude: { type: "api_key", source: "ANTHROPIC_OAUTH_TOKEN" },
      },
      { slow: { auth: "hangs" }, broken: { auth: "throws" } },
    );
    expect(await paidBy(models, "anthropic")).toEqual({ subscription: "Anthropic (Claude Pro/Max)" });
    expect(await paidBy(models, "openai")).toBe("key");
    expect(await paidBy(models, "claude")).toBeUndefined();
    expect(await paidBy(models, "broken")).toBeUndefined();
    expect(await paidBy(models, "local")).toBeUndefined();
    expect(await paidBy(models, "slow", 50)).toBeUndefined();
  });
});
