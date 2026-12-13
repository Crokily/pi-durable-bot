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

// The columns a table of an earlier version gets, with two processes that open the same file at once, as the gateway
// and a command can: here both open a bot's pages, whose tables lack the columns added since.

const SCRIPT = fileURLToPath(new URL("./support/open-pages.ts", import.meta.url));

it("adds a missing column once when two processes open the same file at once", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-sql-"));
  try {
    const file = join(dir, "bot.sqlite");
    // The pages' tables as an earlier version left them: without folder and claim.
    const sql = await openDatabase(file);
    await BotPages.open({ id: "bot", dir, sql, secretsDir: join(dir, "secrets"), name: () => "Coworker", wakes: recordWakes([]), print: () => {} });
    await sql.close();
    const db = new DatabaseSync(file);
    db.exec("ALTER TABLE bot_page_links DROP COLUMN folder; ALTER TABLE bot_secret_links DROP COLUMN claim");
    const columns = () => ["bot_page_links", "bot_secret_links"].flatMap((table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
    expect(columns()).not.toContain("folder");
    // This process holds the write lock while both check the columns, so both find them missing.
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
