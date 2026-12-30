import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { NegotiateError } from "@microsoft/teams.apps";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChannel, TeamsChannel, type TeamsEndpoints } from "../src/channels/teams/index.ts";
import type { SocketHandlers } from "../src/channels/teams/sdk.ts";
import { type ChannelHttp, type ChannelRequest, type ChannelResponse, type ChannelSink, type ConnectionChange, type Happening, MAY_HAVE_BEEN_SENT } from "../src/core/channel.ts";
import { DROPPED, FakeTeams, NO_ANSWER, Reply } from "./support/teams.ts";
import { trackPresses } from "./support/buttons.ts";
import { fastClock } from "./support/fast-clock.ts";
import { WAIT_MS } from "./support/limits.ts";
import { missedSince } from "./support/missed.ts";
import { type Unreachable, unreachable } from "./support/unreachable.ts";

const CLIENT_ID = "11111111-2222-3333-4444-555555555555";
const BOT = { id: `28:${CLIENT_ID}`, name: "Pots" };
const ALICE = { id: "29:alice", aadObjectId: "aad-alice", name: "Alice" };
const BOB = { id: "29:bob", aadObjectId: "aad-bob", name: "Bob" };
const TENANT = "tenant-1";
const CHANNEL = "19:general@thread.tacv2";
const CHAT = "19:chat@thread.v2";
const DM = "a:dm-alice";
const TEAM = { id: CHANNEL, aadGroupId: "team-aad-1", name: "Lab" };
const TIME = "2026-11-16T01:00:00.000Z";

function fakeToken(scope: string | string[]): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none" })}.${part({ aud: String(scope), exp: Math.floor(Date.now() / 1000) + 3600, appid: CLIENT_ID })}.sig`;
}

let serviceUrl = "";

function activity(fields: Record<string, unknown>): Record<string, any> {
  return {
    type: "message",
    id: "1731800000001",
    timestamp: TIME,
    serviceUrl,
    channelId: "msteams",
    from: ALICE,
    recipient: BOT,
    conversation: { id: CHAT, conversationType: "groupChat", tenantId: TENANT },
    channelData: { tenant: { id: TENANT } },
    text: "hello",
    ...fields,
  };
}

const inChannel = (fields: Record<string, unknown> = {}, root = "1731800000001") =>
  activity({
    conversation: { id: `${CHANNEL};messageid=${root}`, conversationType: "channel", tenantId: TENANT },
    channelData: { tenant: { id: TENANT }, team: TEAM, channel: { id: CHANNEL } },
    ...fields,
  });

const inDm = (fields: Record<string, unknown> = {}) => activity({ conversation: { id: DM, conversationType: "personal", tenantId: TENANT }, ...fields });

function memorySink(
  options: {
    places?: string[];
    fail?: (id: string) => boolean;
    delay?: Promise<void>;
    sending?: (place: string) => void;
    logged?: (message: string) => unknown[];
    threadOf?: (message: string) => string | undefined;
  } = {},
) {
  const events: { id: string; raw: any }[] = [];
  const logs: string[] = [];
  const changes: ConnectionChange[] = [];
  const sink: ChannelSink = {
    receive: async (id, raw) => {
      await options.delay;
      if (options.fail?.(id)) throw new Error("database is locked");
      if (!events.some((event) => event.id === id)) events.push({ id, raw: JSON.parse(JSON.stringify(raw)) });
    },
    store: (id, raw) => sink.receive(id, raw) as Promise<void>,
    connection: (change) => void changes.push(change),
    firstStart: true,
    logged: async (message) => options.logged?.(message) ?? [],
    threadOf: async (message) => options.threadOf?.(message),
    sending: async (place) => options.sending?.(place),
    threads: async () => [],
    places: async () => options.places ?? [],
    form: async () => undefined,
    formOpened: async () => {},
    formOpening: async () => undefined,
    log: (text, data) => logs.push(`${text} ${JSON.stringify(data ?? {})}`),
  };
  return { sink, events, logs, changes };
}

function fakeHttp() {
  let handler: ((request: ChannelRequest) => Promise<ChannelResponse>) | undefined;
  const http: ChannelHttp = {
    serve: (serve) => {
      handler = serve;
      return { path: "/channel/ada/teams", close: () => (handler = undefined) };
    },
    publicUrl: () => "https://pots.example.ts.net",
  };
  const post = (body: unknown, headers: Record<string, string> = {}) => {
    if (!handler) throw new Error("not served");
    return handler({ method: "POST", headers, body: Buffer.from(JSON.stringify(body)), url: "/channel/ada/teams" });
  };
  return { http, post, served: () => handler !== undefined };
}

function fakeSockets() {
  const sockets: { handlers: SocketHandlers; stopped: boolean }[] = [];
  const holds = new Map<number, Promise<void>>();
  let envelope = 0;
  return {
    sockets,
    hold: (index: number) => {
      let release!: () => void;
      holds.set(index, new Promise<void>((resolve) => (release = resolve)));
      return release;
    },
    make: (handlers: SocketHandlers) => {
      const socket = { handlers, stopped: false };
      const held = holds.get(sockets.length);
      sockets.push(socket);
      return {
        start: async () => {
          await held;
          handlers.onReady({ connectionId: `c${sockets.length}` });
        },
        stop: async () => {
          socket.stopped = true;
        },
      };
    },
    send: (payload: unknown, invoke = false) =>
      sockets[0]!.handlers.onActivity({ protocolVersion: 1, envelopeId: `e${++envelope}`, type: invoke ? "invoke" : "message", ackRequired: !invoke, payload }) as Promise<{ status: number; body?: any }>,
  };
}

function postWithHost(url: string, host: string, body: unknown): Promise<number> {
  return new Promise((resolve, reject) => {
    const sent = request(url, { method: "POST", headers: { host, "content-type": "application/json" } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    sent.on("error", reject);
    sent.end(JSON.stringify(body));
  });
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

async function connect(
  options: Parameters<typeof memorySink>[0] & { mode?: "socket" | "http"; playground?: boolean; state?: unknown; endpoints?: Partial<TeamsEndpoints>; before?: (sockets: ReturnType<typeof fakeSockets>) => void } = {},
) {
  const fake = await FakeTeams.start();
  serviceUrl = fake.serviceUrl;
  const dir = mkdtempSync(join(tmpdir(), "pots-teams-"));
  writeFileSync(join(dir, "teams.env"), `CLIENT_ID=${CLIENT_ID}\nCLIENT_SECRET=secret-value\nTENANT_ID=${TENANT}\n`);
  if (options.state) {
    mkdirSync(join(dir, "channels"));
    writeFileSync(join(dir, "channels", "teams.json"), JSON.stringify(options.state));
  }
  const sockets = fakeSockets();
  options.before?.(sockets);
  const web = fakeHttp();
  const endpoints: TeamsEndpoints = { serviceUrl: fake.serviceUrl, graph: fake.graph, token: fakeToken, socket: sockets.make, ...options.endpoints };
  const mode = options.mode ?? "socket";
  const channel = new TeamsChannel(
    "teams",
    { ...(options.playground ? { port: 0 } : { secrets: join(dir, "teams.env") }), mode, playground: options.playground ?? false },
    { botDir: dir, botName: "Pots", http: web.http, log: () => {} },
    endpoints,
  );
  const { sink, events, logs, changes } = memorySink(options);
  cleanup.push(async () => {
    await channel.stop();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await channel.start(sink);
  return { fake, channel, sink, events, logs, changes, sockets, web, dir };
}

async function translated(channel: TeamsChannel, events: { raw: unknown }[]): Promise<Happening[]> {
  return (await Promise.all(events.map((event) => channel.translate(event.raw)))).flat();
}

describe("Teams: receiving", () => {
  it("acknowledges an activity on the socket only after it is stored, and an error when the store fails", async () => {
    let release!: () => void;
    const delay = new Promise<void>((resolve) => (release = resolve));
    const { sockets, events } = await connect({ delay, fail: (id) => id.includes("1731800000009") });
    expect(sockets.sockets).toHaveLength(3);
    let acked: { status: number } | undefined;
    const ack = sockets.send(activity({})).then((reply) => (acked = reply));
    await sleep(50);
    expect(acked).toBeUndefined();
    expect(events).toEqual([]);
    release();
    await ack;
    expect(acked?.status).toBe(200);
    expect(events.map((event) => event.id)).toEqual([`message:${CHAT}/1731800000001`]);
    await sockets.send(activity({}));
    expect(events).toHaveLength(1);
    const failed = await sockets.send(activity({ id: "1731800000009" }));
    expect(failed.status).toBe(500);
    expect(events).toHaveLength(1);
  });

  it("keeps replies with the same ID in two threads of a channel apart, and their edits", async () => {
    const { sockets, events } = await connect();
    await sockets.send(inChannel({ id: "1731800000001" }, "1731800000001"));
    await sockets.send(inChannel({ id: "1731800000050", text: "in A" }, "1731800000010"));
    await sockets.send(inChannel({ id: "1731800000050", text: "in B" }, "1731800000020"));
    const edit = { type: "messageUpdate", id: "1731800000050", timestamp: "2024-11-17T00:00:01.000Z", channelData: { tenant: { id: TENANT }, team: TEAM, channel: { id: CHANNEL }, eventType: "editMessage" } };
    await sockets.send(inChannel(edit, "1731800000010"));
    await sockets.send(inChannel(edit, "1731800000020"));
    expect(events.map((event) => event.id)).toEqual([
      `message:${CHANNEL}/1731800000001`,
      `message:${CHANNEL}/1731800000010/1731800000050`,
      `message:${CHANNEL}/1731800000020/1731800000050`,
      `editMessage:${CHANNEL}/1731800000010/1731800000050:2024-11-17T00:00:01.000Z`,
      `editMessage:${CHANNEL}/1731800000020/1731800000050:2024-11-17T00:00:01.000Z`,
    ]);
  });

  it("answers a click on a card (an invoke) after it is stored, and skips typing", async () => {
    const { sockets, events } = await connect();
    const click = activity({ type: "invoke", name: "adaptiveCard/action", id: "f:click-1", replyToId: "1731800000005", value: { action: { type: "Action.Execute", verb: "deploy", title: "Production", data: { release: "4.2" } } } });
    const reply = await sockets.send(click, true);
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ statusCode: 200, type: "application/vnd.microsoft.activity.message", value: "OK" });
    expect(events.map((event) => event.id)).toEqual([`invoke/adaptiveCard/action:${CHAT}/f:click-1`]);
    expect((await sockets.send(activity({ type: "typing", id: "t1" }))).status).toBe(200);
    expect(events).toHaveLength(1);
  });

  it("updates a single-use card for the whole thread, once, without losing the question or the values", async () => {
    const test = { type: "Action.Execute", title: "Test", verb: "once:test" };
    const prod = { type: "Action.Submit", title: "Production", data: { button_id: "once:prod" } };
    const more = { type: "Action.OpenUrl", title: "Details", url: "https://example.com" };
    const body = [{ type: "TextBlock", text: "Where to?" }];
    const card = { type: "AdaptiveCard", version: "1.5", body, actions: [test, prod, more] };
    const message = `teams:#${CHANNEL}/1731800000001/1731800000005`;
    const original = { type: "message", text: "Release 42", attachmentLayout: "carousel", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: card }] };
    const { fake, sockets, channel, sink, events } = await connect({ logged: (address) => address === message ? [original] : [] });
    const presses = trackPresses(sink);
    const path = `/teams/v3/conversations/${CHANNEL};messageid=1731800000001/activities/1731800000005`;
    fake.route("PUT", path, () => ({ id: "1731800000005" }));
    const click = inChannel({ type: "invoke", name: "adaptiveCard/action", id: "f:1", replyToId: "1731800000005", value: { action: { ...test, data: { release: "42" } } } });
    expect((await sockets.send(click, true)).body.value).toBe("OK");
    expect((await sockets.send(inChannel({ text: "", id: "s:2", replyToId: "1731800000005", value: prod.data }))).status).toBe(200);
    await until(() => events.length === 3);
    expect(presses).toEqual([message, message]);
    expect(fake.requested("PUT", path)).toHaveLength(1);
    expect(fake.requested("PUT", path)[0]!.body).toMatchObject({
      text: "Release 42", attachmentLayout: "carousel", attachments: [{ content: { body, actions: [{ ...test, title: "✓ Test — Alice", isEnabled: false }, { ...prod, isEnabled: false }, more] } }],
    });
    const interactions = (await translated(channel, events)).filter((event) => event.kind === "interaction");
    expect(interactions).toMatchObject([
      { message, text: 'clicked card button "Test" (verb test)\nrelease: 42', raw: { value: { action: { verb: "once:test" } } } },
      { message, text: "clicked a card's Action.Submit button\nbutton_id: prod", raw: { value: { button_id: "once:prod" } } },
    ]);
  });

  it("takes HTTP requests on the page server only with Microsoft's signature", async () => {
    const { web, events, logs, channel } = await connect({ mode: "http" });
    expect(channel.path).toBe("/channel/ada/teams");
    expect(logs.some((line) => line.includes("https://pots.example.ts.net/channel/ada/teams"))).toBe(true);
    const unsigned = await web.post(activity({}));
    expect(unsigned.status).toBe(401);
    expect(events).toEqual([]);
    await channel.stop();
    expect(web.served()).toBe(false);
  });

  it("in playground mode takes requests without a signature only on a server of its own at 127.0.0.1, never on the page server", async () => {
    const { web, events, channel, fake, dir } = await connect({ mode: "http", playground: true });
    expect(web.served()).toBe(false);
    const url = channel.playgroundUrl!;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/messages$/);
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    expect((await post(activity({ serviceUrl: fake.serviceUrl }))).status).toBe(200);
    expect(events).toHaveLength(1);
    expect((await post(activity({ id: "1731800000002" }), { "x-forwarded-for": "203.0.113.5" })).status).toBe(403);
    expect(await postWithHost(url, "pots.example.ts.net", activity({ id: "1731800000003" }))).toBe(403);
    expect((await post(activity({ id: "1731800000004" }), { origin: "https://evil.example" })).status).toBe(403);
    expect((await fetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(activity({ id: "1731800000005" })) })).status).toBe(415);
    expect(events).toHaveLength(1);
    expect(channel.me?.address).toBe(`teams:@${BOT.id}`);
    fake.route("POST", "/teams/v3/conversations/([^/]+)/activities", () => ({ id: "1731800000900" }));
    await channel.send(`teams:#${CHAT}`, "hi", "s1");
    expect(fake.requested("POST", "/teams/v3/conversations/.*/activities")[0]!.auth).toBeUndefined();
    expect(readFileSync(join(dir, "channels", "teams.playground.json"), "utf8")).toContain(CHAT);
    expect(() => statSync(join(dir, "channels", "teams.json"))).toThrow();
  });

  it("playground mode takes no secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pots-teams-"));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "teams.env"), `CLIENT_ID=${CLIENT_ID}\nCLIENT_SECRET=secret-value\nTENANT_ID=${TENANT}\n`);
    const channel = new TeamsChannel("teams", { secrets: join(dir, "teams.env"), mode: "http", playground: true, port: 0 }, { botDir: dir, botName: "Pots", log: () => {} }, { token: fakeToken });
    cleanup.push(() => channel.stop());
    await expect(channel.start(memorySink().sink)).rejects.toThrow(/playground mode takes no secrets/);
    expect(channel.playgroundUrl).toBeUndefined();
  });

  it("checks bot.json's entry", () => {
    const env = { botDir: tmpdir(), botName: "Pots", log: () => {} };
    expect(() => createChannel({ id: "teams", type: "teams" }, env)).toThrow(/"secrets" must name the env file/);
    expect(() => createChannel({ id: "teams", type: "teams", secrets: "x", mode: "webhook" }, env)).toThrow(/"mode" must be/);
    expect(() => createChannel({ id: "teams", type: "teams", playground: true }, env)).toThrow(/needs "mode": "http"/);
    expect(() => createChannel({ id: "teams", type: "teams", mode: "http", playground: true, secrets: "x" }, env)).toThrow(/takes no "secrets"/);
    expect(() => createChannel({ id: "teams", type: "teams", mode: "http", playground: true, port: "x" }, env)).toThrow(/"port" must be/);
    expect(() => createChannel({ id: "teams", type: "teams", secrets: "x", port: 3978 }, env)).toThrow(/only for "playground"/);
    expect(createChannel({ id: "teams", type: "teams", mode: "http", playground: true, port: 3978 }, env).id).toBe("teams");
  });
});

describe("Teams: what each activity becomes", () => {
  it("a message in a channel, a reply in its thread, a group chat and a DM, with mentions and Markdown", async () => {
    const { sockets, events, channel } = await connect();
    await sockets.send(
      inChannel({
        text: "<at>Pots</at> look at <b>this</b>",
        attachments: [{ contentType: "text/html", content: "<p><at>Pots</at> look at <b>this</b></p><ul><li>one</li><li>two</li></ul>" }],
        entities: [
          { type: "mention", text: "<at>Pots</at>", mentioned: BOT },
          { type: "mention", text: "<at>Bob</at>", mentioned: { id: BOB.id, name: "Bob" } },
        ],
        channelData: { tenant: { id: TENANT }, team: TEAM, channel: { id: CHANNEL } },
      }),
    );
    await sockets.send(inChannel({ id: "1731800000002", text: "a reply", replyToId: "1731800000001" }));
    await sockets.send(activity({ id: "1731800000003", text: "in the chat", conversation: { id: CHAT, conversationType: "groupChat", tenantId: TENANT, name: "Release" } }));
    await sockets.send(inDm({ id: "1731800000004", text: "hi **there**", textFormat: "markdown" }));
    const [post, reply, chat, dm] = await translated(channel, events);
    expect(post).toMatchObject({
      kind: "message",
      at: Date.parse(TIME),
      place: { address: `teams:#${CHANNEL}`, kind: "channel", name: "Lab #General" },
      message: `teams:#${CHANNEL}/1731800000001`,
      person: { address: "teams:@aad-alice", name: "Alice" },
      fromMe: false,
      mentionsMe: true,
      text: "@Pots look at **this**\n\n* one\n* two",
      mentions: ["teams:@29:bob"],
    });
    expect(post!.thread).toBeUndefined();
    expect(reply).toMatchObject({ message: `teams:#${CHANNEL}/1731800000001/1731800000002`, thread: `teams:#${CHANNEL}/1731800000001`, threadRoot: `teams:#${CHANNEL}/1731800000001`, mentionsMe: false });
    expect(chat).toMatchObject({ place: { address: `teams:#${CHAT}`, kind: "group", name: "Release" }, message: `teams:#${CHAT}/1731800000003`, text: "in the chat" });
    expect(dm).toMatchObject({ place: { address: `teams:#${DM}`, kind: "dm", name: "Alice" }, text: "hi **there**" });
    await sockets.send(
      activity({ id: "1731800000011", text: "in a chat thread", conversation: { id: CHAT, conversationType: "groupChat", tenantId: TENANT }, channelData: { tenant: { id: TENANT }, replyChain: { id: "1731800000003" } } }),
    );
    expect(events.at(-1)!.id).toBe(`message:${CHAT}/1731800000011`);
    const [inChatThread] = (await translated(channel, events)).slice(-1);
    expect(inChatThread).toMatchObject({ message: `teams:#${CHAT}/1731800000011`, thread: `teams:#${CHAT}/1731800000003`, threadRoot: `teams:#${CHAT}/1731800000003` });
    await sockets.send(activity({ id: "1731800000003", type: "messageUpdate", channelData: { tenant: { id: TENANT }, eventType: "editMessage", replyChain: { id: "1731800000003" } } }));
    await sockets.send(activity({ id: "1731800000012", conversation: { id: CHANNEL, conversationType: "channel", tenantId: TENANT }, channelData: { tenant: { id: TENANT }, team: TEAM, channel: { id: CHANNEL }, replyChain: { id: "1731800000001" } } }));
    const [rootEdit, channelReply] = (await translated(channel, events)).slice(-2);
    expect(rootEdit).toMatchObject({ kind: "edit", message: `teams:#${CHAT}/1731800000003` });
    expect(rootEdit!.thread).toBeUndefined();
    expect(channelReply).toMatchObject({ message: `teams:#${CHANNEL}/1731800000001/1731800000012`, thread: `teams:#${CHANNEL}/1731800000001` });
  });

  it("a reply with a quote in a chat answers the quoted message, and the quote is not part of its text; a bot is a bot", async () => {
    const { sockets, events, channel } = await connect();
    const quote =
      '<blockquote itemscope="" itemtype="http://schema.skype.com/Reply" itemid="1731800000005"><strong itemprop="mri" itemid="8:orgid:aad-bob">Bob</strong>' +
      '<span itemprop="time" itemid="1731800000005"></span><p itemprop="preview">ship it?</p></blockquote>';
    const chat = { id: CHAT, conversationType: "groupChat", tenantId: TENANT, name: "Release" };
    await sockets.send(activity({ id: "1731800000006", text: "ship it?yes", attachments: [{ contentType: "text/html", content: `<div>${quote}<p>yes, today</p></div>` }], conversation: chat }));
    await sockets.send(activity({ id: "1731800000007", text: "done", from: { id: "28:other-app", name: "CI" }, conversation: chat }));
    const [reply, app] = await translated(channel, events);
    expect(reply).toMatchObject({ message: `teams:#${CHAT}/1731800000006`, replyTo: `teams:#${CHAT}/1731800000005`, text: "yes, today", person: { address: "teams:@aad-alice", bot: false } });
    expect(reply!.quote).toEqual({ author: "Bob", text: "ship it?" });
    expect(reply!.thread).toBeUndefined();
    const cut = JSON.stringify(reply!.nested!.raw);
    expect(reply!.nested!.person).toBe("teams:@aad-bob");
    expect(cut).not.toContain("ship it?");
    expect((reply!.nested!.raw as { attachments: { content: string }[] }).attachments[0]!.content).toBe(
      '<div><blockquote itemscope="" itemtype="http://schema.skype.com/Reply" itemid="1731800000005"><strong itemprop="mri" itemid="8:orgid:aad-bob">Bob</strong>' +
        '<span itemprop="time" itemid="1731800000005"></span></blockquote><p>yes, today</p></div>',
    );
    expect(JSON.stringify(reply!.raw)).toContain("ship it?");
    const entity = { type: "quotedReply", quotedReply: { messageId: "1731800000005", senderId: "29:bob", senderName: "Bob", preview: "ship it?", time: "2024-11-17T00:00:00Z", isReplyDeleted: false } };
    await sockets.send(activity({ id: "1731800000008", text: '<quoted messageId="1731800000005"/> no', entities: [entity], conversation: chat }));
    const both = { type: "quotedReply", quotedReply: { messageId: "1731800000005", preview: "ship it?" } };
    await sockets.send(activity({ id: "1731800000009", text: "ship it?yes", attachments: [{ contentType: "text/html", content: `<div>${quote}<p>yes</p></div>` }], entities: [both], conversation: chat }));
    const [quotedInEntity, quotedTwice] = (await translated(channel, events)).slice(-2);
    expect(quotedTwice!.nested!.person).toBe("teams:@aad-bob");
    expect(JSON.stringify(quotedTwice!.nested!.raw)).not.toContain("ship it?");
    expect(quotedInEntity!.nested).toEqual({
      person: "teams:@29:bob",
      raw: { ...(quotedInEntity!.raw as object), entities: [{ type: "quotedReply", quotedReply: { messageId: "1731800000005", senderId: "29:bob", senderName: "Bob", time: "2024-11-17T00:00:00Z" } }] },
    });
    expect(quotedInEntity).toMatchObject({ replyTo: `teams:#${CHAT}/1731800000005`, quote: { author: "Bob", text: "ship it?" } });
    expect(app).toMatchObject({ person: { address: "teams:@28:other-app", name: "CI", bot: true } });
    expect(app!.replyTo).toBeUndefined();
    expect(app!.quote).toBeUndefined();
  });

  it("edits, deletes, reactions on the bot's messages, joins, leaves, the app added, and changes to a team", async () => {
    const { sockets, events, channel } = await connect();
    await sockets.send(activity({ type: "messageUpdate", text: "hello again", channelData: { eventType: "editMessage", tenant: { id: TENANT } } }));
    await sockets.send(activity({ type: "messageDelete", id: "1731800000001", channelData: { eventType: "softDeleteMessage", tenant: { id: TENANT } } }));
    await sockets.send(activity({ type: "messageReaction", id: "r1", replyToId: "1731800000005", reactionsAdded: [{ type: "like" }, { type: "1f440_eyes" }] }));
    await sockets.send(activity({ type: "messageReaction", id: "r2", replyToId: "1731800000005", reactionsRemoved: [{ type: "heart" }] }));
    await sockets.send(inChannel({ type: "conversationUpdate", id: "u1", membersAdded: [BOT, BOB], channelData: { tenant: { id: TENANT }, team: TEAM, eventType: "teamMemberAdded" } }));
    await sockets.send(inChannel({ type: "conversationUpdate", id: "u2", membersRemoved: [BOB], channelData: { tenant: { id: TENANT }, team: TEAM, eventType: "teamMemberRemoved" } }));
    await sockets.send(inChannel({ type: "conversationUpdate", id: "u3", channelData: { tenant: { id: TENANT }, team: TEAM, channel: { id: "19:new@thread.tacv2", name: "ideas" }, eventType: "channelCreated" } }));
    await sockets.send(inDm({ type: "installationUpdate", id: "i1", action: "add" }));
    const happenings = await translated(channel, events);
    expect(happenings.map((h) => [h.kind, h.message ?? null, h.person?.address ?? null, h.text ?? null])).toEqual([
      ["edit", `teams:#${CHAT}/1731800000001`, "teams:@aad-alice", "hello again"],
      ["delete", `teams:#${CHAT}/1731800000001`, null, null],
      ["reaction_added", `teams:#${CHAT}/1731800000005`, "teams:@aad-alice", "👍"],
      ["reaction_added", `teams:#${CHAT}/1731800000005`, "teams:@aad-alice", "👀"],
      ["reaction_removed", `teams:#${CHAT}/1731800000005`, "teams:@aad-alice", "❤️"],
      ["join", null, `teams:@${BOT.id}`, 'added to "Lab #General"'],
      ["join", null, "teams:@aad-bob", null],
      ["leave", null, "teams:@aad-bob", null],
      ["system", null, "teams:@aad-alice", 'the channel "ideas" was created'],
      ["join", null, `teams:@${BOT.id}`, 'the app was added to "Alice" by Alice'],
    ]);
  });

  it("a read receipt of the bot's DM, and what Pots has no word for, by Teams' name for it", async () => {
    const { sockets, events, channel } = await connect();
    await sockets.send(inDm({ type: "event", name: "application/vnd.microsoft.readReceipt", id: "f:r1", text: undefined, value: { lastReadMessageId: "1731800000005" } }));
    await sockets.send(activity({ type: "event", name: "application/vnd.microsoft.meetingStart", id: "m1", text: undefined, value: { Title: "Weekly", MeetingType: "Scheduled" } }));
    await sockets.send(activity({ type: "handoff", id: "h1", text: undefined, conversation: undefined }));
    await sockets.send(inChannel({ type: "conversationUpdate", id: "u9", channelData: { tenant: { id: TENANT }, team: TEAM, eventType: "teamMemberAdded" } }));
    const [read, meeting, handoff, update] = await translated(channel, events);
    expect(read).toMatchObject({ kind: "receipt", at: Date.parse(TIME), place: { address: `teams:#${DM}`, kind: "dm" }, message: `teams:#${DM}/1731800000005`, person: { address: "teams:@aad-alice" }, fromMe: false, text: "read" });
    expect(meeting).toMatchObject({ kind: "other", place: { address: `teams:#${CHAT}` }, person: { address: "teams:@aad-alice" }, text: "event application/vnd.microsoft.meetingStart", raw: { value: { Title: "Weekly" } } });
    expect(handoff).toMatchObject({ kind: "other", text: "handoff" });
    expect(handoff!.place).toBeUndefined();
    expect(update).toMatchObject({ kind: "state", place: { address: `teams:#${CHANNEL}` }, text: "conversationUpdate teamMemberAdded" });
  });

  it("clicks on cards: Action.Execute and Action.Submit, with the card's values", async () => {
    const { sockets, events, channel } = await connect();
    await sockets.send(inChannel({ type: "invoke", name: "adaptiveCard/action", id: "f:1", replyToId: "1731800000005", value: { action: { type: "Action.Execute", verb: "deploy", title: "Production", data: { release: "4.2", note: "line one\nline two" } } } }, "1731800000005"), true);
    await sockets.send(activity({ id: "1731800000006", text: undefined, replyToId: "1731800000005", value: { choice: "test" } }));
    const [execute, submit] = await translated(channel, events);
    expect(execute).toMatchObject({
      kind: "interaction",
      message: `teams:#${CHANNEL}/1731800000005`,
      person: { address: "teams:@aad-alice" },
      text: 'clicked card button "Production" (verb deploy)\nrelease: 4.2\nnote: line one\n  line two',
    });
    expect(submit).toMatchObject({ kind: "interaction", message: `teams:#${CHAT}/1731800000005`, text: "clicked a card's Action.Submit button\nchoice: test" });
  });

  it("files: a DM's file and a pasted image are saved, a channel's file is a SharePoint link", async () => {
    const { sockets, events, channel, fake } = await connect();
    await sockets.send(
      inDm({
        attachments: [
          { contentType: "application/vnd.microsoft.teams.file.download.info", name: "plan.pdf", content: { downloadUrl: "https://contoso.sharepoint.com/download?tempauth=abc", fileType: "pdf" } },
          { contentType: "image/*", contentUrl: `${fake.origin}/files/image-1` },
        ],
      }),
    );
    await sockets.send(inChannel({ id: "1731800000002", attachments: [{ contentType: "reference", contentUrl: "https://contoso.sharepoint.com/sites/lab/Shared%20Documents/notes.docx", name: "notes.docx" }] }));
    const [dm, post] = await translated(channel, events);
    expect(dm!.files).toEqual([
      { name: "plan.pdf", type: "application/pdf", url: "https://contoso.sharepoint.com/download?tempauth=abc" },
      { type: "image/*", url: `${fake.origin}/files/image-1` },
    ]);
    expect(post!.files).toEqual([{ name: "notes.docx", url: "https://contoso.sharepoint.com/sites/lab/Shared%20Documents/notes.docx" }]);

    fake.route("GET", "/files/image-1", () => new Uint8Array([1, 2, 3]));
    const chunks: Uint8Array[] = [];
    for await (const chunk of await channel.fetchFile(dm!.files![1]!, AbortSignal.timeout(WAIT_MS))) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3]));
    expect(fake.requested("GET", "/files/image-1")[0]!.auth).toMatch(/^Bearer /);
    await expect(channel.fetchFile(post!.files![0]!, AbortSignal.timeout(WAIT_MS))).rejects.toThrow(/SharePoint links; reading them needs Graph file permissions/);
    await expect(channel.fetchFile({ url: "https://example.com/x" }, AbortSignal.timeout(WAIT_MS))).rejects.toThrow(/not a Teams file URL/);
  });

  it("gives the bot token only to the Bot Connector's address that Teams' events gave, never to another Traffic Manager host", async () => {
    const { channel } = await connect();
    const real = globalThis.fetch;
    const reached: { url: string; auth: string | null }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.includes("trafficmanager.net")) return real(input, init);
      reached.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return new Response(new Uint8Array([1]));
    });
    cleanup.push(async () => {
      vi.restoreAllMocks();
    });
    const attempt = channel.fetchFile({ url: "https://contoso-bots.trafficmanager.net/v3/attachments/a1/views/original" }, AbortSignal.timeout(WAIT_MS));
    await expect(attempt).rejects.toThrow(/not a Teams file URL/);
    expect(reached.filter((each) => each.auth !== null)).toEqual([]);
  });
});

describe("Teams: sending", () => {
  it("posts to a channel, a thread, a chat and a person, as Teams' Markdown with mentions", async () => {
    const { sockets, channel, fake } = await connect();
    await sockets.send(inChannel({}));
    await sockets.send(activity({ id: "1731800000003", from: BOB }));
    let next = 1731800000100;
    fake.route("POST", "/teams/v3/conversations/([^/]+)/activities", () => ({ id: String(next++) }));
    fake.route("POST", "/teams/v3/conversations", () => ({ id: "a:new-dm" }));

    const post = await channel.send(`teams:#${CHANNEL}`, "Hi <teams:@aad-bob>, see **this** and file_name_here", "s1");
    expect(post).toMatchObject({ message: `teams:#${CHANNEL}/1731800000100`, place: `teams:#${CHANNEL}` });
    const [first] = fake.requested("POST", "/teams/v3/conversations/.*/activities");
    expect(first!.path).toBe(`/teams/v3/conversations/${CHANNEL}/activities`);
    expect(first!.auth).toMatch(/^Bearer /);
    expect(first!.body).toEqual({
      type: "message",
      text: "Hi <at>Bob</at>, see **this** and file_name_here",
      textFormat: "markdown",
      entities: [{ type: "mention", text: "<at>Bob</at>", mentioned: { id: BOB.id, name: "Bob" } }],
    });
    const [happening] = await channel.translate(post.raw);
    expect(happening).toMatchObject({ kind: "message", fromMe: true, sendId: "s1", text: "Hi <teams:@aad-bob>, see **this** and file_name_here", person: { address: `teams:@${BOT.id}` } });

    const reply = await channel.send(`teams:#${CHANNEL}/1731800000001`, "in the thread", "s2");
    expect(reply.message).toBe(`teams:#${CHANNEL}/1731800000001/1731800000101`);
    const inThread = await channel.send(`teams:#${CHANNEL}/1731800000001/1731800000002`, "also in the thread", "s3");
    expect(inThread.message).toBe(`teams:#${CHANNEL}/1731800000001/1731800000102`);
    await channel.send(`teams:#${CHAT}/1731800000003`, "in the chat", "s4");
    const dm = await channel.send("teams:@aad-alice", "a DM", "s5");
    expect(dm.place).toBe("teams:#a:new-dm");
    expect(fake.requested("POST", "/teams/v3/conversations").map((request) => request.body)).toEqual([
      { isGroup: false, bot: { id: BOT.id }, members: [{ id: ALICE.id }], tenantId: TENANT, channelData: { tenant: { id: TENANT } } },
    ]);
    await channel.send("teams:@aad-alice", "again", "s6");
    expect(fake.requested("POST", "/teams/v3/conversations")).toHaveLength(1);
    expect(fake.requested("POST", "/teams/v3/conversations/.*/activities").map((request) => request.path)).toEqual([
      `/teams/v3/conversations/${CHANNEL}/activities`,
      `/teams/v3/conversations/${CHANNEL};messageid=1731800000001/activities`,
      `/teams/v3/conversations/${CHANNEL};messageid=1731800000001/activities`,
      `/teams/v3/conversations/${CHAT}/activities`,
      "/teams/v3/conversations/a:new-dm/activities",
      "/teams/v3/conversations/a:new-dm/activities",
    ]);

    await channel.send(`teams:#${CHANNEL}`, "Hi <@teams:@aad-bob>", "s7");
    expect(fake.requested("POST", "/teams/v3/conversations/.*/activities").at(-1)!.body).toMatchObject({
      text: "Hi <at>Bob</at>",
      entities: [{ type: "mention", text: "<at>Bob</at>", mentioned: { id: BOB.id, name: "Bob" } }],
    });
  });

  it("replies in a chat's thread at its address, at a reply in it, and keeps a message with no thread a chat message", async () => {
    const root = "1731800000003";
    const chained = (id: string) => ({ id, conversation: { id: CHAT }, channelData: { replyChain: { id: root } } });
    const logged: Record<string, unknown[]> = {
      [`teams:#${CHAT}/${root}`]: [chained("1731800000011"), chained(root)],
      [`teams:#${CHAT}/1731800000011`]: [chained("1731800000011")],
      [`teams:#${CHAT}/1731800000004`]: [{ id: "1731800000004", conversation: { id: CHAT }, channelData: { replyChain: { id: "1731800000004" } } }],
    };
    const { sockets, channel, fake } = await connect({ logged: (message) => logged[message] ?? [] });
    await sockets.send(activity({ id: root }));
    let next = 1731800000100;
    fake.route("POST", "/teams/v3/conversations/([^/]+)/activities", () => ({ id: String(next++) }));
    fake.route("POST", "/teams/v3/conversations/([^/]+)/replyChains/([^/]+)", () => ({ id: String(next++) }));

    const inThread = await channel.send(`teams:#${CHAT}/${root}`, "in the thread", "s1");
    expect(inThread.message).toBe(`teams:#${CHAT}/1731800000100`);
    const [sent] = await channel.translate(inThread.raw);
    expect(sent).toMatchObject({ message: `teams:#${CHAT}/1731800000100`, thread: `teams:#${CHAT}/${root}`, threadRoot: `teams:#${CHAT}/${root}`, fromMe: true, sendId: "s1" });
    await channel.send(`teams:#${CHAT}/1731800000011`, "also in the thread", "s2");
    await channel.send(`teams:#${CHAT}/1731800000004`, "in the chat", "s3");
    expect(fake.requests.filter((request) => request.method === "POST" && request.path.startsWith("/teams/v3/conversations/")).map((request) => request.path)).toEqual([
      `/teams/v3/conversations/${CHAT}/replyChains/${root}`,
      `/teams/v3/conversations/${CHAT}/replyChains/${root}`,
      `/teams/v3/conversations/${CHAT}/activities`,
    ]);
    expect(fake.requested("POST", "/teams/v3/conversations/.*/replyChains/.*")[0]!.body).toEqual({ type: "message", text: "in the thread", textFormat: "markdown" });
  });

  it("replies in a chat's thread at a reply whose last copy (a Graph edit) does not name the chain: by the thread the log has it in", async () => {
    const root = "1731800000003";
    const reply = `teams:#${CHAT}/1731800000011`;
    const { sockets, channel, fake } = await connect({
      logged: (message) => (message === reply ? [{ id: "1731800000011", body: { content: "edited" } }] : []),
      threadOf: (message) => (message === reply ? `teams:#${CHAT}/${root}` : undefined),
    });
    await sockets.send(activity({ id: root }));
    fake.route("POST", "/teams/v3/conversations/([^/]+)/activities", () => ({ id: "1731800000100" }));
    fake.route("POST", "/teams/v3/conversations/([^/]+)/replyChains/([^/]+)", () => ({ id: "1731800000101" }));
    await channel.send(reply, "in the thread", "s1");
    expect(fake.requests.filter((request) => request.method === "POST" && request.path.startsWith("/teams/v3/conversations/")).map((request) => request.path)).toEqual([
      `/teams/v3/conversations/${CHAT}/replyChains/${root}`,
    ]);
  });

  it("replies in a chat's thread at a reply by the copy that names the chain, not by a later Graph copy that does not", async () => {
    const root = "1731800000003";
    const reply = `teams:#${CHAT}/1731800000011`;
    const copies = [
      { id: "1731800000011", conversation: { id: CHAT }, channelData: { replyChain: { id: root } } },
      { id: "1731800000011", body: { content: "edited" } },
    ];
    const { sockets, channel, fake } = await connect({ logged: (message) => (message === reply ? copies : []) });
    await sockets.send(activity({ id: root }));
    fake.route("POST", "/teams/v3/conversations/([^/]+)/activities", () => ({ id: "1731800000100" }));
    fake.route("POST", "/teams/v3/conversations/([^/]+)/replyChains/([^/]+)", () => ({ id: "1731800000101" }));
    await channel.send(reply, "in the thread", "s1");
    expect(fake.requests.filter((request) => request.method === "POST" && request.path.startsWith("/teams/v3/conversations/")).map((request) => request.path)).toEqual([
      `/teams/v3/conversations/${CHAT}/replyChains/${root}`,
    ]);
  });

  it("sends a reply chain to the chat that contains the conversation, as channelData.chat names it", async () => {
    const root = "1731800000003";
    const conversation = "a:personal-1";
    const chained = { id: root, conversation: { id: conversation }, channelData: { chat: { id: CHAT }, replyChain: { id: root } } };
    const reply = { id: "1731800000011", conversation: { id: conversation }, channelData: { chat: { id: CHAT }, replyChain: { id: root } } };
    const { sockets, channel, fake } = await connect({ logged: (message) => (message === `teams:#${conversation}/${root}` ? [reply, chained] : []) });
    await sockets.send(activity({ id: root, conversation: { id: conversation, conversationType: "personal", tenantId: TENANT }, channelData: { tenant: { id: TENANT }, chat: { id: CHAT }, replyChain: { id: root } } }));
    fake.route("POST", "/teams/v3/conversations/([^/]+)/replyChains/([^/]+)", () => ({ id: "1731800000101" }));
    await channel.send(`teams:#${conversation}/${root}`, "in the thread", "s1");
    expect(fake.requests.filter((request) => request.method === "POST" && request.path.startsWith("/teams/v3/conversations/")).map((request) => request.path)).toEqual([
      `/teams/v3/conversations/${CHAT}/replyChains/${root}`,
    ]);
  });

  it("ends a bare URL before the Chinese punctuation after it, which GitHub's Markdown would link too", async () => {
    const { channel, fake } = await connect();
    fake.route("POST", "/teams/v3/conversations/([^/]+)/activities", () => ({ id: "1731800000100" }));
    await channel.send(`teams:#${CHAT}`, "见 https://example.com/a，看看。链接：https://example.com/b", "s1");
    expect(fake.requested("POST", "/teams/v3/conversations/.*/activities").at(-1)!.body).toMatchObject({
      text: "见 [https://example.com/a](https://example.com/a)，看看。链接：[https://example.com/b](https://example.com/b)",
    });
    const full = `${"x".repeat(27933)} https://e.co/a、https://e.co/b`;
    expect(channel.checkText(`teams:#${CHAT}`, full)).toBeUndefined();
    await channel.send(`teams:#${CHAT}`, full, "s2");
    expect(fake.requested("POST", "/teams/v3/conversations/.*/activities").at(-1)!.body).toMatchObject({
      text: `${"x".repeat(27933)} [https://e.co/a、https://e.co/b](https://e.co/a、https://e.co/b)`,
    });
  });

  it("refuses a text over the limit and never cuts it", async () => {
    const { channel, fake } = await connect();
    const long = "x".repeat(28_001);
    expect(channel.checkText(`teams:#${CHAT}`, long)).toMatch(/about 28000 bytes/);
    await expect(channel.send(`teams:#${CHAT}`, long, "s1")).rejects.toThrow(/about 28000 bytes/);
    expect(fake.requests).toEqual([]);
  });

  it("tries a request again when Teams is busy, and says what Teams answered, never the token", async () => {
    const { channel, fake } = await connect();
    let tries = 0;
    fake.route("POST", "/teams/v3/conversations/.*/activities", () => (++tries < 3 ? new Reply(429, { error: { code: "TooManyRequests", message: "slow down" } }, { "retry-after": "0" }) : { id: "1731800000200" }));
    expect((await channel.send(`teams:#${CHAT}`, "hi", "s1")).message).toBe(`teams:#${CHAT}/1731800000200`);
    expect(tries).toBe(3);
    fake.route("POST", "/teams/v3/conversations/.*/activities", () => new Reply(403, { error: { code: "BotNotInConversationRoster", message: "The bot is not part of the conversation roster." } }));
    const error = await channel.send(`teams:#${CHAT}`, "hi", "s2").catch((failure: Error) => failure);
    expect(String(error)).toContain("Teams answered 403: BotNotInConversationRoster: The bot is not part of the conversation roster.");
    expect(String(error)).not.toContain("eyJ");
  });

  it("does not post a message again when Teams may have taken it, and says it may have been sent", async () => {
    const { channel, fake } = await connect({ endpoints: { timeouts: { request: 200, retry: 2000 } } });
    const posts = () => fake.requested("POST", "/teams/v3/conversations/.*/activities").length;
    for (const [answer, said] of [
      [NO_ANSWER, /^Error: Teams did not answer within 1 s; it may have gone through \(a message may have been sent\), so it was not sent again$/],
      [DROPPED, /^Error: Teams did not answer: .*; it may have gone through \(a message may have been sent\), so it was not sent again$/],
      [new Reply(503, { error: { code: "ServiceUnavailable", message: "busy" } }), /^Error: Teams answered 503: ServiceUnavailable: busy; it may have gone through \(a message may have been sent\), so it was not sent again$/],
    ] as const) {
      const before = posts();
      fake.route("POST", "/teams/v3/conversations/.*/activities", () => answer);
      const error = await channel.send(`teams:#${CHAT}`, "hi", "s1").catch((failure: Error) => failure);
      expect(String(error)).toMatch(said);
      expect(posts()).toBe(before + 1);
    }
    let tries = 0;
    fake.route("PUT", "/teams/v3/conversations/.*/reactions/.*", () => (++tries < 2 ? NO_ANSWER : undefined));
    await channel.react(`teams:#${CHAT}/1731800000005`, "👍", false);
    expect(tries).toBe(2);
  });

  it("posts a message from call once when Teams may have taken it, says that it may have gone through, and tries other calls again", async () => {
    const { channel, fake } = await connect({ endpoints: { timeouts: { request: 200, retry: 2000 } } });
    const posts = () => fake.requested("POST", "/teams/v3/conversations/.*/activities").length;
    for (const answer of [NO_ANSWER, DROPPED, new Reply(503, { error: { code: "ServiceUnavailable", message: "busy" } })]) {
      const before = posts();
      fake.route("POST", "/teams/v3/conversations/.*/activities", () => answer);
      await expect(channel.call(`POST /v3/conversations/${CHAT}/activities`, { type: "message", text: "hi" })).rejects.toThrow(MAY_HAVE_BEEN_SENT);
      expect(posts()).toBe(before + 1);
    }
    for (const [method, route, params] of [
      ["POST /v3/conversations", "/teams/v3/conversations", { isGroup: true, channelData: { channel: { id: CHANNEL } }, activity: { type: "message", text: "hi" } }],
      [`graph:POST /chats/${CHAT}/messages`, "/graph/v1.0/chats/.*/messages", { body: { content: "hi" } }],
      [`graph:POST /teams/${TEAM.aadGroupId}/channels/${CHANNEL}/messages/1731800000001/replies`, "/graph/v1.0/teams/.*/replies", { body: { content: "hi" } }],
    ] as const) {
      fake.route("POST", route, () => new Reply(503, { error: { code: "ServiceUnavailable", message: "busy" } }));
      await expect(channel.call(method, params)).rejects.toThrow(MAY_HAVE_BEEN_SENT);
      expect(fake.requested("POST", route)).toHaveLength(1);
    }
    let tries = 0;
    fake.route("POST", "/teams/v3/conversations/.*/activities", () => (++tries < 2 ? new Reply(429, { error: { code: "TooManyRequests", message: "slow down" } }, { "retry-after": "0" }) : { id: "1731800000300" }));
    expect(await channel.call(`POST /v3/conversations/${CHAT}/activities`, { type: "message", text: "hi" })).toEqual({ id: "1731800000300" });
    expect(tries).toBe(2);
    tries = 0;
    fake.route("PUT", "/teams/v3/conversations/.*/activities/.*", () => (++tries < 2 ? NO_ANSWER : { id: "1731800000005" }));
    await channel.call(`PUT /v3/conversations/${CHAT}/activities/1731800000005`, { type: "message", text: "hi, changed" });
    expect(tries).toBe(2);
  });

  it("posts a message again when no connection to Teams was made, until the retry time", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise((resolve) => closed.close(resolve));
    const { channel } = await connect({ endpoints: { serviceUrl: `http://127.0.0.1:${port}/teams`, timeouts: { request: 200, retry: 1500 } } });
    const started = Date.now();
    const error = await channel.send(`teams:#${CHAT}`, "hi", "s1").catch((failure: Error) => failure);
    expect(String(error)).toMatch(/^Error: Teams did not answer: .*; tried for \d+ s, then gave up$/);
    expect(Date.now() - started).toBeGreaterThan(1_000);
  });

  it.each<Unreachable>(["it refuses the connection", "it refuses the connection on every address", "it resets the TLS handshake"])("posts a message again when no connection to Teams was made: %s", async (how) => {
    const { channel, fake } = await connect({ endpoints: { timeouts: { request: 2000, retry: 3000 } } });
    fake.route("POST", "/teams/v3/conversations/.*/activities", () => ({ id: "1731800000200" }));
    const { url, close } = await unreachable(how);
    cleanup.push(close);
    const realFetch = globalThis.fetch;
    const failing = vi.spyOn(globalThis, "fetch").mockImplementationOnce((_input, init) => realFetch(url, init));
    cleanup.push(async () => failing.mockRestore());
    expect((await channel.send(`teams:#${CHAT}`, "hi", "s1")).message).toBe(`teams:#${CHAT}/1731800000200`);
    expect(failing).toHaveBeenCalledTimes(2);
    expect(fake.requested("POST", "/teams/v3/conversations/.*/activities")).toHaveLength(1);
  });

  it("says a message may have been sent when the channel stops while its post is out", async () => {
    const { channel, fake } = await connect({ endpoints: { timeouts: { request: 5000, retry: 10000 } } });
    fake.route("POST", "/teams/v3/conversations/.*/activities", () => NO_ANSWER);
    const sending = channel.send(`teams:#${CHAT}`, "hi", "s1").catch((failure: Error) => failure);
    await until(() => fake.requested("POST", "/teams/v3/conversations/.*/activities").length === 1);
    await channel.stop();
    expect(String(await sending)).toBe("Error: channel teams stopped; it may have gone through (a message may have been sent), so it was not sent again");
    expect(String(await channel.send(`teams:#${CHAT}`, "hi", "s2").catch((failure: Error) => failure))).not.toContain("may have been sent");
  });

  it("reacts with the reactions Teams takes, and refuses others", async () => {
    const { channel, fake } = await connect();
    fake.route("PUT", "/teams/v3/conversations/.*/reactions/.*", () => undefined);
    fake.route("DELETE", "/teams/v3/conversations/.*/reactions/.*", () => undefined);
    await channel.react(`teams:#${CHAT}/1731800000005`, "👍", false);
    await channel.react(`teams:#${CHANNEL}/1731800000001/1731800000002`, ":eyes:", false);
    await channel.react(`teams:#${CHAT}/1731800000005`, "heart", true);
    expect(fake.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      `PUT /teams/v3/conversations/${CHAT}/activities/1731800000005/reactions/like`,
      `PUT /teams/v3/conversations/${CHANNEL};messageid=1731800000001/activities/1731800000002/reactions/1f440_eyes`,
      `DELETE /teams/v3/conversations/${CHAT}/activities/1731800000005/reactions/heart`,
    ]);
    await expect(channel.react(`teams:#${CHAT}/1731800000005`, "🦄", false)).rejects.toThrow(/does not take the reaction 🦄/);
  });

  it("call: Teams' API with the bot token, Graph with the app's, and a posted card stored as the bot's own", async () => {
    const { channel, fake, events } = await connect();
    fake.route("POST", "/teams/v3/conversations/([^/]+)/activities", () => ({ id: "1731800000300" }));
    fake.route("PUT", "/teams/v3/conversations/([^/]+)/activities/([^/]+)", () => ({ id: "1731800000300" }));
    fake.route("GET", "/graph/v1.0/teams/team-aad-1/channels", () => ({ value: [{ id: CHANNEL, displayName: "General" }] }));
    const card = { type: "message", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: { type: "AdaptiveCard", version: "1.5", body: [{ type: "TextBlock", text: "Deploy?" }] } }] };
    expect(await channel.call(`POST /v3/conversations/${CHAT}/activities`, card)).toEqual({ id: "1731800000300" });
    await channel.call(`PUT /v3/conversations/${CHAT}/activities/1731800000300`, { ...card, id: "1731800000300" });
    expect(await channel.call("graph:GET /teams/team-aad-1/channels", { $select: "id,displayName" })).toEqual({ value: [{ id: CHANNEL, displayName: "General" }] });
    const graph = fake.requested("GET", "/graph/v1.0/teams/team-aad-1/channels")[0]!;
    expect(graph.query.get("$select")).toBe("id,displayName");
    const audience = (auth: string | undefined) => JSON.parse(Buffer.from(auth!.split(".")[1]!, "base64url").toString()).aud as string;
    expect(audience(graph.auth)).toBe("https://graph.microsoft.com/.default");
    expect(audience(fake.requested("PUT", ".*")[0]!.auth)).not.toBe("https://graph.microsoft.com/.default");
    expect(events.map((event) => event.id)).toEqual([`sent:${CHAT}/1731800000300`, expect.stringContaining(`edited:${CHAT}/1731800000300:`)]);
    const [own, edit] = await translated(channel, events);
    expect(edit).toMatchObject({ kind: "edit", fromMe: true, message: `teams:#${CHAT}/1731800000300` });
    expect(own).toMatchObject({ kind: "message", fromMe: true, message: `teams:#${CHAT}/1731800000300` });
    await expect(channel.call("GET /conversations", {})).rejects.toThrow(/starts with \/v3\//);
    await expect(channel.call("teams.send", {})).rejects.toThrow(/call takes/);
  });

  it("call: stores a message posted as a direct reply as the bot's own, a reply to that activity, and says where it posts first", async () => {
    const said: string[] = [];
    let fake!: Awaited<ReturnType<typeof connect>>["fake"];
    const connected = await connect({ sending: (place) => void said.push(`${place} after ${fake.requested("POST", "/teams/v3/.*").length}`) });
    fake = connected.fake;
    fake.route("POST", "/teams/v3/conversations/([^/]+)/activities/([^/]+)", () => ({ id: "1731800000400" }));
    await connected.channel.call(`POST /v3/conversations/${CHAT}/activities/1731800000100`, { type: "message", text: "a reply" });
    await connected.channel.call(`POST /v3/conversations/${CHAT}/activities/1731800000100`, { type: "typing" });
    expect(connected.events.map((event) => event.id)).toEqual([`sent:${CHAT}/1731800000400`]);
    expect(connected.events[0]!.raw.activity).toMatchObject({ id: "1731800000400", replyToId: "1731800000100", text: "a reply" });
    const [own] = await translated(connected.channel, connected.events);
    expect(own).toMatchObject({ kind: "message", fromMe: true, message: `teams:#${CHAT}/1731800000400` });
    expect(said).toEqual([`teams:#${CHAT} after 0`]);
  });
});

describe("Teams: choices", () => {
  const ask = "发吗？\n\n- 草稿 A\n- 草稿 B\n\n**周五**前要定";
  const choices = ["发", "改一下", "不发"];
  const buttons = choices.map((choice, index) => ({ type: "Action.Execute", title: choice, verb: `once:choice:${index + 1}`, data: { choice } }));
  const card = (actions: unknown[]) => ({ contentType: "application/vnd.microsoft.card.adaptive", content: { type: "AdaptiveCard", version: "1.5", body: [], actions } });

  it("posts them as buttons on a card under the text, each naming its choice, and logs the whole text", async () => {
    const { sockets, channel, fake } = await connect();
    await sockets.send(activity({ id: "1731800000003", from: BOB }));
    fake.route("POST", "/teams/v3/conversations/([^/]+)/activities", () => ({ id: "1731800000100" }));
    expect(channel.buttons(`teams:#${CHAT}`, "Which?", choices)).toBe(true);
    const sent = await channel.send(`teams:#${CHAT}`, `${ask} <teams:@aad-bob>`, "s1", undefined, choices);
    expect(fake.requested("POST", "/teams/v3/conversations/.*/activities")[0]!.body).toEqual({
      type: "message",
      text: `${ask} <at>Bob</at>`,
      textFormat: "markdown",
      entities: [{ type: "mention", text: "<at>Bob</at>", mentioned: { id: BOB.id, name: "Bob" } }],
      attachments: [card(buttons)],
    });
    expect(await channel.translate(sent.raw)).toMatchObject([{ kind: "message", fromMe: true, sendId: "s1", text: `${ask} <teams:@aad-bob>` }]);
  });

  it("says why more than 6, or buttons that would take the message past Teams' size, go as a numbered list, and counts the buttons in that size", async () => {
    const { channel, fake } = await connect();
    const seven = ["1", "2", "3", "4", "5", "6", "7"];
    expect(channel.buttons(`teams:#${CHAT}`, "Which?", seven.slice(0, 6))).toBe(true);
    expect(channel.buttons(`teams:#${CHAT}`, "Which?", seven)).toBe("Teams shows at most 6 buttons on a card");
    const near = "x".repeat(27_900);
    expect(channel.checkText(`teams:#${CHAT}`, near)).toBeUndefined();
    expect(channel.buttons(`teams:#${CHAT}`, near, choices)).toBe("with the buttons, the message would pass Teams' 28000 bytes");
    expect(channel.checkText(`teams:#${CHAT}`, near, undefined, choices)).toMatch(/^Teams allows about 28000 bytes in one message; this one has \d+, its buttons included\./);
    await expect(channel.send(`teams:#${CHAT}`, near, "s1", undefined, choices)).rejects.toThrow(/its buttons included/);
    expect(fake.requests).toEqual([]);
  });

  it("wakes on the first press with the choice and who made it, shows it on the card, takes no later press, and keeps the whole text", async () => {
    const message = `teams:#${CHAT}/1731800000100`;
    let own: unknown;
    const { sockets, channel, sink, events, fake } = await connect({ logged: (address) => (address === message && own ? [own] : []) });
    const presses = trackPresses(sink);
    const path = `/teams/v3/conversations/${CHAT}/activities/1731800000100`;
    fake.route("POST", "/teams/v3/conversations/([^/]+)/activities", () => ({ id: "1731800000100" }));
    fake.route("PUT", path, () => ({ id: "1731800000100" }));
    const sent = await channel.send(`teams:#${CHAT}`, ask, "s1", undefined, choices);
    [{ raw: own }] = await channel.translate(sent.raw);
    const press = (id: string, from: typeof ALICE, index: number) => {
      const { title: _title, ...action } = buttons[index]!;
      return activity({ type: "invoke", name: "adaptiveCard/action", id, from, replyToId: "1731800000100", value: { action, trigger: "manual" } });
    };
    expect((await sockets.send(press("f:1", ALICE, 1), true)).body.value).toBe("OK");
    await until(() => events.some((event) => event.id.startsWith("edited:")));
    expect((await sockets.send(press("f:2", BOB, 0), true)).body.value).toBe("OK");
    expect(presses).toEqual([message, message]);
    expect(fake.requested("PUT", path).map((request) => request.body)).toEqual([
      { type: "message", text: ask, textFormat: "markdown", attachments: [card([{ ...buttons[0], isEnabled: false }, { ...buttons[1], title: "✓ 改一下 — Alice", isEnabled: false }, { ...buttons[2], isEnabled: false }])] },
    ]);
    const happenings = await translated(channel, events);
    expect(happenings.filter((happening) => happening.kind === "interaction")).toMatchObject([
      { message, person: { name: "Alice" }, text: "clicked card button (verb choice:2)\nchoice: 改一下" },
      { message, person: { name: "Bob" }, text: "clicked card button (verb choice:1)\nchoice: 发" },
    ]);
    expect(happenings.filter((happening) => happening.kind === "edit")).toMatchObject([{ message, fromMe: true, text: ask }]);
  });
});

describe("Teams: backfill", () => {
  const state = {
    conversations: {
      [CHANNEL]: { type: "channel", serviceUrl: "", team: TEAM, channelName: "General" },
      [CHAT]: { type: "groupChat" },
      [DM]: { type: "personal" },
    },
    people: {},
    dms: {},
  };
  const at = (ms: number) => new Date(ms).toISOString();
  const graphMessage = (id: number, fields: Record<string, unknown> = {}) => ({
    id: String(id),
    messageType: "message",
    createdDateTime: at(id),
    lastModifiedDateTime: at(id),
    from: { user: { id: "aad-alice", displayName: "Alice" } },
    body: { contentType: "html", content: `<p>message ${id}</p>` },
    attachments: [],
    mentions: [],
    ...fields,
  });

  it("reads each channel and group chat from its start, oldest first, and no DM", async () => {
    const newestChannel = 1731800000000;
    const newestChat = 1731800001000;
    const { channel, fake, events, sink } = await connect({
      state,
      places: [`teams:#${CHANNEL}`, `teams:#${CHAT}`, `teams:#${DM}`],
    });
    fake.route("GET", "/graph/v1.0/teams/team-aad-1/channels/[^/]+/messages", (request) => {
      if (!request.query.has("page")) expect(request.query.get("$expand")).toBe("replies");
      return request.query.get("page") === "2"
        ? { value: [graphMessage(newestChannel - 5, { replies: [] })], "@odata.nextLink": `${fake.graph}/teams/team-aad-1/channels/${CHANNEL}/messages?page=3` }
        : {
            value: [graphMessage(newestChannel + 20, { replies: [] }), graphMessage(newestChannel - 10)],
            "@odata.nextLink": `${fake.graph}/teams/team-aad-1/channels/${encodeURIComponent(CHANNEL)}/messages?page=2`,
          };
    });
    fake.route("GET", "/graph/v1.0/teams/team-aad-1/channels/[^/]+/messages/([^/]+)/replies", (_request, match) =>
      match[1] === String(newestChannel - 10) ? { value: [graphMessage(newestChannel + 25, { replyToId: String(newestChannel - 10) })] } : { value: [] },
    );
    fake.route("GET", "/graph/v1.0/chats/[^/]+/messages", () => ({ value: [graphMessage(newestChat + 50), graphMessage(newestChat + 40, { messageType: "systemEventMessage" })] }));
    await channel.backfill(sink, missedSince(newestChannel, { [`teams:#${CHAT}`]: newestChat }).missed);
    expect(fake.requested("GET", ".*page=3.*")).toEqual([]);
    const chatQuery = fake.requested("GET", "/graph/v1.0/chats/[^/]+/messages")[0]!.query;
    expect(chatQuery.get("$filter")).toBe(`lastModifiedDateTime gt ${at(newestChat)}`);
    expect(fake.requests.some((request) => request.path.includes("a:dm-alice") || request.path.includes(DM))).toBe(false);
    const happenings = await translated(channel, events);
    expect(happenings.map((h) => [h.kind, h.message, h.thread ?? null, h.text])).toEqual([
      ["message", `teams:#${CHANNEL}/${newestChannel + 20}`, null, `message ${newestChannel + 20}`],
      ["message", `teams:#${CHANNEL}/${newestChannel - 10}/${newestChannel + 25}`, `teams:#${CHANNEL}/${newestChannel - 10}`, `message ${newestChannel + 25}`],
      ["message", `teams:#${CHAT}/${newestChat + 50}`, null, `message ${newestChat + 50}`],
    ]);
    expect(happenings[0]).toMatchObject({ person: { address: "teams:@aad-alice", name: "Alice" }, place: { kind: "channel", name: "Lab #General" } });
  });

  it("reads a new reply under an old root that did not change, and the pages after it", async () => {
    const since = 1731800000000;
    const { channel, fake, events, sink } = await connect({ state, places: [`teams:#${CHANNEL}`] });
    fake.route("GET", "/graph/v1.0/teams/team-aad-1/channels/[^/]+/messages", (request) =>
      request.query.get("page") === "2"
        ? { value: [graphMessage(since - 3000, { replies: [graphMessage(since + 10, { replyToId: String(since - 3000) })] })] }
        : { value: [graphMessage(since - 2000, { replies: [graphMessage(since + 20, { replyToId: String(since - 2000) }), graphMessage(since - 1000, { replyToId: String(since - 2000) })] })], "@odata.nextLink": `${fake.graph}/teams/team-aad-1/channels/x/messages?page=2` },
    );
    await channel.backfill(sink, missedSince(since).missed);
    const happenings = await translated(channel, events);
    expect(happenings.map((h) => [h.kind, h.message, h.thread])).toEqual([
      ["message", `teams:#${CHANNEL}/${since - 3000}/${since + 10}`, `teams:#${CHANNEL}/${since - 3000}`],
      ["message", `teams:#${CHANNEL}/${since - 2000}/${since + 20}`, `teams:#${CHANNEL}/${since - 2000}`],
    ]);
  });

  it("keeps replies with the same ID and change time in two threads apart", async () => {
    const since = 1731800000000;
    const { channel, fake, events, sink } = await connect({ state, places: [`teams:#${CHANNEL}`] });
    const reply = (root: number) => graphMessage(since + 50, { replyToId: String(root), body: { contentType: "html", content: `<p>in ${root}</p>` } });
    fake.route("GET", "/graph/v1.0/teams/team-aad-1/channels/[^/]+/messages", () => ({
      value: [graphMessage(since - 1000, { replies: [reply(since - 1000)] }), graphMessage(since - 2000, { replies: [reply(since - 2000)] })],
    }));
    await channel.backfill(sink, missedSince(since).missed);
    expect(events.map((event) => event.id).sort()).toEqual([
      `history:${CHANNEL}/${since - 2000}/${since + 50}:${at(since + 50)}`,
      `history:${CHANNEL}/${since - 1000}/${since + 50}:${at(since + 50)}`,
    ]);
    const happenings = await translated(channel, events);
    expect(happenings.map((h) => [h.message, h.text]).sort()).toEqual([
      [`teams:#${CHANNEL}/${since - 2000}/${since + 50}`, `in ${since - 2000}`],
      [`teams:#${CHANNEL}/${since - 1000}/${since + 50}`, `in ${since - 1000}`],
    ]);
  });

  it("gives a message in a chat's thread the same address live and from Graph, which gives it without its thread", async () => {
    const since = 1731800000000;
    const { channel, fake, events, sink, sockets } = await connect({ state, places: [`teams:#${CHAT}`] });
    await sockets.send(activity({ id: String(since + 50), text: "live", channelData: { tenant: { id: TENANT }, replyChain: { id: String(since + 10) } } }));
    fake.route("GET", "/graph/v1.0/chats/[^/]+/messages", () => ({ value: [graphMessage(since + 50), graphMessage(since + 60, { replyToId: String(since + 10) })] }));
    await channel.backfill(sink, missedSince(since).missed);
    expect(events.map((event) => event.id)).toEqual([`message:${CHAT}/${since + 50}`, `history:${CHAT}/${since + 50}:${at(since + 50)}`, `history:${CHAT}/${since + 60}:${at(since + 60)}`]);
    const happenings = await translated(channel, events);
    expect(happenings.map((h) => [h.message, h.thread ?? null])).toEqual([
      [`teams:#${CHAT}/${since + 50}`, `teams:#${CHAT}/${since + 10}`],
      [`teams:#${CHAT}/${since + 50}`, null],
      [`teams:#${CHAT}/${since + 60}`, null],
    ]);
  });

  it("finds a channel's team through Teams when its events did not give it, and from another channel of the team", async () => {
    const other = "19:design@thread.tacv2";
    const { channel, fake, events, sink, sockets, dir } = await connect({
      state: { conversations: { [other]: { type: "channel", team: { id: CHANNEL } }, "19:lone@thread.tacv2": { type: "channel" } }, people: {}, dms: {} },
      places: [`teams:#${other}`, "teams:#19:lone@thread.tacv2"],
    });
    fake.route("GET", `/teams/v3/teams/${CHANNEL}`, () => ({ id: CHANNEL, name: "Lab", aadGroupId: "team-aad-1" }));
    fake.route("GET", "/graph/v1.0/teams/team-aad-1/channels/[^/]+/messages", () => ({ value: [graphMessage(1731800000100, { replies: [] })] }));
    const { missed, unread } = missedSince(1731800000000);
    await channel.backfill(sink, missed);
    expect(events.map((event) => event.id)).toEqual([`history:${other}/1731800000100:${at(1731800000100)}`]);
    expect(fake.requested("GET", "/graph/v1.0/teams/team-aad-1/channels/.*")[0]!.path).toContain(encodeURIComponent(other));
    expect(fake.requested("GET", "/teams/v3/teams/19:lone@thread.tacv2")).toHaveLength(1);
    expect(unread).toEqual({ "teams:#19:lone@thread.tacv2": expect.stringContaining("Teams answered 404") });
    expect(JSON.parse(readFileSync(join(dir, "channels", "teams.json"), "utf8")).conversations[other].team).toEqual({ id: CHANNEL, aadGroupId: "team-aad-1", name: "Lab" });

    const third = "19:third@thread.tacv2";
    await sockets.send(inChannel({ id: "1731800000300", conversation: { id: third, conversationType: "channel", tenantId: TENANT }, channelData: { tenant: { id: TENANT }, team: { id: "19:team-b@thread.tacv2" } } }));
    await sockets.send(inChannel({ id: "1731800000301", conversation: { id: "19:team-b@thread.tacv2", conversationType: "channel", tenantId: TENANT }, channelData: { tenant: { id: TENANT }, team: { id: "19:team-b@thread.tacv2", aadGroupId: "team-aad-b" } } }));
    expect(JSON.parse(readFileSync(join(dir, "channels", "teams.json"), "utf8")).conversations[third].team).toEqual({ id: "19:team-b@thread.tacv2", aadGroupId: "team-aad-b" });
  });

  it("an edit made while Pots was down is an edit, also of a root from before, and a message made then is a message", async () => {
    const since = 1731800000000;
    const { channel, fake, events, sink } = await connect({ state, places: [`teams:#${CHANNEL}`, `teams:#${CHAT}`] });
    const edited = { lastModifiedDateTime: at(since + 500), lastEditedDateTime: at(since + 500), body: { contentType: "html", content: "<p>changed</p>" } };
    fake.route("GET", "/graph/v1.0/teams/team-aad-1/channels/[^/]+/messages", () => ({ value: [graphMessage(since - 5000, { ...edited, replies: [] })] }));
    fake.route("GET", "/graph/v1.0/chats/[^/]+/messages", () => ({ value: [graphMessage(since + 100, { lastModifiedDateTime: at(since + 900), lastEditedDateTime: at(since + 900) }), graphMessage(since - 100, edited)] }));
    await channel.backfill(sink, missedSince(since).missed);
    const happenings = await translated(channel, events);
    expect(happenings.map((h) => [h.kind, h.message, h.at, h.text])).toEqual([
      ["message", `teams:#${CHANNEL}/${since - 5000}`, since - 5000, "changed"],
      ["edit", `teams:#${CHANNEL}/${since - 5000}`, since + 500, "changed"],
      ["message", `teams:#${CHAT}/${since - 100}`, since - 100, "changed"],
      ["edit", `teams:#${CHAT}/${since - 100}`, since + 500, "changed"],
      ["message", `teams:#${CHAT}/${since + 100}`, since + 100, `message ${since + 100}`],
      ["edit", `teams:#${CHAT}/${since + 100}`, since + 900, `message ${since + 100}`],
    ]);
  });

  it("a reply with a quote that the backfill reads answers the quoted message, as Graph gives the quote either way", async () => {
    const since = 1731800000000;
    const { channel, fake, events, sink } = await connect({ state, places: [`teams:#${CHAT}`] });
    const quote = `<blockquote itemscope="" itemtype="http://schema.skype.com/Reply" itemid="${since + 1}"><strong itemprop="mri">Bob</strong><p itemprop="preview">ship it?</p></blockquote>`;
    const reference = { id: String(since + 1), contentType: "messageReference", contentUrl: null, content: JSON.stringify({ messageId: String(since + 1), messagePreview: "ship it?", messageSender: { user: { id: "aad-bob", displayName: "Bob" } } }) };
    fake.route("GET", "/graph/v1.0/chats/[^/]+/messages", () => ({
      value: [
        graphMessage(since + 3, { body: { contentType: "html", content: `<p></p>\n<attachment id="${since + 1}"></attachment>\nyes, today<p></p>` }, attachments: [reference] }),
        graphMessage(since + 2, { body: { contentType: "html", content: `<div>${quote}<p>yes</p></div>` } }),
        graphMessage(since + 1, { from: { application: { id: "app-ci", displayName: "CI" } } }),
      ],
    }));
    await channel.backfill(sink, missedSince(since).missed);
    const [asked, quoted, referenced] = await translated(channel, events);
    expect(asked).toMatchObject({ message: `teams:#${CHAT}/${since + 1}`, person: { address: "teams:@app-ci", name: "CI", bot: true } });
    expect(quoted).toMatchObject({ message: `teams:#${CHAT}/${since + 2}`, replyTo: `teams:#${CHAT}/${since + 1}`, text: "yes", person: { bot: false } });
    expect(referenced).toMatchObject({ message: `teams:#${CHAT}/${since + 3}`, replyTo: `teams:#${CHAT}/${since + 1}`, text: "yes, today" });
    expect(asked!.nested).toBeUndefined();
    for (const each of [quoted, referenced]) {
      expect(JSON.stringify(each!.raw)).toContain("ship it?");
      expect(JSON.stringify(each!.nested!.raw)).not.toContain("ship it?");
    }
    expect(referenced!.nested).toMatchObject({ person: "teams:@aad-bob" });
    fake.route("GET", "/graph/v1.0/chats/[^/]+/messages", () => ({
      value: [graphMessage(since + 4, { body: { contentType: "html", content: `<div>${quote}<p>and this</p></div><attachment id="${since + 3}"></attachment>` }, attachments: [{ ...reference, id: String(since + 3) }] })],
    }));
    events.length = 0;
    await channel.backfill(sink, missedSince(since).missed);
    const [mixed] = await translated(channel, events);
    expect(mixed!.nested!.person).toBeUndefined();
    expect(JSON.stringify(mixed!.nested!.raw)).not.toContain("ship it?");
    expect((referenced!.nested!.raw as { attachments: unknown[] }).attachments).toEqual([
      { id: String(since + 1), contentType: "messageReference", content: JSON.stringify({ messageId: String(since + 1), messageSender: { user: { id: "aad-bob", displayName: "Bob" } } }) },
    ]);
  });

  it("reads every page of a long backlog, so the next start does not begin past what was left", async () => {
    const since = 1731800000000;
    const { channel, fake, events, sink } = await connect({ state, places: [`teams:#${CHAT}`] });
    const all = Array.from({ length: 1001 }, (_each, index) => graphMessage(since + 1001 - index));
    fake.route("GET", "/graph/v1.0/chats/[^/]+/messages", (request) => {
      const page = Number(request.query.get("page") ?? 0);
      const next = (page + 1) * 50 < all.length ? { "@odata.nextLink": `${fake.graph}/chats/${encodeURIComponent(CHAT)}/messages?page=${page + 1}` } : {};
      return { value: all.slice(page * 50, page * 50 + 50), ...next };
    });
    await channel.backfill(sink, missedSince(since).missed);
    expect(events).toHaveLength(1001);
    expect(events[0]!.raw.message.id).toBe(String(since + 1));
  });

  it("stores nothing of a place whose pages Graph does not give to the end", async () => {
    const since = 1731800000000;
    const { channel, fake, events, sink } = await connect({ state, places: [`teams:#${CHAT}`] });
    const { missed, unread } = missedSince(since);
    fake.route("GET", "/graph/v1.0/chats/[^/]+/messages", (request) =>
      request.query.get("page") === "1" ? new Reply(403, { error: { code: "Forbidden", message: "no" } }) : { value: [graphMessage(since + 10)], "@odata.nextLink": `${fake.graph}/chats/x/messages?page=1` },
    );
    await channel.backfill(sink, missed);
    expect(events).toEqual([]);
    expect(unread).toEqual({ [`teams:#${CHAT}`]: expect.stringContaining("403") });
  });

  it.each([
    ["0.9.11", { recovering: { [CHAT]: 1731800000000 } }, {}],
    ["0.9.12", { recovering: { [CHAT]: 1731800000000 }, fallback: 1731700000000, ended: [CHANNEL] }, { since: 1731700000000 }],
  ])("gives the starts that a home from %s kept, once, and keeps what it learned", async (_, kept, since) => {
    const dir = mkdtempSync(join(tmpdir(), "pots-teams-"));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "channels", "teams.json");
    mkdirSync(join(dir, "channels"));
    writeFileSync(file, JSON.stringify({ ...state, ...kept }));
    const channel = new TeamsChannel("teams", { secrets: join(dir, "teams.env"), mode: "socket", playground: false }, { botDir: dir, botName: "Pots", http: fakeHttp().http, log: () => {} });
    const saved = channel.savedStarts()!;
    expect(saved).toMatchObject({ starts: { [`teams:#${CHAT}`]: 1731800000000 }, ...since });
    saved.forget();
    expect(channel.savedStarts()).toBeUndefined();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(state);
  });

  it("is disconnected from the first region that drops until the last is back", async () => {
    let release!: () => void;
    const { sockets, changes } = await connect({ before: (made) => (release = made.hold(4)) });
    sockets.sockets[0]!.handlers.onClosed(new Error("connection lost"));
    sockets.sockets[1]!.handlers.onClosed(new Error("connection lost too"));
    await until(() => sockets.sockets.length === 5);
    await sleep(100);
    expect(changes).toEqual([{ state: "dropped", reason: "connection lost" }]);
    release();
    await until(() => changes.length === 2);
    expect(changes[1]).toEqual({ state: "back", replayed: false });
  });

  it("says that it gave up when Teams refuses a region's reconnect", async () => {
    let refuse = false;
    const made = fakeSockets();
    const { changes } = await connect({
      endpoints: {
        socket: (handlers) => {
          const socket = made.make(handlers);
          return { ...socket, start: async () => (refuse ? Promise.reject(new NegotiateError("Socket Mode negotiate failed: HTTP 401", undefined, 401)) : socket.start()) };
        },
      },
    });
    refuse = true;
    made.sockets[0]!.handlers.onClosed(new Error("connection lost"));
    await until(() => changes.length === 2);
    expect(changes).toEqual([{ state: "dropped", reason: "connection lost" }, { state: "gave up", reason: "Socket Mode negotiate failed: HTTP 401" }]);
  });

  it("stop ends a backfill that waits for Graph, and its tries, at once", async () => {
    const timeouts = { retry: 10_000 };
    const { channel, fake, sink, events } = await connect({ state, places: [`teams:#${CHAT}`], endpoints: { timeouts } });
    fake.route("GET", "/graph/v1.0/chats/[^/]+/messages", () => new Reply(503, { error: { code: "ServiceUnavailable", message: "busy" } }));
    const clock = fastClock();
    try {
      const running = channel.backfill(sink, missedSince(1731800000000).missed);
      await clock.until(() => fake.requests.length >= 2, 1, "Graph asked again");
      await channel.stop();
      await running;
      const tried = fake.requests.length;
      await vi.advanceTimersByTimeAsync(timeouts.retry);
      expect(fake.requests.length).toBe(tried);
    } finally {
      clock.end();
    }
    expect(events).toEqual([]);
  });

  it("a token that does not come is bounded by the request's time, as the request is", async () => {
    const timeouts = { request: 200, retry: 500 };
    const { channel, fake } = await connect({ endpoints: { token: () => new Promise<string>(() => {}), timeouts } });
    fake.route("POST", "/teams/v3/conversations/.*/activities", () => ({ id: "1731800000200" }));
    const clock = fastClock();
    try {
      let failure: string | undefined;
      void channel.send(`teams:#${CHAT}`, "hi", "s1").catch((error: Error) => void (failure = error.message));
      await vi.advanceTimersByTimeAsync(timeouts.retry - 1);
      expect(failure).toBeUndefined();
      await vi.advanceTimersByTimeAsync(timeouts.request + 1);
      expect(failure).toMatch(/^Teams did not answer within 1 s; tried for \d+ s, then gave up$/);
    } finally {
      clock.end();
    }
    expect(fake.requests).toEqual([]);
  });

  it("reads every page of a thread's replies, as Graph gives them in no order, and the roots after them", async () => {
    const since = 1731800000000;
    const root = since - 9000;
    const { channel, fake, events, sink } = await connect({ state, places: [`teams:#${CHANNEL}`] });
    const reply = (id: number, fields: Record<string, unknown> = {}) => graphMessage(id, { replyToId: String(root), ...fields });
    const unchanged = (from: number) => Array.from({ length: 50 }, (_each, index) => reply(from + index));
    fake.route("GET", "/graph/v1.0/teams/team-aad-1/channels/[^/]+/messages", (request) => {
      const page = request.query.get("page");
      if (page === "2") return { value: [graphMessage(since + 50, { replies: [] })], "@odata.nextLink": `${fake.graph}/teams/team-aad-1/channels/x/messages?page=3` };
      if (page === "3") return { value: [graphMessage(since - 20_000, { replies: [] })], "@odata.nextLink": `${fake.graph}/teams/team-aad-1/channels/x/messages?page=4` };
      return {
        value: [graphMessage(root, { replies: unchanged(root + 100), "replies@odata.nextLink": `${fake.graph}/teams/team-aad-1/channels/x/messages/${root}/replies?page=2` })],
        "@odata.nextLink": `${fake.graph}/teams/team-aad-1/channels/x/messages?page=2`,
      };
    });
    fake.route("GET", `/graph/v1.0/teams/team-aad-1/channels/[^/]+/messages/${root}/replies`, (request) =>
      request.query.get("page") === "2"
        ? { value: unchanged(root + 200), "@odata.nextLink": `${fake.graph}/teams/team-aad-1/channels/x/messages/${root}/replies?page=3` }
        : { value: [reply(root + 300, { lastModifiedDateTime: at(since + 30), lastEditedDateTime: at(since + 30), body: { contentType: "html", content: "<p>changed</p>" } })] },
    );
    await channel.backfill(sink, missedSince(since).missed);
    expect(fake.requested("GET", `/graph/v1.0/teams/team-aad-1/channels/[^/]+/messages/${root}/replies`).map((request) => request.query.get("page"))).toEqual(["2", "3"]);
    expect(fake.requested("GET", "/graph/v1.0/teams/team-aad-1/channels/[^/]+/messages").map((request) => request.query.get("page"))).toEqual([null, "2", "3"]);
    const happenings = await translated(channel, events);
    expect(happenings.map((h) => [h.kind, h.message, h.at, h.text])).toEqual([
      ["message", `teams:#${CHANNEL}/${root}/${root + 300}`, root + 300, "changed"],
      ["edit", `teams:#${CHANNEL}/${root}/${root + 300}`, since + 30, "changed"],
      ["message", `teams:#${CHANNEL}/${since + 50}`, since + 50, `message ${since + 50}`],
    ]);
  });

  it("requests that wait for a token wait for one getting, and what it gives after stop goes nowhere", async () => {
    const gettings: { scope: string; resolve: (token: string) => void; reject: (error: Error) => void }[] = [];
    const token = (scope: string | string[]) =>
      new Promise<string>((resolve, reject) => {
        gettings.push({ scope: String(scope), resolve: () => resolve(fakeToken(scope)), reject });
      });
    const { channel, fake } = await connect({ endpoints: { token, timeouts: { request: 1_000, retry: 1_500 } } });
    fake.route("POST", "/teams/v3/conversations/.*/activities", () => ({ id: "1731800000200" }));
    fake.route("GET", "/graph/v1.0/me", () => ({}));
    const unobserved: unknown[] = [];
    const onUnhandled = (reason: unknown) => unobserved.push(reason);
    process.on("unhandledRejection", onUnhandled);
    cleanup.push(async () => {
      process.off("unhandledRejection", onUnhandled);
    });
    const already = gettings.length;
    const tries = [channel.send(`teams:#${CHAT}`, "one", "s1"), channel.send(`teams:#${CHAT}`, "two", "s2"), channel.call("graph:GET /me", {})];
    const ended = await Promise.allSettled(tries);
    expect(ended.map((each) => each.status === "rejected" && /did not answer within 1 s; tried for \d+ s, then gave up$/.test(String(each.reason)))).toEqual([true, true, true]);
    const started = gettings.slice(already);
    expect(started.map((each) => each.scope.includes("graph") ? "graph" : "bot").sort()).toEqual(["bot", "graph"]);
    await channel.stop();
    started[0]!.resolve("late");
    started[1]!.reject(new Error("login refused"));
    await sleep(100);
    expect(fake.requests).toEqual([]);
    expect(gettings.length).toBe(already + 2);
    expect(unobserved).toEqual([]);
  });

  it("a request that is stopped before it begins starts no token getting, and leaves no error untaken", async () => {
    let gettings = 0;
    const { channel, fake } = await connect({
      endpoints: {
        token: (scope) => {
          gettings++;
          return fakeToken(scope);
        },
      },
    });
    const unobserved: unknown[] = [];
    const onUnhandled = (reason: unknown) => unobserved.push(reason);
    process.on("unhandledRejection", onUnhandled);
    cleanup.push(async () => {
      process.off("unhandledRejection", onUnhandled);
    });
    const file = { url: `${fake.serviceUrl}/v3/attachments/a1/views/original` };
    const already = gettings;
    await expect(channel.fetchFile(file, AbortSignal.abort(new Error("the reader went away")))).rejects.toThrow(/the reader went away/);
    expect(gettings).toBe(already);
    await channel.stop();
    await expect(channel.fetchFile(file, AbortSignal.timeout(WAIT_MS))).rejects.toThrow(/stopped/);
    await sleep(100);
    expect(gettings).toBe(already);
    expect(unobserved).toEqual([]);
    expect(fake.requests).toEqual([]);
  });

  it("keeps what it learned for the next start, readable only by this user", async () => {
    const { sockets, dir } = await connect();
    await sockets.send(inChannel({}));
    const file = join(dir, "channels", "teams.json");
    const kept = JSON.parse(readFileSync(file, "utf8"));
    expect(kept.conversations[CHANNEL]).toMatchObject({ type: "channel", team: TEAM, channelName: "General", tenant: TENANT });
    expect(kept.people["aad-alice"]).toEqual({ id: ALICE.id, name: "Alice" });
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });
});

describe("Teams typing", () => {
  it("is one sign for a chat, whose requests Teams counts together, and one for each thread of a channel", async () => {
    const { sockets, channel } = await connect();
    await sockets.send(inChannel({}));
    await sockets.send(activity({ id: "1731800000003", from: BOB }));
    const where = channel.working!.where!;
    expect(where(`teams:#${CHAT}/1731800000003`)).toBe(`teams:#${CHAT}`);
    expect(where(`teams:#${CHAT}`)).toBe(`teams:#${CHAT}`);
    expect(where(`teams:#${CHANNEL}/1731800000001`)).toBe(`teams:#${CHANNEL}/1731800000001`);
    expect(where(`teams:#${CHANNEL}/1731800000001/1731800000009`)).toBe(`teams:#${CHANNEL}/1731800000001/1731800000009`);
  });

  it("posts a typing activity in the thread or chat of the message, every 3 seconds, and only once when Teams refuses", async () => {
    const { sockets, channel, fake } = await connect();
    await sockets.send(inChannel({}));
    await sockets.send(activity({ id: "1731800000003", from: BOB }));
    fake.route("POST", "/teams/v3/conversations/([^/]+)/activities", () => ({ id: "1" }));
    const working = channel.working!;
    expect(working.every).toBe(3_000);
    expect(working.stop).toBeUndefined();
    await working.show(`teams:#${CHANNEL}/1731800000001`);
    await working.show(`teams:#${CHAT}/1731800000003`);
    const posted = () => fake.requested("POST", "/teams/v3/conversations/.*/activities");
    expect(posted().map((request) => [request.path, request.body])).toEqual([
      [`/teams/v3/conversations/${CHANNEL};messageid=1731800000001/activities`, { type: "typing" }],
      [`/teams/v3/conversations/${CHAT}/activities`, { type: "typing" }],
    ]);
    fake.route("POST", "/teams/v3/conversations/([^/]+)/activities", () => new Reply(429, { error: { code: "TooManyRequests", message: "slow down" } }));
    await expect(working.show(`teams:#${CHAT}/1731800000003`)).rejects.toThrow("429");
    expect(posted()).toHaveLength(3);
  });
});
