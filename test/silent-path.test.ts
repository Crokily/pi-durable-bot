import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import { DiscordChannel } from "../src/channels/discord/index.ts";
import { createChannel as emailChannel } from "../src/channels/email/index.ts";
import { createChannel as feishu } from "../src/channels/feishu/index.ts";
import { createChannel as slack } from "../src/channels/slack/index.ts";
import { TeamsChannel } from "../src/channels/teams/index.ts";
import { createChannel as telegram } from "../src/channels/telegram/index.ts";
import { createChannel as wechat } from "../src/channels/wechat/index.ts";
import type { ChannelAdapter } from "../src/core/channel.ts";
import { Gateway } from "../src/gateway/gateway.ts";
import { FILES_DIR, SETTINGS } from "./support/core.ts";
import { FakeDiscord } from "./support/discord.ts";
import { BOT as MAILBOX, dkimKey, email, mailServer, PASSWORD, resolver } from "./support/email.ts";
import { fastClock } from "./support/fast-clock.ts";
import { FakeFeishu } from "./support/feishu.ts";
import { Relay } from "./support/relay.ts";
import { APP_TOKEN, BOT_TOKEN, FakeSlack } from "./support/slack.ts";
import { fakeTeamsSocket } from "./support/teams-socket.ts";
import { FakeTeams } from "./support/teams.ts";
import { fakeTelegram, TOKEN as TELEGRAM_TOKEN } from "./support/telegram.ts";
import { ALICE as WECHAT_ALICE, BOT_ID, fakeWeChat, textMessage, TOKEN as WECHAT_TOKEN } from "./support/wechat.ts";

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

interface Line {
  readonly port: number;
  channel(port: number): ChannelAdapter;
  write(text: string): Promise<void> | void;
  close(): Promise<void>;
}

const env = (dir: string) => ({ botDir: dir, botName: "Pots", log: () => {}, http: { serve: () => ({ path: "/hook", close: () => {} }), publicUrl: () => undefined } });
const secretsIn = (dir: string, values: Record<string, string>) => {
  const file = join(dir, "channel.env");
  writeFileSync(file, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""));
  return file;
};
const portOf = (url: string) => Number(new URL(url).port);

const LINES: Record<string, (dir: string) => Promise<Line>> = {
  Slack: async (dir) => {
    const fake = await FakeSlack.start();
    fake.conversations.set("C1", { id: "C1", name: "general", is_channel: true, is_member: true });
    let last = 0;
    return {
      port: portOf(fake.api),
      channel: (port) => {
        fake.port = port;
        return slack({ id: "slack", type: "slack", secrets: secretsIn(dir, { SLACK_APP_TOKEN: APP_TOKEN, SLACK_BOT_TOKEN: BOT_TOKEN }) }, env(dir), fake.api);
      },
      write: (text) => {
        const ts = `${Math.floor(Date.now() / 1_000)}.${String(++last).padStart(6, "0")}`;
        fake.post("C1", { user: "U1", text, ts });
        if (fake.open > 0) fake.event({ type: "message", channel: "C1", channel_type: "channel", user: "U1", text, ts, event_ts: ts });
      },
      close: () => fake.close(),
    };
  },
  Discord: async (dir) => {
    const fake = await FakeDiscord.start();
    const EPOCH = 1420070400000n;
    const posts: { id: string }[] = [];
    const general = () => ({ id: "20", type: 0, name: "general", guild_id: "10", position: 0, parent_id: null, permission_overwrites: [], last_message_id: posts.at(-1)?.id ?? null });
    const guild = () => ({ id: "10", name: "Lab", owner_id: "200", joined_at: "2026-11-05T01:00:00.000000+00:00", unavailable: false, member_count: 2, features: [], emojis: [], stickers: [], presences: [], voice_states: [], stage_instances: [], guild_scheduled_events: [], roles: [], members: [], channels: [general()], threads: [] });
    fake.guilds = ["10"];
    fake.onReady = () => fake.dispatch("GUILD_CREATE", guild());
    fake.route("GET", "/users/@me/guilds", () => [{ id: "10" }]);
    fake.route("GET", "/guilds/10/channels", () => [general()]);
    fake.route("GET", "/guilds/10/threads/active", () => ({ threads: [], members: [] }));
    fake.route("GET", "/channels/20/threads/archived/public", () => ({ threads: [], members: [], has_more: false }));
    fake.route("GET", "/channels/20", general);
    fake.route("GET", "/channels/20/messages", (request) => posts.filter(({ id }) => BigInt(id) > BigInt(request.query.get("after")!)).reverse());
    return {
      port: portOf(fake.api),
      channel: (port) => {
        fake.port = port;
        return new DiscordChannel("discord", secretsIn(dir, { DISCORD_BOT_TOKEN: "test-token" }), env(dir), fake.api);
      },
      write: (text) => {
        const id = String(((BigInt(Date.now()) - EPOCH) << 22n) + BigInt(posts.length));
        const post = { id, channel_id: "20", type: 0, content: text, author: { id: "200", username: "alice", discriminator: "0", avatar: null }, mentions: [], mention_roles: [], mention_everyone: false, attachments: [], embeds: [], components: [], timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, pinned: false, flags: 0 };
        posts.push(post);
        fake.dispatch("MESSAGE_CREATE", { ...post, guild_id: "10", channel_type: 0 });
      },
      close: () => fake.close(),
    };
  },
  Feishu: async (dir) => {
    const fake = await FakeFeishu.start();
    const posts: Record<string, unknown>[] = [];
    fake.route("GET", "/im/v1/chats", () => ({ items: [{ chat_id: "oc_1", name: "Lab" }], has_more: false }));
    fake.route("GET", "/im/v1/chats/oc_1", () => ({ name: "Lab", chat_mode: "group", group_message_type: "chat" }));
    fake.route("GET", "/im/v1/messages", (request) => ({ items: posts.filter((post) => Number(post.create_time) >= Number(request.query.get("start_time")) * 1_000), has_more: false }));
    return {
      port: portOf(fake.url),
      channel: (port) => {
        fake.port = port;
        return feishu({ id: "feishu", type: "feishu", secrets: secretsIn(dir, { FEISHU_APP_ID: fake.appId, FEISHU_APP_SECRET: fake.appSecret }), domain: fake.url }, env(dir));
      },
      write: (text) => {
        const now = String(Date.now());
        const id = `om_${posts.length + 1}`;
        const content = JSON.stringify({ text });
        posts.push({ message_id: id, msg_type: "text", create_time: now, update_time: now, chat_id: "oc_1", sender: { id: "ou_a", id_type: "open_id", sender_type: "user" }, body: { content }, mentions: [] });
        if (fake.open === 0) return;
        void fake.push({
          schema: "2.0",
          header: { event_id: `ev-${id}`, event_type: "im.message.receive_v1", create_time: now, app_id: fake.appId },
          event: { sender: { sender_id: { open_id: "ou_a" }, sender_type: "user" }, message: { message_id: id, chat_id: "oc_1", chat_type: "group", message_type: "text", content, create_time: now, update_time: now } },
        });
      },
      close: () => fake.close(),
    };
  },
  Teams: async (dir) => {
    const api = await FakeTeams.start();
    const socket = await fakeTeamsSocket();
    const CHAT = "19:chat@thread.v2";
    const posts: Record<string, unknown>[] = [];
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    api.route("GET", "/graph/v1.0/chats/[^/]+/messages", () => ({ value: [...posts].reverse() }));
    return {
      port: socket.port,
      channel: (port) => {
        socket.through(port);
        return new TeamsChannel("teams", { secrets: secretsIn(dir, { CLIENT_ID: "app", CLIENT_SECRET: "secret", TENANT_ID: "tenant" }), mode: "socket", playground: false }, env(dir), {
          serviceUrl: api.serviceUrl,
          graph: api.graph,
          token: (scope) => `${part({ alg: "none" })}.${part({ aud: String(scope), exp: Math.floor(Date.now() / 1_000) + 86_400 })}.sig`,
          socket: socket.connection,
        });
      },
      write: (text) => {
        const now = new Date().toISOString();
        const id = String(Date.now() + posts.length);
        posts.push({ id, messageType: "message", createdDateTime: now, lastModifiedDateTime: now, from: { user: { id: "aad-alice", displayName: "Alice" } }, body: { contentType: "text", content: text }, attachments: [], mentions: [] });
        socket.send({
          type: "message", id, timestamp: now, serviceUrl: api.serviceUrl, channelId: "msteams", text,
          from: { id: "29:alice", aadObjectId: "aad-alice", name: "Alice" }, recipient: { id: "28:app", name: "Pots" },
          conversation: { id: CHAT, conversationType: "groupChat", tenantId: "tenant" }, channelData: { tenant: { id: "tenant" } },
        });
      },
      close: async () => {
        await socket.close();
        await api.close();
      },
    };
  },
  Telegram: async (dir) => {
    const fake = await fakeTelegram();
    let written = 0;
    return {
      port: portOf(fake.url),
      channel: (port) => telegram({ id: "telegram", type: "telegram", secrets: secretsIn(dir, { TELEGRAM_BOT_TOKEN: TELEGRAM_TOKEN }) }, env(dir), `http://127.0.0.1:${port}`),
      write: (text) => {
        const id = ++written;
        const alice = { id: 111, first_name: "Alice" };
        fake.push({ update_id: id, message: { message_id: id, from: { ...alice, is_bot: false }, chat: { ...alice, type: "private" }, date: Math.floor(Date.now() / 1_000), text } } as { update_id: number });
      },
      close: () => fake.close(),
    };
  },
  WeChat: async (dir) => {
    const fake = await fakeWeChat();
    let written = 0;
    return {
      port: portOf(fake.url),
      channel: (port) =>
        wechat({ id: "wechat", type: "wechat", secrets: secretsIn(dir, { WECHAT_TOKEN, WECHAT_BOT_ID: BOT_ID, WECHAT_USER_ID: WECHAT_ALICE, WECHAT_BASE_URL: `http://127.0.0.1:${port}` }) }, env(dir), fake.cdn),
      write: (text) => fake.push(textMessage(String(++written), text, { create_time_ms: Date.now() })),
      close: () => fake.close(),
    };
  },
  Email: async (dir) => {
    const server = await mailServer();
    const key = dkimKey();
    return {
      port: server.imapPort,
      channel: (port) =>
        emailChannel({ ...server.config(secretsIn(dir, { EMAIL_PASSWORD: PASSWORD })), imap: { host: "127.0.0.1", port, tls: false } }, env(dir), resolver({ "example.com": key.record })),
      write: async (text) => void server.deliver(await email({ from: "Alice <alice@example.com>", to: MAILBOX, subject: text, text }, { domain: "example.com", privateKey: key.privateKey })),
      close: () => server.close(),
    };
  },
};

async function gatewayOver(app: string) {
  const dir = mkdtempSync(join(tmpdir(), "pots-silent-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const line = await LINES[app]!(dir);
  cleanup.push(() => line.close());
  const relay = await Relay.to(line.port);
  cleanup.push(() => relay.close());
  const sql = await openDatabase(join(dir, "bot.sqlite"));
  const gateway = await Gateway.open(sql, { bot: "coworker", judge: () => undefined, settings: () => SETTINGS, fireTimer: async () => ({ submission: "timer" }), filesDir: FILES_DIR, print: () => {} });
  const clock = fastClock(relay);
  cleanup.push(async () => {
    let stopped = false;
    void gateway.stop().then(() => (stopped = true));
    await clock.until(() => stopped, 5, "the gateway's stop");
    clock.end();
    await sql.close();
  });
  const start = () => gateway.start({ name: "Coworker", isWorkingOn: () => false, deliver: async () => ({ submission: "s" }), responsibilities: async () => "" }, [line.channel(relay.port)]);
  const texts = async () => (await sql.all<{ text: string }>("SELECT text FROM gw_events WHERE kind = 'message' ORDER BY id")).map(({ text }) => /before|meanwhile|after/.exec(text)?.[0]);
  const changes = async () => (await sql.all<{ text: string }>("SELECT text FROM gw_events WHERE kind = 'connection' ORDER BY id")).map(({ text }) => text);
  const connected = () => gateway.channels.length > 0 && gateway.downChannels.length === 0;
  const hears = (text: string, minutes: number) => clock.until(async () => (await texts()).includes(text), minutes, `hearing "${text}"`);
  return { clock, relay, line, start, texts, changes, connected, hears };
}

async function connectedOver(app: string) {
  const over = await gatewayOver(app);
  const { clock, line, start, connected, hears } = over;
  void start();
  await clock.until(connected, 1, "the first connection");
  await line.write("before");
  await hears("before", 5);
  return over;
}

async function comesBack({ clock, line, connected, hears, texts, changes }: Awaited<ReturnType<typeof gatewayOver>>, minutes: number) {
  await clock.until(async () => (await texts()).includes("meanwhile") && connected(), minutes, "coming back");
  await line.write("after");
  await hears("after", 5);
  expect(await texts()).toEqual(["before", "meanwhile", "after"]);
  expect((await changes()).filter((text) => text.startsWith("disconnected"))).not.toEqual([]);
}

describe.each(Object.keys(LINES))("%s comes back by itself", (app) => {
  it("after the connection drops", { timeout: 60_000 }, async () => {
    const over = await connectedOver(app);
    over.relay.cut();
    await over.line.write("meanwhile");
    await comesBack(over, 10);
  });

  it("after the path goes silent with no close", { timeout: 60_000 }, async () => {
    const over = await connectedOver(app);
    over.relay.silence();
    await over.line.write("meanwhile");
    await comesBack(over, 15);
  });

  const unanswered = ["Slack", "Discord", "Feishu", "Teams"].includes(app) ? (["nothing", "all but WebSocket handshakes"] as const) : (["nothing"] as const);

  it.each(unanswered)("after a reconnect that is not answered until the gateway started the channel again: the server answers %s", { timeout: 90_000 }, async (answers) => {
    const over = await connectedOver(app);
    over.relay.answers = answers;
    over.relay.cut();
    await over.line.write("meanwhile");
    await over.clock.until(async () => (await over.changes()).some((text) => text.startsWith("disconnected")), 5, "the loss");
    const hung = Date.now();
    await over.clock.until(() => Date.now() - hung > 8 * 60_000, 9, "eight minutes");
    over.relay.answers = "all";
    await comesBack(over, 15);
  });

  it.each(unanswered)("after a first start that is never answered: the server answers %s", { timeout: 60_000 }, async (answers) => {
    const over = await gatewayOver(app);
    over.relay.answers = answers;
    void over.start();
    const begun = Date.now();
    await over.clock.until(() => Date.now() - begun > 180_000, 4, "three minutes");
    expect(over.connected()).toBe(false);
    over.relay.answers = "all";
    await over.clock.until(over.connected, 15, "the connection");
    await over.line.write("after");
    await over.hears("after", 5);
    expect((await over.changes()).filter((text) => /^(not connected|disconnected)/.test(text))).not.toEqual([]);
  });
});
