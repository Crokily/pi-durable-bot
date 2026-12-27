import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import { createChannel, validateChannel } from "../src/channels/imessage/index.ts";
import { type ChannelAdapter, type ChannelSink, type ConnectionChange, NotSent, Unclear } from "../src/core/channel.ts";
import type { PlaceWake } from "../src/core/wake.ts";
import { Gateway } from "../src/gateway/gateway.ts";
import { FILES_DIR, SETTINGS } from "./support/core.ts";
import { WAIT_MS } from "./support/limits.ts";
import { ALICE, BROKEN, event, fakePhoton, KEY, LINE, ours, PERSON, PROJECT, received, REFUSED, said, SAID_AT, SPACE } from "./support/photon.ts";

let dir: string;
let photon: Awaited<ReturnType<typeof fakePhoton>>;
let channel: ChannelAdapter;

const place = `imessage:#${SPACE}`;
const message = (id: string) => `${place}/${id}`;
const alice = { address: `imessage:@${ALICE}`, name: ALICE, bot: false };
const me = { address: "imessage:@me", name: "Pots", bot: true };
const dm = { address: place, kind: "dm", name: ALICE };

const config = (more: Record<string, unknown> = {}) => ({ id: "imessage", type: "imessage", photon: { project: PROJECT }, secrets: join(dir, "photon.env"), ...more });
const make = () => createChannel(config(), { botDir: dir, botName: "Pots", log: () => {} }, photon.url);
const writeKey = (key: string) => writeFileSync(join(dir, "photon.env"), `PHOTON_API_KEY=${key}\n`);
const state = () => JSON.parse(readFileSync(join(dir, "channels", "imessage.json"), "utf8"));

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "pots-imessage-"));
  photon = await fakePhoton();
  writeKey(KEY);
  channel = make();
});

afterEach(async () => {
  await channel.stop();
  await photon.close();
  rmSync(dir, { recursive: true, force: true });
});

function sink(more: Partial<ChannelSink> = {}) {
  const stored: { id: string; raw: unknown }[] = [];
  const changes: ConnectionChange[] = [];
  const sending: string[] = [];
  const logs: string[] = [];
  const store = async (id: string, raw: unknown) => {
    if (!stored.some((each) => each.id === id)) stored.push({ id, raw });
  };
  return {
    stored,
    changes,
    sent: sending,
    logs,
    receive: store,
    store,
    connection: (change: ConnectionChange) => void changes.push(change),
    firstStart: true,
    logged: async () => [],
    threads: async () => [],
    places: async () => [],
    form: async () => undefined,
    formOpened: async () => {},
    formOpening: async () => undefined,
    sending: async (to: string) => void sending.push(to),
    log: (line: string) => void logs.push(line),
    ...more,
  };
}

async function started(...events: Record<string, unknown>[]) {
  const store = sink();
  await channel.start(store);
  photon.push(...events);
  await vi.waitFor(() => expect(store.stored).toHaveLength(events.length));
  return store;
}

const says = async (raw: unknown) => {
  const [happening, ...more] = await channel.translate(JSON.parse(JSON.stringify(raw)));
  expect(more).toEqual([]);
  const { raw: kept, ...rest } = happening!;
  expect(kept).toBeDefined();
  return rest;
};

describe("iMessage channel: config", () => {
  it("takes a project of Photon's and an env file with its key", () => {
    validateChannel(config());
    expect(() => validateChannel(config({ photon: undefined }))).toThrow('channel imessage: "photon" must give the project at Photon, such as { "project": "pho_prj_…" }');
    expect(() => validateChannel(config({ secrets: undefined }))).toThrow('channel imessage: "secrets" must name the env file with PHOTON_API_KEY');
    writeFileSync(join(dir, "photon.env"), "OTHER=1\n");
    expect(() => validateChannel(config())).toThrow("missing PHOTON_API_KEY");
  });
});

describe("iMessage channel: receiving", () => {
  it("stores each event before it keeps its cursor, tries again one that was not stored, and goes on from there after a restart", async () => {
    let failed = false;
    const order: string[] = [];
    const store = sink({
      receive: async (id) => {
        if (id === "message:pho_msg_in2" && !failed) {
          failed = true;
          throw new Error("disk full");
        }
        order.push(id);
      },
    });
    await channel.start(store);
    expect(photon.subscribed).toEqual([{ startSeq: 0, apiVersion: "2026-07-01" }]);
    expect(state()).toMatchObject({ project: PROJECT, cursor: 100 });
    const last = photon.push(received("one"), received("two", { id: "pho_msg_in2" }), received("three", { id: "pho_msg_in3" }));
    await vi.waitFor(() => expect(state().cursor).toBe(last));
    expect(order).toEqual(["message:pho_msg_in1", "message:pho_msg_in2", "message:pho_msg_in3"]);
    expect(store.logs).toEqual(["iMessage event not stored; trying again"]);
    await channel.stop();

    photon.push(received("while it was away", { id: "pho_msg_in4" }));
    channel = make();
    const again = sink();
    await channel.start(again);
    await vi.waitFor(() => expect(again.stored.map(({ id }) => id)).toEqual(["message:pho_msg_in4"]));
    expect(photon.subscribed.at(-1)).toEqual({ startSeq: last, apiVersion: "2026-07-01" });
  });

  it("comes back by itself after a cut, with what came meanwhile, once", async () => {
    const store = await started(received("before"));
    photon.cut();
    await vi.waitFor(() => expect(store.changes).toEqual([{ state: "dropped", reason: "Photon's event stream: transport close" }]));
    photon.push(received("meanwhile", { id: "pho_msg_in2" }));
    await vi.waitFor(() => expect(store.changes.at(-1)).toEqual({ state: "back", replayed: false }));
    await vi.waitFor(() => expect(store.stored.map(({ id }) => id)).toEqual(["message:pho_msg_in1", "message:pho_msg_in2"]));
  });

  it("gives up with Photon's reason when Photon ends the session, and does not start with it", async () => {
    const store = await started();
    const retired = { code: "protocol_violation", message: "apiVersion is retired", fatal: true };
    photon.refuse(retired);
    photon.end(retired);
    const reason = "Photon's event stream: apiVersion is retired (protocol_violation)";
    await vi.waitFor(() => expect(store.changes).toEqual([{ state: "gave up", reason }]));
    await channel.stop();
    await expect(channel.start(sink())).rejects.toThrow(reason);
  });

  it("says when Photon does not accept the key, and reads a new one when it starts again", async () => {
    photon.acceptKey("pho_sk_new");
    await expect(channel.start(sink())).rejects.toThrow("Photon answered 401: The key is not valid. (NOT_AUTHENTICATED)");
    writeKey("pho_sk_new");
    await started(received("hi"));
  });

  it("starts from now when the bot moves to another project, and leaves alone a typing sign and events of the project's other platforms", async () => {
    await started(received("hi"));
    await channel.stop();
    writeFileSync(join(dir, "channels", "imessage.json"), JSON.stringify({ ...state(), project: "pho_prj_other" }));
    channel = make();
    const store = sink();
    await channel.start(store);
    expect(photon.subscribed.at(-1)!.startSeq).toBe(0);
    const last = photon.push(event("message.received", said("an SMS"), {}, "sms.photon"), received({ type: "typing", active: true }));
    await vi.waitFor(() => expect(state().cursor).toBe(last));
    expect(store.stored).toEqual([]);
  });

  it("reads what people wrote since the loss from the list of messages, under the IDs that the stream gives", async () => {
    const store = await started(received("both ways"));
    photon.messages.push(said("both ways"), said("only in the list", { id: "pho_msg_in2" }));
    await channel.backfill!(store, { since: Date.parse("2026-12-26T10:00:00Z"), read: async () => {}, signal: AbortSignal.timeout(WAIT_MS) });
    expect(photon.calls.at(-1)!.query).toEqual({ createdSince: "2026-12-26T10:00:00.000Z", direction: "received", platform: "imessage", includeDeleted: "false", order: "asc", pageSize: "200" });
    expect(store.stored.map(({ id }) => id)).toEqual(["message:pho_msg_in1", "message:pho_msg_in2"]);
    const [streamed, listed] = store.stored.map(({ raw }) => raw);
    expect(await says(listed)).toEqual({ ...(await says(streamed)), message: message("pho_msg_in2"), text: "only in the list" });
  });
});

describe("iMessage channel: translate", () => {
  const at = Date.parse(SAID_AT);

  it("gives a text in the chat with the person who wrote it, known by the number or email they write from", async () => {
    const store = await started(received("hi", { sentBy: { ...PERSON, handle: "Alice@Example.com" } }));
    expect(await says(store.stored[0]!.raw)).toEqual({ kind: "message", at, place: dm, message: message("pho_msg_in1"), person: alice, fromMe: false, text: "hi" });
    expect(channel.me).toEqual(me);
  });

  it("gives a text that came as SMS, whose number can be forged, to an unverified sender", async () => {
    const forged = { address: "imessage:unverified:+61491570006", name: "+61491570006", bot: false };
    for (const metadata of [{ transport: "sms" }, { transport: "relay_unknown" }, {}]) {
      expect(await says(received("hi", { sentBy: { ...PERSON, handle: "+61491570006" }, metadata }))).toMatchObject({ kind: "message", person: forged });
    }
  });

  it("gives a quote, a text with effects as its words, and a mention of the bot", async () => {
    const xml = `<mention handle="${LINE.handle}" user="${LINE.id}">@Pots</mention> is <effect name="big"><b>3 &lt; 4</b></effect> &amp;c?`;
    expect(await says(received({ type: "text", format: "xml", text: xml }, { parentMessageId: "pho_msg_out1" }))).toMatchObject({
      replyTo: message("pho_msg_out1"),
      text: "@Pots is 3 < 4 &c?",
      mentions: [`imessage:@${LINE.handle}`],
      mentionsMe: true,
    });
  });

  it("gives photos with a text as one message, with each file's name, type and size, and downloads them with the key", async () => {
    photon.files.set("pho_att_1", { filename: "IMG_1.HEIC", contentType: "image/heic", bytes: Buffer.from("a photo") });
    const parts = [{ type: "text", format: "plain", text: "look" }, { type: "attachment", attachmentId: "pho_att_1" }, { type: "attachment", attachmentId: "pho_att_gone" }];
    const store = await started(received({ type: "group", parts }));
    const url = (id: string) => `${photon.url}/v1/projects/${PROJECT}/attachments/${id}/content`;
    const happening = await says(store.stored[0]!.raw);
    expect(happening).toMatchObject({ kind: "message", text: "look", files: [{ name: "IMG_1.HEIC", type: "image/heic", size: 7, url: url("pho_att_1") }, { url: url("pho_att_gone") }] });
    const read = async (from: string) => Buffer.concat(await ((await channel.fetchFile!({ url: from }, AbortSignal.timeout(WAIT_MS))) as Readable).toArray()).toString();
    expect(await read(url("pho_att_1"))).toBe("a photo");
    await expect(read(url("pho_att_gone"))).rejects.toThrow("Photon answered 404");
    await expect(read("https://example.org/x")).rejects.toThrow("not a file of this Photon project: https://example.org/x");
    expect(await says(received({ type: "voice", attachmentId: "pho_att_1" }))).toMatchObject({ kind: "message", text: "", files: [{ url: url("pho_att_1") }] });
  });

  it("gives a Tapback on the message it is on, added and taken back", async () => {
    const like = { type: "reaction", kind: "native", reaction: "emphasize" };
    const on = { parentMessageId: "pho_msg_out1" };
    expect(await says(received(like, on))).toEqual({ kind: "reaction_added", at, place: expect.anything(), message: message("pho_msg_out1"), person: alice, fromMe: false, text: "‼️" });
    expect(await says(received({ type: "reaction", kind: "emoji", reaction: "☕" }, on))).toMatchObject({ kind: "reaction_added", text: "☕" });
    expect(await says(event("message.deleted", said(like, on), { actorId: PERSON.id }))).toMatchObject({ kind: "reaction_removed", message: message("pho_msg_out1"), person: alice, text: "‼️" });
  });

  it("gives an edit, an unsend, and a vote in the bot's poll by the person who made it", async () => {
    expect(await says(event("message.updated", said("fixed"), { actorId: PERSON.id }))).toMatchObject({ kind: "edit", message: message("pho_msg_in1"), person: alice, fromMe: false, text: "fixed" });
    expect(await says(event("message.deleted", said("oops")))).toMatchObject({ kind: "delete", message: message("pho_msg_in1"), person: alice, fromMe: false });
    expect(await says(event("message.updated", ours("fixed"), { actorId: LINE.id }))).toMatchObject({ kind: "edit", person: me, fromMe: true });
    const poll = { type: "poll", options: [{ id: "a", text: "Saturday" }, { id: "b", text: "Sunday" }], votes: [{ userId: PERSON.id, optionIds: ["b"] }] };
    expect(await says(event("message.updated", ours(poll, { metadata: { transport: "imessage" } }), { actorId: PERSON.id }))).toMatchObject({ kind: "edit", message: message("pho_msg_out1"), person: alice, fromMe: false, text: "[poll]\n- Saturday (0 voted)\n- Sunday (1 voted)" });
  });

  it("gives what became of the bot's message, and what Photon could not do as a system event of the chat, with the person, so that a wakeFrom list lets it through", async () => {
    await started(received("hi"));
    expect(await says(event("message.delivered", ours("done")))).toMatchObject({ kind: "receipt", message: message("pho_msg_out1"), person: alice, text: "delivered" });
    for (const content of [{ type: "reaction", kind: "native", reaction: "like" }, { type: "poll.vote" }]) {
      expect(await channel.translate(event("message.accepted", ours(content, { parentMessageId: "pho_msg_in1" })))).toEqual([]);
    }
    const read = { spaceId: SPACE, read: { userId: PERSON.id, lastReadMessageId: "pho_msg_out1" } };
    expect(await says(event("space.reads.updated", undefined, read))).toMatchObject({ kind: "receipt", place: dm, message: message("pho_msg_out1"), person: alice, text: "read" });
    const failed = ours("done", { status: "failed", failure: { code: "recipient_unreachable", message: "The recipient can't be reached." } });
    expect(await says(event("message.failed", failed))).toMatchObject({ kind: "system", place: dm, message: message("pho_msg_out1"), person: alice, fromMe: false, text: "iMessage did not deliver this message: The recipient can't be reached. (recipient_unreachable)" });
    await channel.stop();
    await channel.start(sink({ logged: async (address) => (address === message("pho_msg_out1") ? [{}] : []) }));
    const late = { actorId: LINE.id, target: { messageId: "pho_msg_out1" }, error: { code: "MESSAGE_NOT_EDITABLE", title: "Message Not Editable" } };
    expect(await says(event("message.update.failed", undefined, late))).toMatchObject({ kind: "system", place: dm, message: message("pho_msg_out1"), person: alice, text: "message.update.failed: Message Not Editable (MESSAGE_NOT_EDITABLE)" });
  });

  it("keeps in the log only what no one said, and gives what it has no word for with its data", async () => {
    expect(await says(event("space.created", { id: SPACE, kind: "direct", name: null }))).toMatchObject({ kind: "state", place: { address: place, kind: "dm" }, text: "space.created" });
    expect(await says(received({ type: "space.profile.share" }))).toMatchObject({ kind: "state", person: alice, text: "space.profile.share" });
    expect(await says(received({ type: "hologram" }))).toMatchObject({ kind: "message", text: "[hologram]" });
    expect(await says(event("platform.connection.status.changed", { platform: "imessage", status: "disconnected" }))).toMatchObject({ kind: "other", text: "platform.connection.status.changed" });
  });
});

describe("iMessage channel: sending", () => {
  it("sends to the chat, to a message as a quote, and to a person who wrote before, from the number they wrote to", async () => {
    const store = await started(received("hi"));
    const sent = await channel.send(place, "**Done**", "s-1");
    expect(sent).toMatchObject({ message: message("pho_msg_sent1"), place });
    expect(await says(sent.raw)).toMatchObject({ kind: "message", place: dm, message: message("pho_msg_sent1"), person: me, fromMe: true, sendId: "s-1", text: "**Done**" });
    await channel.send(message("pho_msg_in1"), "Yes", "s-2");
    await channel.send(`imessage:@${ALICE}`, "By the way", "s-3");
    const text = (words: string) => ({ spaceId: SPACE, senderId: LINE.id, content: { type: "text", format: "markdown", text: words } });
    expect(photon.posted()).toEqual([text("**Done**"), { ...text("Yes"), parentMessageId: "pho_msg_in1" }, text("By the way")]);
    expect(store.sent).toEqual([place, place, place]);
  });

  it("keeps < as a person wrote it, where Photon would refuse it as HTML", async () => {
    await started(received("hi"));
    const markdown = "Send <name> the `<b>` tag\n\n<div>\n**a** < b\n</div>";
    const { raw } = await channel.send(place, markdown, "s-1");
    expect(photon.posted()[0].content.text).toBe("Send \\<name> the `<b>` tag\n\n\\<div>\n**a** \\< b\n\\</div>");
    expect((await says(raw)).text).toBe(markdown);
  });

  it("writes a link as its words and its address, as Messages has no words with a link behind them", async () => {
    await started(received("hi"));
    await channel.send(place, "See [the **docs**, <b>](https://a.example/x_y_z), [https://b.example](https://b.example) and https://c.example.", "s-1");
    expect(photon.posted()[0].content.text).toBe("See the **docs**, \\<b> (https://a.example/x_y_z), https://b.example and https://c.example.");
  });

  it("says why a message did not go out, and when it may have", async () => {
    await expect(channel.send(place, "hi", "s-0")).rejects.toThrow(NotSent);
    await started(received("hi"));
    await expect(channel.send("imessage:@+61491570006", "hi", "s-1")).rejects.toThrow("no iMessage of imessage:@+61491570006 has come to this bot yet, and on a shared number of Photon's the person writes first");
    photon.script(REFUSED, BROKEN);
    await expect(channel.send(place, "hi", "s-2")).rejects.toThrow(new NotSent("Photon answered 403: The person must message this line first. (SHARED_LINE_INBOUND_REQUIRED)"));
    await expect(channel.send(place, "hi", "s-3")).rejects.toBeInstanceOf(Unclear);
    photon.script("never answer");
    const cutOff = channel.send(place, "hi", "s-3b");
    await vi.waitFor(() => expect(photon.posted()).toHaveLength(3));
    await Promise.all([expect(cutOff).rejects.toThrow(new Unclear("channel imessage stopped")), channel.stop()]);
    await expect(channel.send(place, "hi", "s-4")).rejects.toThrow(new NotSent("channel imessage stopped"));
  });

  it("adds a Tapback, native where iMessage has one, and takes back the one it finds among its messages", async () => {
    const store = await started(received("hi"));
    await channel.react(message("pho_msg_in1"), "❤", false);
    await channel.react(message("pho_msg_in1"), "🎉", false);
    expect(photon.posted().map(({ content }) => content)).toEqual([{ type: "reaction", kind: "native", reaction: "love" }, { type: "reaction", kind: "emoji", reaction: "🎉" }]);
    expect(await says(store.stored.at(-1)!.raw)).toMatchObject({ kind: "reaction_added", message: message("pho_msg_in1"), person: me, fromMe: true, text: "🎉" });
    await channel.react(message("pho_msg_in1"), "❤️", true);
    expect(photon.calls.at(-1)).toMatchObject({ method: "DELETE", path: "messages/pho_msg_sent1", body: undefined });
    await expect(channel.react(message("pho_msg_in1"), "👍", true)).rejects.toThrow("no 👍 of yours on this message");
  });

  it("shows that it types, and stops", async () => {
    await started(received("hi"));
    await channel.working!.show(message("pho_msg_in1"));
    await channel.working!.stop!(place);
    expect(photon.posted().map(({ content }) => content)).toEqual([{ type: "typing", active: true }, { type: "typing", active: false }]);
  });

  it("passes a call on to Photon's API, uploads a file, and logs what the bot sent that way", async () => {
    const store = await started(received("hi"));
    writeFileSync(join(dir, "report.pdf"), "%PDF");
    const { id } = (await channel.call("POST attachments", { path: join(dir, "report.pdf"), contentType: "application/pdf" })) as { id: string };
    expect(photon.files.get(id)).toEqual({ filename: "report.pdf", contentType: "application/pdf", bytes: Buffer.from("%PDF") });
    await channel.call("POST messages", { spaceId: SPACE, content: { type: "attachment", attachmentId: id } });
    expect(photon.posted()).toEqual([{ spaceId: SPACE, senderId: LINE.id, content: { type: "attachment", attachmentId: id } }]);
    expect(await says(store.stored.at(-1)!.raw)).toMatchObject({ kind: "message", place: dm, fromMe: true, files: [{ url: expect.stringContaining(id) }] });
    await channel.call("PATCH messages/pho_msg_sent1", { content: { type: "text", format: "plain", text: "fixed" } });
    expect(photon.calls.at(-1)).toMatchObject({ method: "PATCH", path: "messages/pho_msg_sent1", body: { content: { text: "fixed" } } });
    await channel.call("GET messages", { pageSize: 5 });
    expect(photon.calls.at(-1)!.query).toEqual({ pageSize: "5" });
    await expect(channel.call("POST attachments", { path: "report.pdf" })).rejects.toThrow('"POST attachments" takes');
  });
});

describe("iMessage channel in the gateway", () => {
  async function gateway(wakeFrom?: string[]) {
    const sql = await openDatabase(join(dir, "bot.sqlite"));
    const wakes: PlaceWake[] = [];
    const opened = await Gateway.open(sql, {
      bot: "coworker",
      judge: () => undefined,
      settings: () => SETTINGS,
      ...(wakeFrom ? { wakeFrom: () => new Set(wakeFrom) } : {}),
      fireTimer: async () => ({ submission: "timer" }),
      filesDir: FILES_DIR,
      print: () => {},
    });
    const deliver = async (wake: PlaceWake) => {
      wakes.push(wake);
      return { submission: "s" };
    };
    await opened.start({ name: "Coworker", isWorkingOn: () => false, deliver, responsibilities: async () => "" }, [channel]);
    return { gateway: opened, wakes, close: async () => (await opened.stop(), await sql.close()) };
  }

  it("posts once when the answer to a send was lost and the bot sends it again", async () => {
    const { gateway: running, wakes, close } = await gateway();
    photon.push(received("hi"));
    await vi.waitFor(() => expect(wakes).toHaveLength(1));
    photon.script("lose the answer");
    await expect(running.send("s1", place, "Dinner at 7")).rejects.toThrow("it may have gone through");
    expect(await running.send("s1", place, "Dinner at 7")).toMatchObject({ message: message("pho_msg_sent1") });
    expect(photon.messages.map(({ content }) => content.text)).toEqual(["Dinner at 7"]);
    await close();
  });

  it("wakes the bot for a message that was not delivered, also when wakeFrom lists only people", async () => {
    const { wakes, close } = await gateway([`imessage:@${ALICE}`]);
    photon.push(received("hi"), received("a forged one", { id: "pho_msg_in2", metadata: { transport: "sms" } }));
    await vi.waitFor(() => expect(wakes).toHaveLength(1));
    photon.push(event("message.failed", ours("done", { failure: { code: "message_expired", message: "It was not delivered in time." } })));
    await vi.waitFor(() => expect(wakes).toHaveLength(2));
    expect(wakes.flatMap(({ events }) => events.map(({ kind, text }) => [kind, text]))).toEqual([["message", "hi"], ["system", "iMessage did not deliver this message: It was not delivered in time. (message_expired)"]]);
    await close();
  });
});
