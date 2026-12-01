import type { Api, Model, Models, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { type ToolEnvironment, ToolEnvironments } from "../src/agent/tool-environment.ts";

// The tool environment each model request carries, for a provider that runs tools itself, on its own.

function recording(): { models: Models; seen: (SimpleStreamOptions & { toolEnvironment?: ToolEnvironment })[] } {
  const seen: (SimpleStreamOptions & { toolEnvironment?: ToolEnvironment })[] = [];
  const streamSimple = ((_model: unknown, _context: unknown, options?: SimpleStreamOptions) => {
    seen.push(options ?? {});
    return undefined;
  }) as unknown as Models["streamSimple"];
  return { models: { streamSimple, getModel: () => undefined } as unknown as Models, seen };
}

const model = { id: "m", provider: "p", api: "openai-completions" } as Model<Api>;

describe("tool environments by conversation", () => {
  it("gives a request its conversation's environment, and leaves others as they are", () => {
    const environments = new ToolEnvironments();
    const { models, seen } = recording();
    const wrapped = environments.wrap(models);
    const [main, child, other] = [new AbortController().signal, new AbortController().signal, new AbortController().signal];
    const mask = (text: string) => text.replaceAll("hunter2", "[secret]");
    environments.request(main, { conversation: "1", cwd: "/bot/workspace", env: { POTS_BOT: "ada" }, mask, protect: ["/pots/secrets"], native: true });
    environments.request(child, { conversation: "7", cwd: "/bot/workspace", env: { POTS_BOT: "ada", POTS_CHILD: "c1" }, native: true });
    wrapped.streamSimple(model, { messages: [] }, { signal: main, sessionId: "s" });
    wrapped.streamSimple(model, { messages: [] }, { signal: child });
    wrapped.streamSimple(model, { messages: [] }, { signal: other });
    wrapped.streamSimple(model, { messages: [] });
    expect(seen[0]).toMatchObject({ sessionId: "s", toolEnvironment: { conversation: "1", cwd: "/bot/workspace", env: { POTS_BOT: "ada" }, protect: ["/pots/secrets"], native: true } });
    expect(seen[0]!.toolEnvironment!.mask!("a hunter2 b")).toBe("a [secret] b");
    expect(seen[1]!.toolEnvironment).toMatchObject({ conversation: "7", env: { POTS_CHILD: "c1" } });
    expect(seen[2]!.toolEnvironment).toBeUndefined();
    expect(seen[3]!.toolEnvironment).toBeUndefined();
  });
});
