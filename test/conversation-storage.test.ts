import { afterEach, describe, expect, it } from "vitest";
import { agentRequests, type FakeModel, type FakeReply, type FakeRequest, isChild, startFakeModel } from "./support/fake-model.ts";
import { ME, TestGateway, waitFor } from "./support/gateway.ts";

let model: FakeModel;
let gateway: TestGateway;

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
});

function script(request: FakeRequest): FakeReply {
  const last = request.messages.at(-1);
  if (isChild(request)) return { text: "the child's answer" };
  const send = { call: { name: "send", arguments: { to: "test:#general", text: "done" } } };
  if (last?.role !== "user") return request.messages.at(-2)?.toolCalls?.includes("send") ? { text: "sent" } : send;
  if (last.content.includes("reproduce it")) return { call: { name: "bash", arguments: { command: "echo the-bug-$((6 * 7))" } } };
  if (last.content.includes("ask a child")) return { call: { name: "task", arguments: { action: "start", title: "helper", brief: "answer" } } };
  if (last.content.includes("hello")) return send;
  return { text: "noted" };
}

describe("the conversation storage the prompt names", { timeout: 90_000 }, () => {
  it("finds a command's output from before a page turn, the turn, a wake and a child, by the names the prompt gives", async () => {
    model = await startFakeModel(script);
    gateway = new TestGateway({ model });
    await gateway.start();
    gateway.say("general", "alice", `@${ME} reproduce it`);
    await waitFor(() => gateway.sent().length === 1, { what: "the first reply" });
    gateway.say("general", "alice", `@${ME} ask a child`);
    await waitFor(() => gateway.query("SELECT id FROM pi_conversations WHERE owner_conversation_id = 1").length === 1, { what: "the child" });
    await waitFor(() => gateway.sent().length === 2, { what: "the second reply" });
    expect((await gateway.run(["turn-page", "--note", "a new page"])).status).toBe(0);
    gateway.say("general", "alice", `@${ME} hello`);
    await waitFor(() => gateway.sent().length === 3, { what: "the reply on the new page" });

    const prompt = agentRequests(model).at(-1)!.system;
    for (const name of ["pi_entries(id, conversation_id, record)", "conversation_id 1", "pi_conversations", "owner_conversation_id 1", "$.kind", "bot.wake", "pi.assistant", "pi.tool-result", "pi.reset", "$.model", "timestamp"]) {
      expect(prompt).toContain(name);
    }
    expect(prompt).not.toContain("the-bug-42");

    const entries = gateway.query<{ kind: string; model: string | null }>(
      "SELECT json_extract(record, '$.kind') AS kind, json_extract(record, '$.model') AS model FROM pi_entries WHERE conversation_id = 1 ORDER BY id",
    );
    const kinds = entries.map((entry) => entry.kind);
    for (const kind of ["bot.wake", "pi.assistant", "pi.tool-result", "pi.reset"]) expect(kinds).toContain(kind);
    const output = entries.find((entry) => entry.kind === "pi.tool-result" && entry.model?.includes("the-bug-42"));
    expect(output).toBeDefined();
    expect(kinds.indexOf("pi.reset")).toBeGreaterThan(entries.indexOf(output!));
    expect(entries.find((entry) => entry.kind === "pi.assistant" && entry.model?.includes("echo the-bug-$((6 * 7))"))).toBeDefined();
    for (const entry of entries.filter((each) => each.model !== null)) {
      for (const message of JSON.parse(entry.model!) as { timestamp: unknown }[]) expect(message.timestamp).toBeGreaterThan(0);
    }

    const [child] = gateway.query<{ id: number }>("SELECT id FROM pi_conversations WHERE owner_conversation_id = 1");
    expect(gateway.query("SELECT id FROM pi_entries WHERE conversation_id = ? AND json_extract(record, '$.model') LIKE '%the child''s answer%'", child!.id)).toHaveLength(1);
  });
});
