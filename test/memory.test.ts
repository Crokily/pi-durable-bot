import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { withAgeNote } from "../src/agent/memory.ts";
import { openDatabase } from "../src/agent/agent.ts";
import { cutIndex, indexStatus, loadIndex, today } from "../src/bot/memory.ts";
import { renderHandoff, renderTidy } from "../src/bot/prompt.ts";
import { beginTidies, ownFiles, tidyDue } from "../src/bot/tidy.ts";
import { agentRequests, coworker, type FakeModel, type FakeReply, type FakeRequest, isChild, lastUser, startFakeModel, wakes } from "./support/fake-model.ts";
import { ME, pause, TestGateway, waitFor } from "./support/gateway.ts";
import { WAIT_MS } from "./support/limits.ts";

const DAY = 86_400_000;
let model: FakeModel;
let gateway: TestGateway;

afterEach(async () => {
  await gateway?.dispose();
  await model?.close();
  expect(gateway.output.filter((line) => /failed|unhandled|could not|no answer/i.test(String(line.message)))).toEqual([]);
});

const own = () => join(gateway.botDir, "memory");
const write = (path: string, content: string): FakeReply => ({ call: { name: "write", arguments: { path, content } } });
const state = (key: string) => gateway.query<{ value: string }>("SELECT value FROM bot_state WHERE key = ?", key)[0]?.value;
const isTidy = (request: FakeRequest) => isChild(request) && lastUser(request).includes("Pots starts this at most once a day");
const tidies = () => model.requests.filter((request) => isTidy(request) && request.messages.at(-1)?.role === "user");
const ended = async (id: string) => new RegExp(`^${id} "tidy": ended`, "m").test(await gateway.command("children"));

function writesTheFileItIsToldToNote(answerTidy: (step: number) => FakeReply): (request: FakeRequest) => FakeReply {
  return (request) => {
    if (isTidy(request)) return answerTidy(request.messages.filter((message) => message.role === "tool").length);
    const last = request.messages.at(-1)!;
    const file = last.role === "user" ? / note (\S+)/.exec(last.content)?.[1] : undefined;
    return file === undefined ? coworker(request) : write(join(gateway.botDir, file), `${request.messages.length}\n`);
  };
}

async function say(text: string): Promise<void> {
  const idle = () => gateway.output.filter((line) => line.message === "agent idle").length;
  const before = idle();
  gateway.say("general", "alice", `@${ME} ${text}`);
  await waitFor(() => idle() > before, { what: `the end of the run for "${text}"` });
}

describe("memory", { timeout: 90_000 }, () => {
  it("shows both MEMORY.md at the end of the prompt as they were when the page began", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const own = join(gateway.botDir, "memory");
    const shared = join(gateway.home, "memory");
    for (const folder of [own, shared]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(own, "MEMORY.md"), "- [Alice likes tea](alice-tea.md) — what she drinks\n");
    writeFileSync(join(own, "alice-tea.md"), "Alice likes tea.\n");
    await gateway.start();
    gateway.say("general", "alice", `@${ME} hello`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    const first = agentRequests(model).at(-1)!.system;
    expect(first).toMatch(/\(as it was when this page began\):\n\nMEMORY\.md: 1\/200 lines, 0\.1\/25 KB; 0 lines link to expired memories\.\n\n- \[Alice likes tea\]\(alice-tea\.md\) — what she drinks\n\n/);
    expect(first).toMatch(/\(shared, as it was when this page began\):\n\nThis MEMORY\.md is empty\.$/);

    writeFileSync(join(shared, "MEMORY.md"), "- [Time zone](tz.md) — Australia/Sydney\n");
    writeFileSync(join(shared, "tz.md"), "Australia/Sydney.\n");
    gateway.say("general", "alice", `@${ME} again`);
    await waitFor(() => gateway.sent().length === 2, { what: "the second reply" });
    expect(agentRequests(model).at(-1)!.system).toBe(first);
    expect((await gateway.run(["turn-page"])).status).toBe(0);
    gateway.say("general", "alice", `@${ME} new page`);
    await waitFor(() => gateway.sent().length === 3, { what: "the reply on the new page" });
    expect(agentRequests(model).at(-1)!.system).toMatch(/\(shared, as it was when this page began\):\n\nMEMORY\.md: 1\/200 lines, 0\/25 KB; 0 lines link to expired memories\.\n\n- \[Time zone\]\(tz\.md\) — Australia\/Sydney$/);
  });

  it("starts a child that holds the bot's files against the log after 5 runs that changed them, once a day, and tells the next wake once, also when Pots dies between", async () => {
    model = await startFakeModel(
      writesTheFileItIsToldToNote((step) => {
        if (step === 0) return write(join(own(), "MEMORY.md"), "- [Build the site](build.md)\n");
        return { text: "Took out memory/tea.md: test:#general/1.\nnotes.md has no line for the invoice: test:#general/2." };
      }),
    );
    gateway = new TestGateway({ model });
    mkdirSync(own(), { recursive: true });
    writeFileSync(join(own(), "old.md"), "Written before.\n");
    writeFileSync(join(own(), "trip.md"), "---\nexpires: 2020-01-01\n---\n\nAway.\n");
    for (const name of ["old.md", "trip.md"]) utimesSync(join(own(), name), new Date(Date.now() - DAY), new Date(Date.now() - DAY));
    await gateway.start();
    const files = ["notes.md", "memory/build.md", "AGENTS.md", "notes.md"];
    for (const [index, file] of files.entries()) {
      await say(`note ${file}`);
      await waitFor(() => state("memory_changes") === String(index + 1), { what: `change ${index + 1}` });
    }
    await say("thanks");
    await pause(1_000);
    expect(state("memory_changes")).toBe("4");
    expect(tidies()).toEqual([]);

    await say("note memory/tea.md");
    await waitFor(() => tidies().length === 1, { what: "the tidy" });
    const [first] = tidies();
    expect(first!.messages.at(-1)!.content).toMatch(
      /^\[brief from Pots; you are child c1\]\nPots starts this at most once a day, when the bot's files have changed\. Changed since \d{4}-[^:]+:\d\d:\d\d [^:]+: AGENTS\.md, notes\.md, memory\/build\.md, memory\/tea\.md\. Past their expires date: memory\/trip\.md\.\n\nThe bot's files are an index to the message log; /,
    );
    await waitFor(() => ended("c1"), { what: "the tidy's end" });
    await pause(1_000);
    expect(wakes(model).filter((wake) => wake.includes("tidied your files"))).toEqual([]);
    await gateway.kill();
    await gateway.start();

    await say("hello");
    expect(wakes(model).at(-1)).toMatch(
      /\n\nChild c1 tidied your files \(ended \d{4}-[^)]+\)\)\. Only you see this\. What it changed in memory\/ is done; what it found in the other files is for you to settle:\nTook out memory\/tea\.md: test:#general\/1\.\nnotes\.md has no line for the invoice: test:#general\/2\.\nYour copy of memory\/MEMORY\.md on this page is older than the file\.$/,
    );
    await waitFor(() => state("memory_changes") === "0" && Number(state("memory_dream_at")) > Date.now() - 60_000, { what: "the tidy's end to be counted from" });
    for (const file of [...files, "memory/tea.md"]) await say(`note ${file}`);
    await waitFor(() => state("memory_changes") === "5", { what: "5 more changes" });
    await pause(1_000);
    expect(wakes(model).filter((wake) => wake.includes("tidied your files"))).toHaveLength(1);
    expect(tidies()).toHaveLength(1);
  });

  it("tidies with the model and thinking level the bot works with, also on a fallback", async () => {
    const files = writesTheFileItIsToldToNote(() => ({ text: "Nothing to take out." }));
    model = await startFakeModel((request) => (request.model === "coworker" ? { fail: { status: 429, message: "you have reached your session usage limit" } } : files(request)));
    gateway = new TestGateway({ model, moreModels: true, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    const definition = join(gateway.botDir, "bot.json");
    writeFileSync(definition, JSON.stringify({ ...JSON.parse(readFileSync(definition, "utf8")), thinking: "low", fallback: [{ model: "fake/helper", thinking: "high" }] }));
    await gateway.start();
    gateway.say("general", "alice", `@${ME} hello`);
    await waitFor(() => gateway.sent().length === 1, { what: "the answer on the fallback" });
    await waitFor(() => gateway.output.findLast((line) => /^agent (working|idle)$/.test(String(line.message)))?.message === "agent idle", { what: "the end of its run" });
    for (const file of ["notes.md", "memory/build.md", "AGENTS.md", "notes.md", "memory/tea.md"]) await say(`note ${file}`);
    await waitFor(() => tidies().length === 1, { what: "the tidy" });
    expect(tidies().map(({ model, thinking }) => ({ model, thinking }))).toEqual([{ model: "helper", thinking: "high" }]);
    gateway.output.splice(0, gateway.output.length, ...gateway.output.filter((line) => !/failed/i.test(String(line.message))));
  });

  it("wakes nobody when a tidy fails, not when its model answers again either, and starts no other that day", async () => {
    let spent = true;
    const script = writesTheFileItIsToldToNote(() => (spent ? { fail: { status: 429, message: "you (alice) have reached your weekly usage limit, upgrade for higher limits" } } : { text: "Nothing." }));
    model = await startFakeModel(script);
    gateway = new TestGateway({ model, env: { POTS_TEST_TIME_SCALE: "0.01" } });
    await gateway.start();
    for (let run = 1; run <= 5; run++) await say("note notes.md");
    await waitFor(async () => /^c1 "tidy": failed/m.test(await gateway.command("children")), { what: "the failed tidy" });
    const woken = () => gateway.query("SELECT id FROM bot_wakes").length;
    expect(woken()).toBe(5);
    spent = false;
    await waitFor(() => !/\nmodel /.test(gateway.pots("status")), { what: "the model to answer again" });
    await pause(1_000);
    expect(woken()).toBe(5);
    await say("note notes.md");
    await waitFor(() => state("memory_changes") === "6", { what: "one more change" });
    await pause(1_000);
    expect(tidies()).toHaveLength(1);
    expect(wakes(model).at(-1)).not.toContain("tidied your files");
    gateway.output.splice(0, gateway.output.length, ...gateway.output.filter((line) => !/failed/i.test(String(line.message))));
  });

  it("has no tidy with settings.memoryTidy false, and no memory section either with settings.autoMemory false; bot.json may still have settings.memoryExtraction", async () => {
    model = await startFakeModel(writesTheFileItIsToldToNote(() => ({ text: "Nothing." })));
    gateway = new TestGateway({ model, settings: { memoryTidy: false, memoryExtraction: true } });
    await gateway.start();
    const db = new DatabaseSync(join(gateway.botDir, "bot.sqlite"), { timeout: WAIT_MS });
    db.exec("INSERT INTO bot_state (key, value) VALUES ('memory_changes', '7')");
    db.close();
    const set = async (settings: Record<string, unknown>) => {
      const file = join(gateway.botDir, "bot.json");
      const definition = JSON.parse(readFileSync(file, "utf8")) as { settings: Record<string, unknown> };
      const applied = () => gateway.output.filter((line) => line.message === "definition applied").length;
      const before = applied();
      writeFileSync(file, JSON.stringify({ ...definition, settings: { ...definition.settings, ...settings } }));
      await waitFor(() => applied() > before, { what: "the new definition" });
    };
    await say("note notes.md");
    expect(agentRequests(model).at(-1)!.system).toContain("# Memory\n\nYour memory is the message log.");
    await set({ memoryTidy: true, autoMemory: false });
    await say("note notes.md");
    expect(agentRequests(model).at(-1)!.system).not.toContain("# Memory\n");
    await pause(1_000);
    expect(tidies()).toEqual([]);
    await set({ autoMemory: true });
    await say("note notes.md");
    await waitFor(() => tidies().length === 1, { what: "the tidy" });
  });

  it("starts a new page with the list in notes.md, and says where the page before is in the log", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    await gateway.start();
    await say("the first page");
    writeFileSync(join(gateway.botDir, "notes.md"), "- Alice's invoice: test:#general/1\n");
    await gateway.command("turn-page");
    await say("the second page");
    const second = wakes(model).at(-1)!;
    const start = agentRequests(model).at(-1)!.messages.find((message) => message.content.startsWith("[turned the page]"))!.content;
    const [, from, to] = /; the page before this one is pi_entries (\d+) to (\d+) of conversation 1\. Before you take up/.exec(start)!;
    expect(start.endsWith(`\n\n## What is open (${join(gateway.botDir, "notes.md")})\n- Alice's invoice: test:#general/1`)).toBe(true);
    const page = (first: string, last: string) =>
      gateway.query<{ text: string }>("SELECT group_concat(record) AS text FROM pi_entries WHERE conversation_id = 1 AND id BETWEEN ? AND ?", Number(first), Number(last))[0]!.text;
    expect(page(from!, to!)).toContain("the first page");
    expect(second).toContain("the second page");

    writeFileSync(join(gateway.botDir, "notes.md"), "");
    await gateway.command("turn-page");
    await say("the third page");
    const next = agentRequests(model).at(-1)!.messages.find((message) => message.content.startsWith("[turned the page]"))!.content;
    const range = /pi_entries (\d+) to (\d+) of/.exec(next)!;
    expect(next).toMatch(/## What is open \(\S+notes\.md\)\n\(nothing\)$/);
    expect(page(range[1]!, range[2]!)).toContain("the second page");
    expect(page(range[1]!, range[2]!)).not.toContain("the first page");
  });

  it("deletes a tidy that an older Pots left half done when it stopped", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    await gateway.start();
    await say("hello");
    await gateway.stop();
    const db = new DatabaseSync(join(gateway.botDir, "bot.sqlite"));
    db.exec(`INSERT INTO pi_conversations (id, record) VALUES (900000, '{"id":900000,"parent":{"conversationId":1,"at":2}}')`);
    db.close();
    await gateway.start();
    expect(gateway.output.find((line) => line.message === "deleted memory forks a stop left")?.forks).toBe(1);
    expect(gateway.query("SELECT id FROM pi_conversations WHERE id = 900000")).toEqual([]);
    await say("hello again");
  });

  it("shows MEMORY.md without the lines of expired memories, and names its links to missing files and the files it has no line for", async () => {
    model = await startFakeModel();
    gateway = new TestGateway({ model });
    const own = join(gateway.botDir, "memory");
    mkdirSync(own, { recursive: true });
    const day = new Date();
    day.setDate(day.getDate() - 1);
    const yesterday = today(day);
    writeFileSync(join(own, "MEMORY.md"), "- [Omen](omen.md) — reach Omen with ssh omen\n- [Trip](trip.md) — Alice is away until yesterday\n- [Gone](gone.md) — a file that is not there\n");
    writeFileSync(join(own, "omen.md"), "---\nname: omen\ndescription: how to reach Omen\nsource: Alice, test:#general, 2026-11-20\n---\n\nssh omen\n");
    writeFileSync(join(own, "trip.md"), `---\nname: trip\ndescription: Alice's trip\nexpires: ${yesterday}\n---\n\nAway.\n`);
    writeFileSync(join(own, "tz.md"), "---\nname: tz\ndescription: time zone\n---\n\nSydney.\n");
    await gateway.start();
    gateway.say("general", "alice", `@${ME} hello`);
    await waitFor(() => gateway.sent().length === 1, { what: "the reply" });
    const system = agentRequests(model).at(-1)!.system;
    expect(system).toMatch(
      /\(as it was when this page began\):\n\nMEMORY\.md: 3\/200 lines, 0\.1\/25 KB; 1 line links to an expired memory\.\n\n- \[Omen\]\(omen\.md\) — reach Omen with ssh omen\n- \[Gone\]\(gone\.md\) — a file that is not there\n\nIn \S+[\\/]memory\/: MEMORY\.md links to files that do not exist: gone\.md\. These memory files have no line in MEMORY\.md: tz\.md\.\n\n/,
    );
    expect(system).not.toContain("Trip");
    expect(existsSync(join(own, "trip.md"))).toBe(true);
  });
});

describe("memory parts", () => {
  let dir: string;
  let folders: { own: string; shared: string };
  const make = () => {
    dir = mkdtempSync(join(tmpdir(), "pots-memory-"));
    folders = { own: join(dir, "bot", "memory"), shared: join(dir, "shared") };
    for (const folder of [folders.own, folders.shared, join(dir, "outside")]) mkdirSync(folder, { recursive: true });
  };
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("starts a tidy after 5 changes of the bot's files and a day after the last one began or ended, and names what changed since", async () => {
    make();
    const sql = await openDatabase(":memory:");
    try {
      await sql.exec("CREATE TABLE bot_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      const installed = Date.UTC(2026, 11, 26, 9);
      const at = (hours: number) => installed + hours * 3_600_000;
      await sql.run("INSERT INTO bot_state (key, value) VALUES ('memory_dream_at', ?), ('memory_changes', '3'), ('memory_changed', 'extract')", String(at(-20)));
      await beginTidies(sql, installed);
      const changedAt = new Map([["notes.md", at(-30)], ["memory/old.md", at(-10)]]);
      const look = (hours: number, tidies: Parameters<typeof tidyDue>[2] = {}) => tidyDue(sql, [...changedAt].map(([name, changedAt]) => ({ name, changedAt })), tidies, at(hours));
      expect(await look(1)).toBeUndefined();
      expect(await sql.get("SELECT value FROM bot_state WHERE key = 'memory_changes'")).toEqual({ value: "3" });
      changedAt.set("notes.md", at(2));
      expect(await look(2)).toBeUndefined();
      changedAt.set("notes.md", at(3));
      expect(await look(3)).toBeUndefined();
      expect(await look(4)).toEqual({ since: installed, changed: ["notes.md"] });

      const failed = { startedAt: at(4) };
      expect(await look(27, failed)).toBeUndefined();
      expect(await look(28, failed)).toEqual({ since: installed, changed: ["notes.md"] });

      const done = { startedAt: at(28), endedAt: at(28.5) };
      changedAt.set("memory/new.md", at(28.4));
      expect(await look(29, { startedAt: at(28), done })).toBeUndefined();
      for (const hours of [30, 31, 32, 33, 34]) {
        changedAt.set("notes.md", at(hours));
        expect(await look(hours, { startedAt: at(28), done })).toBeUndefined();
      }
      expect(await look(52, { startedAt: at(28), done })).toBeUndefined();
      expect(await look(53, { startedAt: at(28), done })).toEqual({ last: at(28.5), since: at(28.5), changed: ["notes.md"] });
    } finally {
      await sql.close();
    }
  });

  it("finds the bot's own files by their names in its folder", async () => {
    make();
    const bot = join(dir, "bot");
    mkdirSync(join(folders.own, "people"));
    for (const name of ["AGENTS.md", "notes.md", "bot.json", "memory/MEMORY.md", "memory/people/ana.md", "memory/map.png"]) writeFileSync(join(bot, name), "x");
    expect(await ownFiles(bot)).toEqual(["AGENTS.md", "notes.md", "memory/MEMORY.md", "memory/people/ana.md"].map((name) => ({ name, changedAt: statSync(join(bot, name)).mtimeMs })));
  });

  it("says when the last tidy ended when there was one", () => {
    dir = "";
    const [last, since] = [Date.UTC(2026, 11, 25, 7), Date.UTC(2026, 11, 26, 7)];
    expect(renderTidy({ last, since: last, changed: ["notes.md"] }, [])).toMatch(/^Pots starts this at most once a day, when the bot's files have changed\. The last one ended 2026-12-25 [^.]+\. Changed since: notes\.md\.\n\nThe bot's files are an index/);
    expect(renderTidy({ since, changed: ["notes.md"] }, [])).toMatch(/^Pots starts this at most once a day, when the bot's files have changed\. Changed since 2026-12-26 [^.]+: notes\.md\.\n\nThe bot's files are an index/);
  });

  it("shows a new page the first 12,000 characters of a longer list, by whole lines, and how many lines are left", () => {
    dir = "";
    const lines = Array.from({ length: 200 }, (_, index) => `- thing ${String(index + 1).padStart(3, "0")}: ${"x".repeat(86)}`);
    const list = (count: number) => renderHandoff({ from: 1, to: 2 }, `${lines.slice(0, count).join("\n")}\n`, "/bot/notes.md").split("## What is open (/bot/notes.md)\n")[1];
    expect(list(120)).toBe(lines.slice(0, 120).join("\n"));
    expect(list(200)).toBe(`${lines.slice(0, 120).join("\n")}\n(80 more lines are in the file.)`);
    expect(list(121)).toBe(`${lines.slice(0, 120).join("\n")}\n(1 more line is in the file.)`);
  });

  it("states how full a MEMORY.md is and how many of its lines link to expired memories", () => {
    expect(indexStatus("\n", 0)).toBe("");
    expect(indexStatus(`${"x".repeat(99)}\n`.repeat(100), 1)).toBe("MEMORY.md: 100/200 lines, 10/25 KB; 1 line links to an expired memory.");
    expect(indexStatus(`${"x".repeat(144)}\n`.repeat(69), 4)).toBe("MEMORY.md: 69/200 lines, 10/25 KB; 4 lines link to expired memories.");
    expect(indexStatus("- [a](a.md) — a\n".repeat(30), 0)).toBe("MEMORY.md: 30/200 lines, 0.5/25 KB; 0 lines link to expired memories.");
  });

  it("notes the age of a memory file read 2 days or more after it changed, and only of a memory file", async () => {
    make();
    const result = (text: string) => ({ output: [{ type: "text" as const, text }] });
    const file = (folder: string, name: string, days: number) => {
      const path = join(folder, name);
      writeFileSync(path, "x");
      utimesSync(path, new Date(Date.now() - days * DAY - 60_000), new Date(Date.now() - days * DAY - 60_000));
      return path;
    };
    const noted = async (path: string) => ((await withAgeNote(result("x"), path, [folders.own, folders.shared], dir)).output![0] as { text: string }).text;
    expect(await noted(file(folders.own, "one.md", 1))).toBe("x");
    expect(await noted(file(folders.shared, "two.md", 2))).toMatch(/^<system-reminder>This memory is 2 days old\./);
    expect(await noted(file(join(dir, "outside"), "old.md", 9))).toBe("x");
    expect(await noted(file(folders.own, "会议\u3000记录.md", 3))).toMatch(/^<system-reminder>This memory is 3 days old\./);
    file(folders.own, "at 9.41\u202FAM.md", 4);
    expect(await noted(join(folders.own, "at 9.41 AM.md"))).toMatch(/^<system-reminder>This memory is 4 days old\./);
    expect(((await withAgeNote(result("x"), join(folders.own, "two.md"), [], dir)).output![0] as { text: string }).text).toBe("x");
  });

  it("loads MEMORY.md up to 200 lines and 25,000 characters", () => {
    dir = "";
    const lines = Array.from({ length: 250 }, (_, i) => `- [m${i + 1}](m${i + 1}.md) — hook`).join("\n");
    expect(cutIndex(lines)).toBe(
      `${lines.split("\n").slice(0, 200).join("\n")}\n\n> WARNING: MEMORY.md is 250 lines (limit: 200). Only part of it was loaded: 50 of 250 lines were cut off, starting at line 201 ("- [m201](m201.md) — hook"). Keep index entries to one line under ~200 chars; move detail into topic files.`,
    );
    expect(cutIndex("x".repeat(30_000))).toMatch(/^x{25000}\n\n> WARNING: MEMORY\.md is 29\.3KB \(limit: 24\.4KB\) — index entries are too long\. Only part of it was loaded: everything after the first 25000 characters of line 1 was cut off\./);
  });

  it("leaves out the index lines of memories whose expires date has passed, and finds links to missing files and files with no line", async () => {
    make();
    const memory = (name: string, expires?: string) =>
      writeFileSync(join(folders.own, name), `---\nname: ${name}\ndescription: d\n${expires ? `expires: ${expires}\n` : ""}---\n\nx\n`);
    mkdirSync(join(folders.own, "people"));
    for (const name of ["a.md", "people/f.md", "d.md"]) memory(name);
    memory("today.md", "2026-11-26");
    memory("old.md", "2026-11-25");
    memory("old-unlisted.md", "2026-01-01");
    memory("odd.md", "soon");
    writeFileSync(
      join(folders.own, "MEMORY.md"),
      [
        "# People",
        "- [A](a.md) — a",
        "- [F](people/f.md#x) — f",
        "- [Today](today.md) — true until today ends",
        "- [Old](old.md) — no longer true",
        "- [Odd](odd.md) — an expires that is not a date",
        "- [Missing](missing.md) — no file; [again](missing.md)",
        "- [Web](https://example.com/page.md) — not a memory file",
      ].join("\n"),
    );
    expect(await loadIndex(folders.own, "2026-11-26")).toEqual({
      text: [
        "# People",
        "- [A](a.md) — a",
        "- [F](people/f.md#x) — f",
        "- [Today](today.md) — true until today ends",
        "- [Odd](odd.md) — an expires that is not a date",
        "- [Missing](missing.md) — no file; [again](missing.md)",
        "- [Web](https://example.com/page.md) — not a memory file",
      ].join("\n"),
      missing: ["missing.md"],
      unlisted: ["d.md"],
      expired: ["old-unlisted.md", "old.md"],
      status: "MEMORY.md: 8/200 lines, 0.3/25 KB; 1 line links to an expired memory.",
    });
    expect(await loadIndex(folders.shared, "2026-11-26")).toEqual({ text: "", missing: [], unlisted: [], expired: [], status: "" });
    rmSync(join(folders.own, "MEMORY.md"));
    expect((await loadIndex(folders.own, "2026-11-26")).unlisted).toEqual(["a.md", "d.md", "odd.md", join("people", "f.md"), "today.md"]);
  });

  it("dates expires by this machine's calendar day, also where it is a day behind or ahead of UTC", () => {
    const zone = process.env.TZ;
    const at = Date.UTC(2026, 11, 10, 1, 55);
    try {
      for (const [tz, day] of [["Pacific/Pago_Pago", "2026-12-09"], ["Pacific/Kiritimati", "2026-12-10"], ["UTC", "2026-12-10"]] as const) {
        process.env.TZ = tz;
        expect(today(new Date(at))).toBe(day);
      }
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("says a MEMORY.md it cannot read could not be read, not that it is empty or that files have no line", async () => {
    make();
    writeFileSync(join(folders.own, "a.md"), "---\nname: a\n---\n\na\n");
    writeFileSync(join(folders.own, "MEMORY.md"), "- [A](a.md) — a\n");
    chmodSync(join(folders.own, "MEMORY.md"), 0o000);
    try {
      expect(await loadIndex(folders.own, "2026-11-26")).toEqual({ text: "", missing: [], unlisted: [], expired: [], status: "", unreadable: "MEMORY.md (EACCES)" });
    } finally {
      chmodSync(join(folders.own, "MEMORY.md"), 0o644);
    }
  });
});
