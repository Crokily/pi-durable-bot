import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { appendRecordSync, platformFile, readPlatform } from "../src/channels/test/index.ts";
import { type FakeModel, type FakeRequest, startFakeModel, wakes } from "./support/fake-model.ts";
import { FakeFeishu } from "./support/feishu.ts";
import { BOT, CHANNEL, ME, pause, TestGateway, waitFor } from "./support/gateway.ts";
import { WAIT_MS } from "./support/limits.ts";

const ENV = { POTS_TEST_TIME_SCALE: "0.05", NODE_OPTIONS: "--import=data:text/javascript,process.on('SIGXFSZ',()=>{})" };

let model: FakeModel;
let gateway: TestGateway;
let feishu: FakeFeishu | undefined;

const answerEachWord = (request: FakeRequest) => {
  const news = request.messages.slice(request.messages.findLastIndex((message) => message.role !== "user") + 1);
  const words = news.flatMap((message) => message.content.match(/\bword-\d\b/g) ?? []);
  return words.length > 0 ? { call: { name: "send", arguments: { to: `${CHANNEL}:#dm-alice`, text: words.join(" ") } } } : { text: "done" };
};
const answers = () => gateway.sent().flatMap((message) => message.text!.split(" ")).sort();
const said = (message: string) => gateway.output.some((line) => line.message === message);
const botJson = () => join(gateway.botDir, "bot.json");
const cannotGoOn = "the bot cannot go on after a storage error; it starts again once it can write";

/** A write past this size fails, as on a full disk: https://man7.org/linux/man-pages/man2/setrlimit.2.html (RLIMIT_FSIZE) */
const largestFile = (bytes: number | "unlimited") =>
  execFileSync("prlimit", ["--pid", readFileSync(join(gateway.home, "gateway.pid"), "utf8").trim(), `--fsize=${bytes}:unlimited`]);
const fillDisk = () => largestFile(40_000);
const freeDisk = () => largestFile("unlimited");

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
  await feishu?.close();
});

it("goes on by itself after another program held its database for longer than a write waits, also when its new bot.json was refused", async () => {
  model = await startFakeModel(answerEachWord, { delayMs: 1_000 });
  gateway = new TestGateway({ model, env: ENV });
  await gateway.start();
  writeFileSync(botJson(), readFileSync(botJson(), "utf8").replace('"type": "test"', '"type": "tset"'));
  await waitFor(() => said("applying bot.json failed"), { what: "the new bot.json to be refused" });
  gateway.say("dm-alice", "alice", "word-1");
  await waitFor(() => wakes(model).length === 1, { what: "the bot to work" });

  const other = new DatabaseSync(join(gateway.botDir, "bot.sqlite"), { timeout: WAIT_MS });
  other.exec("BEGIN IMMEDIATE");
  await waitFor(() => said("pi report"), { what: "a write that waited too long" });
  other.close();
  gateway.say("dm-alice", "alice", "word-2");

  await waitFor(() => answers().length >= 2, { what: "the answers" });
  expect(answers()).toEqual(["word-1", "word-2"]);
});

describe.skipIf(process.platform !== "linux")("a disk that is full for a while", { timeout: 60_000 }, () => {
  it("costs no answer: the bot starts again by itself, also when bot.json was cut short, and answers what came before, meanwhile and after once each", async () => {
    model = await startFakeModel(answerEachWord, { delayMs: 1_000 });
    gateway = new TestGateway({ model, env: ENV });
    await gateway.start();
    gateway.say("dm-alice", "alice", "word-1");
    await waitFor(() => wakes(model).length === 1, { what: "the bot to work" });

    fillDisk();
    writeFileSync(botJson(), readFileSync(botJson(), "utf8").slice(0, 100));
    gateway.say("dm-alice", "alice", "word-2");
    await waitFor(() => said(cannotGoOn), { what: "Pots to see it" });
    expect(await gateway.command("status")).toMatch(/^coworker: .*; cannot work until its bot\.sqlite can be written again: /m);
    freeDisk();
    gateway.say("dm-alice", "alice", "word-3");

    await waitFor(() => answers().length >= 3, { what: "the answers" });
    expect(answers()).toEqual(["word-1", "word-2", "word-3"]);
  });

  it("costs no message that a chat app could not hand over to a bot at rest: the bot stays connected, and once it can write it reads the message from the history", async () => {
    feishu = await FakeFeishu.start();
    const chat = { chat_id: "oc_1", name: "Lab", chat_mode: "group", group_message_type: "chat" };
    const history: Record<string, unknown>[] = [];
    feishu.route("GET", "/im/v1/chats", () => ({ items: [chat], has_more: false }));
    feishu.route("GET", "/im/v1/chats/oc_1", () => chat);
    feishu.route("GET", "/im/v1/messages", () => ({ items: history, has_more: false }));
    model = await startFakeModel(answerEachWord);
    gateway = new TestGateway({ model, env: ENV });
    const secrets = join(gateway.home, "feishu.env");
    writeFileSync(secrets, `FEISHU_APP_ID=${feishu.appId}\nFEISHU_APP_SECRET=${feishu.appSecret}\n`);
    const definition = JSON.parse(readFileSync(botJson(), "utf8")) as { channels: unknown[] };
    definition.channels.push({ id: "feishu", type: "feishu", secrets, domain: feishu.url });
    writeFileSync(botJson(), JSON.stringify(definition));
    await gateway.start();
    await waitFor(() => feishu!.connected, { what: "Feishu" });

    fillDisk();
    const now = String(Date.now());
    const text = JSON.stringify({ text: "word-1" });
    history.push({ message_id: "om_1", msg_type: "text", create_time: now, update_time: now, chat_id: "oc_1", sender: { id: "ou_a", id_type: "open_id", sender_type: "user" }, body: { content: text }, mentions: [] });
    const { code } = await feishu.push({
      schema: "2.0",
      header: { event_id: "ev_1", event_type: "im.message.receive_v1", create_time: now, token: "", app_id: feishu.appId, tenant_key: "tenant" },
      event: { sender: { sender_id: { open_id: "ou_a" }, sender_type: "user" }, message: { message_id: "om_1", create_time: now, chat_id: "oc_1", chat_type: "group", message_type: "text", content: text } },
    });
    expect(code).toBe(500);
    await waitFor(() => said(cannotGoOn), { what: "Pots to see it" });
    await pause(12_000);
    expect(feishu.connections).toBe(1);
    freeDisk();

    await waitFor(() => answers().length > 0, { what: "the answer" });
    expect(answers()).toEqual(["word-1"]);
  });

  it("does not keep a second bot away when the first one cannot stop", async () => {
    const fifo = () => join(gateway.home, "fifo");
    model = await startFakeModel((request) => (request.messages.at(-1)!.content.includes("write to the pipe") ? { call: { name: "write", arguments: { path: fifo(), content: "" } } } : answerEachWord(request)));
    gateway = new TestGateway({ model, env: ENV });
    execFileSync("mkfifo", [fifo()]);
    const second = join(gateway.home, "bots", "second");
    const platform = join(gateway.home, "platform-second");
    mkdirSync(second);
    mkdirSync(platform);
    const definition = JSON.parse(readFileSync(botJson(), "utf8")) as { channels: { dir: string }[] };
    definition.channels[0]!.dir = platform;
    writeFileSync(join(second, "bot.json"), JSON.stringify(definition));
    await gateway.start();
    gateway.say("dm-alice", "alice", "write to the pipe");
    await waitFor(() => gateway.query(`SELECT 1 FROM pi_tasks WHERE json_extract(record, '$.state.checkpoint.phase') = 'execute'`).length === 1, { what: "the first bot to write to a pipe that nobody reads" });

    fillDisk();
    gateway.say("dm-alice", "alice", "more");
    appendRecordSync(platformFile(platform), { id: "m-1", at: Date.now(), type: "message", place: "dm-bob", person: "bob", text: "word-1" });
    await waitFor(() => gateway.output.filter((line) => line.message === cannotGoOn).length === 2, { what: "Pots to see it" });
    freeDisk();

    await waitFor(() => readPlatform(platform).some((record) => record.person === ME), { what: "the second bot's answer" });
    expect(gateway.output.some((line) => line.bot === BOT && line.message === "bot stopped")).toBe(false);
  });
});
