import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import { createChannel } from "../src/channels/slack/index.ts";
import { Gateway } from "../src/gateway/gateway.ts";
import { FILES_DIR, MemoryChannel, SETTINGS } from "./support/core.ts";
import { fastClock } from "./support/fast-clock.ts";
import { Relay } from "./support/relay.ts";
import { APP_TOKEN, BOT_TOKEN, FakeSlack } from "./support/slack.ts";

const PLACES = ["C1", "C2", "C3", "C4"];
const THREADS = 21;
const LIMITED = ["conversations.replies", "conversations.info"];

it("reads with few calls after a reconnect, and holds up nothing else while it waits at Slack's limit", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-slack-limit-"));
  const fake = await FakeSlack.start();
  for (const id of PLACES) fake.conversations.set(id, { id, name: id.toLowerCase(), is_channel: true, is_member: true });
  for (const id of ["UALICE", "UBOB"]) fake.users.set(id, { id, name: id.toLowerCase() });
  const relay = await Relay.to(Number(new URL(fake.api).port));
  fake.port = relay.port;
  const secrets = join(dir, "slack.env");
  writeFileSync(secrets, `SLACK_APP_TOKEN=${APP_TOKEN}\nSLACK_BOT_TOKEN=${BOT_TOKEN}\n`);
  const slack = createChannel({ id: "slack", type: "slack", secrets }, { botDir: dir, botName: "Pots", log: () => {} }, fake.api);
  const other = new MemoryChannel();
  const sql = await openDatabase(join(dir, "bot.sqlite"));
  let reads = 0;
  const gateway = await Gateway.open(sql, {
    bot: "coworker",
    judge: () => undefined,
    settings: () => SETTINGS,
    fireTimer: async () => ({ submission: "timer" }),
    filesDir: FILES_DIR,
    print: (text) => void (text === "backfill done" && reads++),
  });
  const clock = fastClock(relay);
  try {
    void gateway.start({ name: "Coworker", isWorkingOn: () => false, deliver: async () => ({ submission: "s" }), responsibilities: async () => "" }, [slack, other]);
    await clock.until(() => gateway.channels.length === 2 && gateway.downChannels.length === 0, 1, "the connection");
    let last = 0;
    const say = (channel: string, user: string, text: string, thread?: string) => {
      const ts = `${Math.floor(Date.now() / 1_000)}.${String(++last).padStart(6, "0")}`;
      const message = { user, text, ts, ...(thread ? { thread_ts: thread } : {}) };
      fake.post(channel, message);
      fake.event({ type: "message", channel, channel_type: "channel", event_ts: ts, ...message });
      return ts;
    };
    const passes = async (seconds: number) => {
      const from = Date.now();
      await clock.until(() => Date.now() - from >= seconds * 1_000, seconds, `${seconds} seconds`);
    };
    let thread = "";
    let reply = "";
    for (let index = 0; index < THREADS; index++) {
      for (const place of PLACES) reply = say(place, "UBOB", `reply ${index}`, (thread = say(place, "UALICE", `thread ${index}`)));
      await passes(5);
    }
    await passes(120);
    for (const place of PLACES) say(place, "UALICE", "the last words before it is quiet");
    const logged = async () => (await sql.all<{ text: string }>("SELECT text FROM gw_events WHERE kind = 'message'")).map(({ text }) => text);
    await clock.until(async () => (await logged()).length === PLACES.length * (THREADS * 2 + 1), 5, "the threads in the log");
    await passes(300);

    for (const method of LIMITED) fake.fail(method, 429, Number.POSITIVE_INFINITY, 600);
    const before = fake.calls.length;
    fake.recycle("refresh_requested");
    await clock.until(() => fake.called("conversations.replies").length === 1, 5, "the read at the limit");
    let answered = false;
    void gateway.send("send-1", `slack:#C4/${reply}`, "an answer in the thread").then(() => (answered = true));
    void other.sink!.receive("other-1", { place: "general", text: "hello on the other channel" });
    await clock.until(async () => answered && (await logged()).includes("hello on the other channel"), 5, "the answer and the other channel's message");
    expect(fake.called("chat.postMessage").map((call) => call.params.thread_ts)).toEqual([thread]);
    expect(reads).toBe(0);

    for (const method of LIMITED) fake.fail(method, 429, 0);
    await clock.until(() => reads === 1, 15, "the end of the read");
    const count = (method: string) => fake.calls.slice(before).filter((call) => call.method === method).length;
    expect({ lists: count("users.conversations"), histories: count("conversations.history"), threads: count("conversations.replies") }).toEqual({ lists: 1, histories: PLACES.length, threads: PLACES.length + 1 });
  } finally {
    let stopped = false;
    void gateway.stop().then(() => (stopped = true));
    await clock.until(() => stopped, 5, "the gateway's stop");
    clock.end();
    await sql.close();
    await relay.close();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
