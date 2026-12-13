import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/agent/agent.ts";
import { Links, type LinkWakes, retryTimes, sayWakes, type StartedRow } from "../src/pages/links.ts";

// The lifecycle every one-time link shares, on its own: a table of the test's, a clock the test moves.

const dirs: string[] = [];
const opened: Database[] = [];
afterAll(async () => {
  // Closed first: Windows does not remove a folder with a database still open in it.
  for (const sql of opened) await sql.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const open = async (): Promise<Database> => {
  const dir = mkdtempSync(join(tmpdir(), "pots-links-"));
  dirs.push(dir);
  const sql = await openDatabase(join(dir, "links.sqlite"));
  opened.push(sql);
  await sql.exec(
    "CREATE TABLE test_links (id INTEGER PRIMARY KEY, token TEXT NOT NULL, made_for TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL, woken_at INTEGER, started_at INTEGER, browser TEXT, ended_at INTEGER)",
  );
  return sql;
};
const noWakes: LinkWakes = { add: async () => {}, added: () => {} };
const saved = retryTimes.ms;
afterEach(() => {
  retryTimes.ms = saved;
});

describe("one-time links", () => {
  it("say a store's news only for changes that committed", async () => {
    const sql = await open();
    const said: string[] = [];
    const wakes = sayWakes(sql, (note) => said.push(note));
    await expect(
      sql.transaction(async (tx) => {
        await wakes.add(tx, "rolled back", "r1");
        throw new Error("the change failed");
      }),
    ).rejects.toThrow("the change failed");
    await sql.transaction((tx) => wakes.add(tx, "committed", "r2"));
    wakes.added();
    // Once per request ID, also when it comes again.
    await sql.transaction((tx) => wakes.add(tx, "committed again", "r2"));
    wakes.added();
    await vi.waitFor(() => expect(said).toEqual(["committed"]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(said).toEqual(["committed"]);
  });

  it("renew a link only while it lives, has not reached its time, and is that browser's", async () => {
    const sql = await open();
    let now = 1_000;
    const links = new Links<StartedRow>({ sql, table: "test_links", prefix: "T", wakes: noWakes, clock: () => now });
    const made = await links.make({}, now + 100);
    await sql.run("UPDATE test_links SET state = 'started', browser = 'b1' WHERE id = ?", made.id);
    expect(await links.touch({ id: made.id, browser: "b2" }, now + 500)).toBe(false);
    expect(await links.touch({ id: made.id, browser: "b1" }, now + 500)).toBe(true);
    expect((await links.byId(made.id))!.expires_at).toBe(1_500);
    now = 1_500;
    // Its time came, before the timer ended it: an action does not bring it back.
    expect(await links.touch({ id: made.id, browser: "b1" }, now + 500)).toBe(false);
    expect((await links.byId(made.id))!.expires_at).toBe(1_500);
    links.stop();
  });

  it("end a link as expired only when its time has still come in the transaction", async () => {
    const sql = await open();
    let now = 1_000;
    const links = new Links<StartedRow>({ sql, table: "test_links", prefix: "T", wakes: noWakes, clock: () => now });
    const made = await links.make({}, now + 100);
    await sql.run("UPDATE test_links SET state = 'started', browser = 'b1' WHERE id = ?", made.id);
    now = 1_050;
    // Found due a moment ago, then renewed by an action.
    await sql.run("UPDATE test_links SET expires_at = 2_000 WHERE id = ?", made.id);
    expect(await links.end(made.id, "expired")).toBeUndefined();
    expect((await links.byId(made.id))!.state).toBe("started");
    now = 2_000;
    expect(await links.end(made.id, "expired")).toMatchObject({ state: "expired" });
    links.stop();
  });

  it("finish a step that failed again in a while, without a restart, until it works", async () => {
    retryTimes.ms = [10, 20];
    const sql = await open();
    let fails = 2;
    let done = 0;
    const links = new Links<StartedRow>({
      sql,
      table: "test_links",
      prefix: "T",
      wakes: noWakes,
      clock: Date.now,
      finish: async () => {
        if (fails-- > 0) throw new Error("database is locked");
        done += 1;
      },
    });
    links.later(new Error("database is locked"));
    await vi.waitFor(() => expect(done).toBe(1), { timeout: 2_000, interval: 10 });
    links.stop();
  });

  it("end a link again later when its expiry failed", async () => {
    retryTimes.ms = [10];
    const sql = await open();
    let fails = 1;
    const links: Links<StartedRow> = new Links<StartedRow>({
      sql,
      table: "test_links",
      prefix: "T",
      wakes: noWakes,
      clock: Date.now,
      expire: async () => {
        if (fails-- > 0) throw new Error("database is locked");
        for (const row of await links.due()) await links.end(row.id, "expired");
      },
    });
    const made = await links.make({}, Date.now());
    await vi.waitFor(async () => expect((await links.byId(made.id))!.state).toBe("expired"), { timeout: 2_000, interval: 10 });
    links.stop();
  });
});
