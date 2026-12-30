import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import { createChannel } from "../src/channels/feishu/index.ts";
import { type ChannelAdapter, type ChannelSink, type ConnectionChange, type Happening, NotSent, Unclear } from "../src/core/channel.ts";
import { noAnswer } from "../src/core/not-connected.ts";
import { MessageLog } from "../src/gateway/log.ts";
import { Bytes, FakeFeishu, Reply, Stall } from "./support/feishu.ts";
import { FakeDocs, mention, said } from "./support/feishu-docs.ts";
import { trackPresses } from "./support/buttons.ts";
import { TEST_MS, WAIT_MS } from "./support/limits.ts";
import { missedSince } from "./support/missed.ts";

const GROUP = "oc_group0000000000000000000000001";
const DM = "oc_dm00000000000000000000000000001";
const TOPICS = "oc_topic0000000000000000000000001";
const THREADED = "oc_thread000000000000000000000001";
const ALICE = "ou_alice";
const BOB = "ou_bob";
const TIME = 1_764_750_000_000;
const DOC = "doxcnDoc00000000000000000000001";
const DOC_PLACE = `feishu:doc/docx/${DOC}`;

let eventCount = 0;

function pushed(type: string, event: unknown, createTime = String(TIME)) {
  return {
    schema: "2.0",
    header: { event_id: `ev-${++eventCount}`, event_type: type, create_time: createTime, token: "verification-token-not-for-the-log", app_id: "cli_a1b2c3d4e5f60718", tenant_key: "tenant" },
    event,
  };
}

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

function memorySink(
  options: {
    logged?: Record<string, unknown[]>;
    threads?: Record<string, string[]>;
    places?: string[];
    fail?: (id: string) => boolean;
    hold?: () => Promise<void>;
  } = {},
) {
  const events: { id: string; raw: any }[] = [];
  const logs: string[] = [];
  const sending: string[] = [];
  const changes: ConnectionChange[] = [];
  const sink: ChannelSink = {
    receive: async (id, raw) => {
      await options.hold?.();
      if (options.fail?.(id)) throw new Error("database is locked");
      if (!events.some((event) => event.id === id)) events.push({ id, raw: JSON.parse(JSON.stringify(raw)) });
    },
    store: (id, raw) => sink.receive(id, raw) as Promise<void>,
    connection: (change) => void changes.push(change),
    firstStart: true,
    logged: async (message) => options.logged?.[message] ?? [],
    sending: async (place) => void sending.push(place),
    threads: async (place) => options.threads?.[place] ?? [],
    places: async () => options.places ?? [],
    form: async () => undefined,
    formOpened: async () => {},
    formOpening: async () => undefined,
    log: (text, data) => logs.push(`${text} ${JSON.stringify(data ?? {})}`),
  };
  return { sink, events, logs, sending, changes };
}

async function until(check: () => boolean): Promise<void> {
  for (const end = Date.now() + WAIT_MS; !check(); await sleep(10)) {
    if (Date.now() > end) throw new Error("timed out");
  }
}

let cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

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

async function connect(options: Parameters<typeof memorySink>[0] & { fake?: FakeFeishu; dir?: string; secret?: string; domain?: string; requestMs?: number; chatTyping?: boolean } = {}) {
  const fake = options.fake ?? (await fakeFeishu());
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "pots-feishu-"));
  if (!options.dir) cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "feishu.env"), `FEISHU_APP_ID=${fake.appId}\nFEISHU_APP_SECRET=${options.secret ?? fake.appSecret}\n`);
  const envLogs: string[] = [];
  const channel = await createChannel(
    { id: "feishu", type: "feishu", secrets: join(dir, "feishu.env"), domain: options.domain ?? fake.url, chatTyping: options.chatTyping },
    { botDir: dir, botName: "Pots", log: (text, data) => envLogs.push(`${text} ${JSON.stringify(data ?? {})}`) },
    options.requestMs,
  );
  const { sink, events, logs, sending, changes } = memorySink(options);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await channel.stop();
  };
  cleanup.push(stop);
  await channel.start(sink);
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
  return { fake, channel, sink, events, logs, changes, envLogs, sending, push, one, dir, stop };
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
    expect(fake.acks).toEqual([]);
    expect(events).toEqual([]);
    release();
    expect(await acked).toEqual({ code: 200 });
    expect(events.map((event) => event.id)).toEqual(["message:om_1"]);
    expect(JSON.stringify(events[0]!.raw)).not.toContain("verification-token");
    gate = Promise.resolve();
  });

  it("acks 500 when the store fails, so Feishu pushes it again; the same message twice is stored once", async () => {
    let failures = 1;
    const { fake, events, logs } = await connect({ fail: (id) => id === "message:om_1" && failures-- > 0 });
    expect(await fake.push(received({ message_id: "om_1" }))).toEqual({ code: 500 });
    expect(events).toEqual([]);
    expect(logs.some((line) => line.startsWith("event not stored"))).toBe(true);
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

  it("gives the read receipt of the bot's DMs as a receipt of each message", async () => {
    const { one, channel, fake } = await connect();
    await one(received({ message_id: "om_dm1", chat_id: DM, chat_type: "p2p" }));
    const sent = await channel.send(`feishu:#${DM}`, "ready?", "send-1");
    const id = sent.message.split("/").at(-1)!;
    const readAt = TIME + 60_000;
    const receipts = await one(
      pushed("im.message.message_read_v1", {
        reader: { reader_id: { union_id: "on_x", user_id: "u1", open_id: ALICE }, read_time: String(readAt), tenant_key: "tenant" },
        message_id_list: [id, "om_earlier"],
      }),
    );
    expect(receipts).toMatchObject([
      { kind: "receipt", at: readAt, place: { address: `feishu:#${DM}`, kind: "dm" }, message: sent.message, person: { address: `feishu:@${ALICE}`, name: "Alice" }, fromMe: false, text: "read" },
      { kind: "receipt", message: `feishu:#${DM}/om_earlier`, text: "read" },
    ]);
    expect(receipts.map((receipt) => (receipt.raw as { message_id_list: string[] }).message_id_list)).toEqual([[id], ["om_earlier"]]);
    expect(fake.requested("GET", "/im/v1/messages/.*")).toEqual([]);
  });

  it("gives an event it has no word for by Feishu's name for it, with who did it and its data: a person given access to a document", async () => {
    const { push, channel } = await connect();
    const added = {
      file_type: "docx",
      file_token: "doxcnTestToken",
      operator_id: { union_id: "on_bob", user_id: "u2", open_id: BOB },
      user_list: [{ union_id: "on_bot", open_id: "ou_bot" }],
      chat_list: [],
    };
    const { stored, acks } = await push([pushed("drive.file.permission_member_added_v1", added)]);
    expect(acks).toEqual([{ code: 200 }]);
    expect(stored[0]!.id).toMatch(/^drive\.file\.permission_member_added_v1:ev-/);
    expect(JSON.stringify(stored)).not.toContain("verification-token");
    expect(await channel.translate(stored[0]!.raw)).toEqual([
      { kind: "other", at: TIME, person: { address: `feishu:@${BOB}`, name: "Bob" }, fromMe: false, text: "drive.file.permission_member_added_v1", raw: added },
    ]);
  });

  it("gives the bot's own doing in such an event as its own, and the chat the event names as its place", async () => {
    const { one } = await connect();
    const [own] = await one(pushed("drive.notice.comment_add_v1", { comment_id: "7", notice_meta: { from_user_id: { open_id: "ou_bot" } } }));
    expect(own).toMatchObject({ kind: "other", person: { address: "feishu:@ou_bot" }, fromMe: true });
    const [entered] = await one(pushed("im.chat.access_event.bot_p2p_chat_entered_v1", { chat_id: DM, operator_id: { open_id: ALICE }, last_message_id: "om_1" }));
    expect(entered).toMatchObject({ kind: "other", place: { address: `feishu:#${DM}`, kind: "dm" }, person: { address: `feishu:@${ALICE}` }, text: "im.chat.access_event.bot_p2p_chat_entered_v1" });
    const [edited] = await one(pushed("drive.file.edit_v1", { file_type: "docx", file_token: "doxcnTestToken", operator_id_list: [{ open_id: BOB }], subscriber_id_list: [{ open_id: ALICE }] }, String(TIME * 1000)));
    expect(edited).toMatchObject({ kind: "other", at: TIME, person: { address: `feishu:@${BOB}` } });
    const [profile] = await one(pushed("contact.user.updated_v3", { object: { open_id: ALICE, name: "Alice" }, old_object: { name: "Al" } }));
    expect(profile).not.toHaveProperty("person");
  });

  it("stores an event in Feishu's old format, which has no header, by its uuid and without the token", async () => {
    const { push, channel } = await connect();
    const event = { app_id: "cli_a1b2c3d4e5f60718", tenant_key: "tenant", type: "approval_instance", approval_code: "7C468A54", instance_code: "81D31358", status: "APPROVED", operate_time: "1764750000000", instance_operate_time: "1764750000000", uuid: "of-the-instance" };
    const old = { ts: "1764750000.7171419", uuid: "41b5f371157e3d5341b38b20396e77e3", token: "verification-token-not-for-the-log", type: "event_callback", event };
    const { stored, acks } = await push([old, old], 1);
    expect(acks).toEqual([{ code: 200 }, { code: 200 }]);
    expect(stored.map((each) => each.id)).toEqual(["approval_instance:41b5f371157e3d5341b38b20396e77e3"]);
    expect(JSON.stringify(stored)).not.toContain("verification-token");
    expect(await channel.translate(stored[0]!.raw)).toEqual([{ kind: "other", at: 1764750000717, fromMe: false, text: "approval_instance", raw: event }]);
    const [task] = await channel.translate((await push([{ ...old, uuid: "t1", event: { ...event, type: "approval_task", open_id: ALICE, user_id: "u1", task_id: "9" } }])).stored[0]!.raw);
    expect(task).toMatchObject({ kind: "other", text: "approval_task", person: { address: `feishu:@${ALICE}`, name: "Alice" } });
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
    for await (const chunk of (await channel.fetchFile!(file!.files![0]!, AbortSignal.timeout(WAIT_MS))) as AsyncIterable<Uint8Array>) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe("PDF!");
    const json = JSON.stringify({ code: 7, msg: "a JSON file" });
    fake.route("GET", "/im/v1/messages/om_f1/resources/file_json", () => new Bytes(new TextEncoder().encode(json), "application/json"));
    const parts: Uint8Array[] = [];
    for await (const chunk of (await channel.fetchFile!({ url: "feishu-file:om_f1/file_json?type=file" }, AbortSignal.timeout(WAIT_MS))) as AsyncIterable<Uint8Array>) parts.push(chunk);
    expect(Buffer.concat(parts).toString()).toBe(json);
    await expect(channel.fetchFile!({ url: "feishu-file:om_f1/other?type=file" }, AbortSignal.timeout(WAIT_MS))).rejects.toThrow(/HTTP 404, code 404/);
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

  it("logs an app's Typing as working, without marking the chat as seen", async () => {
    const { one, fake } = await connect();
    const sql = await openDatabase(":memory:");
    cleanup.push(() => sql.close());
    const log = await Effect.runPromise(MessageLog.pipe(Effect.provide(MessageLog.layer(sql))));
    const apply = async (event: ReturnType<typeof pushed>) => {
      await Effect.runPromise(log.addInbox("feishu", event.header.event_id, event));
      return Effect.runPromise(log.apply("feishu", event.header.event_id, await one(event)));
    };
    const message = "om_typing";
    const place = `feishu:#${GROUP}`;
    const address = `${place}/${message}`;
    const end = { at: TIME + 120, id: 100 };
    const reaction = (operator: Record<string, unknown>, emoji: string, step: number, adding = true) => pushed(
      adding ? "im.message.reaction.created_v1" : "im.message.reaction.deleted_v1",
      { message_id: message, action_time: String(TIME + step), reaction_type: { emoji_type: emoji }, ...operator },
    );
    const own = { operator_type: "app", app_id: fake.appId };
    const other = { operator_type: "app", app_id: "cli_fedcba9876543210" };
    await apply(received({ message_id: message }));
    expect(await apply(reaction(other, "Typing", 1))).toEqual([]);
    expect(await apply(reaction(other, "Typing", 2, false))).toEqual([]);
    expect(await apply(reaction(own, "Typing", 3))).toEqual([]);
    expect(await apply(reaction(own, "Typing", 4, false))).toEqual([]);
    expect(await sql.all("SELECT kind, person, message, at, from_me, text, wake FROM gw_events WHERE kind = 'state' ORDER BY at")).toEqual([
      { kind: "state", person: "feishu:@cli_fedcba9876543210", message: address, at: TIME + 1, from_me: 0, text: "working_started", wake: "log" },
      { kind: "state", person: "feishu:@cli_fedcba9876543210", message: address, at: TIME + 2, from_me: 0, text: "working_stopped", wake: "log" },
      { kind: "state", person: "feishu:@ou_bot", message: address, at: TIME + 3, from_me: 1, text: "working_started", wake: "self" },
      { kind: "state", person: "feishu:@ou_bot", message: address, at: TIME + 4, from_me: 1, text: "working_stopped", wake: "self" },
    ]);
    expect(await Effect.runPromise(log.unseen(place, end, end))).toEqual([address]);

    const person = { operator_type: "user", user_id: { open_id: ALICE } };
    expect(await apply(reaction(person, "Typing", 5))).toMatchObject([{ kind: "reaction_added", text: "Typing" }]);
    expect(await apply(reaction(other, "OK", 6, false))).toMatchObject([{ kind: "reaction_removed", text: "OK" }]);
    await apply(reaction(own, "OK", 7));
    expect(await Effect.runPromise(log.unseen(place, end, end))).toEqual([]);
  });

  it("stores a reaction, and does not hold up the stop, when the lookup of its message's chat hangs", async () => {
    const { fake, events, stop } = await connect({ requestMs: 2 * TEST_MS });
    fake.route("GET", "/im/v1/messages/om_hang", () => new Promise(() => {}));
    const noLimitEnds = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    try {
      void fake.push(pushed("im.message.reaction.created_v1", { message_id: "om_hang", reaction_type: { emoji_type: "OK" }, operator_type: "user", user_id: { open_id: ALICE }, action_time: String(TIME) }));
      await until(() => fake.requested("GET", "/im/v1/messages/om_hang").length === 1);
      await stop();
    } finally {
      noLimitEnds.mockRestore();
    }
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
    await one(received({ text: "hello" }));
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

describe("Feishu channel: choices", () => {
  const chat = `feishu:#${GROUP}`;
  const choice = (n: number, label: string, button: Record<string, unknown> = {}) => ({
    tag: "column",
    elements: [{ tag: "button", text: { tag: "plain_text", content: label }, behaviors: [{ type: "callback", value: { id: `once:choice:${n}`, choice: label } }], ...button }],
  });
  const card = (markdown: string, ...columns: unknown[]) => ({
    schema: "2.0",
    config: { update_multi: true },
    body: { elements: [{ tag: "markdown", content: markdown }, { tag: "column_set", flex_mode: "flow", columns }] },
  });

  it("sends choices in a chat as a card with the text and a single-use button for each, the same card again for the same send, and logs the whole text", async () => {
    const { channel, fake } = await connect();
    fake.route("POST", "/im/v1/messages", (request) =>
      apiMessage({
        message_id: "om_ask",
        msg_type: request.body.msg_type,
        body: { content: JSON.stringify({ title: "", elements: [[{ tag: "text", text: "Post it?" }], [{ tag: "button", text: "发" }]] }) },
        sender: { id: fake.appId, id_type: "app_id", sender_type: "app" },
      }),
    );
    const choices = ["发", "改一下", "不发"];
    expect(channel.buttons!(chat, "Which?", choices)).toBe(true);
    expect(channel.buttons!(`feishu:@${ALICE}`, "Which?", choices)).toBe(true);
    const sent = await channel.send(chat, "Post it?\nAsk <feishu:@ou_bob> first.", "send-c", undefined, choices);
    const [request] = fake.requested("POST", "/im/v1/messages");
    expect(request!.body).toMatchObject({ receive_id: GROUP, msg_type: "interactive" });
    expect(JSON.parse(request!.body.content)).toEqual(card("Post it?  \nAsk <at id=ou_bob></at> first.", choice(1, "发"), choice(2, "改一下"), choice(3, "不发")));
    const [own] = await channel.translate(sent.raw);
    expect(own).toMatchObject({ kind: "message", fromMe: true, sendId: "send-c", message: `${chat}/om_ask`, text: "Post it?\nAsk ou_bob first.\n[button: 发]\n[button: 改一下]\n[button: 不发]" });
    expect((own!.raw as { body: { content: string } }).body.content).toBe(request!.body.content);

    await channel.send(chat, "Post it?\nAsk <feishu:@ou_bob> first.", "send-c", undefined, choices);
    expect(fake.requested("POST", "/im/v1/messages")[1]!.body).toEqual(request!.body);
  });

  it("wakes on the first press with the choice's label and who chose it, marks it on the card, and only logs a later press", async () => {
    const logged: Record<string, unknown[]> = {};
    const { channel, fake, sink, events, one } = await connect({ logged });
    const presses = trackPresses(sink);
    await one(received({ text: "hello" }));
    const sent = await channel.send(chat, "Post it?", "send-c", undefined, ["发", "不发"]);
    const [own] = await channel.translate(sent.raw);
    logged[sent.message] = [own!.raw];
    const press = (n: number, label: string, who: string) =>
      pushed(
        "card.action.trigger",
        { operator: { open_id: who }, context: { open_chat_id: GROUP, open_message_id: sent.message.split("/").at(-1) }, action: { tag: "button", value: { id: `once:choice:${n}`, choice: label } } },
        String(TIME * 1000),
      );

    const marked = card("Post it?", choice(1, "发", { disabled: true }), choice(2, "不发", { disabled: true, text: { tag: "plain_text", content: "✓ 不发 — Alice" } }));
    expect(await fake.push(press(2, "不发", ALICE))).toEqual({ code: 200, data: { card: { type: "raw", data: marked } } });
    expect(await channel.translate(events.at(-1)!.raw)).toMatchObject([
      { kind: "interaction", message: sent.message, person: { address: `feishu:@${ALICE}`, name: "Alice" }, text: 'used button with value {"id":"choice:2","choice":"不发"}' },
    ]);
    expect(await fake.push(press(1, "发", BOB))).toEqual({ code: 200, data: {} });
    expect(presses).toEqual([sent.message, sent.message]);

    const edited = { ...(own!.raw as object), updated: true, body: { content: JSON.stringify(marked) } };
    expect(await channel.translate({ source: "history", message: edited })).toMatchObject([{ kind: "edit", message: sent.message, text: "Post it?\n[button: 发]\n[button: ✓ 不发 — Alice]" }]);
  });

  it("says why choices go as a numbered list: a document comment, more buttons or longer labels than a card holds, or a message they would take past 30 KB; and counts the buttons in a message's size", async () => {
    const { channel, fake } = await connect();
    expect(channel.buttons!(`${DOC_PLACE}/c1`, "Which?", ["yes", "no"])).toBe("a Feishu document comment has no buttons");
    const reason = "a Feishu card holds at most 66 buttons, each of at most 100 characters";
    const tooLarge = "with the buttons, the message would pass Feishu's 30 KB";
    const most = Array.from({ length: 66 }, (_, index) => `choice ${index + 1}`);
    expect(channel.buttons!(chat, "Which?", most)).toBe(true);
    expect(channel.buttons!(chat, "Which?", [...most, "one more"])).toBe(reason);
    expect(channel.buttons!(chat, "Which?", ["x".repeat(100)])).toBe(true);
    expect(channel.buttons!(chat, "Which?", ["x".repeat(101)])).toBe(reason);
    expect(channel.buttons!(chat, "Which?", Array.from({ length: 60 }, (_, index) => `${index}${"字".repeat(90)}`))).toBe(tooLarge);

    await channel.send(chat, "Which?", "send-most", undefined, most);
    const tagged = (node: unknown): number =>
      Array.isArray(node) ? node.reduce((sum: number, each) => sum + tagged(each), 0)
        : node && typeof node === "object" ? Number("tag" in node) + tagged(Object.values(node)) : 0;
    expect(tagged(JSON.parse(fake.requested("POST", "/im/v1/messages")[0]!.body.content).body)).toBeLessThanOrEqual(200);

    const long = "字".repeat(9_000);
    expect(channel.checkText!(chat, long)).toBeUndefined();
    expect(channel.buttons!(chat, long, ["yes", "no"])).toBe(true);
    expect(channel.buttons!(chat, long, most)).toBe(tooLarge);
    expect(channel.checkText!(chat, long, undefined, most)).toMatch(/at most 30 KB.*Send it in parts/);
  });
});

describe("Feishu channel: document comments", () => {
  async function connectDocs(options: Parameters<typeof connect>[0] = {}) {
    const fake = await fakeFeishu();
    const docs = new FakeDocs(fake);
    docs.add("docx", DOC, "发布计划");
    return { docs, ...(await connect({ ...options, fake })) };
  }

  it("reads the comment by its ID: its passage, what was said before, and the text with the people it names", async () => {
    const { docs, fake, channel, push } = await connectDocs();
    for (let i = 0; i < 300; i++) docs.comment(DOC, BOB, `passage ${i}`, [said(`comment ${i}`)]);
    const { comment, reply: first } = docs.comment(DOC, BOB, "上线日期", [said("a &lt;b&gt; c")]);
    const asked = docs.reply(DOC, comment, ALICE, [mention("ou_bot"), said(" 麻烦看下，"), mention(BOB)]);
    docs.reply(DOC, comment, BOB, [said("a later reply, with a notice of its own")]);
    const event = docs.notice(DOC, comment, asked);
    const { stored } = await push([event, event], 1);
    expect(stored.map((each) => each.id)).toEqual([`comment:${comment}:${asked}`]);
    const place = { address: DOC_PLACE, kind: "document", name: "发布计划" };
    const thread = `${DOC_PLACE}/${comment}`;
    expect(await channel.translate(stored[0]!.raw)).toEqual([
      { kind: "message", past: true, at: expect.any(Number), place, message: `${thread}/${first}`, thread, person: { address: `feishu:@${BOB}`, name: "Bob" }, fromMe: false, mentionsMe: false, text: "a <b> c", raw: expect.anything() },
      {
        kind: "message", at: expect.any(Number), place, message: `${thread}/${asked}`, thread, person: { address: `feishu:@${ALICE}`, name: "Alice" }, fromMe: false, mentionsMe: true,
        text: "@Pots 麻烦看下，@Bob", mentions: ["feishu:@ou_bot", `feishu:@${BOB}`], quote: { text: "上线日期" }, raw: event.event,
      },
    ]);
    expect(fake.requests.filter((request) => request.path.startsWith("/drive/")).map((request) => request.path)).toEqual([`/drive/v1/files/${DOC}/comments/batch_query`, "/drive/v1/metas/batch_query"]);
  });

  it("takes the time of a comment, which Feishu gives in seconds", async () => {
    const { docs, one } = await connectDocs();
    const before = Math.floor(Date.now() / 1000) * 1000;
    const { comment, reply } = docs.comment(DOC, ALICE, "", [said("hi")]);
    const after = Date.now();
    const [happening] = await one(docs.notice(DOC, comment, reply));
    expect(happening!.at).toBeGreaterThanOrEqual(before);
    expect(happening!.at).toBeLessThanOrEqual(after);
    expect(happening!.at % 1000).toBe(0);
  });

  it("takes a notice with everything in notice_meta, and one with nothing there that does not name the reply", async () => {
    const { docs, one } = await connectDocs();
    const { comment, reply } = docs.comment(DOC, ALICE, "", [said("hi")]);
    const inside = docs.notice(DOC, comment, reply, "all in notice_meta");
    expect(Object.keys(inside.event)).toEqual(["notice_meta"]);
    const given = { message: `${DOC_PLACE}/${comment}/${reply}`, person: { address: `feishu:@${ALICE}` }, text: "hi" };
    expect(await one(inside)).toMatchObject([{ ...given, mentionsMe: false }]);
    const event = docs.notice(DOC, comment, reply);
    event.header.event_id = "ev-flat";
    event.event = { file_token: DOC, file_type: "docx", comment_id: comment, is_mentioned: true, from_open_id: ALICE, notice_type: "add_comment" };
    expect(await one(event)).toMatchObject([{ ...given, mentionsMe: true }]);
  });

  it("gives what the person of the notice wrote when the notice does not name the reply and someone replied since", async () => {
    const { docs, one } = await connectDocs();
    const { comment, reply } = docs.comment(DOC, ALICE, "", [mention("ou_bot"), said(" when?")]);
    const event = docs.notice(DOC, comment, reply);
    delete event.event.reply_id;
    docs.reply(DOC, comment, BOB, [said("I also want to know")]);
    expect(await one(event)).toMatchObject([{ message: `${DOC_PLACE}/${comment}/${reply}`, person: { address: `feishu:@${ALICE}` }, text: "@Pots when?", mentionsMe: true }]);
  });

  it("reads again when Feishu does not show the reply of the notice yet", async () => {
    const { docs, one } = await connectDocs();
    const { comment } = docs.comment(DOC, BOB, "", [said("first")]);
    const asked = docs.reply(DOC, comment, ALICE, [mention("ou_bot"), said(" second")]);
    docs.readsBeforeNewestShows = 2;
    expect(await one(docs.notice(DOC, comment, asked))).toMatchObject([{ text: "first", past: true }, { text: "@Pots second" }]);
  });

  it("still gives a comment it cannot read, with what Feishu says it needs", async () => {
    const { docs, one } = await connectDocs();
    docs.scopes = new Set(docs.scopes);
    docs.scopes.delete("docs:document.comment:read");
    docs.scopes.delete("drive:drive.metadata:readonly");
    const { comment, reply } = docs.comment(DOC, ALICE, "", [mention("ou_bot"), said(" hi")]);
    const [happening] = await one(docs.notice(DOC, comment, reply));
    expect(happening).toMatchObject({ kind: "message", place: { address: DOC_PLACE }, person: { name: "Alice" }, mentionsMe: true });
    expect(happening!.text).toMatch(/^\(Pots could not read this comment: Feishu .*One of the following scopes is required: \[docs:document\.comment:read.*\)$/);
    expect(happening!.place!.name).toBeUndefined();
  });

  it("answers in the comment's thread with text and people, and keeps the reply as the bot's own", async () => {
    const { docs, fake, channel, sending } = await connectDocs();
    const { comment, reply } = docs.comment(DOC, ALICE, "", [said("hi")]);
    const sent = await channel.send(`${DOC_PLACE}/${comment}/${reply}`, "a < b <feishu:@ou_bob> 我看下", "send-doc1");
    const [posted] = fake.requested("POST", `/drive/v1/files/${DOC}/comments/${comment}/replies`);
    expect(posted!.body).toEqual({ content: { elements: [said("a &lt; b "), mention(BOB), said(" 我看下")] } });
    expect(sending).toEqual([DOC_PLACE]);
    expect(sent.place).toBe(DOC_PLACE);
    expect(await channel.translate(sent.raw)).toMatchObject([
      { kind: "message", fromMe: true, sendId: "send-doc1", message: sent.message, thread: `${DOC_PLACE}/${comment}`, place: { name: "发布计划" }, person: { address: "feishu:@ou_bot" }, text: "a < b @Bob 我看下" },
    ]);
  });

  it("refuses what a comment does not take before it is sent, and says what to do with a comment that takes no reply", async () => {
    const { docs, fake, channel } = await connectDocs();
    const { comment } = docs.comment(DOC, ALICE, "", [said("on the whole document")], { is_whole: true });
    const to = `${DOC_PLACE}/${comment}`;
    expect(channel.checkText!(DOC_PLACE, "hi")).toBe(`${DOC_PLACE} is a document: send to a comment in it, ${DOC_PLACE}/<comment ID>`);
    expect(channel.checkText!(DOC_PLACE, "hi", { answering: to })).toBeUndefined();
    expect(channel.checkText!(to, "界".repeat(10_000))).toBeUndefined();
    expect(channel.checkText!(to, "界".repeat(10_001))).toMatch(/at most 10000 characters, and this one has 10001/);
    expect(channel.checkText!(to, "<feishu:@ou_bob> ".repeat(51))).toMatch(/at most 100 mentions/);
    const refused = channel.send(to, "hi", "send-doc2");
    await expect(refused).rejects.toThrow(NotSent);
    await expect(refused).rejects.toThrow(`add a new comment to the document with call "POST /open-apis/drive/v1/files/${DOC}/comments?file_type=docx"`);
    expect(fake.requested("POST", "/drive/v1/files/.*/replies")).toHaveLength(1);
  });

  it("finds a reply whose outcome was lost, but not one it wrote with another send, does not take a missing one for one that was not sent, and cannot tell for a chat", async () => {
    const { docs, channel } = await connectDocs();
    const { comment } = docs.comment(DOC, ALICE, "", [said("done?")]);
    const to = `${DOC_PLACE}/${comment}`;
    const since = Date.now();
    const other = await channel.send(to, "Yes <3", "send-1");
    const others = new Set([other.message]);
    docs.insteadOfNextAnswer = () => new Reply(504, { msg: "gateway timeout" });
    await expect(channel.send(to, "Yes <3", "send-2")).rejects.toThrow(/may have gone through/);
    const found = await channel.findSent!(to, "send-2", since, "Yes <3", others);
    expect(found!.place).toBe(DOC_PLACE);
    expect(found!.message).not.toBe(other.message);
    expect(await channel.translate(found!.raw)).toMatchObject([{ fromMe: true, sendId: "send-2", text: "Yes <3" }]);
    await expect(channel.findSent!(to, "send-3", since, "No", others)).rejects.toThrow(Unclear);
    expect(channel.canFindSent!(to)).toBe(true);
    expect(channel.canFindSent!(`feishu:#${GROUP}/om_1`)).toBe(false);
  });

  it("puts Typing on the comment reply while it works even if the chat hint is off", async () => {
    const { docs, fake, channel } = await connectDocs({ chatTyping: false });
    const { comment, reply } = docs.comment(DOC, ALICE, "", [said("hi")]);
    const at = `${DOC_PLACE}/${comment}/${reply}`;
    expect(channel.working!.on).toBe("message");
    await channel.working!.show(at);
    await until(() => docs.reactions(reply).length === 1);
    await channel.working!.show(at);
    expect(docs.reactions(reply)).toEqual(["Typing"]);
    expect(docs.typingSeen).toEqual([reply]);
    await channel.working!.stop!(at);
    await until(() => docs.reactions(reply).length === 0);

    await channel.working!.show(`feishu:#${GROUP}/om_7`);
    await channel.working!.stop!(`feishu:#${GROUP}/om_7`);
    expect(fake.requested("POST", "/im/v1/messages/om_7/reactions")).toHaveLength(0);
  });

  it("can show document Typing after a scope is granted, even while chat Typing is paused for quota", async () => {
    const { docs, fake, channel, envLogs } = await connectDocs();
    const { comment, reply } = docs.comment(DOC, ALICE, "", [said("hi")]);
    const at = `${DOC_PLACE}/${comment}/${reply}`;
    const chat = `feishu:#${GROUP}/om_7`;
    fake.route("POST", "/im/v1/messages/om_7/reactions", () => new Reply(429, { code: 99991403, msg: "monthly quota used up" }));
    await channel.working!.show(chat);
    await until(() => envLogs.some((line) => line.includes("Chat Typing reactions paused")));

    docs.scopes = new Set(["docs:document.comment:read"]);
    await channel.working!.show(at);
    await until(() => envLogs.some((line) => line.includes("could not add Typing reaction") && line.includes("docs:document.comment:create")));
    expect(docs.reactions(reply)).toEqual([]);
    await channel.working!.stop!(at);
    docs.scopes.add("docs:document.comment:create");
    await channel.working!.show(at);
    await until(() => docs.reactions(reply).includes("Typing"));
    await channel.working!.stop!(at);
    await until(() => docs.reactions(reply).length === 0);
  });

  it("reacts to a reply in a comment", async () => {
    const { docs, channel } = await connectDocs();
    const { comment, reply } = docs.comment(DOC, ALICE, "", [said("hi")]);
    await channel.react(`${DOC_PLACE}/${comment}/${reply}`, "THUMBSUP", false);
    expect(docs.reactions(reply)).toEqual(["THUMBSUP"]);
    await channel.react(`${DOC_PLACE}/${comment}/${reply}`, "THUMBSUP", true);
    expect(docs.reactions(reply)).toEqual([]);
  });

  it("logs the document as a place and each reply once, and wakes for a mention that Feishu delivers after a later reply", async () => {
    const { docs, channel, push } = await connectDocs();
    const sql = await openDatabase(":memory:");
    cleanup.push(() => sql.close());
    const log = await Effect.runPromise(MessageLog.pipe(Effect.provide(MessageLog.layer(sql))));
    const apply = async (event: unknown) => {
      const [stored] = (await push([event])).stored;
      await Effect.runPromise(log.addInbox("feishu", stored!.id, stored!.raw));
      const events = await Effect.runPromise(log.apply("feishu", stored!.id, await channel.translate(stored!.raw)));
      await Effect.runPromise(log.setWake(events.map((each) => each.id), "judge_no"));
      return events.map((each) => ({ message: each.message, mentions_me: each.mentions_me, place_kind: each.place_kind }));
    };
    const { comment, reply: root } = docs.comment(DOC, BOB, "", [said("one")]);
    const asked = docs.reply(DOC, comment, ALICE, [mention("ou_bot"), said(" two")]);
    const later = docs.reply(DOC, comment, BOB, [said("three")]);
    const thread = `${DOC_PLACE}/${comment}`;
    expect(await apply(docs.notice(DOC, comment, later))).toEqual([{ message: `${thread}/${later}`, mentions_me: 0, place_kind: "document" }]);
    expect(await apply(docs.notice(DOC, comment, asked))).toEqual([{ message: `${thread}/${asked}`, mentions_me: 1, place_kind: "document" }]);
    expect(await Effect.runPromise(log.places("feishu"))).toEqual([DOC_PLACE]);
    expect(await Effect.runPromise(log.threads(DOC_PLACE))).toEqual([thread]);
    expect(await sql.all("SELECT message, wake FROM gw_events ORDER BY id")).toEqual([
      { message: `${thread}/${root}`, wake: "log" },
      { message: `${thread}/${asked}`, wake: "judge_no" },
      { message: `${thread}/${later}`, wake: "judge_no" },
    ]);
  });
});

describe("Feishu channel: chat Typing reactions", () => {
  const at = `feishu:#${GROUP}/om_1`;
  const path = "/im/v1/messages/om_1/reactions";
  const saved = (dir: string) => JSON.parse(readFileSync(join(dir, "channels", "feishu.json"), "utf8")) as { typing: Record<string, number>; typingQuotaUntil: number };

  it("adds the hint by default once, and removes it by ID without a lookup", async () => {
    const { fake, channel, dir } = await connect();
    fake.route("POST", path, () => ({ reaction_id: "r_typing" }));
    fake.route("DELETE", `${path}/r_typing`, () => ({}));
    await channel.working!.show(at);
    await until(() => fake.requested("POST", path).length === 1 && saved(dir).typing[at] === 0);
    await channel.working!.show(at);
    await channel.working!.stop!(at);
    await until(() => saved(dir).typing[at] === undefined);
    expect(fake.requested("POST", path).map((request) => request.body)).toEqual([{ reaction_type: { emoji_type: "Typing" } }]);
    expect(fake.requested("DELETE", `${path}/r_typing`)).toHaveLength(1);
    expect(fake.requested("GET", path)).toHaveLength(0);
  });

  it("does not wait for a slow add or leave its reaction behind when a reply wins", async () => {
    const { fake, channel, dir } = await connect();
    const post = Promise.withResolvers<{ reaction_id: string }>();
    fake.route("POST", path, () => post.promise);
    fake.route("DELETE", `${path}/r_typing`, () => ({}));
    await channel.working!.show(at);
    await until(() => fake.requested("POST", path).length === 1);
    await channel.working!.stop!(at);
    await channel.send(`feishu:#${GROUP}`, "Here.", "typing-must-not-wait");
    expect(fake.requested("DELETE", `${path}/r_typing`)).toHaveLength(0);
    post.resolve({ reaction_id: "r_typing" });
    await until(() => saved(dir).typing[at] === undefined);
    expect(fake.requested("DELETE", `${path}/r_typing`)).toHaveLength(1);
  });

  it("removes a reaction whose add finishes during a graceful stop", async () => {
    const { fake, channel, dir, stop } = await connect();
    const post = Promise.withResolvers<{ reaction_id: string }>();
    fake.route("POST", path, () => post.promise);
    fake.route("DELETE", `${path}/r_typing`, () => ({}));
    await channel.working!.show(at);
    await until(() => fake.requested("POST", path).length === 1);
    const stopped = stop();
    post.resolve({ reaction_id: "r_typing" });
    await stopped;
    expect(fake.requested("DELETE", `${path}/r_typing`)).toHaveLength(1);
    expect(saved(dir).typing).toEqual({});
  });

  it("keeps the hint queued for removal after a temporary Feishu error", async () => {
    const { fake, channel, dir, envLogs } = await connect();
    let failures = 0;
    fake.route("POST", path, () => ({ reaction_id: "r_typing" }));
    fake.route("DELETE", `${path}/r_typing`, () => ++failures === 1 ? new Reply(400, { code: 231015, msg: "repeated request is processing" }) : ({}));
    await channel.working!.show(at);
    await until(() => fake.requested("POST", path).length === 1 && saved(dir).typing[at] === 0);
    await channel.working!.stop!(at);
    await until(() => envLogs.some((line) => line.includes("could not remove Typing reaction; will try again")));
    expect(saved(dir).typing[at]).toBe(0);
    await vi.waitFor(() => expect(saved(dir).typing[at]).toBeUndefined());
    expect(fake.requested("DELETE", `${path}/r_typing`)).toHaveLength(2);
  });

  it("backs off a refused Typing removal to once a day but still cleans it up when allowed", async () => {
    const { fake, channel, dir } = await connect();
    const removal = `${path}/r_typing`;
    let allowed = false;
    fake.route("POST", path, () => ({ reaction_id: "r_typing" }));
    fake.route("DELETE", removal, () => allowed ? {} : new Reply(400, { code: 231002, msg: "operator cannot react in this group" }));
    await channel.working!.show(at);
    await until(() => fake.requested("POST", path).length === 1 && saved(dir).typing[at] === 0);

    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const timers = vi.spyOn(globalThis, "setTimeout");
    const day = 24 * 60 * 60_000;
    const delays = [1_000, 4_000, 16_000, 64_000, 256_000, 1_024_000, 4_096_000, 16_384_000, 65_536_000, day, day];
    try {
      for (const [attempt, delay] of delays.entries()) {
        timers.mockClear();
        await channel.working!.stop!(at);
        await vi.waitFor(() => expect(timers.mock.calls.some(([, ms]) => ms === delay)).toBe(true));
        expect(fake.requested("DELETE", removal)).toHaveLength(attempt + 1);
        now += delay;
      }
      expect(saved(dir).typing[at]).toBe(0);
      allowed = true;
      await channel.working!.stop!(at);
      await vi.waitFor(() => expect(saved(dir).typing[at]).toBeUndefined());
      expect(fake.requested("DELETE", removal)).toHaveLength(delays.length + 1);
    } finally {
      timers.mockRestore();
      clock.mockRestore();
    }
  });

  it("does not keep trying when the app cannot add chat reactions and still sends", async () => {
    const { fake, channel, envLogs, dir } = await connect();
    fake.route("POST", "/im/v1/messages/(om_\\w+)/reactions", () => new Reply(400, { code: 99991672, msg: "Access denied" }));
    await channel.working!.show(at);
    await until(() => envLogs.some((line) => line.includes("could not add Typing reaction")));
    await channel.working!.stop!(at);
    await channel.working!.show(`feishu:#${GROUP}/om_2`);
    await channel.send(`feishu:#${GROUP}`, "Here.", "no-scope-still-sends");
    expect(fake.requests.filter((request) => request.path.endsWith("/reactions")).map(({ method, path }) => [method, path])).toEqual([["POST", path]]);
    expect(saved(dir).typing).toEqual({});
  });

  it("keeps a hint through an exhausted monthly quota and a restart, then cleans it up", async () => {
    const { fake, channel, dir, stop } = await connect();
    fake.route("POST", path, () => ({ reaction_id: "r_typing" }));
    let quota = true;
    fake.route("DELETE", `${path}/r_typing`, () => quota ? new Reply(429, { code: 99991403, msg: "monthly quota used up" }) : ({}));
    await channel.working!.show(at);
    await until(() => fake.requested("POST", path).length === 1 && saved(dir).typing[at] === 0);
    await channel.working!.stop!(at);
    await until(() => saved(dir).typingQuotaUntil > Date.now());
    const untilReset = saved(dir).typingQuotaUntil;
    await stop();

    const resumed = await connect({ fake, dir });
    await resumed.channel.working!.show(`feishu:#${GROUP}/om_2`);
    await resumed.channel.working!.stop!(at);
    expect(fake.requested("DELETE", `${path}/r_typing`)).toHaveLength(1);
    expect(fake.requested("POST", "/im/v1/messages/om_2/reactions")).toHaveLength(0);
    expect(saved(dir).typing[at]).toBe(0);

    quota = false;
    const clock = vi.spyOn(Date, "now").mockReturnValue(untilReset + 1_000);
    try {
      await resumed.channel.working!.stop!(at);
      await vi.waitFor(() => expect(saved(dir).typing[at]).toBeUndefined());
      expect(fake.requested("DELETE", `${path}/r_typing`)).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("checks for an add with an unknown result after Feishu has had time to apply it", async () => {
    const { fake, channel, dir, envLogs } = await connect();
    fake.route("POST", path, () => new Reply(504, { msg: "gateway timeout" }));
    fake.route("GET", path, () => ({ items: [{ reaction_id: "r_own", operator: { operator_id: fake.appId, operator_type: "app" } }] }));
    fake.route("DELETE", `${path}/r_own`, () => ({}));
    await channel.working!.show(at);
    await until(() => envLogs.some((line) => line.includes("could not add Typing reaction")));
    const settleAt = saved(dir).typing[at]!;
    expect(settleAt).toBeGreaterThan(Date.now());
    await channel.working!.stop!(at);
    expect(fake.requested("GET", path)).toHaveLength(0);
    const clock = vi.spyOn(Date, "now").mockReturnValue(settleAt + 1_000);
    try {
      await channel.working!.stop!(at);
      await vi.waitFor(() => expect(saved(dir).typing[at]).toBeUndefined());
      expect(fake.requested("GET", path)).toHaveLength(1);
      expect(fake.requested("DELETE", `${path}/r_own`)).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("adds the hint again after a lost request while the work goes on, and leaves no second one", async () => {
    const { fake, channel, dir } = await connect();
    const lost = new Reply(504, { msg: "gateway timeout" });
    let on: string[] = [];
    fake.route("POST", path, () => {
      const id = `r_${fake.requested("POST", path).length}`;
      on.push(id);
      return id === "r_1" ? lost : { reaction_id: id };
    });
    fake.route("GET", path, () => ({ items: on.map((id) => ({ reaction_id: id, operator: { operator_id: fake.appId, operator_type: "app" } })) }));
    fake.route("DELETE", `${path}/r_1`, () => ((on = on.filter((id) => id !== "r_1")), {}));
    await channel.working!.show(at);
    await until(() => saved(dir).typing[at]! > 0 && on.length === 1);
    await channel.working!.stop!(at);
    await channel.working!.show(at);
    expect(fake.requested("POST", path)).toHaveLength(1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    try {
      await channel.working!.show(at);
      await vi.waitFor(() => expect(saved(dir).typing[at]).toBe(0));
      await channel.working!.show(at);
      expect(on).toEqual(["r_2"]);
      expect(fake.requested("POST", path)).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("adds the hint again when Feishu took it away but its answer was lost, and work goes on there", async () => {
    const { fake, channel, dir, envLogs } = await connect();
    const lost = new Reply(504, { msg: "gateway timeout" });
    let on = false;
    fake.route("POST", path, () => ((on = true), { reaction_id: "r_typing" }));
    fake.route("DELETE", `${path}/r_typing`, () => ((on = false), fake.requested("DELETE", `${path}/r_typing`).length === 1 ? lost : {}));
    await channel.working!.show(at);
    await until(() => saved(dir).typing[at] === 0);
    await channel.working!.stop!(at);
    await until(() => envLogs.some((line) => line.includes("could not remove Typing reaction")));
    await channel.working!.show(at);
    await vi.waitFor(() => expect(on).toBe(true));
    expect(saved(dir).typing[at]).toBe(0);
  });

  it("asks an app that refuses the hint again after a wait that doubles each time, and says so once", async () => {
    const { fake, channel, dir, envLogs } = await connect();
    fake.route("POST", path, () => new Reply(400, { code: 230002, msg: "The bot can not be outside the group." }));
    const start = Date.now();
    const asked: number[] = [];
    const clock = vi.spyOn(Date, "now");
    try {
      for (let minute = 0; minute < 120; minute++) {
        clock.mockReturnValue(start + minute * 60_000);
        const before = fake.requested("POST", path).length;
        await channel.working!.show(at);
        await sleep(0);
        await vi.waitFor(() => expect(saved(dir).typing).toEqual({}));
        if (fake.requested("POST", path).length > before) asked.push(minute);
      }
    } finally {
      clock.mockRestore();
    }
    expect(asked).toEqual([0, 1, 2, 4, 8, 16, 32, 64]);
    expect(envLogs.filter((line) => line.includes("could not add Typing reaction"))).toHaveLength(1);
  });

  it("connects without waiting for old hints and looks up only its own reaction after a crash", async () => {
    const { fake, dir, stop } = await connect();
    await stop();
    writeFileSync(join(dir, "channels", "feishu.json"), JSON.stringify({ typing: { [at]: 0 } }));
    const list = Promise.withResolvers<unknown>();
    fake.route("GET", path, () => list.promise);
    fake.route("DELETE", `${path}/r_own`, () => ({}));
    const resumed = await connect({ fake, dir, chatTyping: false });
    expect(fake.connected).toBe(true);
    await until(() => fake.requested("GET", path).length === 1);
    const [hello] = await resumed.one(received({}));
    expect(hello!.kind).toBe("message");
    list.resolve({ items: [
      { reaction_id: "r_other", operator: { operator_id: "ou_other", operator_type: "user" } },
      { reaction_id: "r_own", operator: { operator_id: fake.appId, operator_type: "app" } },
    ] });
    await until(() => saved(dir).typing[at] === undefined && fake.requested("DELETE", `${path}/r_own`).length === 1);
    expect(fake.requested("DELETE", `${path}/r_other`)).toHaveLength(0);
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
      /^Feishu did not answer POST \/im\/v1\/messages within 1 s; it may have gone through \(a message may have been sent\), so it was not sent again$/,
    );
    expect(fake.requested("POST", "/im/v1/messages")).toHaveLength(1);
    await expect(channel.call!("GET /im/v1/chats", {})).rejects.toThrow(/^Feishu did not answer GET \/im\/v1\/chats within 1 s$/);
  });

  it("says a message may have gone through when Feishu's answer stops halfway", async () => {
    const fake = await fakeFeishu();
    const { channel } = await connect({ fake, requestMs: 300 });
    fake.route("POST", "/im/v1/messages", () => new Stall('{"code":0,"data":{"message_id":"om_'));
    await expect(channel.send(`feishu:#${GROUP}`, "on it", "send-p")).rejects.toThrow(/did not answer POST \/im\/v1\/messages within 1 s; it may have gone through/);
    expect(fake.requested("POST", "/im/v1/messages")).toHaveLength(1);
  });

  it("does not say a message may have gone through when Feishu refused it, and time ran out while it waited to try again", async () => {
    const fake = await fakeFeishu();
    const { channel } = await connect({ fake, requestMs: 300 });
    fake.route("POST", "/im/v1/messages", () => new Reply(429, { code: 230020, msg: "send rate limit" }, { "x-ogw-ratelimit-reset": "5" }));
    await expect(channel.send(`feishu:#${GROUP}`, "on it", "send-r")).rejects.toThrow(/^Feishu did not answer POST \/im\/v1\/messages within 1 s$/);
  });

  it("says that a send surely did not go out when Feishu refused it or was not there, and not after a server error", async () => {
    const { fake, channel } = await connect();
    const failure = () => channel.send(`feishu:#${GROUP}`, "on it", "send-1").then(() => undefined, (error: unknown) => error);
    fake.route("POST", "/im/v1/messages", () => new Reply(400, { code: 230002, msg: "Bot is not in the chat" }));
    expect(await failure()).toBeInstanceOf(NotSent);
    fake.route("POST", "/im/v1/messages", () => new Reply(500, { code: 2200, msg: "Internal Error" }));
    expect(String(await failure())).toMatch(/Internal Error.*; it may have gone through/);
    await fake.close();
    await vi.waitFor(async () => expect(await failure()).toBeInstanceOf(NotSent));
  });

  it("gives a request that sends a file more time, by the file's size", async () => {
    const fake = await fakeFeishu();
    const { channel, dir } = await connect({ fake, requestMs: 300 });
    fake.route("POST", "/im/v1/files", async () => {
      await sleep(800);
      return { file_key: "file_big" };
    });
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

    expect((await channel.send(`feishu:#${GROUP}/om_g1`, "answer", "send-4")).message).toBe(reply.message);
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

    // Feishu gives back a card in a form that differs from the card JSON that was sent (https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content).
    const buttons = JSON.stringify({ schema: "2.0", header: { title: { tag: "plain_text", content: "Ship it?" } }, body: { elements: [{ tag: "button", text: { tag: "plain_text", content: "Yes" } }] } });
    fake.route("POST", "/im/v1/messages/(om_\\w+)/reply", (_request, match) =>
      apiMessage({ message_id: "om_reply1", chat_id: GROUP, msg_type: "interactive", root_id: match[1], parent_id: match[1], thread_id: "omt_1", body: { content: JSON.stringify({ title: "Ship it?", elements: [[{ tag: "img", image_key: "img_x" }, { tag: "text", text: " " }]] }) }, sender: { id: fake.appId, id_type: "app_id", sender_type: "app" }, create_time: String(TIME + 9), update_time: String(TIME + 9) }),
    );
    await channel.call(`POST /open-apis/im/v1/messages/${answer.data.message_id}/reply`, { msg_type: "interactive", content: buttons, reply_in_thread: true });
    await until(() => events.length === 3);
    const [reply] = await channel.translate(events[2]!.raw);
    expect(reply).toMatchObject({ kind: "message", fromMe: true, message: `feishu:#${GROUP}/om_reply1`, thread: `feishu:#${GROUP}/${answer.data.message_id}`, text: "**Ship it?**\n[button: Yes]" });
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

  it("does not blame the app's secret when Feishu is out of order, and says when the network went away during the start", async () => {
    const fake = await fakeFeishu();
    fake.route("POST", "/auth/v3/tenant_access_token/internal", () => new Reply(502, {}));
    await expect(connect({ fake })).rejects.toThrow(/^Feishu tenant_access_token: HTTP 502: Bad Gateway$/);

    const { fetch } = globalThis;
    const cut = new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
    vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => (String(url).endsWith("/bot/v3/info") ? Promise.reject(cut) : fetch(url, init)));
    cleanup.push(async () => void vi.restoreAllMocks());
    const error = await connect().catch((caught: unknown) => caught);
    expect(String(error)).toBe("Error: Feishu did not answer GET /bot/v3/info: Error: read ECONNRESET");
    expect(noAnswer(error)).toBe(true);
  });
});

describe("Feishu channel: backfill and state", () => {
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

  it("reads every page of each place from its start, oldest first, then its threads", async () => {
    const fake = await fakeFeishu();
    history(fake);
    fake.route("GET", "/im/v1/chats", () => ({ items: [{ chat_id: GROUP, name: "Lab" }, { chat_id: "oc_gone" }], has_more: false }));
    const { channel, sink, events } = await connect({ fake, places: [`feishu:#${GROUP}`] });
    const { missed, read, unread } = missedSince(TIME + 1000);
    await channel.backfill!(sink, missed);
    expect(events.map((event) => event.id)).toEqual(["message:om_h1", "message:om_h2", "message:om_h3", "message:om_t2", "message:om_t3"]);
    const requests = fake.requested("GET", "/im/v1/messages");
    expect(requests[0]!.query.get("start_time")).toBe(String(Math.floor((TIME + 1000) / 1000)));
    expect(requests[0]!.query.get("sort_type")).toBe("ByCreateTimeAsc");
    expect(requests[0]!.query.get("card_msg_content_type")).toBe("user_card_content");
    const threadRequest = requests.find((request) => request.query.get("container_id_type") === "thread")!;
    expect(threadRequest.query.get("sort_type")).toBe("ByCreateTimeDesc");
    expect(threadRequest.query.get("start_time")).toBeNull();
    expect(read).toEqual([`feishu:#${GROUP}`, "feishu:#oc_gone"]);
    expect(unread).toEqual({});
    const [threadReply] = await channel.translate(events[3]!.raw);
    expect(threadReply).toMatchObject({ kind: "message", thread: `feishu:#${GROUP}/om_h2`, text: "from history", person: { name: "Alice" } });
  });

  it("has not read a place when Feishu failed for it, for one of its threads, or for the rest of the list", async () => {
    const fake = await fakeFeishu();
    history(fake);
    fake.route("GET", "/im/v1/chats", (request) => (request.query.get("page_token") ? new Reply(500, { code: 1, msg: "system busy" }) : { items: [{ chat_id: GROUP }, { chat_id: "oc_busy" }], has_more: true, page_token: "2" }));
    fake.route("GET", "/im/v1/messages", (request) => {
      if (request.query.get("container_id_type") === "thread") return new Reply(500, { code: 1, msg: "thread busy" });
      if (request.query.get("container_id") === "oc_busy") return new Bytes(new TextEncoder().encode('{"code":0,"data":{"items":[{"mess'), "application/json");
      return { items: [apiMessage({ message_id: "om_r1", create_time: String(TIME + 1000), thread_id: "omt_r" })], has_more: false };
    });
    const { channel, sink, events } = await connect({ fake });
    const { missed, read, unread } = missedSince(TIME);
    await expect(channel.backfill!(sink, missed)).rejects.toThrow(/system busy/);
    expect(read).toEqual([]);
    expect(unread).toEqual({ [`feishu:#${GROUP}`]: expect.stringContaining("thread busy"), "feishu:#oc_busy": expect.stringContaining("not whole JSON") });
    expect(events.map((event) => event.id)).toEqual(["message:om_r1"]);
  });

  it("reads the threads the log knows in a place, at most 20, and none quiet for a week before the downtime", async () => {
    const fake = await fakeFeishu();
    history(fake);
    const threads = Array.from({ length: 25 }, (_, i) => `feishu:#${GROUP}/om_root${i}`);
    const logged = Object.fromEntries(threads.map((thread, i) => [thread, [{ message_id: `om_root${i}`, thread_id: i === 0 ? "omt_h" : `omt_${i}`, create_time: String(TIME - i * 1000) }]]));
    const { channel, sink } = await connect({ fake, threads: { [`feishu:#${GROUP}`]: threads }, logged });
    await channel.backfill!(sink, missedSince(TIME + 10_000).missed);
    const listed = fake.requested("GET", "/im/v1/messages").filter((request) => request.query.get("container_id_type") === "thread").map((request) => request.query.get("container_id"));
    expect(new Set(listed).size).toBe(20);
    expect(listed).toContain("omt_h");
    expect(listed).not.toContain("omt_24");

    const quiet = Object.fromEntries(threads.map((thread, i) => [thread, [{ message_id: `om_root${i}`, thread_id: `omt_q${i}`, create_time: String(i < 3 ? TIME : TIME - 8 * 24 * 60 * 60_000) }]]));
    const again = await connect({ fake, threads: { [`feishu:#${GROUP}`]: threads }, logged: quiet });
    const before = fake.requested("GET", "/im/v1/messages").length;
    await again.channel.backfill!(again.sink, missedSince(TIME + 10_000).missed);
    const read = fake.requested("GET", "/im/v1/messages").slice(before).filter((request) => request.query.get("container_id_type") === "thread").map((request) => request.query.get("container_id"));
    expect(new Set(read)).toEqual(new Set(["omt_q0", "omt_q1", "omt_q2"]));
  });

  it("reads none of the threads of a group that was quiet for a week before the loss, also when its newest message is older", async () => {
    const fake = await fakeFeishu();
    history(fake);
    const threads = Array.from({ length: 25 }, (_, i) => `feishu:#${GROUP}/om_root${i}`);
    const logged = Object.fromEntries(threads.map((thread, i) => [thread, [{ message_id: `om_root${i}`, thread_id: `omt_${i}`, create_time: String(TIME - i * 1000) }]]));
    const { channel, sink } = await connect({ fake, threads: { [`feishu:#${GROUP}`]: threads }, logged });
    const lostAt = TIME + 8 * 24 * 60 * 60_000;
    await channel.backfill!(sink, missedSince(undefined, { [`feishu:#${GROUP}`]: TIME + 10_000 }, undefined, lostAt).missed);
    expect(fake.requested("GET", "/im/v1/messages").map((request) => request.query.get("container_id_type"))).toEqual(["chat"]);
  });

  it("stops at once on a quota error", async () => {
    const fake = await fakeFeishu();
    fake.route("GET", "/im/v1/chats", () => ({ items: [{ chat_id: GROUP }, { chat_id: "oc_two" }], has_more: false }));
    fake.route("GET", "/im/v1/messages", () => new Reply(429, { code: 99991403, msg: "monthly limit" }));
    const { channel, sink } = await connect({ fake });
    await expect(channel.backfill!(sink, missedSince(TIME).missed)).rejects.toThrow(/monthly OpenAPI calls are used up/);
    expect(fake.requested("GET", "/im/v1/messages")).toHaveLength(1);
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
    mkdirSync(join(dir, "channels"), { recursive: true });
    writeFileSync(join(dir, "channels", "feishu.json"), JSON.stringify({ chats: { oc_left: { kind: "group" }, [DM]: { kind: "p2p" } } }));
    const { channel, sink, events } = await connect({ fake, dir, places: [`feishu:#${GROUP}`, "feishu:#oc_left", `feishu:#${DM}`] });
    await channel.backfill!(sink, missedSince(TIME).missed);
    expect(events.map((event) => event.id)).toEqual(["message:om_r1", "edit:om_e1:" + String(TIME + 4000), "message:om_r2", "recalled:om_d1"]);
    const [edit] = await channel.translate(events[1]!.raw);
    expect(edit).toMatchObject({ kind: "edit", at: TIME + 4000, message: `feishu:#${GROUP}/om_e1`, text: "fixed" });
    const [recall] = await channel.translate(events[3]!.raw);
    expect(recall).toMatchObject({ kind: "delete", message: `feishu:#${GROUP}/om_d1` });
    const listed = fake.requested("GET", "/im/v1/messages").map((request) => request.query.get("container_id"));
    expect(listed).not.toContain("oc_left");
    expect(listed).toContain(DM);
  });

  it("reads a DM first found while the backfill runs", async () => {
    const fake = await fakeFeishu();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    fake.route("GET", "/im/v1/chats", async () => {
      await held;
      return { items: [], has_more: false };
    });
    fake.route("GET", "/im/v1/messages", () => ({ items: [], has_more: false }));
    const { channel, sink, push } = await connect({ fake });
    const { missed, read } = missedSince(TIME);
    const backfill = channel.backfill!(sink, missed);
    await until(() => fake.requested("GET", "/im/v1/chats").length === 1);
    await push([received({ message_id: "om_dm", chat_id: DM, chat_type: "p2p" })]);
    release();
    await backfill;
    expect(read).toEqual([`feishu:#${DM}`]);
  });

  it("writes nothing once it stopped, so a channel started in its place keeps its state", async () => {
    const { channel, stop, dir } = await connect();
    await stop();
    const file = join(dir, "channels", "feishu.json");
    writeFileSync(file, JSON.stringify({ people: { [BOB]: { name: "Bob" } } }));
    const kept = readFileSync(file, "utf8");
    await channel.translate({ source: "event", event: received({ message_id: "om_after", mentions: [{ key: "@_user_1", id: { open_id: BOB }, name: "Bobby" }] }) });
    await sleep(1300);
    expect(readFileSync(file, "utf8")).toBe(kept);
  });

  it.each([
    ["0.9.11", { recovering: { [GROUP]: TIME } }, {}],
    ["0.9.12", { recovering: { [GROUP]: TIME }, fallback: TIME - 1000, ended: [DM] }, { since: TIME - 1000 }],
  ])("gives the starts that a home from %s kept, once, and keeps what it learned", async (_, state, since) => {
    const dir = mkdtempSync(join(tmpdir(), "pots-feishu-"));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "channels", "feishu.json");
    mkdirSync(join(dir, "channels"));
    writeFileSync(file, JSON.stringify({ people: { [BOB]: { name: "Bob" } }, ...state }));
    const channel = createChannel({ id: "feishu", type: "feishu", secrets: join(dir, "feishu.env") }, { botDir: dir, botName: "Pots", log: () => {} });
    const saved = channel.savedStarts!()!;
    expect(saved).toMatchObject({ starts: { [`feishu:#${GROUP}`]: TIME }, ...since });
    saved.forget();
    expect(channel.savedStarts!()).toBeUndefined();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ people: { [BOB]: { name: "Bob" } } });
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
    expect(fake.requests.slice(before).map((request) => request.path)).toEqual(["/auth/v3/tenant_access_token/internal", "/bot/v3/info", "/callback/ws/endpoint"]);
  });
});

describe("Feishu channel: a lost long connection", () => {
  function fakeClock(): void {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    cleanup.push(async () => void vi.useRealTimers());
  }

  const DROPPED: ConnectionChange = { state: "dropped", reason: "the connection closed" };
  const BACK: ConnectionChange = { state: "back", replayed: false };

  it("says that it lost the connection and is back when the path dies without a close", async () => {
    fakeClock();
    const { fake, changes } = await connect();
    fake.goSilent();
    await vi.advanceTimersByTimeAsync(150_000);
    await until(() => changes.length === 2);
    expect(changes).toEqual([DROPPED, BACK]);
  });

  it("tries again when the handshake at the start is never answered", async () => {
    fakeClock();
    const fake = await fakeFeishu();
    fake.holdHandshakes = true;
    const connecting = connect({ fake });
    await until(() => fake.heldHandshakes.length === 1);
    fake.holdHandshakes = false;
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await connecting).changes).toEqual([]);
    expect(fake.connected).toBe(true);
  });

  it("tries again when the handshake of a reconnect is never answered", async () => {
    fakeClock();
    const { fake, changes } = await connect();
    fake.holdHandshakes = true;
    fake.drop();
    await until(() => fake.heldHandshakes.length === 1);
    expect(changes).toEqual([DROPPED]);
    fake.holdHandshakes = false;
    await vi.advanceTimersByTimeAsync(15_000);
    await until(() => changes.length === 2);
    expect(changes).toEqual([DROPPED, BACK]);
  });

  it("says that it gave up when Feishu refuses the reconnect", async () => {
    const { fake, changes } = await connect();
    fake.route("POST", "/callback/ws/endpoint", () => new Reply(200, { code: 1, msg: "busy", data: {} }));
    fake.drop();
    await until(() => changes.length === 2);
    expect(changes).toEqual([DROPPED, { state: "gave up", reason: expect.stringContaining("system busy") }]);
  });
});

describe("Feishu channel: addresses", () => {
  it("owns its addresses and finds their place", async () => {
    const channel: ChannelAdapter = await createChannel({ id: "feishu", type: "feishu", secrets: "/x.env", domain: "lark" }, { botDir: "/tmp", botName: "Pots", log: () => {} });
    expect(channel.owns(`feishu:#${GROUP}`)).toBe(true);
    expect(channel.placeOf(`feishu:#${GROUP}/om_1`)).toBe(`feishu:#${GROUP}`);
    expect(channel.placeOf(`feishu:@${ALICE}`)).toBeUndefined();
    expect(() => channel.placeOf("feishu:#123")).toThrow(/bad feishu address/);
  });

  it("owns a document's comments and finds the document as their place", async () => {
    const channel: ChannelAdapter = await createChannel({ id: "feishu", type: "feishu", secrets: "/x.env", domain: "lark" }, { botDir: "/tmp", botName: "Pots", log: () => {} });
    expect(channel.owns(`${DOC_PLACE}/7600000000000000001/7600000000000000002`)).toBe(true);
    expect(channel.placeOf(`${DOC_PLACE}/7600000000000000001/7600000000000000002`)).toBe(DOC_PLACE);
    expect(channel.placeOf(DOC_PLACE)).toBe(DOC_PLACE);
    expect(channel.placeOf("feishu:doc/sheet/shtcnSheet00000000000000001")).toBe("feishu:doc/sheet/shtcnSheet00000000000000001");
    expect(() => channel.placeOf("feishu:doc/docx")).toThrow(/bad feishu address/);
  });
});
