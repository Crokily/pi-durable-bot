import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { botPaths } from "../src/bot/definition.ts";
import { MODEL_NOTES, notedModels } from "../src/bot/model-notes.ts";
import { childSection, modelNotes, type PromptFacts, workSection } from "../src/bot/prompt.ts";
import { firstWake } from "../src/cli/bots.ts";

/** The models pi reports as signed in, and how each provider is signed in. */
function fakeModels(
  available: { provider: string; id: string; cost?: number }[],
  auth: Record<string, { type: "oauth" | "api_key"; subscription?: string }>,
): Models {
  const models = available.map(
    ({ provider, id, cost = 0 }) => ({ provider, id, cost: { input: cost, output: cost * 5, cacheRead: 0, cacheWrite: 0 } }) as unknown as Model<Api>,
  );
  return {
    getAvailable: async () => models,
    checkAuth: async (provider: string) => (auth[provider] ? { type: auth[provider].type } : undefined),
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
        { provider: "anthropic", id: "claude-opus-4-8" },
        { provider: "agy", id: "claude-opus-5-5" },
        { provider: "openrouter", id: "anthropic/claude-opus-5-5", cost: 4 },
        { provider: "ollama", id: "qwen3:8b" },
        { provider: "my-endpoint", id: "gemini-4-neon" },
      ],
      {
        anthropic: { type: "oauth", subscription: "Anthropic (Claude Pro/Max)" },
        "openai-codex": { type: "oauth", subscription: "OpenAI (ChatGPT Plus/Pro)" },
        agy: { type: "oauth", subscription: "Google AI subscription (Antigravity)" },
        openrouter: { type: "api_key" },
        "my-endpoint": { type: "api_key" },
      },
    );
    const noted = await notedModels(models);
    expect(noted.map(({ models }) => models)).toEqual([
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
    expect(text).not.toContain("claude-opus-4-8");
    expect(text).not.toContain("qwen3");
  });

  it("says nothing of subscriptions or prices that none of the listed models has", async () => {
    const text = modelNotes(await notedModels(fakeModels([{ provider: "my-endpoint", id: "gpt-6.2-sol" }], { "my-endpoint": { type: "api_key" } })));
    expect(text).toContain("  - my-endpoint/gpt-6.2-sol: OpenAI's everyday model");
    expect(text).not.toContain("Subscriptions");
    expect(text).not.toContain("A price after a model");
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
    expect(note("openai/gpt-6.2-astra")).toHaveLength(1);
    expect(note("claude-sonnet-5-5")).toEqual(note("claude-haiku-5.5"));
    expect(note("gpt-6-luna")).toHaveLength(1);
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

  it("has the first start ask about models and coding agents' command lines", () => {
    expect(firstWake({ id: "ada" }, { person: "ada", command: "pots init" }, [])).toContain(
      "whether they want particular models for particular work, and, if this computer has a coding agent's command line such as Claude Code or Codex, whether some work should go to it instead of a child.",
    );
  });
});
