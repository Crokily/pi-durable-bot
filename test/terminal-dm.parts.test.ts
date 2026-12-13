import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { TerminalDm } from "../src/channels/terminal/dm.ts";

// The person's side of a bot's terminal DM (src/channels/terminal/dm.ts), which pots chat and the chat page both use:
// two clients of one file see every line, a request for secrets is answered once, and files are kept for the channel.

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-dm-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A line as the terminal channel writes the bot's: a message, or a request for secrets. */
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
    // A line of another person's DM is not this DM's.
    botLine(new TerminalDm(bot, "bob"), { text: "not yours" });
    for (const client of [chat, page]) expect(client.readFrom(0).lines.map((line) => line.text)).toEqual(["from pots chat", "from the page", "hello both"]);
    const offset = page.readFrom(0).offset;
    expect(offset).toBe(statSync(page.file).size);
    chat.say("later");
    expect(page.readFrom(offset).lines.map((line) => line.text)).toEqual(["later"]);
    // A half-written line waits until it ends.
    appendFileSync(page.file, '{"id":"m-half"');
    expect(page.readFrom(page.end()).lines).toEqual([]);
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
    expect((statSync(join(secrets, "slack.env")).mode & 0o777).toString(8)).toBe("600");
    const answer = chat.readFrom(0).lines.at(-1)!;
    expect(answer).toMatchObject({ person: "mia", answers: asked.id, text: `(the chat page: wrote SLACK_APP_TOKEN to ${join(secrets, "slack.env")}; skipped SLACK_BOT_TOKEN)` });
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
    expect(dm.readFrom(0).lines).toEqual([sent]);
  });
});
