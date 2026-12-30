import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { botPaths } from "../src/bot/definition.ts";
import { createChannel } from "../src/channels/wechat/index.ts";
import { type ChannelAdapter, type ChannelSink, type ConnectionChange, type FileInfo, MAY_HAVE_BEEN_SENT, NotSent } from "../src/core/channel.ts";
import { VERSION } from "../src/core/version.ts";
import { fastClock } from "./support/fast-clock.ts";
import { waitFor } from "./support/gateway.ts";
import { WAIT_MS } from "./support/limits.ts";
import { ALICE, BOT_ID, TOKEN, fakeWeChat, textMessage } from "./support/wechat.ts";

const repo = join(import.meta.dirname, "..");
let dir: string;
let env: string;
let wechat: Awaited<ReturnType<typeof fakeWeChat>>;
let channel: ChannelAdapter;
const windows = process.platform === "win32";

function writeLogin(token = TOKEN, bot = BOT_ID): void {
  writeFileSync(env, `WECHAT_TOKEN=${token}\nWECHAT_BOT_ID=${bot}\nWECHAT_USER_ID=${ALICE}\nWECHAT_BASE_URL=${wechat.url}\n`);
}

const WAIT_SCALE = 0.05;

function make(): ChannelAdapter {
  return createChannel({ id: "wechat", type: "wechat", secrets: env }, { botDir: dir, botName: "Pots", log: () => {} }, wechat.cdn, WAIT_SCALE);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "pots-wechat-"));
  env = join(dir, "wechat.env");
  wechat = await fakeWeChat();
  writeLogin();
  channel = make();
});

afterEach(async () => {
  await channel.stop();
  await wechat.close();
  rmSync(dir, { recursive: true, force: true });
});

function sink(receive: ChannelSink["receive"] = async () => {}, logs: string[] = [], sending?: (place: string) => void, changes: ConnectionChange[] = []): ChannelSink {
  return {
    receive,
    store: receive as ChannelSink["store"],
    connection: (change) => void changes.push(change),
    firstStart: true,
    logged: async () => [],
    sending: async (place) => sending?.(place),
    threads: async () => [],
    places: async () => [],
    form: async () => undefined,
    formOpened: async () => {},
    formOpening: async () => undefined,
    log: (message) => logs.push(message),
  };
}

const state = () => JSON.parse(readFileSync(join(dir, "channels", "wechat.json"), "utf8"));

describe("WeChat channel: receiving", () => {
  it("tells WeChat it starts, as Tencent's client does: its headers, base_info with Pots' version after the protocol's, and the token", async () => {
    const clock = fastClock();
    try {
      await channel.start(sink());
      await vi.waitFor(() => expect(wechat.calls("getupdates").length).toBeGreaterThan(0));
      const [start] = wechat.calls("msg/notifystart");
      expect(start!.headers).toMatchObject({
        authorization: `Bearer ${TOKEN}`,
        authorizationtype: "ilink_bot_token",
        "ilink-app-id": "bot",
        "ilink-app-clientversion": String(0x030000),
        "content-type": "application/json",
      });
      expect(Buffer.from(String(start!.headers["x-wechat-uin"]), "base64").toString()).toMatch(/^\d+$/);
      expect(start!.body).toEqual({ base_info: { channel_version: `3.0.0/pots-${VERSION}`, bot_agent: `Pots/${VERSION}` } });
      expect(wechat.calls("getupdates")[0]!.body).toEqual({ get_updates_buf: "", base_info: start!.body.base_info });
      expect(channel.me).toEqual({ address: `wechat:@${BOT_ID}`, name: "Pots", bot: true });
      await channel.stop();
    } finally {
      clock.end();
    }
    expect(wechat.calls("msg/notifystop")).toHaveLength(1);
  });

  it("stores each message before it writes the cursor after it, so one not stored comes again, and keeps the cursor across a restart", async () => {
    const stored: string[] = [];
    const logs: string[] = [];
    let failed = false;
    wechat.push(textMessage("7532662779407740041", "hello"), textMessage("7532662779407740042", "are you there?"));
    await channel.start(
      sink(async (id) => {
        if (id === "message:7532662779407740042" && !failed) {
          failed = true;
          throw new Error("disk full");
        }
        stored.push(id);
      }, logs),
    );
    await vi.waitFor(() => expect(stored).toEqual(["message:7532662779407740041", "message:7532662779407740041", "message:7532662779407740042"]));
    expect(logs).toContain("WeChat message not stored; it comes again with the next poll");
    const polls = wechat.calls("getupdates").map((request) => request.body.get_updates_buf);
    expect(polls.slice(0, 2)).toEqual(["", ""]);
    await vi.waitFor(() => expect(state().cursor).toBe("c2"));
    if (!windows) expect(statSync(join(dir, "channels", "wechat.json")).mode & 0o777).toBe(0o600);
    expect(state().tokens[ALICE].token).toBe("ctx-7532662779407740042");
    await channel.stop();

    channel = make();
    await channel.start(sink());
    await vi.waitFor(() => expect(wechat.calls("getupdates").at(-1)!.body.get_updates_buf).toBe("c2"));
  });

  it("starts also when notifystart fails, and leaves no poll behind when it stops during the start", async () => {
    const logs: string[] = [];
    wechat.script("msg/notifystart", { http: 502, text: "Bad Gateway" });
    await channel.start(sink(undefined, logs));
    expect(logs).toContain("WeChat did not answer notifystart");
    await vi.waitFor(() => expect(wechat.calls("getupdates").length).toBeGreaterThan(0));
    await channel.stop();

    channel = make();
    const starting = channel.start(sink());
    const stopping = channel.stop();
    await expect(starting).rejects.toThrow();
    await stopping;
    const polls = wechat.calls("getupdates").length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(wechat.calls("getupdates")).toHaveLength(polls);
  });

  it("goes on after an answer to a poll that is not one, and holds the poll when errcode says the login ended", async () => {
    const logs: string[] = [];
    wechat.script("getupdates", { raw: "null" }, { ret: 1, errcode: -14, errmsg: "session timeout" });
    await channel.start(sink(undefined, logs));
    await vi.waitFor(() => expect(logs.some((line) => line.startsWith("WeChat ended this bot's login"))).toBe(true));
    expect(logs[0]).toBe("getting WeChat messages failed");
    await expect(channel.working!.show(`wechat:#${ALICE}`)).rejects.toThrow("WeChat ended this bot's login");
    expect(wechat.calls("getconfig")).toHaveLength(0);
  });

  it.skipIf(windows)("polls from the old cursor when the cursor after the messages could not be written", async () => {
    const stored: string[] = [];
    const logs: string[] = [];
    await channel.start(sink(async (id) => void stored.push(id), logs));
    wechat.push(textMessage("61", "one"));
    await vi.waitFor(() => expect(state().cursor).toBe("c1"));
    chmodSync(join(dir, "channels"), 0o500);
    try {
      wechat.push(textMessage("62", "two"));
      await vi.waitFor(() => expect(logs).toContain("WeChat message not stored; it comes again with the next poll"));
    } finally {
      chmodSync(join(dir, "channels"), 0o700);
    }
    await vi.waitFor(() => expect(state().cursor).toBe("c2"));
    expect(wechat.calls("getupdates").map((request) => request.body.get_updates_buf)).toContain("c1");
    expect(wechat.calls("getupdates").filter((request) => request.body.get_updates_buf === "c1").length).toBeGreaterThanOrEqual(2);
    expect(stored).toEqual(["message:61", "message:62", "message:62"]);
  });

  it("says at the start what to do when WeChat ended the login, and takes up a new login in the env file while it runs", async () => {
    wechat.takeToken("another-token-of-a-new-binding");
    const ended: ConnectionChange[] = [];
    await channel.start(sink(undefined, [], undefined, ended));
    expect(ended).toEqual([{ state: "dropped", reason: expect.stringContaining("WeChat ended this bot's login (ret -14, session timeout)") }]);
    expect(JSON.stringify(ended)).toContain(`login.mjs, which writes a new login to ${JSON.stringify(env).slice(1, -1)}`);
    expect(JSON.stringify(ended)).not.toContain(TOKEN);
    expect(wechat.calls("getupdates")).toHaveLength(0);
    await channel.stop();

    wechat.takeToken(TOKEN);
    const logs: string[] = [];
    const stored: string[] = [];
    const changes: ConnectionChange[] = [];
    channel = make();
    wechat.push(textMessage("7532662779407740048", "before"));
    await channel.start(sink(async (id) => void stored.push(id), logs, undefined, changes));
    await vi.waitFor(() => expect(state().cursor).toBe("c1"));
    expect(state().tokens[ALICE].token).toBe("ctx-7532662779407740048");
    wechat.script("getupdates", { ret: -14, errcode: -14, errmsg: "session timeout" });
    wechat.push(textMessage("7532662779407740049", "still the old bot"));
    await vi.waitFor(() => expect(logs.some((line) => line.startsWith("WeChat ended this bot's login"))).toBe(true));
    expect(state().cursor).toBe("c2");
    await expect(channel.send(`wechat:#${ALICE}`, "hi", "s-1")).rejects.toThrow("WeChat ended this bot's login");
    wechat.takeToken("token-2");
    writeLogin("token-2", "b0b0b0b0b0b0@im.bot");
    utimesSync(env, new Date(), new Date(Date.now() + 5_000));
    wechat.push(textMessage("7532662779407740050", "back"));
    await vi.waitFor(() => expect(stored).toContain("message:7532662779407740050"));
    expect(logs).toContain("a new WeChat login in the env file; using it");
    expect(channel.me?.address).toBe("wechat:@b0b0b0b0b0b0@im.bot");
    expect(wechat.calls("msg/notifystart").at(-1)!.headers.authorization).toBe("Bearer token-2");
    expect(wechat.calls("getupdates").find((request) => request.headers.authorization === "Bearer token-2")!.body.get_updates_buf).toBe("");
    await vi.waitFor(() => expect(state()).toMatchObject({ bot: "b0b0b0b0b0b0@im.bot", tokens: { [ALICE]: { token: "ctx-7532662779407740050" } } }));
    await vi.waitFor(() => expect(changes).toEqual([{ state: "dropped", reason: expect.stringContaining("WeChat ended this bot's login") }, { state: "back", replayed: true }]));
  });
});

describe("WeChat channel: translate", () => {
  const translate = async (message: Record<string, unknown>, source = "update") => channel.translate(JSON.parse(JSON.stringify({ source, message })));

  it("gives a person's text in the chat with them, with its uint64 message ID whole", async () => {
    const stored: unknown[] = [];
    wechat.push(textMessage("7532662779407740041", "你好\nsecond line"));
    await channel.start(sink(async (_id, raw) => void stored.push(raw)));
    await vi.waitFor(() => expect(stored).toHaveLength(1));
    expect(await channel.translate(stored[0])).toEqual([
      {
        kind: "message",
        at: 1796300000000,
        place: { address: `wechat:#${ALICE}`, kind: "dm" },
        message: `wechat:#${ALICE}/7532662779407740041`,
        person: { address: `wechat:@${ALICE}`, bot: false },
        fromMe: false,
        text: "你好\nsecond line",
        raw: expect.objectContaining({ message_id: "7532662779407740041" }),
      },
    ]);
    expect(JSON.stringify(stored)).not.toContain("ctx-");
  });

  it("gives a message without a message ID the msg_id of its item, for its address and its event alike", async () => {
    const stored: { id: string; raw: unknown }[] = [];
    const one = textMessage("", "first", { message_id: null, item_list: [{ type: 1, msg_id: "9001", text_item: { text: "first" } }], client_id: undefined });
    const two = textMessage("", "second", { message_id: null, item_list: [{ type: 1, msg_id: "9002", text_item: { text: "second" } }], client_id: undefined });
    wechat.push(one, two);
    await channel.start(sink(async (id, raw) => void stored.push({ id, raw })));
    await vi.waitFor(() => expect(stored).toHaveLength(2));
    expect(stored.map((each) => each.id)).toEqual(["message:9001", "message:9002"]);
    const messages = await Promise.all(stored.map(async (each) => (await channel.translate(each.raw))[0]!.message));
    expect(messages).toEqual([`wechat:#${ALICE}/9001`, `wechat:#${ALICE}/9002`]);
  });

  it("gives a quote as the message it answers, a voice message's transcript as its text, and media as files with their keys", async () => {
    await channel.start(sink());
    const key = "00112233445566778899aabbccddeeff";
    const [happening] = await translate(
      textMessage("41", "", {
        item_list: [
          { type: 1, text_item: { text: "what is this?" }, ref_msg: { title: "the chart", svr_id: "7532662779407740040", message_item: { type: 2 } } },
          { type: 3, voice_item: { media: { encrypt_query_param: "v-1", aes_key: Buffer.from(key, "hex").toString("base64") }, encode_type: 6, playtime: 3200, text: "明天下午三点开会" } },
          { type: 2, image_item: { media: { encrypt_query_param: "i/1+2", aes_key: "ignored" }, aeskey: key.toUpperCase(), mid_size: 52_000 } },
          { type: 4, file_item: { media: { encrypt_query_param: "f-1", aes_key: Buffer.from(key).toString("base64") }, file_name: "合同.pdf", len: "123456" } },
          { type: 5, video_item: { media: { full_url: "https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=x", aes_key: Buffer.from(key).toString("base64") }, video_size: 2_000_000 } },
        ],
      }),
    );
    expect(happening).toMatchObject({
      kind: "message",
      message: `wechat:#${ALICE}/41`,
      replyTo: `wechat:#${ALICE}/7532662779407740040`,
      text: "what is this?\n明天下午三点开会",
      files: [
        { name: "voice.silk", type: "audio/silk", url: `${wechat.cdn}/download?encrypted_query_param=v-1#key=${key}` },
        { name: "image", url: `${wechat.cdn}/download?encrypted_query_param=i%2F1%2B2#key=${key}`, size: 52_000 },
        { name: "合同.pdf", url: `${wechat.cdn}/download?encrypted_query_param=f-1#key=${key}`, size: 123456 },
        { name: "video.mp4", type: "video/mp4", url: `https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=x#key=${key}`, size: 2_000_000 },
      ],
    });
  });

  it("gives a quote that names no message, as older WeChat apps send it, as a quote before the text", async () => {
    await channel.start(sink());
    const [happening] = await translate(textMessage("42", "", { item_list: [{ type: 1, text_item: { text: "is that right?" }, ref_msg: { title: "Meeting", message_item: { type: 1, text_item: { text: "Friday\n3 pm" } } } }] }));
    expect(happening).toMatchObject({ text: "> Meeting | Friday\n> 3 pm\n\nis that right?" });
    expect(happening).not.toHaveProperty("replyTo");
  });

  it("gives the bot's own message in the chat with the person, a deleted message as a delete, and one that names no person without a place", async () => {
    await channel.start(sink());
    const own = { message_id: "43", from_user_id: BOT_ID, to_user_id: ALICE, message_type: 2, create_time_ms: 1796300001000, item_list: [{ type: 1, text_item: { text: "done" } }] };
    expect(await translate(own)).toEqual([expect.objectContaining({ place: { address: `wechat:#${ALICE}`, kind: "dm" }, person: channel.me, fromMe: true, text: "done" })]);
    expect(await channel.translate({ source: "sent", sendId: "tool:7", message: own })).toEqual([expect.objectContaining({ fromMe: true, sendId: "tool:7" })]);
    expect(await translate(textMessage("44", "oops", { delete_time_ms: 1796300002000 }))).toEqual([
      { kind: "delete", at: 1796300002000, place: { address: `wechat:#${ALICE}`, kind: "dm" }, message: `wechat:#${ALICE}/44`, person: { address: `wechat:@${ALICE}`, bot: false }, fromMe: false, raw: expect.anything() },
    ]);
    const nameless = { message_id: "45", create_time_ms: 1796300003000, item_list: [] };
    expect(await translate(nameless)).toEqual([{ kind: "other", at: 1796300003000, fromMe: false, text: "message", raw: nameless }]);
  });

  it("gives a message whose parts are of a kind it does not know as a message with their data", async () => {
    await channel.start(sink());
    const item_list = [{ type: 99, card_item: { title: "Lunch" } }];
    expect(await translate(textMessage("47", "", { item_list }))).toMatchObject([{ kind: "message", message: `wechat:#${ALICE}/47`, text: "", raw: { item_list } }]);
  });

  it("gives a message without a time of its own the time it was received, also when it is translated again after a restart", async () => {
    await channel.start(sink());
    const { create_time_ms: _time, ...timeless } = textMessage("46", "hi");
    const receivedAt = 1796300005000;
    expect(await channel.translate({ source: "update", message: timeless }, receivedAt)).toEqual([expect.objectContaining({ at: receivedAt })]);
  });

  it("downloads a file from the CDN and decrypts it with the key in its URL, and an image without a key as it is", async () => {
    await channel.start(sink());
    const key = randomBytes(16);
    const plain = Buffer.from("%PDF-1.7 a contract ".repeat(100));
    wechat.putFile("f-1", plain, key);
    wechat.putFile("i-1", Buffer.from("plain image bytes"));
    const read = async (file: FileInfo) => {
      const parts: Buffer[] = [];
      for await (const part of (await channel.fetchFile!(file, AbortSignal.timeout(WAIT_MS))) as AsyncIterable<Uint8Array>) parts.push(Buffer.from(part));
      return Buffer.concat(parts);
    };
    const [happening] = await translate(
      textMessage("46", "", {
        item_list: [
          { type: 4, file_item: { media: { encrypt_query_param: "f-1", aes_key: Buffer.from(key.toString("hex")).toString("base64") }, file_name: "a.pdf", len: String(plain.length) } },
          { type: 2, image_item: { media: { encrypt_query_param: "i-1" } } },
        ],
      }),
    );
    const [file, image] = happening!.files!;
    expect(await read(file!)).toEqual(plain);
    expect(await read(image!)).toEqual(Buffer.from("plain image bytes"));
    await expect(read({ url: `${wechat.cdn}/download?encrypted_query_param=gone` })).rejects.toThrow("WeChat's CDN answered 404");
    await expect(read({ url: "http://10.0.0.1/secret" })).rejects.toThrow("not a file on WeChat's CDN: http://10.0.0.1/secret");
    await expect(read({ url: `${wechat.cdn}/download?encrypted_query_param=redirect&to=${encodeURIComponent("http://169.254.169.254/latest")}` })).rejects.toThrow(
      "not a file on WeChat's CDN: http://169.254.169.254/latest",
    );
    expect(await read({ url: `${wechat.cdn}/download?encrypted_query_param=redirect&to=${encodeURIComponent(`${wechat.cdn}/download?encrypted_query_param=i-1`)}` })).toEqual(
      Buffer.from("plain image bytes"),
    );
    wechat.putFile("cut", randomBytes(256 * 1024), key);
    await expect(read({ url: `${wechat.cdn}/download?encrypted_query_param=cut#key=${key.toString("hex")}` })).rejects.toThrow();
  });
});

describe("WeChat channel: sending", () => {
  it("sends text to the person with their newest context token and a client ID from the send ID, and gives WeChat's message ID", async () => {
    const places: string[] = [];
    const stored: string[] = [];
    wechat.push(textMessage("7532662779407740041", "hi"));
    await channel.start(sink(async (id) => void stored.push(id), [], (place) => places.push(place)));
    await vi.waitFor(() => expect(stored).toHaveLength(1));
    const sent = await channel.send(`wechat:#${ALICE}/7532662779407740041`, "**Done.**\nSee below", "tool:12");
    const [request] = wechat.calls("sendmessage");
    expect(request!.body.msg).toEqual({
      from_user_id: "",
      to_user_id: ALICE,
      client_id: `pots-${createHash("sha256").update("tool:12").digest("hex").slice(0, 32)}`,
      message_type: 2,
      message_state: 2,
      context_token: "ctx-7532662779407740041",
      item_list: [{ type: 1, text_item: { text: "**Done.**\nSee below" } }],
    });
    expect(request!.body.base_info.channel_version).toBe(`3.0.0/pots-${VERSION}`);
    expect(places).toEqual([`wechat:#${ALICE}`]);
    expect(sent.message).toBe(`wechat:#${ALICE}/7532662779407740040`);
    expect(sent.place).toBe(`wechat:#${ALICE}`);
    expect(await channel.translate(sent.raw)).toEqual([expect.objectContaining({ fromMe: true, sendId: "tool:12", text: "**Done.**\nSee below", message: sent.message })]);
    expect(JSON.stringify(sent.raw)).not.toContain("ctx-");
    await channel.send(`wechat:@${ALICE}`, "again", "tool:13");
    expect(wechat.calls("sendmessage")[1]!.body.msg.to_user_id).toBe(ALICE);
  });

  it("tries a message WeChat does not take once more without the context token, then says why it failed", async () => {
    wechat.push(textMessage("51", "hi"));
    await channel.start(sink());
    await vi.waitFor(() => expect(wechat.calls("getupdates").length).toBeGreaterThan(1));
    wechat.script("sendmessage", { ret: -2, errmsg: "prepare failed" });
    await channel.send(`wechat:#${ALICE}`, "first", "s-1");
    const [withToken, without] = wechat.calls("sendmessage");
    expect(withToken!.body.msg.context_token).toBe("ctx-51");
    expect(without!.body.msg).not.toHaveProperty("context_token");
    expect(without!.body.msg.client_id).toBe(withToken!.body.msg.client_id);

    wechat.script("sendmessage", { ret: -2, errmsg: "prepare failed" }, { ret: -2, errmsg: "prepare failed" });
    const error = await channel.send(`wechat:#${ALICE}`, "second", "s-2").then(() => "", (failure: Error) => failure.message);
    expect(error).toMatch(/^WeChat sendmessage \(also without the context token\): ret -2 \(prepare failed\)\. WeChat takes the bot's messages to a person only for a while after their last message/);
    expect(error).toContain("The person's last message came less than a minute ago.");
    expect(error).not.toContain(TOKEN);
  });

  it("fails a send that WeChat answers with no message ID, and refuses a text over 16,000 bytes, never cut", async () => {
    await channel.start(sink());
    wechat.script("sendmessage", { ret: 0 });
    await expect(channel.send(`wechat:#${ALICE}`, "lost?", "s-1")).rejects.toThrow("WeChat answered the send with no message ID (only ret 0)");
    const long = "字".repeat(5334);
    expect(channel.checkText!(`wechat:#${ALICE}`, long)).toBe(
      "WeChat takes about 16 KB of text in one message (16000 bytes in UTF-8, about 5,300 Chinese characters); this one has 16002 bytes. Send it in parts.",
    );
    expect(channel.checkText!(`wechat:#${ALICE}`, "字".repeat(5333))).toBeUndefined();
    expect(channel.checkText!(`wechat:#${ALICE}`, "a".repeat(16_000))).toBeUndefined();
    await expect(channel.send(`wechat:#${ALICE}`, long, "s-2")).rejects.toThrow("about 16 KB of text");
    expect(wechat.calls("sendmessage")).toHaveLength(1);
  });

  it("says that a send surely did not go out when WeChat refused it, and not when WeChat gave no message ID", async () => {
    await channel.start(sink());
    const failure = () => channel.send(`wechat:#${ALICE}`, "hi", "s-1").then(() => undefined, (error: unknown) => error);
    wechat.script("sendmessage", { ret: -2, errmsg: "prepare failed" });
    expect(await failure()).toBeInstanceOf(NotSent);
    wechat.script("sendmessage", { ret: 0 });
    expect(await failure()).not.toBeInstanceOf(NotSent);
  });

  it("shows typing with a ticket from getconfig, asked for once, and cancels it", async () => {
    wechat.push(textMessage("52", "hi"));
    await channel.start(sink());
    await vi.waitFor(() => expect(wechat.calls("getupdates").length).toBeGreaterThan(1));
    expect(channel.working!.where!(`wechat:#${ALICE}/52`)).toBe(`wechat:#${ALICE}`);
    await channel.working!.show(`wechat:#${ALICE}/52`);
    await channel.working!.show(`wechat:#${ALICE}/52`);
    await channel.working!.stop!(`wechat:#${ALICE}/52`);
    expect(wechat.calls("getconfig").map((request) => request.body)).toEqual([{ ilink_user_id: ALICE, context_token: "ctx-52", base_info: expect.anything() }]);
    expect(wechat.calls("sendtyping").map((request) => [request.body.ilink_user_id, request.body.typing_ticket, request.body.status])).toEqual([
      [ALICE, "dGlja2V0LTE=", 1],
      [ALICE, "dGlja2V0LTE=", 1],
      [ALICE, "dGlja2V0LTE=", 2],
    ]);
  });

  it("fails the typing that WeChat refuses, and holds every request once a send says the login ended", async () => {
    await channel.start(sink());
    wechat.script("sendtyping", { ret: -2, errmsg: "rate limited" });
    await expect(channel.working!.show(`wechat:#${ALICE}`)).rejects.toThrow("WeChat sendtyping: ret -2 (rate limited)");
    wechat.script("sendmessage", { ret: -14, errcode: -14, errmsg: "session timeout" });
    await expect(channel.send(`wechat:#${ALICE}`, "hi", "s-1")).rejects.toThrow("WeChat ended this bot's login");
    const typing = wechat.calls("sendtyping").length;
    await expect(channel.working!.show(`wechat:#${ALICE}`)).rejects.toThrow("WeChat ended this bot's login");
    expect(wechat.calls("sendtyping")).toHaveLength(typing);
  });

  it("has no reactions", async () => {
    await channel.start(sink());
    await expect(channel.react(`wechat:#${ALICE}/52`, "👍", false)).rejects.toThrow("WeChat's ClawBot chat has no reactions");
  });
});

describe("WeChat channel: call", () => {
  it("uploads a local file of an item to the CDN, encrypted, sends it, and stores the message as the bot's own", async () => {
    const stored: { id: string; raw: unknown }[] = [];
    const places: string[] = [];
    wechat.push(textMessage("71", "send me the chart"));
    await channel.start(sink(async (id, raw) => void stored.push({ id, raw }), [], (place) => places.push(place)));
    await vi.waitFor(() => expect(stored).toHaveLength(1));
    stored.length = 0;
    const path = join(dir, "chart.png");
    const plain = randomBytes(1000);
    writeFileSync(path, plain);
    const result = (await channel.call("sendmessage", { msg: { to_user_id: ALICE, item_list: [{ type: 2, image_item: { media: path } }] } })) as { message_id: string };
    const [upload] = wechat.calls("getuploadurl");
    expect(upload!.body).toMatchObject({
      media_type: 1,
      to_user_id: ALICE,
      rawsize: 1000,
      rawfilemd5: createHash("md5").update(plain).digest("hex"),
      filesize: 1008,
      no_need_thumb: true,
    });
    const key = Buffer.from(upload!.body.aeskey, "hex");
    expect(key).toHaveLength(16);
    expect(wechat.file(`dl-${upload!.body.filekey}`, key)).toEqual(plain);
    const [send] = wechat.calls("sendmessage");
    expect(send!.body.msg.item_list).toEqual([
      { type: 2, image_item: { media: { encrypt_query_param: `dl-${upload!.body.filekey}`, aes_key: Buffer.from(key.toString("hex")).toString("base64"), encrypt_type: 1 }, mid_size: 1008 } },
    ]);
    expect(send!.body.msg).toMatchObject({ from_user_id: "", message_type: 2, message_state: 2, context_token: "ctx-71" });
    expect(places).toEqual([`wechat:#${ALICE}`]);
    expect(result.message_id).toBe("7532662779407740040");
    expect(JSON.stringify(result)).not.toContain("ctx-71");
    expect(JSON.stringify(stored)).not.toContain("ctx-71");
    expect(stored.map((each) => each.id)).toEqual(["message:7532662779407740040"]);
    const [own] = await channel.translate(stored[0]!.raw);
    expect(own).toMatchObject({ fromMe: true, message: `wechat:#${ALICE}/7532662779407740040`, files: [{ name: "image", url: expect.stringContaining(`#key=${key.toString("hex")}`) }] });
  });

  it("gives a file item its name and size, passes other methods on, and keeps getupdates for itself", async () => {
    await channel.start(sink());
    const path = join(dir, "report.pdf");
    writeFileSync(path, "report");
    await channel.call("/ilink/bot/sendmessage", { msg: { to_user_id: ALICE, item_list: [{ type: 4, file_item: { media: path } }] } });
    expect(wechat.calls("sendmessage")[0]!.body.msg.item_list[0].file_item).toMatchObject({ file_name: "report.pdf", len: "6" });
    expect(await channel.call("getconfig", { ilink_user_id: ALICE })).toEqual({ ret: 0, typing_ticket: "dGlja2V0LTE=" });
    await expect(channel.call("getupdates", {})).rejects.toThrow("getupdates is the channel's own");
    await expect(channel.call("sendmessage", { msg: { to_user_id: ALICE, item_list: [{ type: 2, image_item: { media: "chart.png" } }] } })).rejects.toThrow("full local path");
  });

  it("says that a message from call may have gone through when WeChat's answer says nothing, and surely did not when WeChat refused it", async () => {
    await channel.start(sink());
    const failure = () => channel.call("sendmessage", { msg: { to_user_id: ALICE, item_list: [{ type: 1, text_item: { text: "hi" } }] } }).then(() => undefined, (error: unknown) => error);
    wechat.script("sendmessage", { http: 502 });
    expect(String(await failure())).toContain(MAY_HAVE_BEEN_SENT);
    wechat.script("sendmessage", { http: 403 });
    const refused = await failure();
    expect(refused).toBeInstanceOf(NotSent);
    expect(String(refused)).not.toContain(MAY_HAVE_BEEN_SENT);
  });
});

describe("WeChat channel: addresses", () => {
  it("owns its addresses and finds their place", () => {
    expect(channel.owns(`wechat:#${ALICE}`)).toBe(true);
    expect(channel.owns(`slack:#C1`)).toBe(false);
    expect(channel.placeOf(`wechat:#${ALICE}/41`)).toBe(`wechat:#${ALICE}`);
    expect(channel.placeOf(`wechat:@${ALICE}`)).toBeUndefined();
    expect(() => channel.placeOf("wechat:nonsense")).toThrow("bad wechat address");
  });
});

describe("the wechat-channel skill's login.mjs", () => {
  const BOT = "tester";
  let home: string;
  let page: string;
  let control: Server;
  let wakes: { note: string; from?: string; id?: string }[];
  let links: string[];
  let tried: { id?: string }[];
  let refuse: { wakes: number; links: number };

  beforeEach(async () => {
    home = join(dir, "home");
    const bot = join(home, "bots", BOT);
    mkdirSync(bot, { recursive: true });
    writeFileSync(join(bot, "bot.json"), "{}");
    page = join(bot, "pages", "wechat-login", "index.html");
    wakes = [];
    links = [];
    tried = [];
    refuse = { wakes: 0, links: 0 };
    control = createServer(async (request, response) => {
      const body = JSON.parse(Buffer.concat(await request.toArray()).toString("utf8") || "{}");
      let result: unknown = {};
      if (request.url === "/wake") tried.push(body);
      const refused = request.url === "/wake" ? refuse.wakes-- > 0 : request.url === "/page/link" ? refuse.links-- > 0 : false;
      if (refused) return response.end(JSON.stringify({ ok: false, error: "the gateway restarts" }));
      if (request.url === "/page/link") {
        links.push(body.page);
        result = { link: `L${links.length}`, url: `https://pages.example/p/token-${links.length}/`, via: "public-url" };
      } else if (request.url === "/wake") wakes.push(body);
      response.end(JSON.stringify({ ok: true, result }));
    });
    await new Promise<void>((resolve, reject) => control.once("error", reject).listen(botPaths(bot).socket, resolve));
  });

  afterEach(async () => {
    const pid = (() => {
      try {
        return JSON.parse(readFileSync(join(dir, "new.env.login.json"), "utf8")).pid as number | undefined;
      } catch {
        return undefined;
      }
    })();
    try {
      if (pid) process.kill(pid);
    } catch {}
    await new Promise((resolve) => control.close(resolve));
  });

  const loginWith = (more: NodeJS.ProcessEnv, ...args: string[]) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, [join(repo, "skills", "wechat-channel", "login.mjs"), "--env", join(dir, "new.env"), "--api", wechat.url, ...args], {
        env: { ...process.env, POTS_HOME: home, POTS_BOT: BOT, POTS_TEST_TIME_SCALE: "0.1", ...more },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (err += chunk));
      child.on("close", (code) => resolve({ code: code ?? -1, out, err }));
    });
  const login = (...args: string[]) => loginWith({}, ...args);
  const workerRenamesFail = (times: number): NodeJS.ProcessEnv => {
    const preload = join(dir, "worker-renames-fail.mjs");
    writeFileSync(
      preload,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        'if (process.argv.includes("--worker")) {',
        `  let left = ${times};`,
        "  const rename = fs.renameSync;",
        "  fs.renameSync = (from, to) => {",
        '    if (String(to).endsWith(".login.json") && left-- > 0) throw Object.assign(new Error(`EPERM: operation not permitted, rename \'${from}\' -> \'${to}\'`), { code: "EPERM" });',
        "    return rename(from, to);",
        "  };",
        "  syncBuiltinESMExports();",
        "}",
      ].join("\n"),
    );
    return { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href}` };
  };
  const binding = () => JSON.parse(readFileSync(join(dir, "new.env.login.json"), "utf8"));
  const shown = () => readFileSync(page, "utf8");
  const qrOnPage = () => /<svg [^]*?<\/svg>/.exec(shown())?.[0];

  it("prints a link to a page with the QR code and returns; the binding goes on, writes the login and wakes the bot", async () => {
    wechat.script("get_qrcode_status", { status: "wait" }, { status: "wait" }, { status: "wait" }, { status: "wait" }, { status: "scaned" }, { status: "confirmed", bot_token: "tok-new", ilink_bot_id: "b1@im.bot", ilink_user_id: ALICE, baseurl: "https://ilinkai.weixin.qq.com" });
    const result = await login();
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain("Give the person this link.");
    expect(result.out).toContain("https://pages.example/p/token-1/");
    expect(links).toEqual(["wechat-login"]);
    expect(qrOnPage()).toContain("<path");
    expect(shown()).toContain('data-pots-refresh="2"');
    expect(shown()).toContain("用微信扫码");
    const folder = statSync(dirname(page), { bigint: true }).ino;
    const again = await login();
    expect(again.code).toBe(0);
    expect(again.out).toContain("A binding for this env file goes on already.");
    expect(again.out).toContain("The page for the person: https://pages.example/p/token-1/");
    expect(wechat.calls("get_bot_qrcode")).toHaveLength(1);

    await waitFor(() => wakes.length > 0, { what: "the wake when the binding ends" });
    expect(wakes[0]!.from).toBe("wechat-login");
    expect(wakes[0]!.note).toContain(`Bound. The bot is b1@im.bot; the person who scanned is ${ALICE}.`);
    expect(readFileSync(join(dir, "new.env"), "utf8")).toBe(`WECHAT_TOKEN=tok-new\nWECHAT_BOT_ID=b1@im.bot\nWECHAT_USER_ID=${ALICE}\nWECHAT_BASE_URL=https://ilinkai.weixin.qq.com\n`);
    if (!windows) expect(statSync(join(dir, "new.env")).mode & 0o777).toBe(0o600);
    expect(shown()).toContain("已绑定");
    expect(qrOnPage()).toBeUndefined();
    const status = await login("--status");
    expect(status.code).toBe(0);
    expect(status.out).toContain("Bound. The bot is b1@im.bot");
    for (const text of [result.out, again.out, status.out, shown(), JSON.stringify(wakes), readFileSync(join(dir, "new.env.login.json"), "utf8")]) expect(text).not.toContain("tok-new");
    expect(wechat.calls("get_bot_qrcode")[0]).toMatchObject({ method: "POST", query: { bot_type: "3" }, body: { local_token_list: [] } });
    expect(wechat.calls("get_qrcode_status")[0]!.headers).toMatchObject({ "ilink-app-id": "bot", "ilink-app-clientversion": String(0x030000) });
    wechat.script("get_qrcode_status", { status: "binded_redirect" });
    const next = await login();
    expect(next.out).toContain("https://pages.example/p/token-2/");
    expect(links).toEqual(["wechat-login", "wechat-login"]);
    expect(statSync(dirname(page), { bigint: true }).ino).not.toBe(folder);
    await waitFor(() => wakes.length > 1, { what: "the second binding's end" });
    expect(wakes[1]!.note).toContain("This WeChat is bound to the bot whose login is in");
    expect(wechat.calls("get_bot_qrcode")[1]!.body).toEqual({ local_token_list: ["tok-new"] });
  });

  it("shows a new QR code on the page when one expires, wakes the bot for the digits the phone shows, and takes them with --pin", async () => {
    wechat.script("get_qrcode_status", { status: "wait" }, { status: "expired" }, { status: "need_verifycode" });
    expect((await login()).code).toBe(0);
    await waitFor(() => wakes.length > 0, { what: "the wake for the digits" });
    expect(wechat.calls("get_bot_qrcode")).toHaveLength(2);
    expect(wakes[0]!.note).toContain("The phone shows digits to type.");
    expect(wakes[0]!.note).toContain("--pin <digits>");
    expect(shown()).toContain("请输入数字");
    const status = await login("--status");
    expect(status.code).toBe(2);
    expect(status.out).toContain("The phone shows digits to type.");

    wechat.script("get_qrcode_status", { status: "need_verifycode" }, { status: "scaned" }, { status: "confirmed", bot_token: "tok-2", ilink_bot_id: "b2@im.bot", ilink_user_id: ALICE });
    const wrong = await login("--pin", "1111");
    expect(wrong.code).toBe(2);
    expect(wrong.out).toContain("The digits do not match");
    await waitFor(() => shown().includes("数字不对"), { what: "the page for wrong digits" });
    const right = await login("--pin", "424242");
    expect(right.code).toBe(0);
    await waitFor(() => binding().state === "bound", { what: "the binding's end" });
    const statuses = wechat.calls("get_qrcode_status");
    expect(statuses.map((each) => each.query)).toEqual([
      { qrcode: "qr-1" },
      { qrcode: "qr-1" },
      { qrcode: "qr-2" },
      { qrcode: "qr-2", verify_code: "1111" },
      { qrcode: "qr-2", verify_code: "424242" },
      { qrcode: "qr-2" },
    ]);
    expect(readFileSync(join(dir, "new.env"), "utf8")).toContain("WECHAT_BOT_ID=b2@im.bot\n");
    expect((await login("--pin", "1")).err).toContain("No binding waits for digits now");
  });

  it("shows the code that is valid now: a new page when the code changes", async () => {
    await login();
    const first = qrOnPage();
    const folder = statSync(dirname(page), { bigint: true }).ino;
    wechat.script("get_qrcode_status", { status: "expired" });
    await waitFor(() => shown().includes("第 2 个"), { what: "the second QR code on the page" });
    expect(qrOnPage()).not.toBe(first);
    expect(statSync(dirname(page), { bigint: true }).ino).toBe(folder);
    expect((await login("--status")).out).toContain("QR code 2 of 3");
  });

  it("keeps the bot's login out of the page, the file, the wake and the output when WeChat echoes it in an error", async () => {
    writeFileSync(join(dir, "new.env"), "WECHAT_TOKEN=tok-echoed\n");
    await login();
    wechat.script("get_bot_qrcode", { http: 400, text: '{"errmsg":"bad request","local_token_list":["tok-echoed"]}' });
    wechat.script("get_qrcode_status", { status: "expired" });
    await waitFor(() => wakes.length > 0, { what: "the wake" });
    const status = await login("--status");
    expect(status.out).toContain("WeChat did not give a QR code: HTTP 400");
    for (const text of [status.out, shown(), JSON.stringify(wakes), readFileSync(join(dir, "new.env.login.json"), "utf8")]) expect(text).not.toContain("tok-echoed");
  });

  it("starts one binding when two runs start at once", async () => {
    const both = await Promise.all([login(), login()]);
    expect(both.map((each) => each.code)).toEqual([0, 0]);
    expect(wechat.calls("get_bot_qrcode")).toHaveLength(1);
    expect(links).toEqual(["wechat-login"]);
    expect(both.some((each) => /Another run is starting a binding|goes on already/.test(each.out))).toBe(true);
  });

  it("gives digits only to the step that asked for them", async () => {
    wechat.script("get_qrcode_status", { status: "need_verifycode" });
    await login();
    await waitFor(() => binding().state === "digits", { what: "the digits step" });
    writeFileSync(join(dir, "new.env.login.pin"), JSON.stringify({ step: binding().step - 1, id: "old", pin: "999" }));
    await waitFor(() => !existsSync(join(dir, "new.env.login.pin")), { what: "the old digits taken away" });
    expect(binding().state).toBe("digits");
    expect(wechat.calls("get_qrcode_status").some((each) => each.query.verify_code)).toBe(false);
  });

  it("says what its process wrote before it stopped, when it could not write the binding's file", async () => {
    const first = await loginWith(workerRenamesFail(Infinity));
    expect(first.code).toBe(1);
    expect(first.out).toContain("its process is gone");
    expect(first.out).toMatch(/Before it ended, its process wrote: EPERM: operation not permitted, rename '.+' -> '.+new\.env\.login\.json'/);
    expect(binding().state).toBe("failed");
    expect(shown()).toContain("没有绑定");
    expect(shown()).not.toContain("EPERM");
  });

  it("writes the binding's file again when the system refused it for a moment, as Windows does while another process reads it", async () => {
    const first = await loginWith(workerRenamesFail(2));
    expect(first.code).toBe(0);
    expect(first.out).toContain("Give the person this link.");
    expect(binding()).toMatchObject({ state: "waiting", pid: expect.any(Number) });
    expect(binding().pid).not.toBe(0);
  });

  it("ends a binding whose process should have ended long ago, though its PID is another process's now", async () => {
    await login();
    await waitFor(() => binding().pid !== undefined, { what: "the binding's process" });
    process.kill(binding().pid);
    writeFileSync(join(dir, "new.env.login.json"), JSON.stringify({ ...binding(), pid: process.pid, since: Date.now() - 3_600_000 }));
    const status = await login("--status");
    expect(status.code).toBe(1);
    expect(status.out).toContain("its process is gone");
    expect(binding().state).toBe("failed");
    expect(shown()).toContain("没有绑定");
    expect((await login()).out).toContain("Give the person this link.");
    expect(wechat.calls("get_bot_qrcode")).toHaveLength(2);
  });

  it.skipIf(windows || process.getuid?.() === 0)("keeps a binding bound and wakes the bot when its page cannot be written", async () => {
    await login();
    chmodSync(dirname(page), 0o500);
    try {
      wechat.script("get_qrcode_status", { status: "binded_redirect" });
      await waitFor(() => wakes.length > 0, { what: "the wake" });
      expect(binding().state).toBe("bound");
      expect((await login("--status")).out).toContain("The page could not be updated");
    } finally {
      chmodSync(dirname(page), 0o700);
    }
  });

  it("wakes the bot again, with the same wake ID, when the gateway did not take the wake", async () => {
    refuse.wakes = 1;
    await login();
    wechat.script("get_qrcode_status", { status: "binded_redirect" });
    await waitFor(() => wakes.length > 0, { what: "the wake" });
    expect(tried).toHaveLength(2);
    expect(tried[1]!.id).toBe(tried[0]!.id);
    expect((await login("--status")).out).not.toContain("You were not woken");
  });

  it("gives the QR code's own link when no page link can be made, and a run while the binding goes on makes one", async () => {
    refuse.links = 1;
    const first = await login();
    expect(first.code).toBe(0);
    expect(first.out).toContain("Could not make a link to the page");
    expect(first.out).toContain("The QR code's link now (it changes when the code expires): https://liteapp.weixin.qq.com/");
    const again = await login();
    expect(again.out).toContain("The page for the person: https://pages.example/p/token-1/");
    expect(wechat.calls("get_bot_qrcode")).toHaveLength(1);
  });

  it("ends when the QR code expired 3 times, and says so on the page and in a wake", async () => {
    wechat.script("get_qrcode_status", { status: "expired" }, { status: "expired" }, { status: "expired" });
    await login();
    await waitFor(() => wakes.length > 0, { what: "the wake" });
    expect(wakes[0]!.note).toContain("The QR code expired 3 times; nothing was bound.");
    expect(shown()).toContain("没有绑定");
    const status = await login("--status");
    expect(status.code).toBe(1);
  });

  it("needs a bot for its page, and sends the bot's login only to WeChat or to this computer", async () => {
    const child = spawn(process.execPath, [join(repo, "skills", "wechat-channel", "login.mjs"), "--env", join(dir, "new.env"), "--api", wechat.url], { env: { ...process.env, POTS_BOT: "" } });
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    expect(await new Promise((resolve) => child.on("close", resolve))).toBe(1);
    expect(err).toContain("Name the bot whose page shows the QR code");
    expect(wechat.calls("get_bot_qrcode")).toHaveLength(0);
    writeFileSync(join(dir, "new.env"), "WECHAT_TOKEN=tok-old\nWECHAT_BOT_ID=b0@im.bot\n");
    const result = await login("--api", "http://example.com");
    expect(result.code).toBe(1);
    expect(result.err).toContain("--api must be WeChat's");
  });
});
