import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { dmTimes, TerminalDm } from "../src/channels/terminal/dm.ts";
import { createChannel } from "../src/channels/test/index.ts";
import type { ChannelSink } from "../src/core/channel.ts";
import { CLAIM_LINE } from "../src/core/env-file.ts";
import { homedir } from "node:os";

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-dm-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const botLine = (dm: TerminalDm, line: Record<string, unknown>) => {
  mkdirSync(dm.dir, { recursive: true });
  const record = { id: `m-${Math.random().toString(36).slice(2)}`, type: "message", at: Date.now(), place: dm.place, person: "bot", ...line };
  appendFileSync(dm.file, `${JSON.stringify(record)}\n`);
  return record;
};

describe("the terminal DM", () => {
  it("shows two clients every line, the person's and the bot's, in order", () => {
    const bot = temp();
    const chat = new TerminalDm(bot, "mia");
    const page = new TerminalDm(bot, "mia");
    chat.say("from pots chat");
    page.say("from the page");
    botLine(chat, { text: "hello both" });
    botLine(new TerminalDm(bot, "bob"), { text: "not yours" });
    for (const client of [chat, page]) expect(client.read().lines.map((line) => [line.from, line.text])).toEqual([["you", "from pots chat"], ["you", "from the page"], ["bot", "hello both"]]);
    const cursor = page.read().cursor;
    expect(page.changedSince(cursor)).toBe(false);
    chat.say("later");
    expect(page.changedSince(cursor)).toBe(true);
    expect(page.read(cursor).lines.map((line) => line.text)).toEqual(["later"]);
    appendFileSync(page.file, '{"id":"m-half"');
    expect(page.read(page.read().cursor).lines).toEqual([]);
  });

  it("answers a request for secrets once, writes only to the secrets folder, and tells the bot only the keys", () => {
    const bot = temp();
    const secrets = join(temp(), "secrets");
    const chat = new TerminalDm(bot, "mia");
    const page = new TerminalDm(bot, "mia");
    const asked = botLine(chat, { text: "Paste the tokens", secret: { file: "slack.env", keys: ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"] } });
    expect(page.openRequests().map((line) => line.id)).toEqual([asked.id]);
    const first = page.answerSecret(asked.id, { SLACK_APP_TOKEN: " xapp-1 ", SLACK_BOT_TOKEN: "" }, "the chat page", secrets);
    expect(first).toEqual({ saved: ["SLACK_APP_TOKEN"], skipped: ["SLACK_BOT_TOKEN"], path: join(secrets, "slack.env") });
    expect(chat.answerSecret(asked.id, { SLACK_APP_TOKEN: "other", SLACK_BOT_TOKEN: "other" }, "pots chat", secrets)).toBe("answered");
    expect(readFileSync(join(secrets, "slack.env"), "utf8")).toBe("SLACK_APP_TOKEN=xapp-1\n");
    if (process.platform !== "win32") expect((statSync(join(secrets, "slack.env")).mode & 0o777).toString(8)).toBe("600");
    const answer = chat.read().lines.at(-1)!;
    expect(answer).toMatchObject({ from: "you", answers: asked.id, saved: ["SLACK_APP_TOKEN"], skipped: ["SLACK_BOT_TOKEN"], text: `(the chat page: wrote SLACK_APP_TOKEN to ${join(secrets, "slack.env")}; skipped SLACK_BOT_TOKEN)` });
    expect(readFileSync(chat.file, "utf8")).not.toContain("xapp-1");
    expect(chat.openRequests()).toEqual([]);
    expect(page.answerSecret("m-none", { A: "x" }, "the chat page", secrets)).toBe("missing");
  });

  it("refuses a value with a line break before anything is written", () => {
    const bot = temp();
    const secrets = join(temp(), "secrets");
    const dm = new TerminalDm(bot, "mia");
    const asked = botLine(dm, { text: "Key?", secret: { file: "a.env", keys: ["A"] } });
    expect(() => dm.answerSecret(asked.id, { A: "a\nB=injected" }, "the chat page", secrets)).toThrow("line break");
  });

  it("keeps a file the person sends in the terminal folder, under a plain name", () => {
    const bot = temp();
    const dm = new TerminalDm(bot, "mia");
    const file = dm.saveFile("../../etc/passwd\u0000.png", "image/png", new Uint8Array([1, 2, 3]));
    expect(file).toMatchObject({ name: "passwd.png", type: "image/png", size: 3 });
    expect(file.url).toMatch(/^uploads\/[\w-]+\/passwd\.png$/);
    expect([...readFileSync(join(dm.dir, file.url!))]).toEqual([1, 2, 3]);
    const sent = dm.say("a picture", { files: [file] });
    expect(dm.read().lines).toEqual([sent]);
  });

  it("ends a line a crash cut short before the next record, and reads on", () => {
    const bot = temp();
    const dm = new TerminalDm(bot, "mia");
    dm.say("before");
    appendFileSync(dm.file, '{"id":"m-torn","type":"mess');
    dm.say("after the crash");
    botLine(dm, { text: "the bot reads on" });
    expect(new TerminalDm(bot, "mia").read().lines.map((line) => line.text)).toEqual(["before", "after the crash", "the bot reads on"]);
  });

  it("lets the channel read on past a line a crash cut short, and says so in the log", async () => {
    const dir = temp();
    const dm = new TerminalDm(dir, "mia");
    dm.say("first");
    appendFileSync(dm.file, '{"id":"m-torn","type":"mess');
    dm.say("second");
    const received: string[] = [];
    const logged: string[] = [];
    const sink = { firstStart: false, receive: async (_: string, raw: { text?: string }) => void received.push(raw.text ?? ""), log: (event: string) => void logged.push(event) } as unknown as ChannelSink;
    const channel = createChannel({ id: "terminal", type: "test", dir, me: "bot" }, { botDir: dir, botName: "Ada" } as never);
    await channel.start(sink);
    await channel.stop();
    expect(received).toEqual(["first", "second"]);
    expect(logged).toEqual(["a line of platform.jsonl is not a record; skipped"]);
  });

  it("gives the bot every message after a line a crash cut in the middle of a Chinese character, as the page shows them", async () => {
    const dir = temp();
    const dm = new TerminalDm(dir, "mia");
    appendFileSync(dm.file, Buffer.from('{"id":"m-torn","type":"message","place":"dm-mia","person":"mia","text":"字').subarray(0, -2));
    dm.say("read with the cut line");
    const received: string[] = [];
    const logged: string[] = [];
    const sink = { firstStart: false, receive: async (_: string, raw: { text?: string }) => void received.push(raw.text ?? ""), log: (event: string) => void logged.push(event) } as unknown as ChannelSink;
    const channel = createChannel({ id: "terminal", type: "test", dir, me: "bot" }, { botDir: dir, botName: "Ada" } as never);
    await channel.start(sink);
    dm.say("read after it");
    await vi.waitUntil(() => received.length + logged.length >= 3);
    await channel.stop();
    expect(received).toEqual(["read with the cut line", "read after it"]);
    expect(logged).toEqual(["a line of platform.jsonl is not a record; skipped"]);
    expect(new TerminalDm(dir, "mia").read().lines.map((line) => line.text)).toEqual(["read with the cut line", "read after it"]);
  });

  it("knows a message as it is now: its edits, its reactions as emoji, and that it was deleted", () => {
    const bot = temp();
    const dm = new TerminalDm(bot, "mia");
    const hello = botLine(dm, { text: "hello" });
    const ask = botLine(dm, { text: "Key?", secret: { file: "a.env", keys: ["A"] } });
    const other = botLine(dm, { text: "Other key?", secret: { file: "b.env", keys: ["B"] } });
    botLine(dm, { type: "edit", message: hello.id, text: "hello again" });
    botLine(dm, { type: "reaction_added", message: hello.id, emoji: "white_check_mark" });
    botLine(dm, { type: "reaction_added", message: hello.id, emoji: "eyes" });
    botLine(dm, { type: "reaction_removed", message: hello.id, emoji: "eyes" });
    botLine(dm, { type: "delete", message: ask.id });
    expect(dm.read().lines.find((line) => line.type === "reaction_added")?.emoji).toBe("✅");
    const history = new TerminalDm(bot, "mia").history(10).lines;
    expect(history.find((line) => line.id === hello.id)).toMatchObject({ text: "hello again", edited: expect.any(Number), reactions: ["✅"] });
    expect(history.find((line) => line.id === ask.id)).toMatchObject({ deleted: true });
    expect(dm.openRequests().map((line) => line.id)).toEqual([other.id]);
    expect(dm.answerSecret(ask.id, { A: "x" }, "the chat page", join(temp(), "secrets"))).toBe("missing");
  });

  it("keeps every open request in the history, also when it is older than the last messages", () => {
    const bot = temp();
    const dm = new TerminalDm(bot, "mia");
    const ask = botLine(dm, { text: "Key?", secret: { file: "a.env", keys: ["A"] } });
    for (let i = 0; i < 5; i++) dm.say(`message ${i}`);
    expect(dm.history(2).lines.map((line) => line.id)).toEqual([ask.id, expect.any(String), expect.any(String)]);
  });

  it("finishes an answer a crash cut off after its values were written, and opens the request again when they were not", () => {
    const bot = temp();
    const secrets = join(temp(), "secrets");
    const dm = new TerminalDm(bot, "mia");
    const written = botLine(dm, { text: "Key?", secret: { file: "a.env", keys: ["A"] } });
    const lost = botLine(dm, { text: "Other key?", secret: { file: "b.env", keys: ["B"] } });
    mkdirSync(join(bot, "answered"), { recursive: true });
    mkdirSync(secrets, { recursive: true });
    writeFileSync(join(secrets, "a.env"), `A=value\n${CLAIM_LINE}c-1\n`);
    writeFileSync(join(bot, "answered", written.id), JSON.stringify({ claim: "c-1", path: join(secrets, "a.env"), saved: ["A"], skipped: [], by: "the chat page" }));
    writeFileSync(join(bot, "answered", lost.id), JSON.stringify({ claim: "c-2", path: join(secrets, "b.env"), saved: ["B"], skipped: [], by: "pots chat" }));
    expect(dm.answerSecret(lost.id, { B: "x" }, "the chat page", secrets)).toBe("answered");
    const old = new Date(Date.now() - dmTimes.staleClaimMs - 1_000);
    for (const id of [written.id, lost.id]) utimesSync(join(bot, "answered", id), old, old);
    dm.recover();
    expect(dm.answered(written.id)).toBe(true);
    expect(readFileSync(join(secrets, "a.env"), "utf8")).toBe("A=value\n");
    expect(dm.openRequests().map((line) => line.id)).toEqual([lost.id]);
    expect(dm.answerSecret(lost.id, { B: "new" }, "the chat page", secrets)).toMatchObject({ saved: ["B"] });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("takes a claim that cannot be made as a failure, not as an answer", () => {
    const bot = temp();
    const dm = new TerminalDm(bot, "mia");
    const ask = botLine(dm, { text: "Key?", secret: { file: "a.env", keys: ["A"] } });
    mkdirSync(join(bot, "answered"), { mode: 0o500 });
    try {
      expect(() => dm.answerSecret(ask.id, { A: "x" }, "the chat page", join(temp(), "secrets"))).toThrow(/EACCES/);
    } finally {
      chmodSync(join(bot, "answered"), 0o700);
    }
    expect(dm.openRequests().map((line) => line.id)).toEqual([ask.id]);
  });

  it("is the DM in the folder the bot's terminal channel uses", () => {
    const bot = temp();
    expect(TerminalDm.of(bot, [{ id: "slack", type: "slack" }])).toBeUndefined();
    expect(TerminalDm.of(bot, [{ id: "terminal", type: "terminal" }])?.dir).toBe(join(bot, "terminal"));
    expect(resolve(TerminalDm.of(bot, [{ id: "t", type: "terminal", dir: "~/elsewhere" }])!.dir)).toBe(join(homedir(), "elsewhere"));
  });
});
