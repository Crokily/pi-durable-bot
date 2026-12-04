import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";

// The columns a table from an earlier version gets (addMissingColumns in src/core/sql.ts), with two processes that open
// the same file at once, as the gateway and a command can.

const SCRIPT = fileURLToPath(new URL("./support/add-columns.ts", import.meta.url));

it("adds a missing column once when two processes open the same file at once", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pots-sql-"));
  try {
    const file = join(dir, "bot.sqlite");
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1)");
    // This process holds the write lock while both check the columns, so both find them missing.
    db.exec("BEGIN IMMEDIATE");
    const outputs = [0, 1].map(() => {
      const child = spawn(process.execPath, [SCRIPT, file], { stdio: ["ignore", "pipe", "inherit"] });
      const output = { text: "", ended: new Promise((resolve) => child.once("exit", resolve)) };
      child.stdout.on("data", (chunk: Buffer) => (output.text += chunk.toString("utf8")));
      return output;
    });
    while (!outputs.every((output) => output.text.includes("opened"))) await sleep(50);
    await sleep(1_000);
    db.exec("COMMIT");
    await Promise.all(outputs.map((output) => output.ended));
    expect(outputs.map((output) => output.text)).toEqual(["opened\ndone\n", "opened\ndone\n"]);
    expect(db.prepare("SELECT * FROM t").all()).toEqual([{ id: 1, x: null, y: 0 }]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
