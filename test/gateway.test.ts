import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import { TerminalDm } from "../src/channels/terminal/dm.ts";
import { createChannel as terminal, terminalDir } from "../src/channels/terminal/index.ts";
import type { WakeTarget } from "../src/core/wake.ts";
import { CONNECT_WAIT_MS } from "../src/gateway/channels.ts";
import { Gateway } from "../src/gateway/gateway.ts";
import type { ChannelSink } from "../src/core/channel.ts";
import { FILES_DIR, MemoryChannel, SETTINGS } from "./support/core.ts";

// The Gateway class as the bot uses it: promises in, promises out.

const target: WakeTarget = { name: "Coworker", isWorkingOn: () => false, deliver: async () => ({ submission: "submission" }), responsibilities: async () => "" };

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries++) {
    if (tries > 200) throw new Error("timed out");
    await sleep(25);
  }
}

async function openGateway(file = ":memory:") {
  const sql = await openDatabase(file);
  const prints: string[] = [];
  const gateway = await Gateway.open(sql, {
    bot: "coworker",
    judge: () => undefined,
    settings: () => SETTINGS,
    fireTimer: async () => ({ submission: "timer" }),
    filesDir: FILES_DIR,
    print: (message) => prints.push(message),
  });
  return { sql, gateway, prints };
}

describe("Gateway", () => {
  it("wakes once for terminal messages left before the first start and between starts", async () => {
    const botDir = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    const dm = new TerminalDm(terminalDir(botDir), "alice");
    try {
      for (const text of ["before the first start", "while stopped"]) {
        const heard: (string | undefined)[] = [];
        dm.say(text);
        const { sql, gateway, prints } = await openGateway(join(botDir, "bot.sqlite"));
        try {
          const channel = terminal({ id: "local", type: "terminal" }, { botDir, botName: target.name, log: () => {} });
          const deliver: WakeTarget["deliver"] = async (wake) => {
            heard.push(...wake.events.map((event) => event.text));
            return { submission: wake.id };
          };
          await gateway.start({ ...target, deliver }, [channel]);
          await until(() => prints.includes("channel connected"));
          dm.say("online");
          await until(() => heard.includes("online"));
          expect(heard).toEqual([text, "online"]);
        } finally {
          await gateway.stop();
          await sql.close();
        }
      }
    } finally {
      rmSync(botDir, { recursive: true, force: true });
    }
  });

  it("sends once per send ID and answers a repeat with the same message", async () => {
    const { sql, gateway } = await openGateway();
    const channel = new MemoryChannel();
    await gateway.start(target, [channel]);
    const first = await gateway.send("id-1", "mem:#general", "hello");
    const again = await gateway.send("id-1", "mem:#general", "hello");
    expect(again).toEqual({ ...first, repeated: true });
    expect(channel.platform).toHaveLength(1);
    await gateway.stop();
    await sql.close();
  });

  it("starts without a channel that is still connecting, and connects it in the background", async () => {
    const { sql, gateway, prints } = await openGateway();
    const channel = new MemoryChannel();
    // A channel whose connect does not end, as when its connection is stuck, until the test lets it.
    const stuck = new MemoryChannel();
    let connect: (() => void) | undefined;
    Object.assign(stuck, { id: "stuck", start: () => new Promise<void>((resolve) => (connect = resolve)), owns: (address: string) => address.startsWith("stuck:") });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const started = gateway.start(target, [channel, stuck]);
      await until(() => connect !== undefined);
      await vi.advanceTimersByTimeAsync(CONNECT_WAIT_MS);
      await started;
    } finally {
      vi.useRealTimers();
    }
    expect(prints).toContain("channel still connecting; the bot starts without it");
    await gateway.send("id-1", "mem:#general", "hello");
    expect(channel.platform).toHaveLength(1);
    connect!();
    await until(() => prints.filter((line) => line === "channel connected").length === 2);
    await gateway.stop();
    await sql.close();
  });

  it("stops a channel that connects after it was removed", async () => {
    const { sql, gateway } = await openGateway();
    const channel = new MemoryChannel();
    let connect: (() => void) | undefined;
    let stops = 0;
    Object.assign(channel, { start: () => new Promise<void>((resolve) => (connect = resolve)), stop: async () => void stops++ });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const starting = gateway.start(target, [channel]);
      await until(() => connect !== undefined);
      await vi.advanceTimersByTimeAsync(CONNECT_WAIT_MS);
      await starting;
    } finally {
      vi.useRealTimers();
    }
    await gateway.removeChannel("mem");
    const before = stops;
    // The start ends after the removal, as a slow Telegram start could: the adapter is stopped then.
    connect!();
    await until(() => stops > before);
    await gateway.stop();
    await sql.close();
  });

  it("keeps the events a channel left from before a restart until it connects, then applies them", async () => {
    const { sql, gateway } = await openGateway();
    await sql.run("INSERT INTO gw_inbox (channel, event_id, received_at, raw) VALUES (?, ?, ?, ?)", "mem", "e1", Date.now(), JSON.stringify({ id: "e1", place: "general", text: "from before", person: "alice" }));
    // Like the real adapters, this one translates only once started, and its start takes longer than connect waits.
    const channel = new MemoryChannel();
    let connect: (() => void) | undefined;
    let started = false;
    const translate = channel.translate.bind(channel);
    Object.assign(channel, {
      start: (sink: ChannelSink) => new Promise<void>((resolve) => (connect = () => ((channel.sink = sink), (started = true), resolve()))),
      translate: async (raw: unknown) => {
        if (!started) throw new Error("channel mem is not started");
        return translate(raw);
      },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const starting = gateway.start(target, [channel]);
      await until(() => connect !== undefined);
      await vi.advanceTimersByTimeAsync(CONNECT_WAIT_MS);
      await starting;
    } finally {
      vi.useRealTimers();
    }
    const state = async () => (await sql.all<{ state: string }>("SELECT state FROM gw_inbox WHERE event_id = 'e1'"))[0]!.state;
    // Before the fix it was applied while the channel could not translate it, and stayed an error.
    expect(await state()).toBe("new");
    connect!();
    let applied = false;
    await until(() => {
      void state().then((now) => (applied = now === "done"));
      return applied;
    });
    expect(await sql.all("SELECT address, text FROM gw_messages")).toEqual([{ address: "mem:#general/e1", text: "from before" }]);
    await gateway.stop();
    await sql.close();
  });

  it("keeps the forms and what each opened form is for across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pots-forms-"));
    try {
      const view = { type: "modal", title: { type: "plain_text", text: "Deploy" }, blocks: [] };
      const modal = { title: "Ask", custom_id: "ask", components: [{ type: 18, label: "Question", component: { type: 4, custom_id: "q", style: 1 } }] };
      const opening = { form: "deploy", extra: "prod", place: "mem:#general", message: "mem:#general/m1", person: "mem:@alice", data: { private_metadata: "theirs" } };
      const first = await openGateway(join(dir, "bot.sqlite"));
      const channel = new MemoryChannel();
      await first.gateway.start(target, [channel]);
      expect(await first.gateway.forms.add("deploy", { ...view, blocks: [{ type: "divider" }] })).toMatchObject({ replaced: false, form: { name: "deploy" } });
      expect(await first.gateway.forms.add("deploy", view)).toMatchObject({ replaced: true });
      expect(await first.gateway.forms.add("ask", modal)).toMatchObject({ replaced: false, form: { name: "ask", form: modal } });
      await expect(first.gateway.forms.add("bad name", view)).rejects.toThrow('bad form name "bad name"');
      // The gateway keeps a form as it is: the adapter whose button opens it checks it.
      expect(await first.gateway.forms.add("blocks", { blocks: [] })).toMatchObject({ replaced: false });
      await expect(first.gateway.forms.add("list", [view])).rejects.toThrow("a form is a JSON object");
      await channel.sink!.formOpened("opening-1", opening);
      await first.gateway.stop();
      await first.sql.close();

      const second = await openGateway(join(dir, "bot.sqlite"));
      const again = new MemoryChannel();
      await second.gateway.start(target, [again]);
      expect((await second.gateway.forms.list()).map((form) => [form.name, form.form])).toEqual([
        ["ask", modal],
        ["blocks", { blocks: [] }],
        ["deploy", view],
      ]);
      expect(await again.sink!.form("deploy")).toEqual(view);
      expect(await again.sink!.form("nope")).toBeUndefined();
      expect(await again.sink!.formOpening("opening-1")).toEqual(opening);
      expect(await again.sink!.formOpening("opening-2")).toBeUndefined();
      expect(await second.gateway.forms.remove("deploy")).toBe(true);
      expect(await second.gateway.forms.remove("deploy")).toBe(false);
      expect(await again.sink!.form("deploy")).toBeUndefined();
      await second.gateway.stop();
      await second.sql.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sends what the first call with a send ID gave, also when a call again with it gives another text and place", async () => {
    const { sql, gateway } = await openGateway();
    const channel = new MemoryChannel();
    await gateway.start(target, [channel]);
    channel.failBeforeSend = true;
    await expect(gateway.send("id-1", "mem:#general", "hello")).rejects.toThrow("the platform is down");
    channel.failBeforeSend = false;
    expect(await gateway.send("id-1", "mem:#random", "something else")).toMatchObject({ place: "mem:#general" });
    expect(channel.platform.map(({ place, text }) => ({ place, text }))).toEqual([{ place: "general", text: "hello" }]);
    await gateway.stop();
    await sql.close();
  });

  it("rejects with the messages the agent knows", async () => {
    const { sql, gateway } = await openGateway();
    await gateway.start(target, [new MemoryChannel()]);
    await expect(gateway.send("id", "mem:#general", "  ")).rejects.toThrow("text is empty");
    await expect(gateway.send("id", "nope:#x", "hi")).rejects.toThrow('no channel for address "nope:#x". Copy addresses from a wake message or the log.');
    await expect(gateway.call("slack", "chat.postMessage", {})).rejects.toThrow('unknown channel "slack"; channels: mem');
    await expect(gateway.addChannel(new MemoryChannel())).rejects.toThrow("channel mem is already running");
    await gateway.stop();
    await sql.close();
  });

  it("refuses a text the channel would not take, before it records the send", async () => {
    const { sql, gateway } = await openGateway();
    const channel = new MemoryChannel();
    channel.checkText = (_to, text) => (text.length > 5 ? `at most 5 characters in a message; this one has ${text.length}` : undefined);
    await gateway.start(target, [channel]);
    await expect(gateway.send("id-1", "mem:#general", "too long")).rejects.toThrow("at most 5 characters in a message; this one has 8");
    expect(await sql.all("SELECT * FROM gw_outbox")).toEqual([]);
    // The same send ID with a shorter text goes out.
    expect(await gateway.send("id-1", "mem:#general", "short")).toMatchObject({ place: "mem:#general" });
    expect(channel.platform.map((m) => m.text)).toEqual(["short"]);
    await gateway.stop();
    await sql.close();
  });

  it("gives the channel Pots' own automatic line with the send, also the send again after it failed, and refuses one the channel would not send", async () => {
    const { sql, gateway } = await openGateway();
    const channel = new MemoryChannel();
    channel.checkText = async (_to, _text, line) => (line?.answering === "mem:#general/bounce" ? "No automatic reply to a bounce." : undefined);
    await gateway.start(target, [channel]);
    const notice = { place: "mem:#general", text: "I am stuck", since: Date.now() };
    await expect(gateway.postLine({ ...notice, sendId: "stuck:0:mem:#general", answering: "mem:#general/bounce" })).rejects.toThrow("No automatic reply to a bounce.");
    expect(await sql.all("SELECT * FROM gw_outbox")).toEqual([]);
    channel.failBeforeSend = true;
    const line = { ...notice, sendId: "stuck:1:mem:#general", answering: "mem:#general/m1" };
    await expect(gateway.postLine(line)).rejects.toThrow("the platform is down");
    // Another attempt at the same line, even with a new ID, retries the original send.
    await expect(gateway.postLine({ ...line, sendId: "stuck:2:mem:#general" })).rejects.toThrow("the platform is down");
    expect(await sql.all("SELECT send_id, state, answering FROM gw_outbox")).toEqual([{ send_id: line.sendId, state: "sending", answering: "mem:#general/m1" }]);
    channel.failBeforeSend = false;
    // Even when the retry no longer names the message, the outbox remembers which one the line answers.
    await gateway.postLine({ ...line, answering: undefined });
    await gateway.send("plain", "mem:#general", "hello");
    expect(channel.platform.map(({ text, answering }) => ({ text, answering }))).toEqual([{ text: "I am stuck", answering: "mem:#general/m1" }, { text: "hello", answering: undefined }]);
    await gateway.stop();
    await sql.close();
  });

  it("skips a late outage line after a thread reply, even while the inbox is still applying the reply", async () => {
    const { sql, gateway } = await openGateway();
    const channel = new MemoryChannel();
    const apply = Promise.withResolvers<void>();
    const translate = channel.translate.bind(channel);
    channel.translate = async (raw) => {
      await apply.promise;
      return translate(raw);
    };
    await gateway.start(target, [channel]);
    try {
      const notice = { sendId: "ended:1:mem:#general", place: "mem:#general", text: "I stopped", since: Date.now() };
      const reply = gateway.send("reply", "mem:#general/m1", "answer");
      // The notice only learns where to go when the reply is already in the outbox line.
      await Promise.all([reply, gateway.postLine(notice)]);
      expect(await sql.all("SELECT * FROM gw_messages")).toEqual([]);
      expect(await sql.all("SELECT send_id FROM gw_outbox")).toEqual([{ send_id: "reply" }]);
      expect(channel.platform.map((row) => row.text)).toEqual(["answer"]);
    } finally {
      apply.resolve();
      await gateway.stop();
      await sql.close();
    }
  });

  it("checks for a reply sent with call at the notice's turn, only in that place, and lets the next send through", async () => {
    const { sql, gateway } = await openGateway();
    const channel = new MemoryChannel();
    const release = Promise.withResolvers<void>();
    const logged = Promise.withResolvers<void>();
    channel.checkText = async (_to, text) => {
      if (text !== "first") return;
      await release.promise;
      return "not posted";
    };
    channel.call = async () => channel.sink!.receive("post", { id: "post", place: "general", text: "answer" });
    await gateway.start({ ...target, ownMessage: () => logged.resolve() }, [channel]);
    try {
      const notice = { sendId: "ended:1:mem:#general", place: "mem:#general", text: "I stopped", since: Date.now() };
      const first = expect(gateway.send("first", notice.place, "first")).rejects.toThrow("not posted");
      const waiting = gateway.postLine(notice);
      const next = gateway.send("next", notice.place, "next");
      await gateway.call("mem", "post", {});
      await logged.promise;
      await gateway.postLine({ ...notice, sendId: "ended:1:mem:#random", place: "mem:#random" });
      release.resolve();
      await Promise.all([first, waiting, next]);
      expect(channel.platform.map((row) => row.sendId)).toEqual(["ended:1:mem:#random", "next"]);
      expect(await sql.get("SELECT 1 FROM gw_outbox WHERE send_id = ?", notice.sendId)).toBeUndefined();
    } finally {
      release.resolve();
      await gateway.stop();
      await sql.close();
    }
  });

  it("can be stopped twice, and says so to calls after the stop", async () => {
    const { sql, gateway, prints } = await openGateway();
    await gateway.start(target, [new MemoryChannel()]);
    await Promise.all([gateway.stop(), gateway.stop()]);
    await gateway.stop();
    await expect(gateway.send("id", "mem:#general", "hi")).rejects.toThrow("the gateway is stopped");
    await expect(gateway.timers.pending()).rejects.toThrow("the gateway is stopped");
    expect(() => gateway.adapterFor("mem:#general")).toThrow("the gateway is stopped");
    expect(prints.filter((message) => /failed/.test(message))).toEqual([]);
    await sql.close();
  });

  it("writes one trace for a wake and the messages the agent sends for it", async () => {
    const { sql, gateway } = await openGateway();
    const channel = new MemoryChannel();
    const wakes: string[] = [];
    await gateway.start({ ...target, deliver: async (wake) => (wakes.push(wake.id), { submission: "submission-1" }) }, [channel]);

    await channel.sink!.receive("e1", { id: "e1", place: "general", text: "@bot hello", person: "alice" });
    await until(() => wakes.length === 1);
    await gateway.send("tool:1", "mem:#general", "on it", ["submission-1"]);
    await gateway.stop();

    const spans = await sql.all<{ name: string; trace_id: string; span_id: string; parent_id: string | null; status: string; attributes: string; links: string }>(
      "SELECT name, trace_id, span_id, parent_id, status, attributes, links FROM gw_spans ORDER BY start_at, rowid",
    );
    const wake = spans.find((span) => span.name === "wake")!;
    const trace = spans.filter((span) => span.trace_id === wake.trace_id);
    const byId = new Map(trace.map((span) => [span.span_id, span]));
    const path = (span: (typeof trace)[number]): string => (span.parent_id && byId.has(span.parent_id) ? `${path(byId.get(span.parent_id)!)} > ${span.name}` : span.name);
    expect(trace.map(path).sort()).toEqual([
      "wake",
      "wake > send",
      "wake > send > channel.send",
      "wake > send > inbox.receive",
      "wake > send > inbox.receive > inbox.apply",
      "wake > wake.deliver",
    ]);
    expect(JSON.parse(wake.attributes)).toMatchObject({ reason: "mention", place: "mem:#general", submission: "submission-1" });
    expect(JSON.parse(trace.find((span) => span.name === "send")!.attributes)).toMatchObject({ send: "tool:1", result: "sent" });
    // The wake links to the span that logged its event.
    const [link] = JSON.parse(wake.links) as { span_id: string }[];
    expect(spans.find((span) => span.span_id === link!.span_id)?.name).toBe("inbox.apply");
    expect(trace.every((span) => span.status === "ok")).toBe(true);
    await sql.close();
  });

  it("drops the fallback check-in that a pending timer from an older version still holds", async () => {
    const { sql, gateway } = await openGateway();
    await gateway.stop();
    await sql.run("INSERT INTO bot_timers (due_at, note, state, set_by, created_at) VALUES (?, '', 'pending', 'fallback', ?)", Date.now() - 1, Date.now() - 1);
    await sql.run("INSERT INTO bot_timers (due_at, note, state, set_by, created_at) VALUES (?, 'mine', 'pending', 'agent', ?)", Date.now() + 3_600_000, Date.now());
    const again = await Gateway.open(sql, { bot: "coworker", judge: () => undefined, settings: () => SETTINGS, fireTimer: async () => ({ submission: "t" }), filesDir: FILES_DIR, print: () => {} });
    expect((await again.timers.pending()).map((timer) => [timer.set_by, timer.note])).toEqual([["agent", "mine"]]);
    expect(await sql.all("SELECT state FROM bot_timers WHERE set_by = 'fallback'")).toEqual([{ state: "replaced" }]);
    await again.stop();
    await sql.close();
  });

  it("masks known secrets in a span's error before it keeps it", async () => {
    const sql = await openDatabase(":memory:");
    const gateway = await Gateway.open(sql, { bot: "coworker", judge: () => undefined, settings: () => SETTINGS, fireTimer: async () => ({ submission: "t" }), filesDir: FILES_DIR, mask: (text) => text.replaceAll("xoxb-secret-0123456789", "[secret]"), print: () => {} });
    const channel = new MemoryChannel();
    Object.assign(channel, { send: () => Promise.reject(new Error("refused token xoxb-secret-0123456789")) });
    await gateway.start(target, [channel]);
    await expect(gateway.send("id-1", "mem:#general", "hello")).rejects.toThrow();
    await gateway.stop();
    const errors = (await sql.all<{ error: string }>("SELECT error FROM gw_spans WHERE error IS NOT NULL")).map((row) => row.error);
    expect(errors.some((error) => error.includes("refused token [secret]"))).toBe(true);
    expect(errors.join("\n")).not.toContain("xoxb-secret");
    await sql.close();
  });

  it("deletes spans older than 7 days when it starts", async () => {
    const { sql, gateway } = await openGateway();
    await gateway.stop();
    await sql.run("INSERT INTO gw_spans (span_id, trace_id, name, start_at, end_at, status) VALUES ('old', 'old', 'wake', ?, ?, 'ok')", Date.now() - 8 * 86_400_000, Date.now());
    await sql.run("INSERT INTO gw_spans (span_id, trace_id, name, start_at, end_at, status) VALUES ('new', 'new', 'wake', ?, ?, 'ok')", Date.now() - 6 * 86_400_000, Date.now());
    const again = await Gateway.open(sql, { bot: "coworker", judge: () => undefined, settings: () => SETTINGS, fireTimer: async () => ({ submission: "t" }), filesDir: FILES_DIR, print: () => {} });
    await again.stop();
    expect((await sql.all<{ span_id: string }>("SELECT span_id FROM gw_spans WHERE span_id IN ('old', 'new')")).map((row) => row.span_id)).toEqual(["new"]);
    await sql.close();
  });

  it("also exports the spans over OTLP when OTEL_EXPORTER_OTLP_ENDPOINT is set", async () => {
    const received: { resource: Record<string, unknown>; spans: { name: string; traceId: string; spanId: string; parentSpanId?: string }[] }[] = [];
    const collector = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      req.on("end", () => {
        if (req.url === "/v1/traces") {
          for (const resourceSpans of (JSON.parse(body) as { resourceSpans: any[] }).resourceSpans) {
            const resource = Object.fromEntries(resourceSpans.resource.attributes.map((item: any) => [item.key, Object.values(item.value)[0]]));
            received.push({ resource, spans: resourceSpans.scopeSpans.flatMap((scope: any) => scope.spans) });
          }
        }
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
    try {
      const { sql, gateway } = await openGateway();
      const channel = new MemoryChannel();
      await gateway.start({ ...target, deliver: async () => ({ submission: "submission-1" }) }, [channel]);
      await channel.sink!.receive("e1", { id: "e1", place: "general", text: "@bot hello", person: "alice" });
      await sleep(3_200);
      await gateway.send("tool:1", "mem:#general", "on it", ["submission-1"]);
      await gateway.stop();

      const exported = received.flatMap((batch) => batch.spans);
      expect(received[0]?.resource).toMatchObject({ "service.name": "pots", "pots.bot": "coworker" });
      const stored = await sql.all<{ name: string; trace_id: string; span_id: string; parent_id: string | null }>("SELECT name, trace_id, span_id, parent_id FROM gw_spans");
      // The same spans, with the same IDs and parents, in both places.
      const key = (name: string, traceId: string, spanId: string, parent: string | null | undefined) => `${name} ${traceId} ${spanId} ${parent || "-"}`;
      expect(new Set(exported.map((span) => key(span.name, span.traceId, span.spanId, span.parentSpanId)))).toEqual(
        new Set(stored.map((span) => key(span.name, span.trace_id, span.span_id, span.parent_id))),
      );
      expect(exported.map((span) => span.name)).toEqual(expect.arrayContaining(["wake", "wake.deliver", "send", "channel.send", "inbox.apply"]));
      await sql.close();
    } finally {
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      collector.close();
    }
  });

  it("joins a send to a wake from before a restart", async () => {
    const { sql, gateway } = await openGateway();
    const channel = new MemoryChannel();
    let woken = false;
    await gateway.start({ ...target, deliver: async () => ((woken = true), { submission: "submission-7" }) }, [channel]);
    await channel.sink!.receive("e1", { id: "e1", place: "general", text: "@bot hello", person: "alice" });
    await until(() => woken);
    await gateway.stop();

    const again = await Gateway.open(sql, { bot: "coworker", judge: () => undefined, settings: () => SETTINGS, fireTimer: async () => ({ submission: "t" }), filesDir: FILES_DIR, print: () => {} });
    await again.start(target, [new MemoryChannel()]);
    await again.send("tool:9", "mem:#general", "after the restart", ["submission-7"]);
    await again.stop();
    const traces = await sql.all<{ name: string; trace_id: string }>("SELECT name, trace_id FROM gw_spans WHERE name IN ('wake', 'send')");
    expect(new Set(traces.map((span) => span.trace_id)).size).toBe(1);
    await sql.close();
  });

  it("runs without the export, and says why, when an OTEL_ variable is wrong", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "not a url";
    try {
      const { sql, gateway, prints } = await openGateway();
      await gateway.start(target, [new MemoryChannel()]);
      expect(await gateway.send("id-1", "mem:#general", "hello")).toMatchObject({ place: "mem:#general" });
      await gateway.stop();
      expect(prints).toContain("trace export off");
      await sql.close();
    } finally {
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    }
  });
});
