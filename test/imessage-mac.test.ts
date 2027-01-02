import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createChannel, validateChannel } from "../src/channels/imessage/index.ts";
import { plainText } from "../src/channels/imessage/text.ts";
import { type ChannelAdapter, type ChannelSink, type ConnectionChange, NotSent, Unclear } from "../src/core/channel.ts";
import { ALICE, DM, fakeImsg, GROUP } from "./support/imsg.ts";
import { WAIT_MS } from "./support/limits.ts";
import { fakePhoton, KEY, PROJECT, received } from "./support/photon.ts";
import { runGateway } from "./support/running.ts";

let dir: string;
let imsg: Awaited<ReturnType<typeof fakeImsg>>;
let channel: ChannelAdapter;

const place = `imessage:#${DM}`;
const alice = { address: `imessage:@${ALICE}`, name: ALICE, bot: false };
const me = { address: "imessage:@me", name: "Pots", bot: true };
const dm = { address: place, kind: "dm", name: ALICE };
const config = (more: Record<string, unknown> = {}) => ({ id: "imessage", type: "imessage", mac: { imsg: imsg.command }, ...more });
const make = () => createChannel(config(), { botDir: dir, botName: "Pots", log: () => {} });
const state = () => JSON.parse(readFileSync(join(dir, "channels", "imessage.json"), "utf8"));

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "pots-imessage-mac-"));
  imsg = await fakeImsg(dir);
  channel = make();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await channel.stop();
  await imsg.close();
  rmSync(dir, { recursive: true, force: true });
});

function sink(more: Partial<ChannelSink> = {}) {
  const stored: { id: string; raw: unknown }[] = [];
  const changes: ConnectionChange[] = [];
  const logs: string[] = [];
  const store = async (id: string, raw: unknown) => {
    if (!stored.some((each) => each.id === id)) stored.push({ id, raw });
  };
  return {
    stored, changes, logs, receive: store, store,
    connection: (change: ConnectionChange) => void changes.push(change),
    firstStart: true,
    logged: async () => [], threads: async () => [], places: async () => [],
    form: async () => undefined, formOpened: async () => {}, formOpening: async () => undefined,
    sending: async () => {},
    log: (line: string) => void logs.push(line),
    ...more,
  };
}

const all = async (raw: unknown) => (await channel.translate(JSON.parse(JSON.stringify(raw)))).map(({ raw: _raw, ...rest }) => rest);

async function heard(store: ReturnType<typeof sink>, count: number) {
  await vi.waitFor(() => expect(store.stored).toHaveLength(count));
  return all(store.stored.at(-1)!.raw);
}

describe.skipIf(process.platform === "win32")("iMessage channel on the person's own Mac", () => {
  it("takes either Photon or the full path of imsg", () => {
    validateChannel(config());
    expect(() => validateChannel(config({ mac: undefined }))).toThrow('channel imessage: iMessage needs either "photon" or "mac"');
    expect(() => validateChannel(config({ photon: {} }))).toThrow('iMessage needs either "photon" or "mac"');
    expect(() => validateChannel(config({ mac: { imsg: "imsg" } }))).toThrow('"mac" must give the full path of imsg');
  });

  it("begins with what comes after its first start, and goes on after a restart with what came meanwhile", async () => {
    imsg.add("from before the bot was there");
    const store = sink();
    await channel.start(store);
    imsg.add("hi");
    expect(await heard(store, 1)).toEqual([{ kind: "message", at: expect.any(Number), place: dm, message: `${place}/GUID-102`, person: alice, fromMe: false, text: "hi" }]);
    await vi.waitFor(() => expect(state().row).toBe(102));
    await channel.stop();

    imsg.add("while it was away");
    channel = make();
    const again = sink();
    await channel.start(again);
    expect(imsg.of("watch.subscribe")).toEqual([101, 102].map((since_rowid) => ({ since_rowid, include_reactions: true, attachments: true })));
    expect(await heard(again, 1)).toMatchObject([{ text: "while it was away" }]);
  });

  it("begins at the first row when Messages has no message yet", async () => {
    await channel.start(sink());
    await channel.stop();
    imsg.add("the first one ever");
    channel = make();
    const store = sink();
    await channel.start(store);
    expect(await heard(store, 1)).toMatchObject([{ text: "the first one ever" }]);
  });

  it("takes a message that was on its way at the first start, but leaves out old ones that Messages writes as new rows, and starts again from the newest row when the database was replaced", async () => {
    const store = sink();
    await channel.start(store);
    imsg.add("synced from iCloud", { created_at: "2025-01-01T00:00:00.000Z" });
    imsg.add("on its way", { created_at: new Date(Date.now() - 5_000).toISOString() });
    expect(await heard(store, 1)).toMatchObject([{ text: "on its way" }]);
    await channel.stop();
    writeFileSync(join(dir, "channels", "imessage.json"), JSON.stringify({ ...state(), row: 9_000 }));
    channel = make();
    const again = sink();
    await channel.start(again);
    imsg.add("after the reset");
    expect(await heard(again, 1)).toMatchObject([{ text: "after the reset" }]);
  });

  it("says what is missing when macOS does not let it read, and gives up when imsg ends", async () => {
    imsg.lock(true);
    await expect(channel.start(sink())).rejects.toThrow(`Messages on this Mac cannot be read: macOS does not let ${process.execPath} into ~/Library/Messages yet`);
    imsg.lock(false);
    const store = sink();
    await channel.start(store);
    imsg.cut();
    await vi.waitFor(() => expect(store.changes).toEqual([{ state: "gave up", reason: `${imsg.command} rpc ended (exit code 1)` }]));
    await channel.stop();
    channel = createChannel(config({ mac: { imsg: join(dir, "nowhere") } }), { botDir: dir, botName: "Pots", log: () => {} });
    await expect(channel.start(sink())).rejects.toThrow(/nowhere did not start: spawn .* ENOENT/);
  });

  it("tries a message again that was not stored, before the next one", async () => {
    const got: string[] = [];
    let failed = false;
    const store = sink({
      receive: async (id) => {
        if (!failed) {
          failed = true;
          throw new Error("disk full");
        }
        got.push(id);
      },
    });
    await channel.start(store);
    imsg.add("one");
    imsg.add("two");
    await vi.waitFor(() => expect(got).toEqual(["message:GUID-101", "message:GUID-102"]));
    expect(store.logs).toEqual(["iMessage not stored; trying again"]);
  });

  it("gives a group with its name or its people, a quote, a Tapback, an edit, an unsend and a new group name", async () => {
    const store = sink();
    await channel.start(store);
    const group = { chat_guid: GROUP, participants: [ALICE, "bob@example.com"] };
    imsg.add("who brings coal?", group);
    expect(await heard(store, 1)).toMatchObject([{ place: { address: `imessage:#${GROUP}`, kind: "group", name: `${ALICE}, bob@example.com` }, person: alice }]);
    const mine = imsg.add("me", { ...group, chat_name: "Barbecue", sender: "Bob@Example.com", sender_name: "Bob", reply_to_guid: "GUID-101" });
    expect(await heard(store, 2)).toMatchObject([{ place: { kind: "group", name: "Barbecue" }, person: { address: "imessage:@bob@example.com", name: "Bob" }, replyTo: `imessage:#${GROUP}/GUID-101` }]);
    imsg.add("Loved “me”", { ...group, is_reaction: true, is_reaction_add: true, reaction_emoji: "❤️", reacted_to_guid: mine.guid });
    expect(await heard(store, 3)).toMatchObject([{ kind: "reaction_added", message: `imessage:#${GROUP}/GUID-102`, person: alice, text: "❤️" }]);
    imsg.change(mine, { text: "me and Ann", edited_at: "2026-12-27T05:06:24.677Z" }, "edited");
    expect(await heard(store, 4)).toMatchObject([{ kind: "edit", at: Date.parse("2026-12-27T05:06:24.677Z"), message: `imessage:#${GROUP}/GUID-102`, text: "me and Ann" }]);
    imsg.change(mine, { text: "", unsent_at: "2026-12-27T05:07:00.000Z" }, "unsent");
    expect(await heard(store, 5)).toMatchObject([{ kind: "delete", message: `imessage:#${GROUP}/GUID-102` }]);
    imsg.add("", { ...group, item_type: 2, group_title: "Sunday" });
    expect(await heard(store, 6)).toMatchObject([{ kind: "system", person: alice, text: 'named the group "Sunday"' }]);
  });

  it("tells what was edited and unsent while it was away, and does not wake the bot for a message that came and was unsent meanwhile", async () => {
    const before = sink();
    await channel.start(before);
    const [plan, slip] = [imsg.add("Saturday?"), imsg.add("oops")];
    await heard(before, 2);
    await vi.waitFor(() => expect(state().row).toBe(slip!.id));
    await channel.stop();
    imsg.change(plan!, { text: "Sunday?", edited_at: "2026-12-27T05:06:24.677Z" });
    imsg.change(slip!, { text: "", edited_at: "2026-12-27T05:06:30.000Z", unsent_at: "2026-12-27T05:06:30.000Z" });
    const gone = imsg.add("");
    imsg.change(gone, { unsent_at: "2026-12-27T05:07:00.000Z" });
    channel = make();
    const store = sink();
    await channel.start(store);
    await vi.waitFor(() => expect(store.stored).toHaveLength(3));
    const told = (await Promise.all(store.stored.map(({ raw }) => all(raw)))).flat();
    expect(told.map(({ kind, message, text, past }) => [kind, message, text, past])).toEqual(
      expect.arrayContaining([
        ["edit", `${place}/${plan!.guid}`, "Sunday?", undefined],
        ["delete", `${place}/${slip!.guid}`, undefined, undefined],
        ["message", `${place}/${gone.guid}`, "", true],
        ["delete", `${place}/${gone.guid}`, undefined, undefined],
      ]),
    );
  });

  it("gives an SMS, whose number can be forged, to an unverified sender, and asks again when it cannot know", async () => {
    const store = sink();
    await channel.start(store);
    imsg.refuse("message.send_status", { code: -32603, message: "Internal error" });
    imsg.add("your parcel", { status: { service: "SMS" } });
    expect(await heard(store, 1)).toMatchObject([{ person: { address: `imessage:unverified:${ALICE}` } }]);
  });

  it("gives a photo with its file, also in a home folder behind a link, and reads only files of Messages", async () => {
    mkdirSync(join(dir, "disk"));
    symlinkSync(join(dir, "disk"), join(dir, "home"));
    vi.stubEnv("HOME", join(dir, "home"));
    const store = sink();
    await channel.start(store);
    const path = join(dir, "home", "Library", "Messages", "Attachments", "a", "photo.jpg");
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "a photo");
    imsg.add("\ufffc", { attachments: [{ transfer_name: "photo.jpg", mime_type: "image/jpeg", total_bytes: 7, original_path: path }] });
    const [happening] = await heard(store, 1);
    expect(happening).toMatchObject({ text: "", files: [{ name: "photo.jpg", type: "image/jpeg", size: 7, url: pathToFileURL(path).href }] });
    const signal = AbortSignal.timeout(WAIT_MS);
    expect(Buffer.concat(await ((await channel.fetchFile!(happening!.files![0]!, signal)) as Readable).toArray()).toString()).toBe("a photo");
    await expect(channel.fetchFile!({ url: pathToFileURL(import.meta.filename).href }, signal)).rejects.toThrow("not a file of Messages");
  });

  it("sends plain text to a chat or a person, and says what became of it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const store = sink();
    await channel.start(store);
    const sent = await channel.send(place, "**Done**: [docs](https://a.example)", "s-1");
    expect(sent).toMatchObject({ message: `${place}/GUID-101`, place });
    expect(await all(sent.raw)).toMatchObject([{ kind: "message", person: me, fromMe: true, sendId: "s-1", text: "**Done**: [docs](https://a.example)" }]);
    expect(await channel.send(`imessage:@${ALICE}`, "By the way", "s-2")).toMatchObject({ place });
    expect(imsg.of("send")).toEqual([{ chat_guid: DM, text: "Done: docs (https://a.example)" }, { to: ALICE, service: "imessage", allow_sms_fallback: false, text: "By the way" }]);
    imsg.change(imsg.rows.at(-1)!, { status: { send_state: "sent" } });
    await vi.waitFor(() => expect(store.stored).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(imsg.of("message.send_status")).toHaveLength(4));
    imsg.change(imsg.rows.at(-1)!, { status: { send_state: "failed", status_fields: { error: 22 } } });
    await vi.waitFor(() => expect(store.stored).toHaveLength(3));
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
      expect(store.stored.map(({ id }) => id)).toEqual(["message:GUID-101", "message:GUID-102", "delivered:GUID-101", "failed:GUID-102"]);
    });
    expect(await all(store.stored[2]!.raw)).toMatchObject([{ kind: "receipt", person: alice, message: `${place}/GUID-101`, text: "delivered" }]);
    expect(await all(store.stored[3]!.raw)).toMatchObject([{ kind: "system", person: alice, message: `${place}/GUID-102`, text: "Messages did not deliver this message (error 22)" }]);
  });

  it("knows what surely did not go out, and finds in the chat what may have", async () => {
    await channel.start(sink());
    imsg.refuse("send", { code: -32001, message: "Delivery failed", data: { disposition: "not_started", retry_safe: true, detail: "Messages automation failed with AppleScript error -1743." } });
    await expect(channel.send(place, "hi", "s-1")).rejects.toThrow(new NotSent("imsg: Messages automation failed with AppleScript error -1743."));
    const since = Date.now() - 1_000;
    imsg.add("hi", { is_from_me: true });
    const found = await channel.findSent!(place, "s-2", since, "**hi**", new Set());
    expect(found).toMatchObject({ message: `${place}/GUID-101`, place });
    await expect(channel.findSent!(place, "s-3", since, "hi", new Set([found!.message]))).rejects.toThrow(Unclear);
  });

  it("passes a call on to imsg, but not the channel's own, and says that it cannot set a Tapback", async () => {
    await channel.start(sink());
    await channel.call("send", { chat_guid: DM, file: "/tmp/a.pdf" });
    expect(imsg.of("send")).toEqual([{ chat_guid: DM, file: "/tmp/a.pdf" }]);
    await expect(channel.call("watch.subscribe", {})).rejects.toThrow("watch.subscribe is the channel's own");
    await expect(channel.react(`${place}/GUID-1`, "👍", false)).rejects.toThrow("cannot set a Tapback");
  });
});

describe.skipIf(process.platform === "win32")("iMessage that moves between Photon and the Mac under one ID", () => {
  it("connects each way, and goes on where each way was", async () => {
    const photon = await fakePhoton();
    onTestFinished(() => photon.close());
    writeFileSync(join(dir, "photon.env"), `PHOTON_API_KEY=${KEY}\n`);
    const viaPhoton = () => createChannel({ id: "imessage", type: "imessage", photon: { project: PROJECT }, secrets: join(dir, "photon.env") }, { botDir: dir, botName: "Pots", log: () => {} }, photon.url);
    channel = viaPhoton();
    await channel.start(sink());
    const cursor = photon.push(received("on Photon"));
    await vi.waitFor(() => expect(state().cursor).toBe(cursor));
    const onPhoton = state();
    await channel.stop();

    imsg.add("before the move");
    channel = make();
    const mac = sink();
    await channel.start(mac);
    imsg.add("on the Mac");
    expect(await heard(mac, 1)).toMatchObject([{ text: "on the Mac" }]);
    await vi.waitFor(() => expect(state()).toEqual({ ...onPhoton, since: expect.any(Number), first: 101, row: 102 }));
    await channel.stop();

    channel = viaPhoton();
    await channel.start(sink());
    expect(photon.subscribed.at(-1)!.startSeq).toBe(cursor);
    await channel.stop();

    imsg.add("while on Photon");
    channel = make();
    const back = sink();
    await channel.start(back);
    expect(await heard(back, 1)).toMatchObject([{ text: "while on Photon" }]);
    expect(imsg.of("watch.subscribe").map(({ since_rowid }) => since_rowid)).toEqual([101, 102]);
  });
});

describe.skipIf(process.platform === "win32")("iMessage on a Mac in the gateway", () => {
  const UNCERTAIN = { code: -32001, message: "Delivery uncertain", data: { disposition: "still_in_flight", retry_safe: false, detail: "osascript timed out" } };
  const BUSY = { code: -32603, message: "database is locked" };
  const restart = async (running: Awaited<ReturnType<typeof runGateway>>, meanwhile: () => void, wakeFrom?: string[]) => {
    await running.close();
    meanwhile();
    channel = make();
    return runGateway(dir, channel, wakeFrom);
  };

  it("never sends the same send ID twice: it finds the message, or tells the bot that it may have gone out", async () => {
    const { gateway, close } = await runGateway(dir, channel);
    imsg.refuse("send", UNCERTAIN);
    await expect(gateway.send("s1", place, "**Go**")).rejects.toThrow("it may have gone through");
    await expect(gateway.send("s1", place, "**Go**")).rejects.toThrow("Messages does not show it; it may have gone through");
    const late = imsg.add("Go", { is_from_me: true });
    expect(await gateway.send("s1", place, "**Go**")).toMatchObject({ message: `${place}/${late.guid}`, recovered: true });
    expect(imsg.of("send")).toHaveLength(1);
    imsg.refuse("messages.after", { code: -32002, message: "Database unavailable" });
    expect(await gateway.send("s2", place, "Go again")).toMatchObject({ place });
    await close();
  });

  it("wakes the bot once for a message edited before it came, over two restarts, and logs one deletion for one that was unsent", async () => {
    const first = await runGateway(dir, channel);
    const second = await restart(first, () => {
      imsg.change(imsg.add("send the draft"), { text: "send the final invoice", edited_at: "2026-12-27T05:06:24.677Z" });
      imsg.change(imsg.add(""), { edited_at: "2026-12-27T05:07:00.000Z", unsent_at: "2026-12-27T05:07:00.000Z" });
      imsg.add("done?");
    });
    await vi.waitFor(() => expect(second.told().at(-1)).toEqual(["message", "done?"]));
    const third = await restart(second, () => void imsg.add("still there?"));
    await vi.waitFor(() => expect(third.told()).toEqual([["message", "still there?"]]));
    expect(second.told()).toEqual([["message", "send the final invoice"], ["message", "done?"]]);
    const kinds = await third.sql.all<{ kind: string; n: number }>("SELECT kind, count(*) AS n FROM gw_events WHERE kind IN ('message', 'edit', 'delete') GROUP BY kind ORDER BY kind");
    expect(kinds).toEqual([{ kind: "delete", n: 1 }, { kind: "message", n: 4 }]);
    await third.close();
  });

  it("keeps nowhere what someone not on wakeFrom said, also when a listed person answers it or puts a Tapback on it", async () => {
    const { told, sql, close } = await runGateway(dir, channel, [alice.address]);
    const group = { chat_guid: GROUP, participants: [ALICE, "bob@example.com"] };
    const secret = imsg.add("the code is 4711", { ...group, sender: "bob@example.com" });
    imsg.add("Loved “the code is 4711”", { ...group, is_reaction: true, is_reaction_add: true, reaction_emoji: "❤️", reacted_to_guid: secret.guid });
    imsg.add("thanks!", { ...group, reply_to_guid: secret.guid, reply_to_text: secret.text, reply_to_sender: "bob@example.com" });
    await vi.waitFor(() => expect(told()).toEqual([["reaction_added", "❤️"], ["message", "thanks!"]]));
    const answer = imsg.add("as I said", { ...group, reply_to_guid: "GUID-1", reply_to_text: "coal is mine", reply_to_sender: ALICE });
    await vi.waitFor(async () => expect(await sql.all("SELECT 1 FROM gw_messages WHERE address = ?", `imessage:#${GROUP}/${answer.guid}`)).toHaveLength(1));
    const all = JSON.stringify(await Promise.all(["gw_inbox", "gw_events", "gw_messages"].map((table) => sql.all(`SELECT * FROM ${table}`))));
    expect(all).toContain("coal is mine");
    expect(all).not.toContain("4711");
    await close();
  });

  it("connects again when imsg stops watching, ends in the middle of a line, or falls behind", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true });
    const { told, close } = await runGateway(dir, channel);
    for (const [i, stop] of [
      () => imsg.tell({ method: "error", params: { subscription: 1, error: { message: "disk I/O error" } } }),
      () => (imsg.write('{"jsonrpc":"2.0","meth'), imsg.cut()),
      () => imsg.tell({ method: "watch.overflow", params: { subscription: 1, resume_after_rowid: 101, reason: "buffer_limit_exceeded" } }),
    ].entries()) {
      stop();
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(imsg.of("watch.subscribe")).toHaveLength(i + 2);
      });
      imsg.add(`after stop ${i + 1}`);
      await vi.waitFor(() => expect(told().at(-1)).toEqual(["message", `after stop ${i + 1}`]));
    }
    await close();
  });

  it("tells the bot of a message that was not delivered, also after a restart and when the first look fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true });
    const running = await runGateway(dir, channel, [alice.address]);
    await running.gateway.send("s1", place, "Dinner at 7");
    await vi.waitFor(() => expect(state().row).toBe(101));
    const again = await restart(running, () => imsg.change(imsg.rows[0]!, { status: { send_state: "failed", status_fields: { error: 22 } } }), [alice.address]);
    await vi.waitFor(() => expect(imsg.of("messages.after")).toHaveLength(2));
    imsg.refuse("message.send_status", BUSY, BUSY);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(again.told()).toEqual([["system", "Messages did not deliver this message (error 22)"]]));
    await again.close();
  });
});

describe("the plain text of Markdown", () => {
  it("keeps the words and the lists, and drops the marks", () => {
    const markdown = "## Plan\n**bold**, *it*, ~~no~~, `a_b`, <name> and \\*stars\\*\n\n- one **two**\n  1. three\n\n> quoted *q*\n\n| A | B |\n|---|---|\n| **1** | 2 |\n\n```js\nconst x = 1;\n```\nhttps://a.example/b_c_d 你好 **世界**，看";
    expect(plainText(markdown)).toBe("Plan\nbold, it, no, a_b, <name> and *stars*\n\n- one two\n  1. three\n\n> quoted q\n\n| A | B |\n| 1 | 2 |\n\nconst x = 1;\nhttps://a.example/b_c_d 你好 世界，看");
  });
});
