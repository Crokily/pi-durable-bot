import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import { BotPages } from "../src/pages/store.ts";
import { recordWakes } from "./support/wakes.ts";

const SCRIPT = fileURLToPath(new URL("./support/open-pages.ts", import.meta.url));

it("adds a missing column once when two processes open the same file at once", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-sql-"));
  try {
    const file = join(dir, "bot.sqlite");
    const sql = await openDatabase(file);
    await BotPages.open({ id: "bot", dir, sql, secretsDir: join(dir, "secrets"), name: () => "Coworker", wakes: recordWakes([]), print: () => {} });
    await sql.close();
    const db = new DatabaseSync(file);
    db.exec("ALTER TABLE bot_page_links DROP COLUMN folder; ALTER TABLE bot_secret_links DROP COLUMN claim");
    const columns = () => ["bot_page_links", "bot_secret_links"].flatMap((table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
    expect(columns()).not.toContain("folder");
    db.exec("BEGIN IMMEDIATE");
    const outputs = [0, 1].map(() => {
      const child = spawn(process.execPath, [SCRIPT, dir], { stdio: ["ignore", "pipe", "inherit"] });
      const output = { text: "", ended: new Promise((resolve) => child.once("exit", resolve)) };
      child.stdout.on("data", (chunk: Buffer) => (output.text += chunk.toString("utf8")));
      return output;
    });
    while (!outputs.every((output) => output.text.includes("opened"))) await sleep(50);
    await sleep(1_000);
    db.exec("COMMIT");
    await Promise.all(outputs.map((output) => output.ended));
    expect(outputs.map((output) => output.text)).toEqual(["opened\ndone\n", "opened\ndone\n"]);
    expect(columns().filter((name) => name === "folder" || name === "claim")).toEqual(["folder", "claim"]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps what it wrote when the power goes: SQLite waits for the disk at each commit, on macOS for the drive's own cache too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-sql-"));
  try {
    const sql = await openDatabase(join(dir, "bot.sqlite"));
    const FULL = 2;
    expect(await sql.get("PRAGMA synchronous")).toEqual({ synchronous: FULL });
    expect(await sql.get("PRAGMA fullfsync")).toEqual({ fullfsync: 1 });
    await sql.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("does not give back a row that SQLite could not keep", async () => {
  const sql = await openDatabase(":memory:");
  await sql.exec("PRAGMA foreign_keys = ON; CREATE TABLE a (id INTEGER PRIMARY KEY); CREATE TABLE b (a INTEGER REFERENCES a (id) DEFERRABLE INITIALLY DEFERRED)");
  await expect(sql.get("INSERT INTO b (a) VALUES (1) RETURNING a")).rejects.toThrow("FOREIGN KEY constraint failed");
  expect(await sql.all("SELECT * FROM b")).toEqual([]);
  await sql.close();
});
