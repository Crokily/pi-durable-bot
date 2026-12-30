import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Agent } from "../agent/agent.ts";
import type { Tidied } from "../agent/children.ts";
import type { Sql } from "../core/sql.ts";
import type { Print } from "../gateway/config.ts";
import type { BotDefinition, BotPaths } from "./definition.ts";
import { loadIndex } from "./memory.ts";
import { renderTidy, renderTidyNote } from "./prompt.ts";

const CHANGES = 5;
const GAP_MS = 24 * 3_600_000;

export interface OwnFile {
  name: string;
  changedAt: number;
}

export async function ownFiles(dir: string): Promise<OwnFile[]> {
  const memory = (await readdir(join(dir, "memory"), { recursive: true }).catch(() => [] as string[])).filter((name) => name.endsWith(".md")).sort();
  const files = await Promise.all(
    ["AGENTS.md", "notes.md", "responsibilities.md", ...memory.map((name) => `memory/${name.replaceAll("\\", "/")}`)].map(async (name) => {
      const info = await stat(join(dir, name)).catch(() => undefined);
      return info?.isFile() ? [{ name, changedAt: info.mtimeMs }] : [];
    }),
  );
  return files.flat();
}

export interface LastTidy {
  startedAt?: number;
  done?: Pick<Tidied, "startedAt" | "endedAt">;
}

export interface TidyDue {
  last?: number;
  since: number;
  changed: string[];
}

const STATE = { changes: "memory_changes", counted: "memory_changed", tidiedAt: "memory_dream_at", from: "memory_from" } as const;

export async function beginTidies(sql: Sql, now: number): Promise<void> {
  await sql.run("INSERT OR IGNORE INTO bot_state (key, value) VALUES (?, ?)", STATE.from, String(now));
}

export async function tidyDue(sql: Sql, files: readonly OwnFile[], last: LastTidy, now: number): Promise<TidyDue | undefined> {
  return sql.transaction(async (tx) => {
    const read = async (key: string) => Number((await tx.get<{ value: string }>("SELECT value FROM bot_state WHERE key = ?", key))?.value) || 0;
    const write = (key: string, value: number) =>
      tx.run("INSERT INTO bot_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, String(value));
    let tidiedAt = await read(STATE.tidiedAt);
    let changes = await read(STATE.changes);
    if (last.done && last.done.startedAt > tidiedAt) {
      tidiedAt = last.done.endedAt;
      changes = 0;
      await write(STATE.tidiedAt, tidiedAt);
    }
    const from = await read(STATE.from);
    const since = Math.max(tidiedAt, from);
    let counted = Math.max(await read(STATE.counted), since);
    const newest = Math.max(0, ...files.map((file) => file.changedAt));
    if (newest > counted) {
      changes++;
      counted = newest;
    }
    await write(STATE.changes, changes);
    await write(STATE.counted, counted);
    const changed = files.filter((file) => file.changedAt > since).map((file) => file.name);
    if (changes < CHANGES || changed.length === 0 || now - Math.max(tidiedAt, last.startedAt ?? 0) < GAP_MS) return undefined;
    return { ...(tidiedAt > from ? { last: tidiedAt } : {}), since, changed };
  });
}

interface TidyHost {
  sql: Sql;
  agent: Agent;
  paths: BotPaths;
  section: string;
  definition(): BotDefinition;
  thinking(): BotDefinition["thinking"];
  print: Print;
}

export class TidyWatch {
  readonly #host: TidyHost;
  #looking: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(host: TidyHost) {
    this.#host = host;
  }

  look(): void {
    this.#looking = this.#looking.then(() => this.#look()).catch((error: unknown) => this.#host.print("could not start the tidy", { error: String(error) }));
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#looking;
  }

  async note(): Promise<{ id: string; text: string } | undefined> {
    const { agent, paths, section } = this.#host;
    const tidied = await agent.tidied();
    if (!tidied) return undefined;
    const shown = await agent.shownAt(section);
    const changed = (await stat(join(paths.memory, "MEMORY.md")).catch(() => undefined))?.mtimeMs;
    return { id: tidied.id, text: renderTidyNote(tidied, shown !== undefined && changed !== undefined && changed > shown) };
  }

  async #look(): Promise<void> {
    const { sql, agent, paths, definition, thinking, print } = this.#host;
    const { settings } = definition();
    if (!settings.autoMemory || !settings.memoryTidy || this.#closed) return;
    const startedAt = agent.children.findLast((child) => child.tidy)?.startedAt;
    const done = await agent.tidied();
    const due = await tidyDue(sql, await ownFiles(paths.dir), { ...(startedAt === undefined ? {} : { startedAt }), ...(done ? { done } : {}) }, Date.now());
    if (!due) return;
    const expired = (await loadIndex(paths.memory)).expired.map((name) => `memory/${name.replaceAll("\\", "/")}`);
    const started = await agent.startChild({ tidy: true }, renderTidy(due, expired), { thinking: thinking() });
    if ("id" in started) print("tidy started", { child: started.id, changed: due.changed });
  }
}
