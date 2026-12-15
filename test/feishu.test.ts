import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { createChannel } from "../src/channels/feishu/index.ts";
import type { ChannelAdapter, ChannelSink, Happening } from "../src/core/channel.ts";
import { Bytes, FakeFeishu, Reply, Stall } from "./support/feishu.ts";
import { trackPresses } from "./support/buttons.ts";

// The Feishu (Lark) adapter against a fake Feishu on this computer: its OpenAPI, and the long connection, so the SDK's
// WSClient connects, takes events and acks them for real. The events are shaped as Feishu's docs show them.

const GROUP = "oc_group0000000000000000000000001";
const DM = "oc_dm00000000000000000000000000001";
const TOPICS = "oc_topic0000000000000000000000001";
const THREADED = "oc_thread000000000000000000000001";
const ALICE = "ou_alice";
const BOB = "ou_bob";
const TIME = 1_764_750_000_000;

let eventCount = 0;

/** An event as Feishu pushes it over the long connection (schema 2.0). */
function pushed(type: string, event: unknown, createTime = String(TIME)) {
  return {
    schema: "2.0",
    header: { event_id: `ev-${++eventCount}`, event_type: type, create_time: createTime, token: "verification-token-not-for-the-log", app_id: "cli_a1b2c3d4e5f60718", tenant_key: "tenant" },
    event,
  };
}

/** A message someone sent, as im.message.receive_v1 gives it. */
function received(message: Record<string, unknown>, sender = ALICE, senderType = "user") {
  return pushed("im.message.receive_v1", {
    sender: { sender_id: { open_id: sender, union_id: "on_x", user_id: "u1" }, sender_type: senderType, tenant_key: "tenant" },
    message: {
      message_id: "om_1",
      chat_id: GROUP,
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: "hello" }),
      create_time: String(TIME),
      update_time: String(TIME),
      ...message,
    },
  });
}

/** A message as the REST API gives it: history, get, and a send's answer. */
function apiMessage(fields: Record<string, unknown>) {
  return {
    message_id: "om_h1",
    msg_type: "text",
    create_time: String(TIME),
    update_time: String(TIME),
    deleted: false,
    updated: false,
    chat_id: GROUP,
    sender: { id: ALICE, id_type: "open_id", sender_type: "user", tenant_key: "tenant" },
    body: { content: JSON.stringify({ text: "from history" }) },
    mentions: [],
    ...fields,
  };
}

/** A sink like the gateway's: it drops a known event ID, and keeps raws as JSON, as the inbox does. */
function memorySink(
  options: {
    lastAlive?: number;
    /** The newest logged message per place, and the raws the log keeps per message address. */
    newest?: Record<string, string>;
    logged?: Record<string, unknown[]>;
    threads?: Record<string, string[]>;
    places?: string[];
    fail?: (id: string) => boolean;
    /** Each receive waits for this before it stores. */
    hold?: () => Promise<void>;
  } = {},
) {
  const events: { id: string; raw: any }[] = [];
  const logs: string[] = [];
  const sending: string[] = [];
  const sink: ChannelSink = {
    receive: async (id, raw) => {
      await options.hold?.();
      if (options.fail?.(id)) throw new Error("database is locked");
      if (!events.some((event) => event.id === id)) events.push({ id, raw: JSON.parse(JSON.stringify(raw)) });
    },
    newestMessage: async (place) => options.newest?.[place],
    logged: async (message) => options.logged?.[message] ?? [],
    sending: async (place) => void sending.push(place),
    threads: async (place) => options.threads?.[place] ?? [],
    places: async () => options.places ?? [],
    lastAlive: () => options.lastAlive,
    form: async () => undefined,
    formOpened: async () => {},
    formOpening: async () => undefined,
    log: (text, data) => logs.push(`${text} ${JSON.stringify(data ?? {})}`),
  };
  return { sink, events, logs, sending };
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; !check(); await sleep(10)) {
    if (Date.now() > end) throw new Error("timed out");
  }
}

let cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

/** A fake Feishu with the usual answers: Alice's and Bob's names, the group's info, and sends. */
async function fakeFeishu(): Promise<FakeFeishu> {
  const fake = await FakeFeishu.start();
  cleanup.push(() => fake.close());
  fake.route("GET", "/contact/v3/users/(ou_\\w+)", (_request, match) =>
    match[1] === ALICE ? { user: { open_id: ALICE, name: "Alice" } } : match[1] === BOB ? { user: { open_id: BOB, name: "Bob" } } : new Reply(400, { code: 41050, msg: "no user authority error" }),
  );
  fake.route("GET", "/im/v1/chats/(oc_\\w+)", (_request, match) => (match[1] === GROUP
      ? { name: "Lab", description: "the lab's group", chat_mode: "group", group_message_type: "chat" }
      : match[1] === TOPICS
        ? { name: "Ideas", chat_mode: "topic" }
        : match[1] === THREADED
          ? { name: "Threads", chat_mode: "group", group_message_type: "thread" }
          : match[1]!.startsWith("oc_dm")
            ? { chat_mode: "p2p" }
            : { chat_mode: "group" }),
  );
  let posted = 0;
  // As Feishu does, a second request with a uuid it has seen gives the first message.
  const byUuid = new Map<string, unknown>();
  const post = (request: { body: any; query: URLSearchParams }, chat: string, extra: Record<string, unknown> = {}) => {
    const uuid = request.body.uuid as string | undefined;
    if (uuid && byUuid.has(uuid)) return byUuid.get(uuid);
    const message = apiMessage({
      message_id: `om_sent${++posted}`,
      chat_id: chat,
      msg_type: request.body.msg_type,
      body: { content: request.body.content },
      sender: { id: fake.appId, id_type: "app_id", sender_type: "app", tenant_key: "tenant" },
      create_time: String(TIME + posted),
      update_time: String(TIME + posted),
      ...extra,
    });
    if (uuid) byUuid.set(uuid, message);
    return message;
  };
  fake.route("POST", "/im/v1/messages", (request) => post(request, request.query.get("receive_id_type") === "chat_id" ? request.body.receive_id : DM));
  fake.route("POST", "/im/v1/messages/(om_\\w+)/reply", (request, match) => post(request, GROUP, { root_id: match[1], parent_id: match[1] }));
  return fake;
}

/** A started adapter on the fake, in a bot folder of its own, and the sink it stores into. */
async function connect(options: Parameters<typeof memorySink>[0] & { fake?: FakeFeishu; dir?: string; secret?: string; domain?: string; requestMs?: number } = {}) {
  const fake = options.fake ?? (await fakeFeishu());
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "pots-feishu-"));
  if (!options.dir) cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "feishu.env"), `FEISHU_APP_ID=${fake.appId}\nFEISHU_APP_SECRET=${options.secret ?? fake.appSecret}\n`);
  const envLogs: string[] = [];
  const channel = await createChannel(
    { id: "feishu", type: "feishu", secrets: join(dir, "feishu.env"), domain: options.domain ?? fake.url },
    { botDir: dir, botName: "Pots", log: (text, data) => envLogs.push(`${text} ${JSON.stringify(data ?? {})}`) },
    options.requestMs,
  );
  const { sink, events, logs, sending } = memorySink(options);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await channel.stop();
  };
  cleanup.push(stop);
  await channel.start(sink);
  /** Push events and wait until the adapter stored `stored` more. */
  const push = async (events_: unknown[], stored = events_.length) => {
    const before = events.length;
    const acks = await Promise.all(events_.map((event) => fake.push(event)));
    await until(() => events.length >= before + stored);
    return { stored: events.slice(before), acks };
  };
  const one = async (event: unknown): Promise<Happening[]> => {
    const { stored } = await push([event]);
    return channel.translate(stored[0]!.raw);
  };
  return { fake, channel, sink, events, logs, envLogs, sending, push, one, dir, stop };
}

describe("Feishu channel: receiving", () => {
  it("connects with the app's token, knows itself, and stores an event before it acks it", async () => {
    let release!: () => void;
    let gate: Promise<void> = new Promise((resolve) => (release = resolve));
    const { fake, channel, events } = await connect({ hold: () => gate });
    expect(channel.me).toEqual({ address: "feishu:@ou_bot", name: "Pots", bot: true });
    expect(fake.requested("GET", "/bot/v3/info")[0]!.auth).toBe(`Bearer ${fake.token}`);
    expect(fake.connections).toBe(1);

    const acked = fake.push(received({ message_id: "om_1" }));
    await sleep(300);
    // Not stored yet, so not acked.
    expect(fake.acks).toEqual([]);
    expect(events).toEqual([]);
    release();
    expect(await acked).toEqual({ code: 200 });
    expect(events.map((event) => event.id)).toEqual(["message:om_1"]);
    // The verification token stays out of the log.
    expect(JSON.stringify(events[0]!.raw)).not.toContain("verification-token");
    gate = Promise.resolve();
  });

  it("acks 500 when the store fails, so Feishu pushes it again; the same message twice is stored once", async () => {
    let failures = 1;
    const { fake, events, logs } = await connect({ fail: (id) => id === "message:om_1" && failures-- > 0 });
    expect(await fake.push(received({ message_id: "om_1" }))).toEqual({ code: 500 });
    expect(events).toEqual([]);
    expect(logs.some((line) => line.startsWith("event not stored"))).toBe(true);
    // Feishu pushes it again, with another event ID, and once more.
    expect(await fake.push(received({ message_id: "om_1" }))).toEqual({ code: 200 });
    expect(await fake.push(received({ message_id: "om_1" }))).toEqual({ code: 200 });
    expect(events.map((event) => event.id)).toEqual(["message:om_1"]);
  });

  it("stores events in the order they came, also when one is split over frames, and stop stores what was taken", async () => {
    let slow = true;
    const { fake, events, stop } = await connect({ hold: async () => void (slow && (await sleep(50))) });
    const acks = [fake.push(received({ message_id: "om_1" }), 3), fake.push(received({ message_id: "om_2" })), fake.push(received({ message_id: "om_3" }))];
    await until(() => events.length >= 1);
    await stop();
    slow = false;
    expect(events.map((event) => event.id)).toEqual(["message:om_1", "message:om_2", "message:om_3"]);
    void Promise.allSettled(acks);
  });

  it("stores nothing for an event it does not handle, and acks it", async () => {
    const { fake, events } = await connect();
    expect(await fake.push(pushed("im.message.message_read_v1", { reader: {} }))).toEqual({ code: 200 });
    expect(events).toEqual([]);
  });

  it("translates a DM that mentions the bot, with the names from the mentions and the contacts API", async () => {
    const { one, fake } = await connect();
    const [h] = await one(
      received({
        message_id: "om_dm1",
        chat_id: DM,
        chat_type: "p2p",
        content: JSON.stringify({ text: "@_user_1 hi, ask @_user_2" }),
        mentions: [
          { key: "@_user_1", id: { open_id: "ou_bot" }, name: "Pots", mentioned_type: "bot" },
          { key: "@_user_2", id: { open_id: BOB }, name: "Bob", mentioned_type: "user" },
        ],
      }),
    );
    expect(h).toMatchObject({
      kind: "message",
      at: TIME,
      place: { address: `feishu:#${DM}`, kind: "dm", name: "Alice" },
      message: `feishu:#${DM}/om_dm1`,
      person: { address: `feishu:@${ALICE}`, name: "Alice" },
      fromMe: false,
      mentionsMe: true,
      text: "@Pots hi, ask @Bob",
      mentions: ["feishu:@ou_bot", `feishu:@${BOB}`],
    });
    expect(h!.thread).toBeUndefined();
    // A DM's name is the person: no chat lookup.
    expect(fake.requested("GET", "/im/v1/chats/.*")).toEqual([]);
  });

  it("translates a group message, its thread replies and quote replies; the group's name is looked up once", async () => {
    const { one, fake } = await connect();
    const [plain] = await one(received({ message_id: "om_g1" }));
    expect(plain).toMatchObject({ place: { address: `feishu:#${GROUP}`, kind: "channel", name: "Lab", description: "the lab's group" }, text: "hello", mentionsMe: false });
    const [inThread] = await one(received({ message_id: "om_g3", root_id: "om_g1", parent_id: "om_g1", thread_id: "omt_1" }));
    expect(inThread).toMatchObject({ thread: `feishu:#${GROUP}/om_g1`, threadRoot: `feishu:#${GROUP}/om_g1` });
    expect(inThread!.replyTo).toBeUndefined();
    const [answerInThread] = await one(received({ message_id: "om_g4", root_id: "om_g1", parent_id: "om_g3", thread_id: "omt_1" }));
    expect(answerInThread).toMatchObject({ thread: `feishu:#${GROUP}/om_g1`, replyTo: `feishu:#${GROUP}/om_g3` });
    const [quote] = await one(received({ message_id: "om_g5", root_id: "om_g1", parent_id: "om_g1" }));
    expect(quote).toMatchObject({ replyTo: `feishu:#${GROUP}/om_g1` });
    expect(quote!.thread).toBeUndefined();
    expect(fake.requested("GET", `/im/v1/chats/${GROUP}`)).toHaveLength(1);
    expect(fake.requested("GET", `/contact/v3/users/${ALICE}`)).toHaveLength(1);
  });

  it("gives a post's Markdown from content_v2, and its images as files", async () => {
    const { one } = await connect();
    const content = {
      title: "Plan",
      content: [[{ tag: "text", text: "bold" }], [{ tag: "img", image_key: "img_1" }]],
      content_v2: [[{ tag: "md", text: "**bold** and [link](https://example.com)" }], [{ tag: "at", user_id: "@_user_1", user_name: "Bob" }], [{ tag: "img", image_key: "img_1" }]],
    };
    const [h] = await one(received({ message_id: "om_p1", message_type: "post", content: JSON.stringify(content), mentions: [{ key: "@_user_1", id: { open_id: BOB }, name: "Bob" }] }));
    expect(h!.text).toBe("**Plan**\n**bold** and [link](https://example.com)\n@Bob\n(image)");
    expect(h!.files).toEqual([{ name: "image.png", type: "image/*", url: "feishu-file:om_p1/img_1?type=image" }]);
  });

  it("gives a text someone edited, which Feishu gives as HTML, as plain lines, and the bot's md without its hard-break spaces", async () => {
    const { channel } = await connect();
    const history = (fields: Record<string, unknown>) => channel.translate({ source: "history", message: apiMessage(fields) });
    const [edited] = await history({ message_id: "om_e1", updated: true, body: { content: JSON.stringify({ text: "<p>first &amp; only</p><p>second &lt;line&gt;</p>" }) } });
    expect(edited!.text).toBe("first & only\nsecond <line>");
    const [typed] = await history({ message_id: "om_e2", body: { content: JSON.stringify({ text: "a <p> b" }) } });
    expect(typed!.text).toBe("a <p> b");
    const post = { title: "", content: [[{ tag: "text", text: "line one" }]], content_v2: [[{ tag: "md", text: "line one  \nline two" }]] };
    const [own] = await history({ message_id: "om_e3", msg_type: "post", body: { content: JSON.stringify(post) } });
    expect(own!.text).toBe("line one\nline two");
  });

  it("gives an event without a time of its own the time it was received, also when it is translated again after a restart", async () => {
    const { channel } = await connect();
    const receivedAt = TIME + 5000;
    const event = received({ message_id: "om_nt", create_time: undefined });
    const [live] = await channel.translate({ source: "event", event: { ...event, header: { ...event.header, create_time: undefined } } }, receivedAt);
    expect(live!.at).toBe(receivedAt);
    const [history] = await channel.translate({ source: "history", message: apiMessage({ message_id: "om_nt2", create_time: undefined }) }, receivedAt);
    expect(history!.at).toBe(receivedAt);
    const joined = pushed("im.chat.member.user.added_v1", { chat_id: GROUP, users: [{ name: "Bob", user_id: { open_id: BOB } }] }, "");
    const [join] = await channel.translate({ source: "event", event: joined }, receivedAt);
    expect(join!.at).toBe(receivedAt);
  });

  it("gives a message without a create_time of its own the time of its event", async () => {
    const { channel } = await connect();
    const [message] = await channel.translate({ source: "event", event: received({ message_id: "om_ht", create_time: undefined }, ALICE) }, TIME + 5000);
    expect(message!.at).toBe(TIME);
  });

  it("gives images, files, audio and video as files that fetchFile downloads, and a card as short text", async () => {
    const { one, channel, fake } = await connect();
    const [image] = await one(received({ message_id: "om_i1", message_type: "image", content: JSON.stringify({ image_key: "img_v3_1" }) }));
    expect(image!.files).toEqual([{ name: "image.png", type: "image/*", url: "feishu-file:om_i1/img_v3_1?type=image" }]);
    const [file] = await one(received({ message_id: "om_f1", message_type: "file", content: JSON.stringify({ file_key: "file_v3_1", file_name: "report.pdf" }) }));
    expect(file!.files).toEqual([{ name: "report.pdf", url: "feishu-file:om_f1/file_v3_1?type=file" }]);
    const [video] = await one(received({ message_id: "om_v1", message_type: "media", content: JSON.stringify({ file_key: "file_v3_2", image_key: "img_2", file_name: "clip.mp4", duration: 3000 }) }));
    expect(video!.files).toEqual([{ name: "clip.mp4", url: "feishu-file:om_v1/file_v3_2?type=file" }]);
    const [card] = await one(
      received({ message_id: "om_c1", message_type: "interactive", content: JSON.stringify({ title: "Deploy?", elements: [[{ tag: "text", text: "Where to?" }], [{ tag: "button", text: "Test", type: "primary" }]] }) }),
    );
    expect(card!.text).toBe("**Deploy?**\nWhere to?\n[button: Test]");
    const [unknown] = await one(received({ message_id: "om_u1", message_type: "brand_new", content: "{}" }));
    expect(unknown).toMatchObject({ kind: "message", text: "" });
    expect((unknown!.raw as any).message.message_type).toBe("brand_new");

    fake.route("GET", "/im/v1/messages/om_f1/resources/file_v3_1", (request) => (request.query.get("type") === "file" ? new Bytes(new TextEncoder().encode("PDF!")) : new Reply(400, { code: 234003, msg: "File not in msg." })));
    const chunks: Uint8Array[] = [];
    for await (const chunk of (await channel.fetchFile!(file!.files![0]!, AbortSignal.timeout(5000))) as AsyncIterable<Uint8Array>) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe("PDF!");
    // A JSON file is a file, also one that looks like an error of Feishu's.
    const json = JSON.stringify({ code: 7, msg: "a JSON file" });
    fake.route("GET", "/im/v1/messages/om_f1/resources/file_json", () => new Bytes(new TextEncoder().encode(json), "application/json"));
    const parts: Uint8Array[] = [];
    for await (const chunk of (await channel.fetchFile!({ url: "feishu-file:om_f1/file_json?type=file" }, AbortSignal.timeout(5000))) as AsyncIterable<Uint8Array>) parts.push(chunk);
    expect(Buffer.concat(parts).toString()).toBe(json);
    await expect(channel.fetchFile!({ url: "feishu-file:om_f1/other?type=file" }, AbortSignal.timeout(5000))).rejects.toThrow(/HTTP 404, code 404/);
  });

  it("gives a recall as a delete, and system messages as system events", async () => {
    const { one } = await connect();
    const [deleted] = await one(pushed("im.message.recalled_v1", { message_id: "om_1", chat_id: GROUP, recall_time: String(TIME + 5), recall_type: "message_owner" }));
    expect(deleted).toMatchObject({ kind: "delete", at: TIME + 5, message: `feishu:#${GROUP}/om_1`, place: { address: `feishu:#${GROUP}` }, placeholder: "recalled a message" });
    const [byAdmin] = await one(pushed("im.message.recalled_v1", { message_id: "om_2", chat_id: GROUP, recall_time: String(TIME + 6), recall_type: "group_manager" }));
    expect(byAdmin).toMatchObject({ placeholder: "message recalled by a group admin" });
    const [system] = await one(
      received({ message_id: "om_s1", message_type: "system", content: JSON.stringify({ template: "{from_user} invited {to_chatters} to this chat.", from_user: ["Alice"], to_chatters: ["Bob", "Carol"] }) }),
    );
    expect(system).toMatchObject({ kind: "system", text: "Alice invited Bob, Carol to this chat." });
  });

  it("gives a topic group and a group in topic form as forums, and a bot by the name its mention gives", async () => {
    const { one } = await connect();
    const [post] = await one(received({ message_id: "om_t1", chat_id: TOPICS, thread_id: "omt_1", content: JSON.stringify({ text: "an idea" }) }));
    expect(post!.place).toMatchObject({ address: `feishu:#${TOPICS}`, name: "Ideas", kind: "forum" });
    const [threaded] = await one(received({ message_id: "om_t2", chat_id: THREADED, content: JSON.stringify({ text: "hi" }) }));
    expect(threaded!.place).toMatchObject({ name: "Threads", kind: "forum" });
    const [normal] = await one(received({ message_id: "om_t3", content: JSON.stringify({ text: "hi" }) }));
    expect(normal!.place).toMatchObject({ name: "Lab", kind: "channel" });
    await one(
      received({
        message_id: "om_t4",
        content: JSON.stringify({ text: "@_user_1 help" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_otherbot" }, name: "小投", mentioned_type: "bot" }],
      }),
    );
    const [fromBot] = await one(received({ message_id: "om_t5", content: JSON.stringify({ text: "ok" }) }, "ou_otherbot", "app"));
    expect(fromBot!.person).toMatchObject({ address: "feishu:@ou_otherbot", name: "小投" });
  });

  it("finds the chat of a reaction's message: from what it saw, else with one request", async () => {
    const { one, push, fake, channel } = await connect();
    await push([received({ message_id: "om_seen" })]);
    const reaction = (type: string, message: string, emoji: string, operator: Record<string, unknown>) =>
      pushed(type, { message_id: message, reaction_type: { emoji_type: emoji }, action_time: String(TIME + 9), ...operator });
    const [added] = await one(reaction("im.message.reaction.created_v1", "om_seen", "THUMBSUP", { operator_type: "user", user_id: { open_id: ALICE } }));
    expect(added).toMatchObject({ kind: "reaction_added", at: TIME + 9, message: `feishu:#${GROUP}/om_seen`, person: { address: `feishu:@${ALICE}`, name: "Alice" }, fromMe: false, text: "THUMBSUP" });
    expect(fake.requested("GET", "/im/v1/messages/om_seen")).toEqual([]);

    fake.route("GET", "/im/v1/messages/om_old", () => ({ items: [apiMessage({ message_id: "om_old", chat_id: DM })] }));
    const { stored } = await push([reaction("im.message.reaction.deleted_v1", "om_old", "DONE", { operator_type: "app", app_id: fake.appId })]);
    expect(fake.requested("GET", "/im/v1/messages/om_old")).toHaveLength(1);
    expect(stored[0]!.id).toBe(`reaction:deleted:om_old:${fake.appId}:DONE:${TIME + 9}`);
    const [removed] = await channel.translate(stored[0]!.raw);
    expect(removed).toMatchObject({ kind: "reaction_removed", message: `feishu:#${DM}/om_old`, fromMe: true, person: { address: "feishu:@ou_bot" }, text: "DONE" });
  });

  it("does not hold up the events after a reaction, or the stop, when the lookup of its message's chat hangs", async () => {
    const { fake, events, stop } = await connect();
    fake.route("GET", "/im/v1/messages/om_hang", () => new Promise(() => {}));
    void fake.push(pushed("im.message.reaction.created_v1", { message_id: "om_hang", reaction_type: { emoji_type: "OK" }, operator_type: "user", user_id: { open_id: ALICE }, action_time: String(TIME) }));
    await until(() => fake.requested("GET", "/im/v1/messages/om_hang").length === 1);
    const started = Date.now();
    await stop();
    expect(Date.now() - started).toBeLessThan(2_000);
    // The reaction is stored without its place, and nothing waits for it.
    expect(events.map((event) => event.id)).toEqual([`reaction:created:om_hang:${ALICE}:OK:${TIME}`]);
  });

  it("translates the bot added and removed, people joining and leaving, a new name and a disbanded group", async () => {
    const { one } = await connect();
    const [added] = await one(pushed("im.chat.member.bot.added_v1", { chat_id: "oc_new", operator_id: { open_id: ALICE }, external: false, name: "New group" }));
    expect(added).toMatchObject({ kind: "join", fromMe: false, person: { address: "feishu:@ou_bot" }, place: { address: "feishu:#oc_new", name: "New group", kind: "channel" }, text: `added by Alice (feishu:@${ALICE})` });
    const users = [{ name: "Carol", tenant_key: "tenant", user_id: { open_id: "ou_carol" } }, { name: "Dan", tenant_key: "tenant", user_id: { open_id: "ou_dan" } }];
    const joined = await one(pushed("im.chat.member.user.added_v1", { chat_id: GROUP, operator_id: { open_id: ALICE }, name: "Lab", users }));
    expect(joined.map((h) => [h.kind, h.person?.name, h.text])).toEqual([
      ["join", "Carol", `added by Alice (feishu:@${ALICE})`],
      ["join", "Dan", `added by Alice (feishu:@${ALICE})`],
    ]);
    const left = await one(pushed("im.chat.member.user.deleted_v1", { chat_id: GROUP, operator_id: { open_id: "ou_carol" }, users: users.slice(0, 1) }));
    expect(left).toMatchObject([{ kind: "leave", person: { name: "Carol" } }]);
    expect(left[0]!.text).toBeUndefined();
    const [renamed] = await one(pushed("im.chat.updated_v1", { chat_id: GROUP, operator_id: { open_id: ALICE }, before_change: { name: "Lab" }, after_change: { name: "Lab 2" } }));
    expect(renamed).toMatchObject({ kind: "system", text: 'changed the name to "Lab 2"', place: { name: "Lab 2" }, person: { name: "Alice" } });
    const [gone] = await one(pushed("im.chat.disbanded_v1", { chat_id: GROUP, operator_id: { open_id: ALICE }, name: "Lab 2" }));
    expect(gone).toMatchObject({ kind: "system", text: "disbanded the group" });
    const [removed] = await one(pushed("im.chat.member.bot.deleted_v1", { chat_id: "oc_new", operator_id: { open_id: ALICE }, name: "New group" }));
    expect(removed).toMatchObject({ kind: "leave", fromMe: false, text: `removed by Alice (feishu:@${ALICE})` });
  });

  it("gives a card's button click and form submission as interactions, and answers {} so the card stays", async () => {
    const { fake, events, channel } = await connect();
    const click = (action: Record<string, unknown>) =>
      pushed(
        "card.action.trigger",
        {
          operator: { tenant_key: "tenant", open_id: BOB, union_id: "on_b" },
          token: "c-card-token",
          action,
          host: "im_message",
          context: { open_message_id: "om_card", open_chat_id: GROUP },
        },
        String(TIME * 1000),
      );
    const ack = await fake.push(click({ tag: "button", name: "deploy", value: { env: "test" } }));
    expect(ack).toEqual({ code: 200, data: {} });
    await until(() => events.length === 1);
    expect(events[0]!.id).toMatch(/^card:ev-\d+$/);
    // Neither the verification token nor the card's own token is kept.
    expect(JSON.stringify(events[0]!.raw)).not.toContain("c-card-token");
    expect(events[0]!.raw.event.header.token).toBeUndefined();
    const [clicked] = await channel.translate(events[0]!.raw);
    expect(clicked).toMatchObject({
      kind: "interaction",
      at: TIME,
      place: { address: `feishu:#${GROUP}` },
      message: `feishu:#${GROUP}/om_card`,
      person: { address: `feishu:@${BOB}`, name: "Bob" },
      text: 'used button "deploy" with value {"env":"test"}',
    });
    await fake.push(click({ tag: "button", name: "submit", form_value: { name: "Ada", notes: "two\nlines" } }));
    await until(() => events.length === 2);
    const [form] = await channel.translate(events[1]!.raw);
    expect(form!.text).toBe('submitted a form "submit"\nname: Ada\nnotes: two\n  lines');
  });

  it("answers the first single-use press with the original card, its choices disabled and the answer marked", async () => {
    const button = (label: string, id: string) => ({ tag: "button", text: { tag: "plain_text", content: label }, behaviors: [{ type: "callback", value: { id, release: 42 } }] });
    const test = button("Test", "once:test");
    const prod = button("Production", "once:prod");
    const more = button("Details", "more");
    const header = { title: { tag: "plain_text", content: "Where to?" } };
    const card = { schema: "2.0", config: { update_multi: true }, header, body: { elements: [{ tag: "column_set", columns: [{ tag: "column", elements: [test, prod] }] }, more] } };
    const message = `feishu:#${GROUP}/om_card`;
    const { fake, channel, sink, events, one } = await connect({ logged: { [message]: [apiMessage({ message_id: "om_card", msg_type: "interactive", body: { content: JSON.stringify(card) } })] } });
    const presses = trackPresses(sink);
    await one(received({ text: "hello" })); // the channel knows Alice's name
    const click = (id: string) => pushed("card.action.trigger", {
      operator: { open_id: ALICE }, context: { open_chat_id: GROUP, open_message_id: "om_card" },
      action: { tag: "button", value: { id, release: 42 } },
    }, String(TIME * 1000));
    expect(await fake.push(click("once:test"))).toEqual({ code: 200, data: { card: { type: "raw", data: {
      ...card, body: { elements: [{ tag: "column_set", columns: [{ tag: "column", elements: [
        { ...test, disabled: true, text: { tag: "plain_text", content: "✓ Test — Alice" } }, { ...prod, disabled: true },
      ] }] }, more] },
    } } } });
    expect(await fake.push(click("once:prod"))).toEqual({ code: 200, data: {} });
    expect(presses).toEqual([message, message]);
    expect(events).toHaveLength(3);
    expect(await channel.translate(events[1]!.raw)).toMatchObject([{ kind: "interaction", text: 'used button with value {"id":"test","release":42}', raw: { action: { value: { id: "once:test" } } } }]);
  });

  it("keeps the press and the original card when it cannot find the card in the log", async () => {
    const { fake, channel, events, sink, logs } = await connect();
    trackPresses(sink);
    const click = pushed("card.action.trigger", {
      operator: { open_id: BOB }, context: { open_chat_id: GROUP, open_message_id: "om_card" }, action: { tag: "button", value: "once:yes" },
    });
    expect(await fake.push(click)).toEqual({ code: 200, data: {} });
    expect(await channel.translate(events[0]!.raw)).toMatchObject([{ text: 'used button with value "yes"' }]);
    expect(logs.join(" ")).toContain("card not changed");
  });

  it("does not log the long connection's URL, which holds a ticket", async () => {
    const { fake, logs } = await connect();
    fake.drop();
    await until(() => fake.connected);
    expect(logs.join("\n")).not.toContain("secret-ticket");
  });
});

describe("Feishu channel: sending", () => {
  it("gives up on a request Feishu does not answer, and does not send a message again that may have gone through", async () => {
    const fake = await fakeFeishu();
    const { channel } = await connect({ fake, requestMs: 300 });
    const never = () => new Promise<never>(() => {});
    fake.route("POST", "/im/v1/messages", never);
    fake.route("GET", "/im/v1/chats", never);
    await expect(channel.send(`feishu:#${GROUP}`, "on it", "send-h")).rejects.toThrow(
      /^Feishu POST \/im\/v1\/messages: no answer within 1 s; it may have gone through \(a message may have been sent\), so it was not sent again$/,
    );
    expect(fake.requested("POST", "/im/v1/messages")).toHaveLength(1);
    await expect(channel.call!("GET /im/v1/chats", {})).rejects.toThrow(/^Feishu GET \/im\/v1\/chats: no answer within 1 s$/);
  });

  it("says a message may have gone through when Feishu's answer stops halfway", async () => {
    const fake = await fakeFeishu();
    const { channel } = await connect({ fake, requestMs: 300 });
    fake.route("POST", "/im/v1/messages", () => new Stall('{"code":0,"data":{"message_id":"om_'));
    await expect(channel.send(`feishu:#${GROUP}`, "on it", "send-p")).rejects.toThrow(/no answer within 1 s; it may have gone through/);
    expect(fake.requested("POST", "/im/v1/messages")).toHaveLength(1);
  });

  it("does not say a message may have gone through when Feishu refused it, and time ran out while it waited to try again", async () => {
    const fake = await fakeFeishu();
    const { channel } = await connect({ fake, requestMs: 300 });
    fake.route("POST", "/im/v1/messages", () => new Reply(429, { code: 230020, msg: "send rate limit" }, { "x-ogw-ratelimit-reset": "5" }));
    await expect(channel.send(`feishu:#${GROUP}`, "on it", "send-r")).rejects.toThrow(/^Feishu POST \/im\/v1\/messages: no answer within 1 s$/);
  });

  it("gives a request that sends a file more time, by the file's size", async () => {
    const fake = await fakeFeishu();
    const { channel, dir } = await connect({ fake, requestMs: 300 });
    fake.route("POST", "/im/v1/files", async () => {
      await sleep(800);
      return { file_key: "file_big" };
    });
    // 200 KB: 2.4 s more.
    writeFileSync(join(dir, "big.pdf"), Buffer.alloc(200_000));
    expect(await channel.call("POST /open-apis/im/v1/files", { file_type: "pdf", file_name: "big.pdf", file: join(dir, "big.pdf") })).toMatchObject({ data: { file_key: "file_big" } });
  });

  it("sends to a place, a person and a message as a post with one md element, with a uuid from the send ID", async () => {
    const { channel, fake, sending } = await connect();
    const toPlace = await channel.send(`feishu:#${GROUP}`, "Line one\nLine two\n\n| a | b |\n|---|---|\n| 1 | 2 |", "send-1");
    expect(toPlace).toMatchObject({ place: `feishu:#${GROUP}`, message: `feishu:#${GROUP}/om_sent1` });
    const first = fake.requested("POST", "/im/v1/messages")[0]!;
    expect(first.query.get("receive_id_type")).toBe("chat_id");
    expect(first.body).toMatchObject({ receive_id: GROUP, msg_type: "post" });
    const content = JSON.parse(first.body.content);
    expect(content).toEqual({ zh_cn: { content: [[{ tag: "md", text: "Line one  \nLine two\n\n| a | b |\n|---|---|\n| 1 | 2 |" }]] } });
    expect(first.body.uuid.length).toBeLessThanOrEqual(50);
    expect(sending).toEqual([`feishu:#${GROUP}`]);
    const [mine] = await channel.translate(toPlace.raw);
    expect(mine).toMatchObject({ kind: "message", fromMe: true, sendId: "send-1", person: { address: "feishu:@ou_bot" } });

    await channel.send(`feishu:#${GROUP}`, "again", "send-1");
    expect(fake.requested("POST", "/im/v1/messages")[1]!.body.uuid).toBe(first.body.uuid);
    await channel.send(`feishu:#${GROUP}`, "other", "send-2");
    expect(fake.requested("POST", "/im/v1/messages")[2]!.body.uuid).not.toBe(first.body.uuid);

    const toPerson = await channel.send(`feishu:@${ALICE}`, "hi <feishu:@ou_bob>", "send-3");
    const dm = fake.requested("POST", "/im/v1/messages")[3]!;
    expect(dm.query.get("receive_id_type")).toBe("open_id");
    expect(dm.body.receive_id).toBe(ALICE);
    expect(JSON.parse(dm.body.content).zh_cn.content[0][0].text).toBe('hi <at user_id="ou_bob"></at>');
    expect(toPerson.place).toBe(`feishu:#${DM}`);

    const reply = await channel.send(`feishu:#${GROUP}/om_g1`, "answer", "send-4");
    const replied = fake.requested("POST", "/im/v1/messages/om_g1/reply")[0]!;
    expect(replied.body).toMatchObject({ msg_type: "post" });
    expect(replied.body.reply_in_thread).toBeUndefined();
    expect(replied.body.uuid).toBeDefined();
    expect(reply.message).toMatch(new RegExp(`^feishu:#${GROUP}/om_sent`));
    expect(sending.at(-1)).toBe(`feishu:#${GROUP}`);

    // A send again with the same send ID (after a crash) gives the first message: Feishu keys it by the uuid.
    expect((await channel.send(`feishu:#${GROUP}/om_g1`, "answer", "send-4")).message).toBe(reply.message);
    // An answer without a message ID is no proof that the message went: the send fails.
    fake.route("POST", "/im/v1/messages", () => ({}));
    await expect(channel.send(`feishu:#${GROUP}`, "hello", "send-5")).rejects.toThrow(/no message ID/);
  });

  it("refuses a text whose post would pass 30 KB, and never cuts it", async () => {
    const { channel, fake } = await connect();
    const long = "字".repeat(12_000);
    expect(channel.checkText!(`feishu:#${GROUP}`, "short")).toBeUndefined();
    expect(channel.checkText!(`feishu:#${GROUP}`, long)).toMatch(/at most 30 KB.*Send it in parts/);
    await expect(channel.send(`feishu:#${GROUP}`, long, "s1")).rejects.toThrow(/30 KB/);
    expect(fake.requested("POST", "/im/v1/messages")).toEqual([]);
  });

  it("adds and removes reactions by emoji type, with no list call when it knows its reaction", async () => {
    const { channel, fake } = await connect();
    let reactions = 0;
    fake.route("POST", "/im/v1/messages/(om_\\w+)/reactions", (request) => {
      if (request.body.reaction_type.emoji_type === "nope") return new Reply(400, { code: 231001, msg: "reaction type is invalid." });
      return { reaction_id: `r${++reactions}`, operator: { operator_id: fake.appId, operator_type: "app" }, reaction_type: request.body.reaction_type };
    });
    fake.route("DELETE", "/im/v1/messages/(om_\\w+)/reactions/(\\w+)", () => ({}));
    // The bot's own reaction is on the second page.
    fake.route("GET", "/im/v1/messages/om_2/reactions", (request) =>
      request.query.get("page_token") === "p2"
        ? { items: [{ reaction_id: "mine", operator: { operator_id: fake.appId, operator_type: "app" }, reaction_type: { emoji_type: "THUMBSUP" } }], has_more: false }
        : { items: [{ reaction_id: "other", operator: { operator_id: ALICE, operator_type: "user" }, reaction_type: { emoji_type: "THUMBSUP" } }], has_more: true, page_token: "p2" },
    );
    await channel.react(`feishu:#${GROUP}/om_1`, ":thumbsup:", false);
    expect(fake.requested("POST", "/im/v1/messages/om_1/reactions")[0]!.body).toEqual({ reaction_type: { emoji_type: "THUMBSUP" } });
    await channel.react(`feishu:#${GROUP}/om_1`, "👍", false);
    expect(fake.requested("POST", "/im/v1/messages/om_1/reactions")).toHaveLength(1);
    await channel.react(`feishu:#${GROUP}/om_1`, "THUMBSUP", true);
    expect(fake.requested("DELETE", "/im/v1/messages/om_1/reactions/r1")).toHaveLength(1);
    expect(fake.requested("GET", "/im/v1/messages/om_1/reactions")).toEqual([]);

    await channel.react(`feishu:#${GROUP}/om_2`, "thumbsup", true);
    expect(fake.requested("GET", "/im/v1/messages/om_2/reactions")[0]!.query.get("reaction_type")).toBe("THUMBSUP");
    expect(fake.requested("GET", "/im/v1/messages/om_2/reactions")).toHaveLength(2);
    expect(fake.requested("DELETE", "/im/v1/messages/om_2/reactions/mine")).toHaveLength(1);
    await channel.react(`feishu:#${GROUP}/om_3`, ":thumbsdown:", false);
    expect(fake.requested("POST", "/im/v1/messages/om_3/reactions")[0]!.body.reaction_type.emoji_type).toBe("ThumbsDown");
    await expect(channel.react(`feishu:#${GROUP}/om_3`, "nope", false)).rejects.toThrow(/code 231001.*THUMBSUP.*emojis-introduce/);
  });

  it("calls any API with the token kept inside, uploads a local file, and stores a message it posts as the bot's own", async () => {
    const { channel, fake, events, sending, dir } = await connect();
    fake.route("GET", "/im/v1/chats/oc_x/members", (request) => ({ items: [{ member_id: ALICE, name: "Alice" }], page_size: request.query.get("page_size") }));
    expect(await channel.call("GET /open-apis/im/v1/chats/oc_x/members?member_id_type=open_id", { page_size: 20 })).toEqual({
      code: 0,
      msg: "success",
      data: { items: [{ member_id: ALICE, name: "Alice" }], page_size: "20" },
    });
    expect(fake.requested("GET", "/im/v1/chats/oc_x/members")[0]!.query.get("member_id_type")).toBe("open_id");

    fake.route("POST", "/im/v1/files", (request) => ({ file_key: String(request.body).includes("report body") && String(request.body).includes('name="file_type"') ? "file_up" : "wrong" }));
    writeFileSync(join(dir, "report.pdf"), "report body");
    expect(await channel.call("POST /open-apis/im/v1/files", { file_type: "pdf", file_name: "report.pdf", file: join(dir, "report.pdf") })).toMatchObject({ data: { file_key: "file_up" } });
    expect(fake.requested("POST", "/im/v1/files")[0]!.type).toMatch(/^multipart\/form-data/);

    const card = JSON.stringify({ schema: "2.0", header: { title: { tag: "plain_text", content: "Deploy?" } }, body: { elements: [{ tag: "markdown", content: "Where to?" }] } });
    const answer = (await channel.call("POST /open-apis/im/v1/messages?receive_id_type=chat_id", { receive_id: GROUP, msg_type: "interactive", content: card })) as { data: { message_id: string } };
    expect(sending).toEqual([`feishu:#${GROUP}`]);
    await until(() => events.length === 1);
    expect(events[0]!.id).toBe(`message:${answer.data.message_id}`);
    const [own] = await channel.translate(events[0]!.raw);
    expect(own).toMatchObject({ kind: "message", fromMe: true, message: `feishu:#${GROUP}/${answer.data.message_id}`, text: "**Deploy?**\nWhere to?" });

    fake.route("PATCH", "/im/v1/messages/(om_\\w+)", () => ({}));
    await channel.call(`PATCH /open-apis/im/v1/messages/${answer.data.message_id}`, { content: card.replace("Where to?", "Test, chosen by Bob") });
    await until(() => events.length === 2);
    const [edit] = await channel.translate(events[1]!.raw);
    expect(edit).toMatchObject({ kind: "edit", fromMe: true, message: `feishu:#${GROUP}/${answer.data.message_id}`, text: "**Deploy?**\nTest, chosen by Bob" });

    // A reply is a new message, not an edit of the message it answers. Feishu answers a card with a short form of it
    // (as it does live): the card the bot sent is stored, with its buttons.
    const buttons = JSON.stringify({ schema: "2.0", header: { title: { tag: "plain_text", content: "Ship it?" } }, body: { elements: [{ tag: "button", text: { tag: "plain_text", content: "Yes" } }] } });
    fake.route("POST", "/im/v1/messages/(om_\\w+)/reply", (_request, match) =>
      apiMessage({ message_id: "om_reply1", chat_id: GROUP, msg_type: "interactive", root_id: match[1], parent_id: match[1], thread_id: "omt_1", body: { content: JSON.stringify({ title: "Ship it?", elements: [[{ tag: "img", image_key: "img_x" }, { tag: "text", text: " " }]] }) }, sender: { id: fake.appId, id_type: "app_id", sender_type: "app" }, create_time: String(TIME + 9), update_time: String(TIME + 9) }),
    );
    await channel.call(`POST /open-apis/im/v1/messages/${answer.data.message_id}/reply`, { msg_type: "interactive", content: buttons, reply_in_thread: true });
    await until(() => events.length === 3);
    const [reply] = await channel.translate(events[2]!.raw);
    expect(reply).toMatchObject({ kind: "message", fromMe: true, message: `feishu:#${GROUP}/om_reply1`, thread: `feishu:#${GROUP}/${answer.data.message_id}`, text: "**Ship it?**\nYes" });
    await expect(channel.call("SEND message", {})).rejects.toThrow(/call takes/);
  });

  it("gives Feishu's error with its code, msg and hints, never the token or the secret", async () => {
    const { channel, fake } = await connect();
    fake.route("POST", "/im/v1/messages", () =>
      new Reply(400, { code: 230002, msg: "Bot/User can NOT be out of the chat.", error: { troubleshooter: "https://open.feishu.cn/search?q=230002", field_violations: [{ field: "receive_id", description: "not in chat" }] } }),
    );
    const error = await channel.send(`feishu:#${GROUP}`, "hello", "s1").catch((caught: Error) => caught);
    expect(String(error)).toMatch(/HTTP 400, code 230002: Bot\/User can NOT be out of the chat\. \(receive_id: not in chat; troubleshooter: https:\/\/open\.feishu\.cn\/search\?q=230002\)/);
    expect(String(error)).not.toContain(fake.token);
    expect(String(error)).not.toContain(fake.appSecret);
    // A missing scope, as Feishu answers it: the msg names the scopes, and a help link adds them in the console.
    fake.route("POST", "/im/v1/messages", () =>
      new Reply(400, {
        code: 99991672,
        msg: "Access denied. One of the following scopes is required: [im:chat, im:chat.members:write_only]",
        error: { permission_violations: [{ type: "action_scope_required", subject: "im:chat" }], helps: [{ url: "https://open.larksuite.com/app/cli_x/auth?q=im:chat", description: "Learn more" }] },
      }),
    );
    const scope = await channel.send(`feishu:#${GROUP}`, "hello", "s2").catch((caught: Error) => caught);
    expect(String(scope)).toMatch(/code 99991672: Access denied\. One of the following scopes is required: \[im:chat, im:chat\.members:write_only\] \(help: https:\/\/open\.larksuite\.com\/app\/cli_x\/auth\?q=im:chat\)/);
  });

  it("does not try a quota error again, and waits once for a short rate limit", async () => {
    const { channel, fake } = await connect();
    fake.route("POST", "/im/v1/messages", () => new Reply(429, { code: 99991403, msg: "The number of API requests has exceeded the limit for this month." }));
    await expect(channel.send(`feishu:#${GROUP}`, "hello", "s1")).rejects.toThrow(/code 99991403.*monthly OpenAPI calls are used up.*1st of the month/);
    expect(fake.requested("POST", "/im/v1/messages")).toHaveLength(1);

    let limited = 1;
    fake.route("POST", "/im/v1/messages/om_1/reactions", () => (limited-- > 0 ? new Reply(400, { code: 99991400, msg: "request trigger frequency limit" }, { "x-ogw-ratelimit-reset": "1" }) : { reaction_id: "r1" }));
    await channel.react(`feishu:#${GROUP}/om_1`, "OK", false);
    expect(fake.requested("POST", "/im/v1/messages/om_1/reactions")).toHaveLength(2);
    fake.route("POST", "/im/v1/messages/om_2/reactions", () => new Reply(400, { code: 99991400, msg: "request trigger frequency limit" }, { "x-ogw-ratelimit-reset": "40" }));
    await expect(channel.react(`feishu:#${GROUP}/om_2`, "OK", false)).rejects.toThrow(/code 99991400/);
    expect(fake.requested("POST", "/im/v1/messages/om_2/reactions")).toHaveLength(1);
  });

  it("keeps one token across calls, and gets a new one once when Feishu no longer takes it", async () => {
    const { channel, fake } = await connect();
    fake.route("GET", "/im/v1/chats/oc_t", (request) => (request.auth === `Bearer ${fake.token}` ? { name: "T" } : new Reply(400, { code: 99991663, msg: "Invalid access token for authorization." })));
    await channel.call("GET /open-apis/im/v1/chats/oc_t", {});
    await channel.call("GET /open-apis/im/v1/chats/oc_t", {});
    expect(fake.requested("POST", "/auth/v3/tenant_access_token/internal")).toHaveLength(1);
    fake.token = "t-fake-tenant-token-2";
    expect(await channel.call("GET /open-apis/im/v1/chats/oc_t", {})).toMatchObject({ data: { name: "T" } });
    expect(fake.requested("POST", "/auth/v3/tenant_access_token/internal")).toHaveLength(2);
    expect(fake.requested("GET", "/im/v1/chats/oc_t").map((request) => request.auth)).toEqual(["Bearer t-fake-tenant-token-1", "Bearer t-fake-tenant-token-1", "Bearer t-fake-tenant-token-1", "Bearer t-fake-tenant-token-2"]);
  });

  it("fails at the start with a clear message for a wrong secret or domain", async () => {
    const fake = await fakeFeishu();
    const error = await connect({ fake, secret: "wrong-secret" }).catch((caught: Error) => caught);
    expect(String(error)).toMatch(/does not take the app cli_a1b2c3d4e5f60718.*code 10014.*FEISHU_APP_ID and FEISHU_APP_SECRET.*"domain": "lark"/);
    expect(String(error)).not.toContain("wrong-secret");
    expect(() => createChannel({ id: "feishu", type: "feishu", secrets: "/x.env", domain: "http://example.com" }, { botDir: "/tmp", botName: "Pots", log: () => {} })).toThrow(/https URL/);
  });
});

describe("Feishu channel: backfill and state", () => {
  /** History for the group: three pages of the chat, oldest first, and one thread's replies, newest first. */
  function history(fake: FakeFeishu) {
    const chat = [apiMessage({ message_id: "om_h1", create_time: String(TIME + 1000) }), apiMessage({ message_id: "om_h2", create_time: String(TIME + 2000), thread_id: "omt_h" }), apiMessage({ message_id: "om_h3", create_time: String(TIME + 3000) })];
    fake.route("GET", "/im/v1/chats", () => ({ items: [{ chat_id: GROUP, name: "Lab" }], has_more: false }));
    fake.route("GET", "/im/v1/messages", (request) => {
      if (request.query.get("container_id_type") === "thread") {
        if (request.query.get("container_id") !== "omt_h") return new Reply(400, { code: 230073, msg: "thread invisible" });
        return {
          items: [
            apiMessage({ message_id: "om_t3", create_time: String(TIME + 5000), thread_id: "omt_h", root_id: "om_h2", parent_id: "om_h2" }),
            apiMessage({ message_id: "om_t2", create_time: String(TIME + 4000), thread_id: "omt_h", root_id: "om_h2", parent_id: "om_h2" }),
            apiMessage({ message_id: "om_t1", create_time: String(TIME - 5000), thread_id: "omt_h", root_id: "om_h2", parent_id: "om_h2" }),
          ],
          has_more: true,
          page_token: "more",
        };
      }
      if (request.query.get("container_id") !== GROUP) return new Reply(400, { code: 230002, msg: "Bot is not in the chat." });
      const page = Number(request.query.get("page_token") ?? 0);
      const since = Number(request.query.get("start_time")) * 1000;
      const items = chat.filter((message) => Number(message.create_time) >= since).slice(page, page + 1);
      return { items, has_more: page + 1 < chat.filter((message) => Number(message.create_time) >= since).length, page_token: String(page + 1) };
    });
  }

  it("does nothing on the first start", async () => {
    const fake = await fakeFeishu();
    history(fake);
    const { channel, sink, events } = await connect({ fake });
    await channel.backfill(sink);
    expect(events).toEqual([]);
    expect(fake.requested("GET", "/im/v1/messages")).toEqual([]);
  });

  it("reads every page of each place from its newest logged message on, oldest first, then its threads; a failing place is skipped", async () => {
    const fake = await fakeFeishu();
    history(fake);
    const newest = `feishu:#${GROUP}/om_h1`;
    const { channel, sink, events, logs } = await connect({
      fake,
      lastAlive: TIME + 60_000,
      places: [`feishu:#${GROUP}`, "feishu:#oc_gone"],
      newest: { [`feishu:#${GROUP}`]: newest },
      logged: { [newest]: [{ message_id: "om_h1", create_time: String(TIME + 1000), chat_id: GROUP }] },
    });
    await channel.backfill(sink);
    expect(events.map((event) => event.id)).toEqual(["message:om_h1", "message:om_h2", "message:om_h3", "message:om_t2", "message:om_t3"]);
    expect(fake.requested("GET", "/im/v1/messages")[0]!.query.get("start_time")).toBe(String(Math.floor((TIME + 1000) / 1000)));
    expect(fake.requested("GET", "/im/v1/messages")[0]!.query.get("sort_type")).toBe("ByCreateTimeAsc");
    // Cards as they were sent, with their buttons, not Feishu's short form.
    expect(fake.requested("GET", "/im/v1/messages")[0]!.query.get("card_msg_content_type")).toBe("user_card_content");
    const threadRequest = fake.requested("GET", "/im/v1/messages").find((request) => request.query.get("container_id_type") === "thread")!;
    expect(threadRequest.query.get("sort_type")).toBe("ByCreateTimeDesc");
    expect(threadRequest.query.get("start_time")).toBeNull();
    expect(logs.some((line) => line.startsWith("backfill skipped a place") && line.includes("oc_gone"))).toBe(true);
    const [threadReply] = await channel.translate(events[3]!.raw);
    expect(threadReply).toMatchObject({ kind: "message", thread: `feishu:#${GROUP}/om_h2`, text: "from history", person: { name: "Alice" } });
  });

  it("reads the threads the log knows in a place, at most 20, and none quiet for a week before the downtime", async () => {
    const fake = await fakeFeishu();
    history(fake);
    const threads = Array.from({ length: 25 }, (_, i) => `feishu:#${GROUP}/om_root${i}`);
    const logged = Object.fromEntries(threads.map((thread, i) => [thread, [{ message_id: `om_root${i}`, thread_id: i === 0 ? "omt_h" : `omt_${i}`, create_time: String(TIME - i * 1000) }]]));
    const { channel, sink } = await connect({ fake, lastAlive: TIME + 10_000, places: [`feishu:#${GROUP}`], threads: { [`feishu:#${GROUP}`]: threads }, logged });
    await channel.backfill(sink);
    const listed = fake.requested("GET", "/im/v1/messages").filter((request) => request.query.get("container_id_type") === "thread").map((request) => request.query.get("container_id"));
    expect(new Set(listed).size).toBe(20);
    expect(listed).toContain("omt_h");
    expect(listed).not.toContain("omt_24");

    // The log's threads come newest first; a week before where the backfill starts, they stop being read.
    const quiet = Object.fromEntries(threads.map((thread, i) => [thread, [{ message_id: `om_root${i}`, thread_id: `omt_q${i}`, create_time: String(i < 3 ? TIME : TIME - 8 * 24 * 60 * 60_000) }]]));
    const again = await connect({ fake, lastAlive: TIME + 10_000, places: [`feishu:#${GROUP}`], threads: { [`feishu:#${GROUP}`]: threads }, logged: quiet });
    const before = fake.requested("GET", "/im/v1/messages").length;
    await again.channel.backfill(again.sink);
    const read = fake.requested("GET", "/im/v1/messages").slice(before).filter((request) => request.query.get("container_id_type") === "thread").map((request) => request.query.get("container_id"));
    expect(new Set(read)).toEqual(new Set(["omt_q0", "omt_q1", "omt_q2"]));
  });

  it("stops at once on a quota error", async () => {
    const fake = await fakeFeishu();
    fake.route("GET", "/im/v1/chats", () => ({ items: [{ chat_id: GROUP }, { chat_id: "oc_two" }], has_more: false }));
    fake.route("GET", "/im/v1/messages", () => new Reply(429, { code: 99991403, msg: "monthly limit" }));
    const { channel, sink, logs } = await connect({ fake, lastAlive: TIME });
    await channel.backfill(sink);
    expect(fake.requested("GET", "/im/v1/messages")).toHaveLength(1);
    expect(logs.some((line) => line.startsWith("backfill stopped: the monthly API quota is used up"))).toBe(true);
  });

  it("reads what came while the long connection was down, after it reconnects", async () => {
    const fake = await fakeFeishu();
    fake.route("GET", "/im/v1/chats", () => ({ items: [{ chat_id: GROUP, name: "Lab" }], has_more: false }));
    fake.route("GET", "/im/v1/messages", () => ({ items: [apiMessage({ message_id: "om_missed", create_time: String(Date.now()) })], has_more: false }));
    const { events, push, logs } = await connect({ fake });
    await push([received({ message_id: "om_live" })]);
    fake.drop();
    await until(() => events.some((event) => event.id === "message:om_missed"), 10_000);
    expect(logs.some((line) => line.startsWith("long connection reconnected"))).toBe(true);
    const start = Number(fake.requested("GET", "/im/v1/messages")[0]!.query.get("start_time")) * 1000;
    expect(Date.now() - start).toBeGreaterThan(55_000);
    expect(Date.now() - start).toBeLessThan(90_000);
  });

  it("gives edits and recalls it finds as edits and deletes, stores what it read in the order it was written, and skips groups the bot left", async () => {
    const fake = await fakeFeishu();
    fake.route("GET", "/im/v1/chats", () => ({ items: [{ chat_id: GROUP, name: "Lab" }], has_more: false }));
    fake.route("GET", "/im/v1/messages", (request) => {
      if (request.query.get("container_id_type") === "thread") {
        return { items: [apiMessage({ message_id: "om_r2", create_time: String(TIME + 2500), thread_id: "omt_r", root_id: "om_r1", parent_id: "om_r1" })], has_more: false };
      }
      if (request.query.get("container_id") === DM) return { items: [], has_more: false };
      if (request.query.get("container_id") !== GROUP) return new Reply(400, { code: 230002, msg: "Bot is not in the chat." });
      return {
        items: [
          apiMessage({ message_id: "om_r1", create_time: String(TIME + 1000), thread_id: "omt_r" }),
          apiMessage({ message_id: "om_e1", create_time: String(TIME + 2000), update_time: String(TIME + 4000), updated: true, body: { content: JSON.stringify({ text: "<p>fixed</p>" }) } }),
          apiMessage({ message_id: "om_d1", create_time: String(TIME + 3000), update_time: String(TIME + 3500), deleted: true, body: { content: JSON.stringify({ text: "This message was recalled" }) } }),
        ],
        has_more: false,
      };
    });
    const dir = mkdtempSync(join(tmpdir(), "pots-feishu-"));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    // A group the bot left, known from an earlier message in the log.
    mkdirSync(join(dir, "channels"), { recursive: true });
    writeFileSync(join(dir, "channels", "feishu.json"), JSON.stringify({ chats: { oc_left: { kind: "group" }, [DM]: { kind: "p2p" } } }));
    const { channel, sink, events } = await connect({ fake, dir, lastAlive: TIME, places: [`feishu:#${GROUP}`, "feishu:#oc_left", `feishu:#${DM}`] });
    await channel.backfill(sink);
    // The topic's reply among the chat's messages by time; the edit and the recall by their own event IDs.
    expect(events.map((event) => event.id)).toEqual(["message:om_r1", "edit:om_e1:" + String(TIME + 4000), "message:om_r2", "recalled:om_d1"]);
    const [edit] = await channel.translate(events[1]!.raw);
    expect(edit).toMatchObject({ kind: "edit", at: TIME + 4000, message: `feishu:#${GROUP}/om_e1`, text: "fixed" });
    const [recall] = await channel.translate(events[3]!.raw);
    expect(recall).toMatchObject({ kind: "delete", message: `feishu:#${GROUP}/om_d1` });
    const listed = fake.requested("GET", "/im/v1/messages").map((request) => request.query.get("container_id"));
    expect(listed).not.toContain("oc_left");
    expect(listed).toContain(DM);
  });

  it("keeps where a chat's backfill began until it read the chat to the end, and starts there again after a restart", async () => {
    const fake = await fakeFeishu();
    history(fake);
    let down = true;
    fake.route("GET", "/im/v1/messages", (request) => (down ? new Reply(500, { code: 1, msg: "system busy" }) : { items: [], has_more: false, query: request.query.get("start_time") }));
    const dir = mkdtempSync(join(tmpdir(), "pots-feishu-"));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    const place = `feishu:#${GROUP}`;
    const first = await connect({ fake, dir, lastAlive: TIME + 60_000, places: [place], newest: { [place]: `${place}/om_h1` }, logged: { [`${place}/om_h1`]: [{ message_id: "om_h1", create_time: String(TIME + 1000) }] } });
    await first.channel.backfill(first.sink);
    expect(first.logs.some((line) => line.startsWith("backfill skipped a place"))).toBe(true);
    await first.stop();
    expect(JSON.parse(readFileSync(join(dir, "channels", "feishu.json"), "utf8")).recovering).toEqual({ [GROUP]: TIME + 1000 });

    // Meanwhile a newer message was logged: the backfill still starts where the failed one began.
    down = false;
    const before = fake.requested("GET", "/im/v1/messages").length;
    const second = await connect({ fake, dir, lastAlive: TIME + 90_000, places: [place], newest: { [place]: `${place}/om_h3` }, logged: { [`${place}/om_h3`]: [{ message_id: "om_h3", create_time: String(TIME + 3000) }] } });
    await second.channel.backfill(second.sink);
    expect(fake.requested("GET", "/im/v1/messages")[before]!.query.get("start_time")).toBe(String(Math.floor((TIME + 1000) / 1000)));
    await second.stop();
    expect(JSON.parse(readFileSync(join(dir, "channels", "feishu.json"), "utf8")).recovering).toEqual({});

    // An answer cut off on its way, or a chat list that fails, is no empty answer: the starts stay.
    fake.route("GET", "/im/v1/messages", () => new Bytes(new TextEncoder().encode('{"code":0,"data":{"items":[{"mess'), "application/json"));
    const third = await connect({ fake, dir, lastAlive: TIME + 90_000, places: [place], newest: { [place]: `${place}/om_h3` }, logged: { [`${place}/om_h3`]: [{ message_id: "om_h3", create_time: String(TIME + 3000) }] } });
    await third.channel.backfill(third.sink);
    expect(third.logs.some((line) => line.startsWith("backfill skipped a place") && line.includes("not whole JSON"))).toBe(true);
    fake.route("GET", "/im/v1/chats", () => new Reply(500, { code: 1, msg: "system busy" }));
    await expect(third.channel.backfill(third.sink)).rejects.toThrow(/system busy/);
    await third.stop();
    expect(JSON.parse(readFileSync(join(dir, "channels", "feishu.json"), "utf8")).recovering).toEqual({ [GROUP]: TIME + 3000 });
  });

  it("keeps where each place's backfill starts before it connects, so a crash before the backfill loses nothing", async () => {
    const fake = await fakeFeishu();
    history(fake);
    const dir = mkdtempSync(join(tmpdir(), "pots-feishu-"));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    const place = `feishu:#${GROUP}`;
    const dm = `feishu:#${DM}`;
    const first = await connect({ fake, dir, lastAlive: TIME + 60_000, places: [place, dm], newest: { [place]: `${place}/om_h1` }, logged: { [`${place}/om_h1`]: [{ message_id: "om_h1", create_time: String(TIME + 1000) }] } });
    // The gateway dies after the connection opened, before any backfill: what it leaves is the state file as it is now.
    const file = join(dir, "channels", "feishu.json");
    const left = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    await first.stop();
    if (left === undefined) rmSync(file, { force: true });
    else writeFileSync(file, left);

    // Meanwhile a live message was logged in the group, and the gateway ran a while: the next start still reads the
    // group after its message logged before, and the DM, with nothing logged, from the last time the gateway ran then.
    const second = await connect({ fake, dir, lastAlive: TIME + 900_000, places: [place, dm], newest: { [place]: `${place}/om_h3` }, logged: { [`${place}/om_h3`]: [{ message_id: "om_h3", create_time: String(TIME + 3000) }] } });
    await second.channel.backfill(second.sink);
    const starts = Object.fromEntries(
      fake
        .requested("GET", "/im/v1/messages")
        .filter((request) => request.query.get("container_id_type") === "chat")
        .map((request) => [request.query.get("container_id"), request.query.get("start_time")]),
    );
    expect(starts).toEqual({ [GROUP]: String(Math.floor((TIME + 1000) / 1000)), [DM]: String(Math.floor((TIME + 60_000) / 1000)) });
    await second.stop();
    // Every place was found: the fallback goes. The group was read to the end; the DM, which failed, keeps its start.
    const kept = JSON.parse(readFileSync(file, "utf8"));
    expect(kept.recovering).toEqual({ [DM]: TIME + 60_000 });
    expect(kept.fallback).toBeUndefined();
  });

  it("reads a chat found after a reconnect from the fallback, while the backfill at start has not found every chat", async () => {
    const fake = await fakeFeishu();
    let listed = false;
    fake.route("GET", "/im/v1/chats", () => (listed ? { items: [{ chat_id: GROUP, name: "Lab" }], has_more: false } : new Reply(500, { code: 1, msg: "system busy" })));
    fake.route("GET", "/im/v1/messages", () => ({ items: [], has_more: false }));
    const { channel, sink, push } = await connect({ fake, lastAlive: TIME });
    await expect(channel.backfill(sink)).rejects.toThrow(/system busy/);
    // A live message in a group the log did not know, then the connection drops.
    listed = true;
    await push([received({ message_id: "om_live", create_time: String(Date.now()) })]);
    fake.drop();
    await until(() => fake.requested("GET", "/im/v1/messages").length > 0, 10_000);
    expect(fake.requested("GET", "/im/v1/messages")[0]!.query.get("start_time")).toBe(String(Math.floor(TIME / 1000)));
  });

  it("gives a chat whose backfill ended empty a start of its own, so a later downtime is read in it", async () => {
    const fake = await fakeFeishu();
    fake.route("GET", "/im/v1/chats", () => ({ items: [], has_more: false }));
    fake.route("GET", "/im/v1/messages", () => ({ items: [], has_more: false }));
    const dir = mkdtempSync(join(tmpdir(), "pots-feishu-"));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "channels"), { recursive: true });
    const file = join(dir, "channels", "feishu.json");
    // The DM was read to the end, empty, while another chat kept the fallback.
    writeFileSync(file, JSON.stringify({ chats: { [DM]: { kind: "p2p" } }, recovering: {}, fallback: TIME, ended: [DM] }));
    const second = await connect({ fake, dir, lastAlive: TIME + 600_000 });
    // It dies before the backfill; meanwhile a live message was logged in the DM.
    const left = readFileSync(file, "utf8");
    await second.stop();
    writeFileSync(file, left);
    const place = `feishu:#${DM}`;
    const third = await connect({ fake, dir, lastAlive: TIME + 900_000, places: [place], newest: { [place]: `${place}/om_l` }, logged: { [`${place}/om_l`]: [{ message_id: "om_l", create_time: String(TIME + 700_000) }] } });
    await third.channel.backfill(third.sink);
    const dm = fake.requested("GET", "/im/v1/messages").find((request) => request.query.get("container_id") === DM);
    expect(dm?.query.get("start_time")).toBe(String(Math.floor((TIME + 600_000) / 1000)));
  });

  it("reads a DM first found while the backfill at start runs from the fallback, and keeps that start until it is read", async () => {
    const fake = await fakeFeishu();
    const chatList = Promise.withResolvers<void>();
    fake.route("GET", "/im/v1/chats", async () => {
      await chatList.promise;
      return { items: [{ chat_id: GROUP, name: "Lab" }], has_more: false };
    });
    fake.route("GET", "/im/v1/messages", () => ({ items: [], has_more: false }));
    const { channel, sink, push, dir } = await connect({ fake, lastAlive: TIME });
    const backfill = channel.backfill(sink);
    await until(() => fake.requested("GET", "/im/v1/chats").length === 1);
    await push([received({ message_id: "om_dm", chat_id: DM, chat_type: "p2p", create_time: String(Date.now()) })]);
    // Kept before the chat list answers: a crash now still reads the DM from the fallback.
    await until(() => JSON.parse(readFileSync(join(dir, "channels", "feishu.json"), "utf8")).recovering[DM] === TIME, 3000);
    chatList.resolve();
    await backfill;
    const dm = fake.requested("GET", "/im/v1/messages").find((request) => request.query.get("container_id") === DM);
    expect(dm?.query.get("start_time")).toBe(String(Math.floor(TIME / 1000)));
  });

  it("writes nothing once it stopped, so a channel started in its place keeps its state", async () => {
    const { channel, stop, dir } = await connect({ lastAlive: TIME });
    await stop();
    const file = join(dir, "channels", "feishu.json");
    writeFileSync(file, JSON.stringify({ recovering: { [GROUP]: TIME }, fallback: TIME }));
    const kept = readFileSync(file, "utf8");
    // A translation still under way after the stop learns a name.
    await channel.translate({ source: "event", event: received({ message_id: "om_after", mentions: [{ key: "@_user_1", id: { open_id: BOB }, name: "Bobby" }] }) });
    await sleep(1300);
    expect(readFileSync(file, "utf8")).toBe(kept);
  });

  it("does not start when it cannot keep where the backfill starts", async () => {
    const fake = await fakeFeishu();
    const dir = mkdtempSync(join(tmpdir(), "pots-feishu-"));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "channels"), "not a folder");
    await expect(connect({ fake, dir, lastAlive: TIME })).rejects.toThrow();
  });

  it("keeps what it learned in channels/<id>.json, readable only by this user, and uses it after a restart", async () => {
    const fake = await fakeFeishu();
    const dir = mkdtempSync(join(tmpdir(), "pots-feishu-"));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    const first = await connect({ fake, dir });
    await first.one(received({ message_id: "om_kept" }));
    await first.stop();
    const file = join(dir, "channels", "feishu.json");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const state = JSON.parse(readFileSync(file, "utf8"));
    expect(state.messages.om_kept).toBe(GROUP);
    expect(state.chats[GROUP].name).toBe("Lab");
    expect(state.people[ALICE].name).toBe("Alice");

    const before = fake.requests.length;
    const second = await connect({ fake, dir });
    const [reaction] = await second.one(pushed("im.message.reaction.created_v1", { message_id: "om_kept", reaction_type: { emoji_type: "OK" }, operator_type: "user", user_id: { open_id: ALICE }, action_time: String(TIME) }));
    expect(reaction).toMatchObject({ place: { name: "Lab" }, person: { name: "Alice" }, message: `feishu:#${GROUP}/om_kept` });
    // Only the token, the bot's info and the long connection: no lookups.
    expect(fake.requests.slice(before).map((request) => request.path)).toEqual(["/auth/v3/tenant_access_token/internal", "/bot/v3/info", "/callback/ws/endpoint"]);
  });
});

/** A channel's addresses are opaque to others; only the adapter parses them. */
describe("Feishu channel: addresses", () => {
  it("owns its addresses and finds their place", async () => {
    const channel: ChannelAdapter = await createChannel({ id: "feishu", type: "feishu", secrets: "/x.env", domain: "lark" }, { botDir: "/tmp", botName: "Pots", log: () => {} });
    expect(channel.owns(`feishu:#${GROUP}`)).toBe(true);
    expect(channel.placeOf(`feishu:#${GROUP}/om_1`)).toBe(`feishu:#${GROUP}`);
    expect(channel.placeOf(`feishu:@${ALICE}`)).toBeUndefined();
    expect(() => channel.placeOf("feishu:#123")).toThrow(/bad feishu address/);
  });
});
