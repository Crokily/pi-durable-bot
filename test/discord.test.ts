import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import { DiscordChannel } from "../src/channels/discord/index.ts";
import { type ChannelSink, type ConnectionChange, type Happening, MAY_HAVE_BEEN_SENT, NotSent } from "../src/core/channel.ts";
import { MessageLog } from "../src/gateway/log.ts";
import { FakeDiscord, Reply } from "./support/discord.ts";
import { trackPresses } from "./support/buttons.ts";
import { TEST_MS, WAIT_MS } from "./support/limits.ts";
import { missedSince } from "./support/missed.ts";

const BOT = { id: "100", username: "pots", global_name: "Pots", discriminator: "0", avatar: null, bot: true };
const ALICE = { id: "200", username: "alice", global_name: "Alice", discriminator: "0", avatar: null };
const BOB = { id: "201", username: "bob", global_name: null, discriminator: "0", avatar: null };
const TIME = "2026-11-05T01:00:00.000000+00:00";

const role = (id: string, name: string, managed = false) => ({ id, name, color: 0, hoist: false, position: 1, permissions: "0", managed, mentionable: true, flags: 0 });
const member = (roles: string[] = []) => ({ roles, nick: null, joined_at: TIME, deaf: false, mute: false, flags: 0 });
const textChannel = (id: string, name: string, type = 0, last_message_id: string | null = null) => ({
  id,
  type,
  name,
  position: 0,
  parent_id: null,
  permission_overwrites: [],
  last_message_id,
});
const thread = (id: string, parent: string, name: string, type = 11) => ({
  id,
  type,
  name,
  guild_id: "10",
  parent_id: parent,
  owner_id: ALICE.id,
  thread_metadata: { archived: false, auto_archive_duration: 1440, archive_timestamp: TIME, locked: false },
  message_count: 1,
  member_count: 1,
});

const GUILD = {
  id: "10",
  name: "Lab",
  icon: null,
  owner_id: ALICE.id,
  joined_at: TIME,
  large: false,
  unavailable: false,
  member_count: 3,
  features: [],
  emojis: [],
  stickers: [],
  presences: [],
  voice_states: [],
  stage_instances: [],
  guild_scheduled_events: [],
  roles: [role("10", "@everyone"), role("30", "Pots", true), role("31", "Team")],
  members: [{ ...member(["30"]), user: BOT }],
  channels: [textChannel("20", "general"), textChannel("21", "ideas", 15)],
  threads: [],
};

function message(fields: Record<string, unknown>) {
  return {
    id: "501",
    channel_id: "20",
    guild_id: "10",
    channel_type: 0,
    type: 0,
    content: "hello",
    author: ALICE,
    member: member(),
    mentions: [],
    mention_roles: [],
    mention_everyone: false,
    attachments: [],
    embeds: [],
    components: [],
    timestamp: TIME,
    edited_timestamp: null,
    tts: false,
    pinned: false,
    flags: 0,
    ...fields,
  };
}

function memorySink(
  options: {
    places?: string[];
    fail?: (id: string) => boolean;
    forms?: Record<string, Record<string, unknown>>;
    sending?: (place: string) => void;
    log?: Map<string, unknown>;
  } = {},
) {
  const events: { id: string; raw: any }[] = [];
  const logs: string[] = [];
  const changes: ConnectionChange[] = [];
  const forms = new Map(Object.entries(options.forms ?? {}));
  const sink: ChannelSink = {
    receive: async (id, raw) => {
      if (options.fail?.(id)) throw new Error("database is locked");
      if (!events.some((event) => event.id === id)) events.push({ id, raw: JSON.parse(JSON.stringify(raw)) });
    },
    store: (id, raw) => sink.receive(id, raw) as Promise<void>,
    connection: (change) => void changes.push(change),
    firstStart: true,
    logged: async (message) => (options.log?.has(message) ? [options.log.get(message)] : []),
    sending: async (place) => options.sending?.(place),
    threads: async () => [],
    places: async () => options.places ?? [],
    form: async (name) => structuredClone(forms.get(name)),
    formOpened: async () => {},
    formOpening: async () => undefined,
    log: (text, data) => logs.push(`${text} ${JSON.stringify(data ?? {})}`),
  };
  return { sink, events, logs, forms, changes };
}

const DISCORD_EPOCH = 1420070400000n;
const snowflake = (ms: number) => String((BigInt(ms) - DISCORD_EPOCH) << 22n);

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

async function connect(options: Parameters<typeof memorySink>[0] & { token?: string } = {}) {
  const fake = await FakeDiscord.start();
  const dir = mkdtempSync(join(tmpdir(), "pots-discord-"));
  writeFileSync(join(dir, "discord.env"), `DISCORD_BOT_TOKEN=${options.token ?? "test-token"}\n`);
  const channel = new DiscordChannel("discord", join(dir, "discord.env"), { botDir: dir, botName: "Pots", log: () => {} }, fake.api);
  cleanup.push(async () => {
    await channel.stop();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  });
  fake.guilds = ["10"];
  fake.onReady = () => fake.dispatch("GUILD_CREATE", GUILD);
  let posted = 900;
  fake.route("POST", "/channels/(\\d+)/messages", (request, match) =>
    message({
      id: String(++posted), channel_id: match[1], author: BOT, content: request.body.content, nonce: request.body.nonce, components: request.body.components ?? [],
      channel_type: undefined, guild_id: undefined,
    }),
  );
  const log = options.log ?? new Map<string, unknown>();
  const { sink, events, logs, changes } = memorySink({ ...options, log });
  await channel.start(sink);
  const known = new Map([...GUILD.channels, ...GUILD.threads].map((channel) => [channel.id, { ...channel, guild_id: GUILD.id }]));
  fake.route("GET", "/channels/(\\d+)", (_request, match) => known.get(match[1]!) ?? new Reply(404, { message: "Unknown Channel", code: 10003 }));
  const gateway = async (packets: [string, unknown][], stored = packets.length) => {
    const before = events.length;
    for (const [t, d] of packets) fake.dispatch(t, d);
    await until(() => events.length >= before + stored);
    return events.slice(before);
  };
  const translate = async (raw: unknown): Promise<Happening[]> => channel.translate(raw);
  const logInOrder = async (raws: unknown[]): Promise<Happening[]> => {
    const happenings: Happening[] = [];
    for (const raw of raws) {
      const [happening] = await translate(raw);
      if (happening?.message && ["message", "edit", "update"].includes(happening.kind)) log.set(happening.message, happening.raw);
      happenings.push(happening!);
    }
    return happenings;
  };
  return { fake, channel, sink, events, logs, changes, gateway, translate, logInOrder, dir };
}

const INTERACTION_TOKEN = "aW50ZXJhY3Rpb24tdG9rZW4tdGhhdC1tdXN0LW5vdC1sZWFr";

function interaction(id: string, type: number) {
  return {
    id,
    application_id: "100",
    type,
    token: INTERACTION_TOKEN,
    version: 1,
    guild_id: "10",
    channel_id: "20",
    channel: { id: "20", type: 0, name: "general", guild_id: "10" },
    member: { ...member(), user: ALICE, permissions: "0" },
    app_permissions: "0",
    locale: "en-US",
    entitlements: [],
    authorizing_integration_owners: { 0: "10" },
    context: 0,
    attachment_size_limit: 10_485_760,
  };
}

function componentClick(id: string, customId: string, on: ReturnType<typeof message>) {
  return { ...interaction(id, 3), message: on, data: { custom_id: customId, component_type: 2 } };
}

describe("Discord channel", () => {
  it("connects through the gateway and stores events in Discord's order, its own messages too", async () => {
    const { fake, channel, gateway, translate } = await connect();
    expect(channel.me).toEqual({ address: "discord:@100", name: "Pots", bot: true });
    expect(fake.requested("GET", "/gateway/bot")[0]!.auth).toBe("Bot test-token");

    const stored = await gateway([
      ["MESSAGE_CREATE", message({ id: "501", content: "first" })],
      ["MESSAGE_CREATE", message({ id: "502", author: BOT, content: "mine", nonce: "abc" })],
      ["MESSAGE_CREATE", message({ id: "503", content: "third" })],
    ], 3);
    expect(stored.map((event) => event.raw.d.id)).toEqual(["501", "502", "503"]);
    expect(stored[0]!.id).toBe("MESSAGE_CREATE:session-1:3");
    const mine = (await translate(stored[1]!.raw))[0]!;
    expect(mine).toMatchObject({ kind: "message", fromMe: true, person: { address: "discord:@100" }, text: "mine" });
  });

  it("tries a failed store again, and the events after it wait for it", async () => {
    let failures = 1;
    const { gateway, logs } = await connect({ fail: (id) => id.startsWith("MESSAGE_CREATE") && failures-- > 0 });
    const stored = await gateway([
      ["MESSAGE_CREATE", message({ id: "501", content: "first" })],
      ["MESSAGE_CREATE", message({ id: "502", content: "second" })],
    ]);
    expect(stored.map((event) => event.raw.d.id)).toEqual(["501", "502"]);
    expect(logs.filter((line) => line.startsWith("gateway event not stored"))).toEqual([expect.stringContaining('"attempt":1')]);
  });

  it("stores the events it already took before it stops, and gives up a failing one then", async () => {
    const { fake, channel, sink, events, logs } = await connect();
    const receive = sink.receive;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    sink.receive = async (id, raw) => {
      if ((raw as any).d.id === "501") await held;
      if ((raw as any).d.id === "503") throw new Error("database is locked");
      return receive(id, raw);
    };
    for (const id of ["501", "502", "503"]) fake.dispatch("MESSAGE_CREATE", message({ id }));
    await sleep(200);
    const stopping = channel.stop();
    release();
    await stopping;
    expect(events.map((event) => event.raw.d.id)).toEqual(["501", "502"]);
    expect(logs.filter((line) => line.includes('"event":"MESSAGE_CREATE:session-1:5"')).at(-1)).toContain("gateway event not stored, and the channel stopped");
  });

  it("keeps a thread message's addresses when the thread cannot be looked up later", async () => {
    const first = await connect();
    const [, inThread, reaction] = await first.gateway([
      ["THREAD_CREATE", { ...thread("600", "20", "Release plan"), newly_created: true }],
      ["MESSAGE_CREATE", message({ id: "601", channel_id: "600", channel_type: 11 })],
      ["MESSAGE_REACTION_ADD", { user_id: ALICE.id, channel_id: "600", message_id: "601", guild_id: "10", member: { ...member(), user: ALICE }, emoji: { id: null, name: "👍" }, burst: false, type: 0 }],
    ]);
    expect(inThread!.raw.parent).toBe("20");
    expect(reaction!.raw.parent).toBe("20");
    const second = await connect();
    expect(await second.translate(inThread!.raw)).toMatchObject([{ message: "discord:#20/600/601", thread: "discord:#20/600", place: { address: "discord:#20" } }]);
    expect(await second.translate(reaction!.raw)).toMatchObject([{ message: "discord:#20/600/601", thread: "discord:#20/600" }]);
    expect(second.fake.requested("GET", "/channels/600")).toEqual([]);
  });

  it("translates a channel message: names for mentions, files, and who it mentions", async () => {
    const { gateway, translate } = await connect();
    const attachment = { id: "77", filename: "plan.png", content_type: "image/png", size: 1234, url: "https://cdn.discordapp.com/attachments/20/77/plan.png?ex=1&is=2&hm=3" };
    const [event] = await gateway([
      [
        "MESSAGE_CREATE",
        message({
          content: "hi <@100> and <@!201>, see <#20>",
          mentions: [{ ...BOT, member: member(["30"]) }, BOB],
          attachments: [attachment],
        }),
      ],
    ]);
    const [happening] = await translate(event!.raw);
    expect(happening).toEqual({
      kind: "message",
      at: Date.parse(TIME),
      place: { address: "discord:#20", kind: "channel", name: "Lab #general", description: "" },
      message: "discord:#20/501",
      person: { address: "discord:@200", name: "Alice", bot: false },
      fromMe: false,
      mentionsMe: true,
      text: "hi @Pots and @bob, see #general",
      mentions: ["discord:@100", "discord:@201"],
      files: [{ name: "plan.png", type: "image/png", url: attachment.url, size: 1234 }],
      raw: event!.raw.d,
    });
  });

  it("counts a mention of the bot's role as a mention of the bot, and names roles", async () => {
    const { gateway, translate } = await connect();
    const events = await gateway([
      ["MESSAGE_CREATE", message({ id: "501", content: "<@&30> can you look?", mention_roles: ["30"] })],
      ["MESSAGE_CREATE", message({ id: "502", content: "<@&31> standup", mention_roles: ["31"] })],
    ]);
    const [own] = await translate(events[0]!.raw);
    const [other] = await translate(events[1]!.raw);
    expect(own).toMatchObject({ text: "@Pots can you look?", mentionsMe: true, mentions: [] });
    expect(other).toMatchObject({ text: "@Team standup", mentionsMe: false });
  });

  it("puts a message in a thread under the thread's first message, in the channel's place", async () => {
    const { gateway, translate } = await connect();
    const events = await gateway([
      ["MESSAGE_CREATE", message({ id: "600", content: "release plan?" })],
      ["THREAD_CREATE", { ...thread("600", "20", "Release plan"), newly_created: true }],
      ["MESSAGE_CREATE", message({ id: "601", channel_id: "600", channel_type: 11, content: "in the thread" })],
      ["THREAD_CREATE", { ...thread("800", "21", "New idea"), newly_created: true }],
      ["MESSAGE_CREATE", message({ id: "800", channel_id: "800", channel_type: 11, content: "the post itself" })],
    ]);
    const [root, created, reply, , post] = await Promise.all(events.map(async (event) => (await translate(event.raw))[0]!));
    expect(root).toMatchObject({ message: "discord:#20/600", place: { address: "discord:#20" } });
    expect(root!.thread).toBeUndefined();
    expect(created).toMatchObject({ kind: "system", thread: "discord:#20/600", threadName: "Release plan", person: { address: "discord:@200" }, text: 'started the thread "Release plan"', fromMe: false });
    expect(reply).toMatchObject({
      kind: "message",
      place: { address: "discord:#20", name: "Lab #general" },
      message: "discord:#20/600/601",
      thread: "discord:#20/600",
      threadName: "Release plan",
      threadRoot: "discord:#20/600",
    });
    expect(post).toMatchObject({ place: { address: "discord:#21", name: "Lab #ideas", kind: "forum" }, message: "discord:#21/800", thread: "discord:#21/800", threadName: "New idea" });
    const [renamed] = await gateway([["THREAD_UPDATE", { ...thread("600", "20", "Release plan, v2") }]]);
    expect(await translate(renamed!.raw)).toMatchObject([{ kind: "system", thread: "discord:#20/600", threadName: "Release plan, v2" }]);
  });

  it("gives the message a reply answers, the channel's topic, and whether a person is a bot", async () => {
    const { fake, gateway, translate } = await connect();
    fake.route("GET", "/channels/22", () => ({ ...textChannel("22", "releases"), guild_id: "10", topic: "Where we ship" }));
    const answered = message({ id: "700", channel_id: "22", content: "v2 is out", attachments: [{ id: "1", filename: "notes.txt", url: "https://cdn.discordapp.com/notes.txt" }] });
    const fromBot = message({ id: "702", channel_id: "22", author: BOT, content: "shall I ship v3?" });
    const reference = (id: string) => ({ message_id: id, channel_id: "22", guild_id: "10" });
    const events = await gateway([
      ["MESSAGE_CREATE", answered],
      ["MESSAGE_CREATE", message({ id: "701", channel_id: "22", type: 19, author: { ...BOB, bot: true }, content: "congrats", message_reference: reference("700"), referenced_message: answered })],
      ["MESSAGE_CREATE", message({ id: "703", channel_id: "22", type: 19, content: "yes", message_reference: reference("702"), referenced_message: fromBot })],
    ]);
    const [first, reply, toBot] = await Promise.all(events.map(async (event) => (await translate(event.raw))[0]!));
    expect(first).toMatchObject({ place: { address: "discord:#22", description: "Where we ship" }, person: { address: "discord:@200", bot: false } });
    expect(first!.replyTo).toBeUndefined();
    expect(first!.nested).toBeUndefined();
    expect(reply).toMatchObject({ message: "discord:#22/701", replyTo: "discord:#22/700", person: { address: "discord:@201", bot: true } });
    expect(reply!.thread).toBeUndefined();
    expect((reply!.raw as { referenced_message: unknown }).referenced_message).toEqual(answered);
    expect(reply!.nested).toEqual({
      person: "discord:@200",
      raw: { ...(reply!.raw as object), referenced_message: { id: "700", channel_id: "22", guild_id: "10", type: 0, timestamp: answered.timestamp, author: ALICE } },
    });
    expect(toBot!.nested).toBeUndefined();
    expect(reply!.quote).toEqual({ author: "Alice", text: "v2 is out" });
    expect(toBot!.quote).toEqual({ author: "Pots", text: "shall I ship v3?" });
  });

  it("marks a forward, a reply to a deleted message and link previews, and names people by their own name, not a server's nickname", async () => {
    const { gateway, translate } = await connect();
    const events = await gateway([
      ["MESSAGE_CREATE", message({ id: "710", content: "", message_reference: { type: 1, message_id: "9", channel_id: "99" }, message_snapshots: [{ message: { content: "the plan" } }] })],
      ["MESSAGE_CREATE", message({ id: "711", type: 19, content: "?", message_reference: { message_id: "700", channel_id: "20" }, referenced_message: null })],
      [
        "MESSAGE_CREATE",
        message({
          id: "712",
          content: "look https://example.com/a",
          member: { ...member(), nick: "Ally" },
          embeds: [{ type: "article", url: "https://example.com/a", provider: { name: "Example" }, title: "A", description: "About A" }, { type: "rich", title: "a card" }],
        }),
      ],
    ]);
    const [forward, toDeleted, linked] = await Promise.all(events.map(async (event) => (await translate(event.raw))[0]!));
    expect(forward).toMatchObject({ forwardedFrom: "", text: "the plan" });
    expect(forward!.quote).toBeUndefined();
    expect(toDeleted).toMatchObject({ replyTo: "discord:#20/700", quote: { deleted: true } });
    expect(linked).toMatchObject({
      person: { address: "discord:@200", name: "Alice" },
      previews: [{ url: "https://example.com/a", site: "Example", title: "A", text: "About A" }],
    });
    const { embeds: _embeds, attachments: _attachments, ...withoutEmbeds } = message({ id: "713", pinned: true });
    const updates = await gateway([
      ["MESSAGE_UPDATE", message({ id: "712", content: "look https://example.com/a", embeds: [] })],
      ["MESSAGE_UPDATE", withoutEmbeds],
    ]);
    const [cleared, untouched] = await Promise.all(updates.map(async (event) => (await translate(event.raw))[0]!));
    expect(cleared!.previews).toEqual([]);
    expect(untouched).toMatchObject({ message: "discord:#20/713" });
    expect(untouched!.previews).toBeUndefined();
    expect(cleared!.files).toEqual([]);
    expect(untouched!.files).toBeUndefined();
  });

  it("makes a server's welcome message a join, once, and leaves out the bot's own", async () => {
    const { gateway, translate } = await connect();
    const [mine, alice] = await gateway([
      ["MESSAGE_CREATE", message({ id: "510", type: 7, author: BOT, content: "" })],
      ["MESSAGE_CREATE", message({ id: "511", type: 7, author: ALICE, content: "" })],
    ]);
    expect(await translate(mine!.raw)).toEqual([]);
    expect(await translate(alice!.raw)).toEqual([
      expect.objectContaining({ kind: "join", place: expect.objectContaining({ address: "discord:#20" }), person: expect.objectContaining({ address: "discord:@200" }), fromMe: false }),
    ]);
    expect(await translate({ source: "history", message: alice!.raw.d })).toEqual([]);
  });

  it("logs other system messages as system events in words, and a pin as about the pinned message", async () => {
    const { gateway, translate } = await connect();
    const events = await gateway([
      ["MESSAGE_CREATE", message({ id: "520", type: 6, content: "", message_reference: { channel_id: "20", message_id: "501" } })],
      ["MESSAGE_CREATE", message({ id: "521", type: 4, content: "launch-room" })],
      ["MESSAGE_CREATE", message({ id: "522", type: 25, content: "joined Gold" })],
      ["THREAD_UPDATE", { ...thread("600", "20", "Release plan"), thread_metadata: { archived: true } }],
    ]);
    const [pin, renamed, other, archived] = await Promise.all(events.map(async (event) => (await translate(event.raw))[0]!));
    expect(pin).toEqual(
      expect.objectContaining({ kind: "system", place: expect.objectContaining({ address: "discord:#20" }), message: "discord:#20/501", person: expect.objectContaining({ address: "discord:@200" }), fromMe: false, text: "pinned a message" }),
    );
    expect(renamed).toMatchObject({ kind: "system", message: "discord:#20/521", text: 'changed the channel\'s name to "launch-room"' });
    expect(other).toMatchObject({ kind: "system", text: "Discord system message RoleSubscriptionPurchase: joined Gold" });
    expect(archived).toMatchObject({ kind: "system", thread: "discord:#20/600", text: 'the thread "Release plan" was archived' });
    expect(await translate({ source: "history", message: events[0]!.raw.d })).toEqual([]);
  });

  it("leaves out the system message of a thread start, which THREAD_CREATE logs", async () => {
    const { gateway, translate } = await connect();
    const [started] = await gateway([["MESSAGE_CREATE", message({ id: "512", type: 18, author: BOT, content: "Release plan" })]]);
    expect(await translate(started!.raw)).toEqual([]);
    expect(await translate({ source: "history", message: started!.raw.d })).toEqual([]);
  });

  it("translates a DM, with the person as the place's name", async () => {
    const { fake, gateway, translate } = await connect();
    fake.route("GET", "/channels/700", () => ({ id: "700", type: 1, last_message_id: "701", recipients: [ALICE] }));
    const [event] = await gateway([["MESSAGE_CREATE", message({ id: "701", channel_id: "700", channel_type: 1, guild_id: undefined, member: undefined, content: "psst" })]]);
    expect(await translate(event!.raw)).toMatchObject([
      { kind: "message", place: { address: "discord:#700", kind: "dm", name: "Alice" }, message: "discord:#700/701", person: { name: "Alice" }, text: "psst" },
    ]);
  });

  it("translates an edit once, an update, a delete and reactions", async () => {
    const { fake, gateway, logInOrder } = await connect();
    fake.route("GET", "/users/201", () => BOB);
    const edited = "2026-11-05T01:05:00.000000+00:00";
    const events = await gateway(
      [
        ["MESSAGE_CREATE", message({ content: "see https://example.com" })],
        ["MESSAGE_UPDATE", message({ content: "see https://example.com/new", edited_timestamp: edited })],
        ["MESSAGE_UPDATE", message({ content: "see https://example.com/new", edited_timestamp: edited, embeds: [{ type: "link", url: "https://example.com/new" }] })],
        ["MESSAGE_UPDATE", message({ id: "502", content: "pinned now", pinned: true })],
        ["MESSAGE_REACTION_ADD", { user_id: ALICE.id, channel_id: "20", message_id: "501", guild_id: "10", member: { ...member(), user: ALICE }, emoji: { id: null, name: "👍" }, burst: false, type: 0 }],
        ["MESSAGE_REACTION_REMOVE", { user_id: BOB.id, channel_id: "20", message_id: "501", guild_id: "10", emoji: { id: "900", name: "blob", animated: false }, burst: false, type: 0 }],
        ["MESSAGE_DELETE", { id: "501", channel_id: "20", guild_id: "10" }],
      ],
    );
    const [, edit, preview, update, added, removed, deleted] = await logInOrder(events.map((event) => event.raw));
    expect(edit).toMatchObject({ kind: "edit", at: Date.parse(edited), message: "discord:#20/501", text: "see https://example.com/new", person: { name: "Alice" } });
    expect(preview).toMatchObject({ kind: "update", message: "discord:#20/501", previews: [{ url: "https://example.com/new" }] });
    expect(update).toMatchObject({ kind: "update", message: "discord:#20/502", fromMe: false });
    expect(update!.person).toBeUndefined();
    expect(added).toMatchObject({ kind: "reaction_added", message: "discord:#20/501", person: { address: "discord:@200" }, text: "👍", fromMe: false });
    expect(removed).toMatchObject({ kind: "reaction_removed", person: { address: "discord:@201", name: "bob" }, text: "<:blob:900>" });
    expect(deleted).toMatchObject({ kind: "delete", message: "discord:#20/501", place: { address: "discord:#20" }, fromMe: false });
  });

  it("logs one edit, and each later update of the edited message, such as its link preview, as an update, also after a restart", async () => {
    const log = new Map<string, unknown>();
    const first = await connect({ log });
    const edited = "2026-12-19T10:17:31.906232+00:00";
    const preview = { type: "link", url: "https://example.com/new", title: "New" };
    const events = await first.gateway([
      ["MESSAGE_UPDATE", message({ content: "see https://example.com/new", edited_timestamp: edited, embeds: [] })],
      ["MESSAGE_UPDATE", message({ content: "see https://example.com/new", edited_timestamp: "2026-12-19T10:17:31.906000+00:00", embeds: [preview] })],
    ]);
    const [edit, update] = await first.logInOrder(events.map((event) => event.raw));
    expect(edit).toMatchObject({ kind: "edit", at: Date.parse(edited), message: "discord:#20/501", previews: [] });
    expect(update).toMatchObject({ kind: "update", message: "discord:#20/501", previews: [{ url: "https://example.com/new", title: "New" }] });
    await first.channel.stop();
    const again = await connect({ log });
    const [hidden] = await again.gateway([["MESSAGE_UPDATE", message({ content: "see https://example.com/new", edited_timestamp: "2026-12-19T10:17:31.906000+00:00", embeds: [], flags: 4 })]]);
    expect(await again.logInOrder([hidden!.raw])).toMatchObject([{ kind: "update", message: "discord:#20/501", previews: [] }]);
  });

  it("logs the changes Discord sends unasked, and what it does not know, by Discord's name, with where and who", async () => {
    const { fake, gateway, translate } = await connect();
    const pinned = { guild_id: "10", channel_id: "20", last_pin_timestamp: "2026-12-19T10:17:31+00:00" };
    const role = { guild_id: "10", role: { id: "70", name: "ops", permissions: "0", position: 1, color: 0, hoist: false, managed: false, mentionable: true, flags: 0 } };
    await gateway([["THREAD_CREATE", thread("600", "20", "Release plan")]]);
    const events = await gateway([
      ["CHANNEL_UPDATE", { ...textChannel("20", "general"), guild_id: "10", topic: "new topic" }],
      ["CHANNEL_PINS_UPDATE", pinned],
      ["GUILD_ROLE_UPDATE", role],
      ["GUILD_UPDATE", { id: "10", name: "Lab", roles: [role.role], emojis: [] }],
      ["GUILD_DELETE", { id: "10", unavailable: true }],
      ["THREAD_MEMBERS_UPDATE", { id: "600", guild_id: "10", member_count: 2, removed_member_ids: ["100"] }],
      ["MESSAGE_REACTION_REMOVE_ALL", { channel_id: "20", message_id: "501", guild_id: "10" }],
      ["ENTITLEMENT_CREATE", { id: "80", sku_id: "81", application_id: "100", user_id: "100", type: 8, deleted: false }],
      ["SOMETHING_NEW", { channel_id: "20", guild_id: "10", detail: "x" }],
      ["CHANNEL_DELETE", { ...textChannel("21", "ideas", 15), guild_id: "10" }],
    ]);
    const happenings = (await Promise.all(events.map((event) => translate(event.raw)))).flat();
    expect(happenings.map((h) => [h.kind, h.text, h.place?.address, h.message ?? h.thread, h.person?.address])).toEqual([
      ["state", "CHANNEL_UPDATE", "discord:#20", undefined, undefined],
      ["state", "CHANNEL_PINS_UPDATE", "discord:#20", undefined, undefined],
      ["state", "GUILD_ROLE_UPDATE, server 10", undefined, undefined, undefined],
      ["state", "GUILD_UPDATE, server 10", undefined, undefined, undefined],
      ["state", "GUILD_DELETE, server 10", undefined, undefined, undefined],
      ["state", "THREAD_MEMBERS_UPDATE", "discord:#20", "discord:#20/600", undefined],
      ["state", "MESSAGE_REACTION_REMOVE_ALL", "discord:#20", "discord:#20/501", undefined],
      ["state", "ENTITLEMENT_CREATE", undefined, undefined, "discord:@100"],
      ["state", "SOMETHING_NEW", "discord:#20", undefined, undefined],
      ["state", "CHANNEL_DELETE", "discord:#21", undefined, undefined],
    ]);
    expect(happenings.at(-1)!.place).toEqual({ address: "discord:#21", kind: "forum" });
    expect(fake.requested("GET", "/channels/\\d+")).toEqual([]);
    expect(happenings[2]!.raw).toEqual(role);
    expect(happenings[3]!.raw).toEqual({ id: "10", name: "Lab" });
  });

  it("stores the bot being added to and removed from a server, not the state of a server it is in", async () => {
    const { gateway, translate } = await connect();
    const events = await gateway(
      [
        ["GUILD_CREATE", GUILD],
        ["GUILD_CREATE", { ...GUILD, id: "11", name: "Shop", members: [], channels: [textChannel("40", "sales")] }],
        ["GUILD_DELETE", { id: "11" }],
      ],
      2,
    );
    expect(events.map((event) => event.raw.t)).toEqual(["GUILD_CREATE", "GUILD_DELETE"]);
    expect(events[0]!.raw.d.channels).toBeUndefined();
    expect(await translate(events[0]!.raw)).toMatchObject([{ kind: "join", person: { address: "discord:@100" }, fromMe: false, text: 'added to the server "Shop" (ID 11)' }]);
    expect(await translate(events[1]!.raw)).toMatchObject([{ kind: "leave", fromMe: false, text: "removed from the server (ID 11)" }]);
  });

  it("stores an interaction, then tells Discord the answer comes later", async () => {
    const { fake, gateway, translate } = await connect();
    fake.route("POST", "/interactions/950/tok/callback", () => undefined);
    const [event] = await gateway([
      [
        "INTERACTION_CREATE",
        {
          id: "950",
          application_id: "100",
          type: 2,
          token: "tok",
          version: 1,
          guild_id: "10",
          channel_id: "20",
          channel: { id: "20", type: 0, name: "general", guild_id: "10" },
          member: { ...member(), user: ALICE, permissions: "0" },
          app_permissions: "0",
          locale: "en-US",
          entitlements: [],
          authorizing_integration_owners: { 0: "10" },
          context: 0,
          attachment_size_limit: 10_485_760,
          data: { id: "960", name: "ask", type: 1, options: [{ name: "question", type: 3, value: "why?" }] },
        },
      ],
    ]);
    await until(() => fake.requested("POST", "/interactions/950/tok/callback").length === 1);
    const callback = fake.requested("POST", "/interactions/950/tok/callback")[0]!;
    expect(callback.body).toEqual({ type: 5 });
    expect(callback.auth).toBeUndefined();
    expect(await translate(event!.raw)).toMatchObject([
      { kind: "interaction", place: { address: "discord:#20" }, person: { address: "discord:@200" }, text: "/ask question: why?", fromMe: false },
    ]);
  });

  it("answers the first single-use press with the message update, the second with an ack", async () => {
    const { fake, gateway, translate, sink } = await connect();
    const presses = trackPresses(sink);
    fake.route("POST", "/interactions/(\\d+)/([\\w-]+)/callback", () => undefined);
    const test = { type: 2, style: 1, custom_id: "once:test", label: "Test" };
    const prod = { type: 2, style: 4, custom_id: "once:prod", label: "Production" };
    const more = { type: 2, style: 5, url: "https://example.com", label: "Details" };
    const text = { type: 10, content: "Where to?" };
    const asked = message({ id: "700", flags: 32768, author: BOT, components: [
      { type: 9, components: [text], accessory: test }, { type: 1, components: [prod, more] },
    ] });
    const clicks = await gateway([
      ["INTERACTION_CREATE", componentClick("961", "once:test", asked)],
      ["INTERACTION_CREATE", componentClick("962", "once:prod", asked)],
    ]);
    await until(() => fake.requested("POST", "/interactions/\\d+/[\\w-]+/callback").length === 2);
    expect(presses).toEqual(["discord:#20/700", "discord:#20/700"]);
    expect(fake.requested("POST", "/interactions/961/[\\w-]+/callback")[0]!.body).toEqual({ type: 7, data: { components: [
      { type: 9, components: [text], accessory: { ...test, disabled: true, label: "✓ Test — Alice" } },
      { type: 1, components: [{ ...prod, disabled: true }, more] },
    ] } });
    expect(fake.requested("POST", "/interactions/962/[\\w-]+/callback")[0]!.body).toEqual({ type: 6 });
    expect(await translate(clicks[0]!.raw)).toMatchObject([{ text: 'clicked button "Test" (custom_id test)', raw: { data: { custom_id: "once:test" } } }]);
  });

  it("cuts a pressed single-use button's label so that it keeps Discord's 80-character limit with the mark and the name", async () => {
    const { fake, gateway, sink } = await connect();
    trackPresses(sink);
    fake.route("POST", "/interactions/(\\d+)/([\\w-]+)/callback", () => undefined);
    const long = { type: 2, style: 1, custom_id: "once:long", label: "y".repeat(80) };
    await gateway([["INTERACTION_CREATE", componentClick("963", "once:long", message({ id: "701", author: BOT, components: [{ type: 1, components: [long] }] }))]]);
    await until(() => fake.requested("POST", "/interactions/963/[\\w-]+/callback").length === 1);
    const body = fake.requested("POST", "/interactions/963/[\\w-]+/callback")[0]!.body as { data: { components: { components: { label: string }[] }[] } };
    expect(body.data.components[0]!.components[0]!.label).toBe(`✓ ${"y".repeat(70)} — Alice`);
  });

  it("still acknowledges and logs the click if Discord refuses the message update", async () => {
    const { fake, gateway, translate, sink, logs } = await connect();
    trackPresses(sink);
    fake.route("POST", "/interactions/(\\d+)/([\\w-]+)/callback", ({ body }) => body.type === 7 ? new Reply(400, { code: 50035, message: "Invalid Form Body" }) : undefined);
    const asked = message({ author: BOT, components: [{ type: 1, components: [{ type: 2, style: 1, custom_id: "once:yes", label: "Yes" }] }] });
    const [click] = await gateway([["INTERACTION_CREATE", componentClick("963", "once:yes", asked)]]);
    await until(() => fake.requested("POST", "/interactions/963/[\\w-]+/callback").length === 2);
    expect(fake.requested("POST", "/interactions/963/[\\w-]+/callback").map((request) => request.body.type)).toEqual([7, 6]);
    expect(logs.join(" ")).toContain("buttons not changed");
    expect(logs.join(" ")).not.toContain(INTERACTION_TOKEN);
    expect(await translate(click!.raw)).toMatchObject([{ kind: "interaction", text: 'clicked button "Yes" (custom_id yes)' }]);
  });

  it("answers a click on a form: button with the stored form as its one first answer, and other clicks with later", async () => {
    const form = {
      title: "Deploy",
      custom_id: "deploy",
      components: [{ type: 18, label: "Why?", component: { type: 4, custom_id: "why", style: 2 } }],
    };
    const { fake, gateway, translate } = await connect({ forms: { deploy: form, slackish: { type: "modal", title: { type: "plain_text", text: "x" }, blocks: [] } } });
    fake.route("POST", "/interactions/(\\d+)/([\\w-]+)/callback", () => undefined);
    const components = [
      {
        type: 1,
        components: [
          { type: 2, style: 1, label: "Fill in", custom_id: "form:deploy:prod" },
          { type: 2, style: 2, label: "Test", custom_id: "deploy:test" },
          { type: 2, style: 2, label: "Ask", custom_id: "form:nope" },
          { type: 2, style: 2, label: "Slack one", custom_id: "form:slackish" },
        ],
      },
    ];
    const asked = message({ id: "700", author: BOT, content: "Where to?", components });
    const clicks = await gateway([
      ["INTERACTION_CREATE", componentClick("951", "form:deploy:prod", asked)],
      ["INTERACTION_CREATE", componentClick("952", "deploy:test", asked)],
      ["INTERACTION_CREATE", componentClick("953", "form:nope", asked)],
      ["INTERACTION_CREATE", componentClick("954", "form:slackish", asked)],
    ]);
    await until(() => fake.requested("POST", "/interactions/\\d+/[\\w-]+/callback").length === 4);
    const answers = Object.fromEntries(fake.requested("POST", "/interactions/\\d+/[\\w-]+/callback").map((request) => [request.path.split("/")[2], request.body]));
    expect(answers).toEqual({ "951": { type: 9, data: { ...form, custom_id: "form:deploy:prod" } }, "952": { type: 6 }, "953": { type: 6 }, "954": { type: 6 } });
    expect(clicks[0]!.raw.form).toEqual({ name: "deploy", extra: "prod", opened: true });
    expect(await translate(clicks[0]!.raw)).toMatchObject([
      { kind: "form_opened", place: { address: "discord:#20" }, message: "discord:#20/700", person: { address: "discord:@200" }, text: 'opened form deploy for them: clicked button "Fill in" (custom_id form:deploy:prod)' },
    ]);
    expect(await translate(clicks[1]!.raw)).toMatchObject([{ kind: "interaction", message: "discord:#20/700", text: 'clicked button "Test" (custom_id deploy:test)' }]);
    expect(await translate(clicks[2]!.raw)).toMatchObject([
      { kind: "interaction", text: 'clicked button "Ask" (custom_id form:nope), and no form opened: no form nope is stored (pots form list shows the forms)' },
    ]);
    expect(await translate(clicks[3]!.raw)).toMatchObject([
      { kind: "interaction", text: `clicked button "Slack one" (custom_id form:slackish), and no form opened: the form slackish is not a Discord modal's data (a title and components)` },
    ]);
  });

  it("sends choices as gray single-use buttons under the text, five to a row", async () => {
    const { fake, channel } = await connect();
    await channel.send("discord:#20", "发吗？", "s1", undefined, ["发", "改一下", "不发", "明天再说", "问问 Bob", "先发测试环境", "取消"]);
    const button = (label: string, n: number) => ({ type: 2, style: 2, label, custom_id: `once:choice:${n}` });
    expect(fake.requested("POST", "/channels/20/messages")[0]!.body).toEqual({
      content: "发吗？",
      nonce: expect.any(String),
      enforce_nonce: true,
      components: [
        { type: 1, components: [button("发", 1), button("改一下", 2), button("不发", 3), button("明天再说", 4), button("问问 Bob", 5)] },
        { type: 1, components: [button("先发测试环境", 6), button("取消", 7)] },
      ],
    });
  });

  it("says why choices cannot be buttons past Discord's 25 buttons of 80 characters", async () => {
    const { channel } = await connect();
    const many = Array.from({ length: 25 }, (_, index) => `choice ${index + 1}`);
    expect(channel.buttons("discord:#20", "Which?", many)).toBe(true);
    expect(channel.buttons("discord:@200", "Which?", ["好".repeat(80), "x".repeat(80)])).toBe(true);
    const why = "Discord shows at most 25 buttons of at most 80 characters";
    expect(channel.buttons("discord:#20", "Which?", [...many, "choice 26"])).toBe(why);
    expect(channel.buttons("discord:#20/501", "Which?", ["ok", "x".repeat(81)])).toBe(why);
  });

  it("wakes on the first press of a choice with its label, marks it, answers a later press with an ack, and keeps the whole text in the log", async () => {
    const { fake, channel, gateway, translate, sink } = await connect();
    const presses = trackPresses(sink);
    fake.route("POST", "/interactions/(\\d+)/([\\w-]+)/callback", () => undefined);
    const sql = await openDatabase(":memory:");
    cleanup.push(() => sql.close());
    const log = await Effect.runPromise(MessageLog.pipe(Effect.provide(MessageLog.layer(sql))));
    const apply = async (id: string, raw: unknown) => {
      await Effect.runPromise(log.addInbox("discord", id, raw));
      await Effect.runPromise(log.apply("discord", id, await translate(JSON.parse(JSON.stringify(raw)))));
    };
    const text = "v2 要发到正式环境吗？\n\n改了 3 处，加了 1 个迁移。";

    const sent = await channel.send("discord:#20", text, "s1", undefined, ["发", "改一下", "不发"]);
    const loggedText = async () => (await sql.get<{ text: string }>("SELECT text FROM gw_messages WHERE address = ?", sent.message))?.text;
    await apply("sent:s1", sent.raw);
    expect(await loggedText()).toBe(text);

    const posted = (sent.raw as { message: ReturnType<typeof message> }).message;
    const [first] = await gateway([
      ["INTERACTION_CREATE", componentClick("961", "once:choice:2", posted)],
      ["INTERACTION_CREATE", { ...componentClick("962", "once:choice:3", posted), member: { ...member(), user: BOB, permissions: "0" } }],
    ]);
    await until(() => fake.requested("POST", "/interactions/\\d+/[\\w-]+/callback").length === 2);
    expect(presses).toEqual([sent.message, sent.message]);
    expect(await translate(first!.raw)).toMatchObject([
      { kind: "interaction", message: sent.message, person: { address: "discord:@200", name: "Alice" }, text: 'clicked button "改一下" (custom_id choice:2)' },
    ]);
    const mark = fake.requested("POST", "/interactions/961/[\\w-]+/callback")[0]!.body;
    expect(mark).toEqual({ type: 7, data: { components: [{ type: 1, components: [
      { type: 2, style: 2, label: "发", custom_id: "once:choice:1", disabled: true },
      { type: 2, style: 2, label: "✓ 改一下 — Alice", custom_id: "once:choice:2", disabled: true },
      { type: 2, style: 2, label: "不发", custom_id: "once:choice:3", disabled: true },
    ] }] } });
    expect(fake.requested("POST", "/interactions/962/[\\w-]+/callback")[0]!.body).toEqual({ type: 6 });

    for (const edited_timestamp of [null, "2026-11-05T01:05:00.000000+00:00"]) {
      const [update] = await gateway([["MESSAGE_UPDATE", message({ ...posted, guild_id: "10", channel_type: 0, components: mark.data.components, edited_timestamp })]]);
      await apply(update!.id, update!.raw);
      expect(await loggedText()).toBe(text);
    }
  });

  it("makes no event of an autocomplete, which comes at every keystroke, and does not answer it", async () => {
    const { fake, gateway, translate } = await connect();
    fake.route("POST", "/interactions/(\\d+)/([\\w-]+)/callback", () => undefined);
    const [typed, sent] = await gateway([
      ["INTERACTION_CREATE", { ...interaction("980", 4), data: { id: "960", name: "deploy", type: 1, options: [{ name: "repo", type: 3, value: "po", focused: true }] } }],
      ["INTERACTION_CREATE", { ...interaction("981", 2), data: { id: "960", name: "deploy", type: 1, options: [{ name: "repo", type: 3, value: "pots" }] } }],
    ]);
    expect(await translate(typed!.raw)).toEqual([]);
    expect(await translate(sent!.raw)).toMatchObject([{ kind: "interaction", text: "/deploy repo: pots" }]);
    await until(() => fake.requested("POST", "/interactions/981/[\\w-]+/callback").length === 1);
    expect(fake.requested("POST", "/interactions/980/[\\w-]+/callback")).toEqual([]);
  });

  it("acknowledges a form's submission and gives its values, on the message of the button that opened it", async () => {
    const { fake, gateway, translate } = await connect();
    fake.route("POST", "/interactions/(\\d+)/([\\w-]+)/callback", () => undefined);
    const asked = message({ id: "700", author: BOT, content: "Where to?" });
    const [submitted] = await gateway([
      [
        "INTERACTION_CREATE",
        {
          ...interaction("960", 5),
          message: asked,
          data: {
            custom_id: "form:deploy:prod",
            components: [
              { type: 18, id: 1, component: { type: 4, id: 2, custom_id: "why", value: "the login fix\nand the logo" } },
              { type: 1, id: 3, components: [{ type: 4, id: 4, custom_id: "ticket", value: "" }] },
              { type: 18, id: 5, component: { type: 3, id: 6, custom_id: "env", values: ["prod"] } },
            ],
          },
        },
      ],
    ]);
    await until(() => fake.requested("POST", "/interactions/960/[\\w-]+/callback").length === 1);
    expect(fake.requested("POST", "/interactions/960/[\\w-]+/callback")[0]!.body).toEqual({ type: 6 });
    expect(await translate(submitted!.raw)).toEqual([
      expect.objectContaining({
        kind: "form",
        place: expect.objectContaining({ address: "discord:#20" }),
        message: "discord:#20/700",
        person: { address: "discord:@200", name: "Alice", bot: false },
        fromMe: false,
        text: ["submitted form deploy (custom_id form:deploy:prod, extra: prod)", "why: the login fix", "  and the logo", "ticket: (empty)", "env: value prod"].join("\n"),
      }),
    ]);
  });

  it("tells the bot at once, with Discord's answer and no token, when Discord refuses a form, and answers the click with later", async () => {
    const form = { title: "Deploy", components: [{ type: 18, label: "Why?", component: { type: 4, style: 2 } }] };
    const { fake, events, gateway, translate, logs } = await connect({ forms: { deploy: form } });
    const refusal = {
      code: 50035,
      message: "Invalid Form Body",
      errors: { data: { components: { 0: { component: { custom_id: { _errors: [{ code: "BASE_TYPE_REQUIRED", message: "This field is required" }] } } } } } },
    };
    fake.route("POST", "/interactions/(\\d+)/([\\w-]+)/callback", (request) => (request.body.type === 9 ? new Reply(400, refusal) : undefined));
    await gateway([["INTERACTION_CREATE", componentClick("970", "form:deploy", message({ id: "700", author: BOT, components: [] }))]]);
    await until(() => events.length === 2 && fake.requested("POST", "/interactions/970/[\\w-]+/callback").length === 2);
    expect(fake.requested("POST", "/interactions/970/[\\w-]+/callback").map((request) => request.body.type)).toEqual([9, 6]);
    expect(events[1]!.id).toBe("form-failed:970");
    const [failed] = await translate(events[1]!.raw);
    expect(failed).toMatchObject({ kind: "form", message: "discord:#20/700", person: { address: "discord:@200" } });
    expect(failed!.text).toBe(
      "the form deploy did not open after they clicked button (custom_id form:deploy). Discord said: Discord answered 400, code 50035: Invalid Form Body\n" +
        "data.components[0].component.custom_id[BASE_TYPE_REQUIRED]: This field is required",
    );
    expect(failed!.text).not.toContain(INTERACTION_TOKEN);
    expect(JSON.stringify(logs)).not.toContain(INTERACTION_TOKEN);
  });

  it("gives Discord's code and the fields it refused when it refuses a call, and never the token or the URL", async () => {
    const { fake, channel } = await connect();
    fake.route("POST", "/channels/20/messages", () =>
      new Reply(400, {
        code: 50035,
        message: "Invalid Form Body",
        errors: { components: { 0: { components: { 0: { custom_id: { _errors: [{ code: "BASE_TYPE_REQUIRED", message: "This field is required" }] } } } } } },
      }),
    );
    const refused = await channel
      .call("POST /channels/20/messages", { content: "Where to?", components: [{ type: 1, components: [{ type: 2, style: 1, label: "Test" }] }] })
      .then(() => undefined, (error: Error) => error.message);
    expect(refused).toBe("Discord answered 400, code 50035: Invalid Form Body\ncomponents[0].components[0].custom_id[BASE_TYPE_REQUIRED]: This field is required");
    const sent = await channel.send("discord:#20", "hello", "tool:1").then(() => undefined, (error: Error) => error.message);
    expect(sent).toContain("code 50035");
    fake.route("POST", `/webhooks/100/${INTERACTION_TOKEN}`, () => new Reply(404, { code: 10015, message: "Unknown Webhook" }));
    const hook = await channel.call(`POST /webhooks/100/${INTERACTION_TOKEN}`, { content: "late" }).then(() => undefined, (error: Error) => error.message);
    expect(hook).toBe("Discord answered 404, code 10015: Unknown Webhook");
    for (const text of [refused, sent, hook]) {
      expect(text).not.toContain("test-token");
      expect(text).not.toContain(INTERACTION_TOKEN);
    }
  });

  it("parses only its own addresses", async () => {
    const { channel } = await connect();
    expect(channel.owns("discord:#20")).toBe(true);
    expect(channel.owns("slack:#C1")).toBe(false);
    expect(channel.placeOf("discord:#20")).toBe("discord:#20");
    expect(channel.placeOf("discord:#20/501")).toBe("discord:#20");
    expect(channel.placeOf("discord:#20/600/601")).toBe("discord:#20");
    expect(channel.placeOf("discord:@200")).toBeUndefined();
    expect(() => channel.placeOf("discord:#general")).toThrow("bad discord address");
    expect(() => channel.placeOf("slack:#C1")).toThrow("not a discord address");
  });

  it("refuses a text over 2000 characters after Markdown, and send never cuts one", async () => {
    const { fake, channel } = await connect();
    expect(channel.checkText("discord:#20", "x".repeat(2000))).toBeUndefined();
    expect(channel.checkText("discord:#20", "😀".repeat(2000))).toBeUndefined();
    expect(channel.checkText("discord:#20", `${"x".repeat(1990)}<discord:@200>`)).toBeUndefined();
    const refusal = "Discord allows at most 2000 characters in one message; this one has 2001. Send it in parts.";
    expect(channel.checkText("discord:#20", "x".repeat(2001))).toBe(refusal);
    await expect(channel.send("discord:#20", "x".repeat(2001), "s1")).rejects.toThrow(refusal);
    expect(fake.requested("POST", "/channels/\\d+/messages")).toEqual([]);
  });

  it("puts a bare URL with Chinese text right after it in angle brackets, as Discord would link that text too", async () => {
    const { fake, channel } = await connect();
    const content = () => fake.requested("POST", "/channels/\\d+/messages").at(-1)!.body.content;
    await channel.send("discord:#20", "见 https://example.com/a，看看。（https://example.com/b）", "s1");
    expect(content()).toBe("见 <https://example.com/a>，看看。（<https://example.com/b>）");
    await channel.send("discord:#20", "链接：https://example.com/a\u3000看看", "s2");
    expect(content()).toBe("链接：https://example.com/a\u3000看看");
    const full = `${"x".repeat(1978)} https://example.com/。`;
    expect(full).toHaveLength(2000);
    await channel.send("discord:#20", full, "s3");
    expect(content()).toBe(full);
  });

  it("says that a send surely did not go out when Discord refused it or was not there, and not when an earlier try may have gone through", async () => {
    const { fake, channel } = await connect();
    const answers: Reply[] = [];
    fake.route("POST", "/channels/(\\d+)/messages", () => answers.shift());
    const failure = () => channel.send("discord:#20", "hi", "s1").then(() => undefined, (error: unknown) => error);
    const refused = () => new Reply(403, { message: "Missing Access", code: 50001 });
    answers.push(refused());
    expect(await failure()).toBeInstanceOf(NotSent);
    answers.push(new Reply(503, { message: "unavailable" }), refused());
    const unclear = await failure();
    expect(String(unclear)).toContain("Missing Access");
    expect(unclear).not.toBeInstanceOf(NotSent);
    await fake.close();
    await vi.waitFor(async () => expect(await failure()).toBeInstanceOf(NotSent));
  });

  it("posts a message from call once when Discord may have taken it, says that it may have gone through, and tries other calls again", async () => {
    const { fake, channel } = await connect();
    const answers: Reply[] = [];
    fake.route("POST", "/channels/(\\d+)/messages", (request, match) => answers.shift() ?? message({ id: "901", channel_id: match[1], author: BOT, content: request.body.content, channel_type: undefined, guild_id: undefined }));
    fake.route("GET", "/channels/20/pins", () => answers.shift() ?? []);
    answers.push(new Reply(502, { message: "Bad Gateway" }));
    await expect(channel.call("POST /channels/20/messages", { content: "hi" })).rejects.toThrow(MAY_HAVE_BEEN_SENT);
    expect(fake.requested("POST", "/channels/20/messages")).toHaveLength(1);
    answers.push(new Reply(403, { message: "Missing Access", code: 50001 }));
    const refused = await channel.call("POST /channels/20/messages", { content: "hi" }).catch((error: Error) => error);
    expect(String(refused)).toContain("Missing Access");
    expect(String(refused)).not.toContain(MAY_HAVE_BEEN_SENT);
    answers.push(new Reply(429, { message: "You are being rate limited.", retry_after: 0, global: false }, { "retry-after": "0" }));
    expect(await channel.call("POST /channels/20/messages", { content: "hi again" })).toMatchObject({ content: "hi again" });
    expect(fake.requested("POST", "/channels/20/messages")).toHaveLength(4);
    for (const [route, params] of [
      ["/channels/30/threads", { name: "Plan", message: { content: "hi" } }],
      ["/webhooks/40/a-token", { content: "hi" }],
    ] as const) {
      fake.route("POST", route, () => new Reply(502, { message: "Bad Gateway" }));
      await expect(channel.call(`POST ${route}`, params)).rejects.toThrow(MAY_HAVE_BEEN_SENT);
      expect(fake.requested("POST", route)).toHaveLength(1);
    }
    answers.push(new Reply(502, { message: "Bad Gateway" }));
    expect(await channel.call("GET /channels/20/pins", {})).toEqual([]);
    expect(fake.requested("GET", "/channels/20/pins")).toHaveLength(2);
  });

  it("sends with a nonce from the send ID, and replies as Discord replies", async () => {
    const { fake, channel, gateway, translate } = await connect();
    await gateway([["THREAD_CREATE", { ...thread("600", "20", "Release plan"), newly_created: true }], ["THREAD_CREATE", thread("800", "21", "New idea")]], 2);
    fake.route("POST", "/users/@me/channels", () => ({ id: "700", type: 1, last_message_id: null, recipients: [ALICE] }));
    const body = () => fake.requested("POST", "/channels/\\d+/messages").at(-1)!;

    const sent = await channel.send("discord:#20", "hi **there** <discord:@200> in <discord:#20>, @here", "tool:abc");
    expect(body().path).toBe("/channels/20/messages");
    expect(body().body).toEqual({ content: "hi **there** <@200> in <#20>, @here", nonce: expect.any(String), enforce_nonce: true });
    const nonce = body().body.nonce as string;
    expect(nonce.length).toBeLessThanOrEqual(25);
    expect(sent).toMatchObject({ message: "discord:#20/901", place: "discord:#20" });
    expect(await translate(sent.raw)).toMatchObject([{ kind: "message", message: "discord:#20/901", fromMe: true, sendId: "tool:abc" }]);
    await channel.send("discord:#20", "hi", "tool:abc");
    expect(body().body.nonce).toBe(nonce);

    await channel.send("discord:#20/501", "answer", "s2");
    expect(fake.requested("GET", "/channels/501")).toHaveLength(1);
    expect(body()).toMatchObject({ path: "/channels/20/messages", body: { message_reference: { message_id: "501" } } });

    const inThread = await channel.send("discord:#20/600/601", "in thread", "s3");
    expect(body()).toMatchObject({ path: "/channels/600/messages", body: { message_reference: { message_id: "601" } } });
    expect(inThread).toMatchObject({ message: "discord:#20/600/904", place: "discord:#20" });

    await channel.send("discord:#20/600", "to the thread", "s4");
    expect(body().path).toBe("/channels/600/messages");
    expect(body().body.message_reference).toBeUndefined();
    expect(fake.requested("POST", "/channels/\\d+/messages/\\d+/threads")).toEqual([]);

    await channel.send("discord:#21/800", "nice idea", "s5");
    expect(body()).toMatchObject({ path: "/channels/800/messages", body: { message_reference: { message_id: "800" } } });

    const dm = await channel.send("discord:@200", "psst", "s6");
    await channel.send("discord:@200", "again", "s7");
    expect(fake.requested("POST", "/users/@me/channels").map((request) => request.body)).toEqual([{ recipient_id: "200" }]);
    expect(body().path).toBe("/channels/700/messages");
    expect(dm).toMatchObject({ place: "discord:#700", message: "discord:#700/907" });

    await channel.send("discord:#20", "<@discord:@200> in <@discord:#20>", "tool:at");
    expect(body().body).toMatchObject({ content: "<@200> in <#20>" });
  });

  it("reacts with Unicode, custom and named emoji, in the message's own channel", async () => {
    const { fake, channel, gateway } = await connect();
    await gateway([["THREAD_CREATE", thread("600", "20", "Release plan")], ["THREAD_CREATE", thread("800", "21", "New idea")]], 2);
    fake.route("PUT", "/channels/\\d+/messages/\\d+/reactions/[^/]+/@me", () => undefined);
    fake.route("DELETE", "/channels/\\d+/messages/\\d+/reactions/[^/]+/@me", () => undefined);
    await channel.react("discord:#20/501", "👍", false);
    await channel.react("discord:#20/501", ":thumbsup:", false);
    await channel.react("discord:#20/501", "eyes", false);
    await channel.react("discord:#20/501", "blob:900", false);
    await channel.react("discord:#20/600/601", "<a:dance:901>", false);
    await channel.react("discord:#21/800", "✅", true);
    expect(fake.requests.filter((request) => request.path.includes("/reactions/")).map((request) => `${request.method} ${request.path}`)).toEqual([
      "PUT /channels/20/messages/501/reactions/%F0%9F%91%8D/@me",
      "PUT /channels/20/messages/501/reactions/%F0%9F%91%8D/@me",
      "PUT /channels/20/messages/501/reactions/%F0%9F%91%80/@me",
      "PUT /channels/20/messages/501/reactions/blob%3A900/@me",
      "PUT /channels/600/messages/601/reactions/dance%3A901/@me",
      "DELETE /channels/800/messages/800/reactions/%E2%9C%85/@me",
    ]);
    await expect(channel.react("discord:#20/501", ":no_such_emoji:", false)).rejects.toThrow("unknown emoji :no_such_emoji:");
    await expect(channel.react("discord:#20/501", "no_such_emoji", false)).rejects.toThrow("unknown emoji no_such_emoji");
    await expect(channel.react("discord:#20", "👍", false)).rejects.toThrow("not a message address");
  });

  it("calls any REST endpoint with the bot token, and uploads a file given as a path", async () => {
    const { fake, channel } = await connect();
    fake.route("POST", "/channels/20/threads", (request) => ({ id: "650", type: 11, name: request.body.name, parent_id: "20" }));
    fake.route("GET", "/channels/20/pins", () => []);
    fake.route("DELETE", "/channels/20/messages/501", () => undefined);
    expect(await channel.call("POST /channels/20/threads", { name: "Notes", type: 11 })).toMatchObject({ id: "650", name: "Notes" });
    expect(fake.requested("POST", "/channels/20/threads")[0]).toMatchObject({ body: { name: "Notes", type: 11 }, auth: "Bot test-token" });
    expect(await channel.call("GET /channels/20/pins", { limit: 5 })).toEqual([]);
    expect(fake.requested("GET", "/channels/20/pins")[0]!.query.get("limit")).toBe("5");
    expect(await channel.call("DELETE /channels/20/messages/501", {})).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), "pots-discord-file-"));
    writeFileSync(join(dir, "notes.txt"), "file content");
    await channel.call("POST /channels/20/messages", { content: "the notes", file: join(dir, "notes.txt") });
    rmSync(dir, { recursive: true, force: true });
    const upload = fake.requested("POST", "/channels/20/messages")[0]!;
    expect(upload.type).toMatch(/^multipart\/form-data/);
    expect(upload.body).toContain('filename="notes.txt"');
    expect(upload.body).toContain("file content");
    expect(upload.body).toContain('{"content":"the notes"}');

    await expect(channel.call("channels.list", {})).rejects.toThrow('call takes "<GET|POST|PUT|PATCH|DELETE> /<path>"');
  });

  it("downloads files only from Discord's file hosts", async () => {
    const { channel } = await connect();
    const signal = new AbortController().signal;
    await expect(channel.fetchFile({ url: "https://example.com/a.png" }, signal)).rejects.toThrow("not a Discord file URL");
    await expect(channel.fetchFile({ url: "http://cdn.discordapp.com/a.png" }, signal)).rejects.toThrow("not a Discord file URL");
  });

  it("reads each place from its start, oldest first, its threads too, and says which it could not read", async () => {
    const since = Date.parse("2026-11-05T00:00:00Z");
    const at = (minutes: number, n = 0) => String(BigInt(snowflake(since + minutes * 60_000)) + BigInt(n));
    const { fake, channel, sink, events, translate } = await connect({ places: ["discord:#20", "discord:#24", "discord:#700", "discord:#999"] });
    const post = (id: string, channel_id = "20") => message({ id, channel_id, channel_type: undefined, guild_id: undefined, member: undefined });
    const archived = (id: string, when: string, last: string) => ({ ...thread(id, "20", `old ${id}`), last_message_id: last, thread_metadata: { archived: true, archive_timestamp: when } });
    const general = Array.from({ length: 101 }, (_, index) => at(1, index));
    fake.route("GET", "/users/@me/guilds", () => [{ id: "10", name: "Lab" }]);
    fake.route("GET", "/guilds/10/channels", () => [
      { ...textChannel("20", "general", 0, general.at(-1)!), guild_id: "10" },
      { ...textChannel("21", "ideas", 15, at(9)), guild_id: "10" },
      { ...textChannel("22", "voice", 2, null), guild_id: "10" },
      { ...textChannel("23", "secret", 0, at(5)), guild_id: "10" },
      { ...textChannel("24", "quiet", 0, at(-1)), guild_id: "10" },
      { ...textChannel("25", "news", 5, at(5)), guild_id: "10" },
    ]);
    fake.route("GET", "/guilds/10/threads/active", () => ({ threads: [{ ...thread("600", "20", "Release plan"), last_message_id: at(2) }], members: [] }));
    fake.route("GET", "/channels/20/messages", (request) => {
      const after = BigInt(request.query.get("after")!);
      return general.filter((id) => BigInt(id) > after).slice(0, 100).reverse().map((id) => post(id));
    });
    fake.route("GET", "/channels/23/messages", () => new Reply(403, { message: "Missing Access", code: 50001 }));
    fake.route("GET", "/channels/25/messages", () => new Reply(400, { message: "Bad", code: 0 }));
    fake.route("GET", "/channels/600/messages", () => [post(at(2), "600")]);
    fake.route("GET", "/channels/\\d+/threads/archived/public", () => ({ threads: [], members: [], has_more: false }));
    fake.route("GET", "/channels/20/threads/archived/public", () => ({
      threads: [archived("610", "2026-11-05T00:30:00.000000+00:00", at(3)), archived("611", "2014-12-01T00:00:00.000000+00:00", at(4))],
      members: [],
      has_more: false,
    }));
    fake.route("GET", "/channels/23/threads/archived/public", () => new Reply(403, { message: "Missing Access", code: 50001 }));
    fake.route("GET", "/channels/610/messages", () => [post(at(3), "610")]);
    fake.route("GET", "/channels/700", () => ({ id: "700", type: 1, last_message_id: at(4), recipients: [ALICE] }));
    fake.route("GET", "/channels/700/messages", () => [post(at(4), "700")]);

    const { missed, read, unread } = missedSince(since);
    await channel.backfill(sink, missed);
    expect(events.map((event) => event.id)).toEqual([...general, at(2), at(3), at(4)].map((id) => `history:${id}:`));
    expect(events[101]!.raw.parent).toBe("20");
    expect(fake.requested("GET", "/channels/611/messages")).toEqual([]);
    for (const quiet of ["21", "22", "24"]) expect(fake.requested("GET", `/channels/${quiet}/messages`)).toEqual([]);
    expect(read).toEqual(["20", "21", "22", "23", "24", "700", "999"].map((id) => `discord:#${id}`));
    expect(unread).toEqual({ "discord:#25": expect.stringContaining("Bad") });
    expect(await translate(events[101]!.raw)).toMatchObject([
      { kind: "message", place: { address: "discord:#20", name: "Lab #general" }, message: `discord:#20/600/${at(2)}`, thread: "discord:#20/600" },
    ]);
  });

  it("reads the other servers when one cannot be listed, and says that it did not find all places", async () => {
    const { fake, channel, sink } = await connect({ places: ["discord:#20"] });
    fake.route("GET", "/users/@me/guilds", () => [{ id: "10" }, { id: "11" }]);
    fake.route("GET", "/guilds/10/channels", () => new Reply(400, { message: "Bad", code: 0 }));
    fake.route("GET", "/guilds/11/channels", () => [{ ...textChannel("40", "other", 0, null), guild_id: "11" }]);
    fake.route("GET", "/guilds/11/threads/active", () => ({ threads: [], members: [] }));
    fake.route("GET", "/channels/40/threads/archived/public", () => ({ threads: [], members: [], has_more: false }));
    const { missed, read, unread } = missedSince(Date.now());
    await expect(channel.backfill(sink, missed)).rejects.toThrow(/server 10 could not be listed.*Bad/);
    expect(read).toEqual(["discord:#40"]);
    expect(Object.keys(unread)).toEqual(["discord:#20"]);
  });

  it.each([
    ["0.9.11", { recovering: { 20: snowflake(5_000_000_000_000) } }, {}],
    ["0.9.12", { recovering: { 20: snowflake(5_000_000_000_000) }, fallback: snowflake(4_000_000_000_000), ended: ["21"] }, { since: 4_000_000_000_000 }],
  ])("gives the starts that a home from %s kept, once", async (_, state, since) => {
    const { channel, dir } = await connect();
    expect(channel.savedStarts()).toBeUndefined();
    mkdirSync(join(dir, "channels"));
    writeFileSync(join(dir, "channels", "discord.json"), JSON.stringify(state));
    const saved = channel.savedStarts()!;
    expect(saved).toMatchObject({ starts: { "discord:#20": 5_000_000_000_000 }, ...since });
    saved.forget();
    expect(existsSync(join(dir, "channels", "discord.json"))).toBe(false);
  });

  it("says that it is back with what it missed when Discord resumes the session, after it stored that", async () => {
    const { fake, sink, events, changes } = await connect();
    const receive = sink.receive;
    sink.receive = async (id, raw) => {
      await sleep(100);
      return receive(id, raw);
    };
    const storedAtBack: number[] = [];
    sink.connection = (change) => {
      changes.push(change);
      if (change.state === "back") storedAtBack.push(events.length);
    };
    fake.cut();
    for (const id of ["601", "602"]) fake.dispatch("MESSAGE_CREATE", message({ id }));
    await until(() => changes.length === 2);
    expect(changes).toEqual([{ state: "dropped", reason: "the connection closed" }, { state: "back", replayed: true }]);
    expect(storedAtBack).toEqual([2]);
    expect(fake).toMatchObject({ identifies: 1, resumes: 1 });
  });

  it("says that Discord did not send again what it missed when a new session starts", async () => {
    const { fake, changes } = await connect();
    fake.invalidSession();
    await until(() => changes.length === 2);
    expect(changes).toEqual([{ state: "dropped", reason: "the connection closed" }, { state: "back", replayed: false }]);
    expect(fake.identifies).toBe(2);
  });

  it("says that it gave up, with Discord's reason, and still sends", async () => {
    const { fake, channel, changes } = await connect();
    fake.cut(4004);
    await until(() => changes.length === 1);
    expect(changes).toEqual([{ state: "gave up", reason: "Discord closed the connection with code 4004, AuthenticationFailed" }]);
    await channel.stop();
    await channel.send("discord:#20", "still here", "tool:1");
    expect(fake.requested("POST", "/channels/20/messages")).toHaveLength(1);
  });

  it("does not say that it is back when the connection is lost again before what it missed is stored", async () => {
    const { fake, sink, events, changes } = await connect();
    const { receive } = sink;
    const storing = Promise.withResolvers<void>();
    sink.receive = async (id, raw) => {
      await storing.promise;
      return receive(id, raw);
    };
    fake.cut();
    fake.dispatch("MESSAGE_CREATE", message({ id: "601" }));
    await until(() => fake.resumes === 1);
    fake.refusesHandshakes = Number.POSITIVE_INFINITY;
    fake.cut();
    await until(() => fake.open === 0 && changes.length === 2);
    storing.resolve();
    await until(() => events.length === 1);
    await sleep(100);
    expect(changes.map(({ state }) => state)).toEqual(["dropped", "dropped"]);
    fake.refusesHandshakes = 0;
    await until(() => changes.length === 3);
    expect(changes.at(-1)).toEqual({ state: "back", replayed: true });
  });

  it("leaves no connection when its start failed", async () => {
    const { fake, channel, sink } = await connect();
    await channel.stop();
    fake.refusesHandshakes = 1;
    const before = fake.identifies;
    await expect(channel.start(sink)).rejects.toThrow();
    await channel.stop();
    await sleep(1_500);
    expect(fake.open).toBe(0);
    expect(fake.identifies).toBe(before);
  });

  it("leaves no connection when it is stopped while it waits to connect again", async () => {
    const { fake, channel, changes } = await connect();
    fake.cut();
    await until(() => changes.length === 1);
    await channel.stop();
    await sleep(900);
    expect(fake.open).toBe(0);
    expect(fake.resumes).toBe(0);
  });
});

describe("Discord typing", () => {
  it("shows typing in the channel or thread of the message that woke the bot, finds it once, and has no stop", async () => {
    const { fake, channel, gateway } = await connect();
    await gateway([["THREAD_CREATE", thread("600", "20", "Release plan")]], 1);
    fake.route("POST", "/channels/\\d+/typing", () => undefined);
    expect(channel.working.every).toBe(8_000);
    expect(channel.working.stop).toBeUndefined();
    await channel.working.show("discord:#20/501");
    await channel.working.show("discord:#20/501");
    await channel.working.show("discord:#20/600/601");
    await channel.working.show("discord:#20/600");
    expect(fake.requested("POST", "/channels/\\d+/typing").map((request) => request.path)).toEqual([
      "/channels/20/typing",
      "/channels/20/typing",
      "/channels/600/typing",
      "/channels/600/typing",
    ]);
    expect(fake.requested("GET", "/channels/501")).toHaveLength(1);
    fake.route("POST", "/channels/\\d+/typing", () => new Reply(403, { message: "Missing Permissions", code: 50013 }));
    await expect(channel.working.show("discord:#20/501")).rejects.toThrow("Missing Permissions");
  });

  it("fails at once on a rate limit, tries once, and never holds up a send", async () => {
    const { fake, channel } = await connect();
    let limited = 1;
    const afterTheTest = (2 * TEST_MS) / 1_000;
    fake.route("POST", "/channels/\\d+/typing", () =>
      limited-- > 0
        ? new Reply(429, { message: "You are being rate limited.", retry_after: afterTheTest, global: false }, { "retry-after": String(afterTheTest), "x-ratelimit-scope": "user" })
        : undefined,
    );
    await expect(channel.working.show("discord:#20")).rejects.toThrow(/rate limit/i);
    await channel.send("discord:#20", "the plan", "tool:1");
    expect(fake.requested("POST", "/channels/\\d+/typing")).toHaveLength(1);
  });

  it("looks up the thread on the typing client too: a rate limit there fails at once and holds up no send", async () => {
    const { fake, channel } = await connect();
    const afterTheTest = (2 * TEST_MS) / 1_000;
    fake.route("GET", "/channels/501", () =>
      new Reply(429, { message: "You are being rate limited.", retry_after: afterTheTest, global: false }, { "retry-after": String(afterTheTest), "x-ratelimit-scope": "user" }),
    );
    fake.route("POST", "/channels/\\d+/typing", () => undefined);
    await expect(channel.working.show("discord:#20/501")).rejects.toThrow(/rate limit/i);
    await channel.send("discord:#20", "the plan", "tool:1");
    expect(fake.requested("GET", "/channels/501")).toHaveLength(1);
    expect(fake.requested("POST", "/channels/\\d+/typing")).toHaveLength(0);
  });

  it("does not show typing when the sign stopped while it looked up the thread", async () => {
    const { fake, channel } = await connect();
    let answer = () => {};
    fake.route("GET", "/channels/501", () => new Promise<Reply>((resolve) => (answer = () => resolve(new Reply(404, { message: "Unknown Channel", code: 10003 })))));
    fake.route("POST", "/channels/\\d+/typing", () => undefined);
    const stopped = new AbortController();
    const show = channel.working.show("discord:#20/501", stopped.signal);
    await until(() => fake.requested("GET", "/channels/501").length === 1);
    stopped.abort();
    answer();
    await show;
    expect(fake.requested("POST", "/channels/\\d+/typing")).toHaveLength(0);
    await channel.working.show("discord:#20/501");
    expect(fake.requested("POST", "/channels/\\d+/typing").map((request) => request.path)).toEqual(["/channels/20/typing"]);
  });

  it("takes a token given with its Bot prefix as sends do", async () => {
    const { fake, channel } = await connect({ token: "Bot test-token" });
    fake.route("POST", "/channels/\\d+/typing", () => undefined);
    await channel.working.show("discord:#20");
    await channel.send("discord:#20", "the plan", "tool:1");
    expect(fake.requested("POST", "/channels/\\d+/typing")[0]!.auth).toBe("Bot test-token");
    expect(fake.requested("POST", "/channels/\\d+/messages")[0]!.auth).toBe("Bot test-token");
  });

  it("says where it posts right before it posts: a send, also to a person, and a message posted with call", async () => {
    const said: string[] = [];
    let fake!: FakeDiscord;
    const connected = await connect({ sending: (place) => void said.push(`${place} after ${fake.requested("POST", "/channels/\\d+/messages").length}`) });
    fake = connected.fake;
    fake.route("POST", "/users/@me/channels", () => ({ id: "700", type: 1, last_message_id: null, recipients: [ALICE] }));
    await connected.channel.send("discord:@200", "hi", "tool:1");
    await connected.channel.send("discord:#20", "the plan", "tool:2");
    await connected.channel.call("POST /channels/20/messages", { content: "a photo" });
    expect(said).toEqual(["discord:#700 after 0", "discord:#20 after 1", "discord:#20 after 2"]);
  });
});
