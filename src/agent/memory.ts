import { lstat, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type ContextView,
  type Conversation,
  type ConversationId,
  configure,
  defineExtension,
  type EntryId,
  type Extension,
  GenerationTask,
  type Harness,
  hook,
  ProviderDoc,
  ROOT_CONVERSATION_ID,
  type TaskId,
  type ToolExecutionResult,
  type ToolPark,
  ToolTask,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { Sql } from "../core/sql.ts";

export interface MemoryFolders {
  own: string;
  shared: string;
}

export interface MemoryProgress {
  cursor?: number;
  changes: number;
  tidiedAt?: number;
}

export interface MemoryNote {
  source: MemorySource;
  written: string[];
  deleted: string[];
  summary?: string;
}

export type MemorySource = "extract" | "tidy";

export interface MemorySettle {
  cursor?: number;
  tidied?: number;
}

export interface MemoryHost {
  enabled(): boolean;
  extracts(): boolean;
  tidies(): boolean;
  folders: MemoryFolders;
  extraction(messages: number): Promise<string>;
  tidy(progress: MemoryProgress): Promise<string>;
  progress(): Promise<MemoryProgress>;
  changed(source: MemorySource): Promise<void>;
  counted(): Promise<void>;
  settle(update: MemorySettle): Promise<MemoryProgress>;
  noted(note: MemoryNote): void;
}

const EXTRACTION_TURNS = 5;
const TIDY_HOURS = 24;
const TIDY_CHANGES = 5;
const DAY = 86_400_000;
const SHELL_TIMEOUT_SECONDS = 120;
const PI_DURABLE_NOT_RUN_CODES = new Set(["tool_unavailable", "invalid_arguments", "blocked", "interrupted", "restart_limit", "aborted", "abandoned"]);

export function tidyDue(progress: MemoryProgress, now = Date.now()): boolean {
  return progress.changes >= TIDY_CHANGES && (progress.tidiedAt === undefined || now - progress.tidiedAt >= TIDY_HOURS * 3_600_000);
}

type ToolPaths = {
  resolveWriteToolPath(env: ExecutionEnv, path: string, context: Context): Promise<string>;
  resolveReadToolPath(env: ExecutionEnv, path: string, context: Context): Promise<{ absolutePath: string }>;
};

// The path rules of pi's file tools, a module that pi-durable's package does not export: https://github.com/earendil-works/pi/blob/v1.11.0/packages/durable/src/tools/path-utils.ts
const toolPaths = () => import(new URL("./path-utils.js", import.meta.resolve("@earendil-works/pi-durable/tools")).href) as Promise<ToolPaths>;

async function toolPath(tool: "read" | "write" | "edit", cwd: string, path: string): Promise<string> {
  const { resolveWriteToolPath, resolveReadToolPath } = await toolPaths();
  const env = new NodeExecutionEnv({ cwd });
  const written = await resolveWriteToolPath(env, path, BACKGROUND_CONTEXT);
  if (tool === "write") return written;
  return resolveReadToolPath(env, path, BACKGROUND_CONTEXT).then(
    (found) => found.absolutePath,
    () => written,
  );
}

function within(path: string, folder: string): boolean {
  return path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

function folderOf(path: string, folders: MemoryFolders): string | undefined {
  return [folders.own, folders.shared].find((folder) => within(path, folder));
}

async function linkFreeMemoryFile(path: string, folders: MemoryFolders): Promise<boolean> {
  const folder = folderOf(path, folders);
  if (!folder || !path.endsWith(".md")) return false;
  let current = folder;
  for (const part of path.slice(folder.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
  return true;
}

const READ_ONLY = new Set(["ls", "find", "grep", "cat", "stat", "wc", "head", "tail"]);
const FIND_PRIMARIES = new Set(["-print", "-print0", "-ls", "-empty", "!", "-not", "-a", "-and", "-o", "-or", "(", ")"]);
const FIND_WITH_ARGUMENT = new Set(["-name", "-iname", "-path", "-ipath", "-type", "-maxdepth", "-mindepth", "-mtime", "-mmin", "-newer", "-size"]);
const REDIRECT = /^(?:2>\/dev\/null|\d>&\d)(?=[ \t|]|$)/;

function parseShell(command: string): string[][] | string {
  const pipeline: string[][] = [[]];
  let word: string | undefined;
  const end = () => {
    if (word !== undefined) pipeline.at(-1)!.push(word);
    word = undefined;
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (char === " " || char === "\t") {
      end();
    } else if (char === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0) return "a quote is not closed";
      word = (word ?? "") + command.slice(i + 1, close);
      i = close;
    } else if (char === '"') {
      const close = command.indexOf('"', i + 1);
      if (close < 0) return "a quote is not closed";
      const text = command.slice(i + 1, close);
      if (/[$`\\]/.test(text)) return "$, backticks and backslashes are refused in double quotes; use single quotes";
      word = (word ?? "") + text;
      i = close;
    } else if (char === "|") {
      if (command[i + 1] === "|" || command[i + 1] === "&") return "|| and |& are refused";
      end();
      if (pipeline.at(-1)!.length === 0) return "a pipe has no command before it";
      pipeline.push([]);
    } else if (word === undefined && REDIRECT.test(command.slice(i))) {
      i += REDIRECT.exec(command.slice(i))![0].length - 1;
    } else if ("$`\\*?[]{}~;&()<>#\n\r".includes(char)) {
      return `${char === "\n" || char === "\r" ? "a new line" : char} is refused outside single quotes; a redirect may only be 2>/dev/null or N>&M, alone`;
    } else {
      word = (word ?? "") + char;
    }
  }
  end();
  if (pipeline.some((words) => words.length === 0)) return "a pipe has no command after it";
  return pipeline;
}

function notReadOnly(words: readonly string[]): string | undefined {
  const [program, ...args] = words;
  if (!program || !READ_ONLY.has(program)) return `${program ?? "it"} is not one of the commands that are permitted`;
  if (program === "find") {
    let i = 0;
    while (i < args.length && !args[i]!.startsWith("-") && !["!", "(", ")"].includes(args[i]!)) i++;
    for (; i < args.length; i++) {
      if (FIND_WITH_ARGUMENT.has(args[i]!) && i + 1 < args.length) i++;
      else if (!FIND_PRIMARIES.has(args[i]!)) return `find takes only ${[...FIND_WITH_ARGUMENT, ...FIND_PRIMARIES].join(" ")} here, not ${args[i]}`;
    }
  }
  return undefined;
}

function rmTargets(pipeline: readonly string[][]): string[] | undefined {
  if (pipeline.length !== 1 || pipeline[0]![0] !== "rm") return undefined;
  const paths: string[] = [];
  let options = true;
  for (const arg of pipeline[0]!.slice(1)) {
    if (options && arg === "--") options = false;
    else if (options && arg.startsWith("-")) {
      if (arg !== "-f" && arg !== "--force") return undefined;
    } else if (!isAbsolute(arg) || arg.split(/[/\\]/).includes("..")) return undefined;
    else paths.push(resolve(arg));
  }
  return paths.length > 0 ? paths : undefined;
}

function shellConstraints(why: string, where: string): string {
  return (
    `Refused: ${why}. Only read-only shell commands (ls, find, grep, cat, stat, wc, head and tail, also joined by pipes) and rm (no flags except -f) of .md files under ${where} are permitted in this context. ` +
    "Anything else that writes, redirects to a file, runs other programs or modifies state is denied."
  );
}

async function targets(name: string, args: Record<string, unknown>, cwd: string): Promise<string[]> {
  if ((name === "write" || name === "edit") && typeof args.path === "string") return [await toolPath(name, cwd, args.path)];
  if (name !== "bash" || typeof args.command !== "string") return [];
  const pipeline = parseShell(args.command);
  return (typeof pipeline !== "string" && rmTargets(pipeline)) || [];
}

export async function forkRefusal(name: string, args: Record<string, unknown>, folders: MemoryFolders, cwd: string): Promise<string | undefined> {
  const where = `${folders.own} or ${folders.shared}`;
  if (name === "read") return undefined;
  if ((name === "write" || name === "edit") && typeof args.path === "string" && (await linkFreeMemoryFile(await toolPath(name, cwd, args.path), folders))) return undefined;
  if (name === "bash") {
    const pipeline = typeof args.command === "string" ? parseShell(args.command) : "there is no command";
    if (typeof pipeline === "string") return shellConstraints(pipeline, where);
    const why = pipeline.map((words) => notReadOnly(words)).find((each) => each !== undefined);
    if (why === undefined) return undefined;
    if (pipeline[0]![0] !== "rm") return shellConstraints(why, where);
    const files = rmTargets(pipeline);
    if (!files) return shellConstraints("rm runs only alone, with no flags but -f, of absolute paths without ..", where);
    for (const file of files) if (!(await linkFreeMemoryFile(file, folders))) return shellConstraints(`${file} is not a .md file in a memory folder, or a link is on its way`, where);
    return undefined;
  }
  return `only read, read-only bash, and write/edit of .md files within ${where} are allowed in this context`;
}

async function writesMemory(name: string, args: Record<string, unknown>, folders: MemoryFolders, cwd: string): Promise<boolean> {
  if ((name === "write" || name === "edit") && typeof args.path === "string") return folderOf(await toolPath(name, cwd, args.path), folders) !== undefined;
  if ((name !== "bash" && name !== "screen") || typeof args.command !== "string") return false;
  const pipeline = parseShell(args.command);
  if (typeof pipeline === "string") return false;
  const removed = rmTargets(pipeline);
  if (removed) return removed.some((path) => path.endsWith(".md") && folderOf(path, folders) !== undefined);
  const paths = await Promise.all(pipeline.flat().map((word) => toolPath("write", cwd, word)));
  return paths.some((path) => folderOf(path, folders) !== undefined) && pipeline.some((words) => notReadOnly(words) !== undefined);
}

function ageNote(days: number): string {
  return `<system-reminder>This memory is ${days} days old. Memories are point-in-time observations, not live state — claims about people, places, files or plans may be outdated. Verify against what is true now before asserting as fact.</system-reminder>\n`;
}

export async function withAgeNote<Result extends ToolExecutionResult | ToolPark>(
  result: Result,
  path: string,
  folders: MemoryFolders | undefined,
  cwd: string,
): Promise<Result> {
  const [first, ...rest] = result.output ?? [];
  if (!folders || first?.type !== "text") return result;
  const file = await toolPath("read", cwd, path);
  if (!folderOf(file, folders)) return result;
  const changed = (await stat(file).catch(() => undefined))?.mtimeMs;
  const days = changed === undefined ? 0 : Math.floor((Date.now() - changed) / DAY);
  return days < 2 ? result : { ...result, output: [{ ...first, text: ageNote(days) + first.text }, ...rest] };
}

type FileState = number | undefined;

interface Fork {
  source: MemorySource;
  snapshot: Map<string, number>;
  own: Map<string, FileState>;
  recorded: boolean;
  rounds: number;
  maxTurns?: number;
  written: Set<string>;
  deleted: Set<string>;
}

async function stateOf(path: string): Promise<FileState> {
  return (await lstat(path).catch(() => undefined))?.mtimeMs;
}

async function snapshotOf(folders: MemoryFolders): Promise<Map<string, number>> {
  const snapshot = new Map<string, number>();
  for (const folder of [folders.own, folders.shared]) {
    for (const name of await readdir(folder, { recursive: true }).catch(() => [] as string[])) {
      const path = join(folder, name);
      const state = await stateOf(path);
      if (state !== undefined) snapshot.set(path, state);
    }
  }
  return snapshot;
}

function same(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  return a.size === b.size && [...a].every(([path, time]) => b.get(path) === time);
}

const SHELLS = new Set(["bash", "screen", "codemode"]);

function expected(state: Fork, path: string): FileState {
  return state.own.has(path) ? state.own.get(path) : state.snapshot.get(path);
}

function since(view: ContextView, after: number | undefined): Message[] {
  return view.entries
    .flatMap((entry, index) => (after === undefined || entry.id > after ? [...(view.contributions[index] ?? [])] : []))
    .filter((message) => message.role !== "system");
}

export class MemoryPasses {
  readonly extension: Extension;
  readonly counter: ReturnType<typeof hook>;
  readonly #host: MemoryHost;
  readonly #sql: Sql;
  readonly #cwd: string;
  readonly #context: Context;
  readonly #log: (message: string, data?: Record<string, unknown>) => void;
  readonly #forks = new Map<number, Fork>();
  readonly #counted = new Set<number>();
  readonly #before = new Map<string, Map<string, number>>();
  #harness: Harness | undefined;
  #root: Conversation | undefined;
  #running: Promise<void> | undefined;
  #trailing: number | undefined;
  #closing = false;
  beforePass?: () => void;

  constructor(options: { host: MemoryHost; sql: Sql; cwd: string; context: Context; log: (message: string, data?: Record<string, unknown>) => void }) {
    this.#host = options.host;
    this.#sql = options.sql;
    this.#cwd = options.cwd;
    this.#context = options.context;
    this.#log = options.log;
    const fork = (id: ConversationId) => this.#forks.get(Number(id));
    const counts = (id: number) => !this.#forks.has(id) && !this.#counted.has(id) && this.#host.enabled();
    this.counter = hook(ToolTask, {
      beforeTool: async (call, api) => {
        if (SHELLS.has(call.name) && counts(Number(api.conversationId))) this.#before.set(String(api.taskId), await snapshotOf(this.#host.folders));
        return undefined;
      },
      afterTool: async (call, result, api) => {
        const id = Number(api.conversationId);
        const before = this.#before.get(String(api.taskId));
        this.#before.delete(String(api.taskId));
        if (!counts(id)) return undefined;
        const changed =
          call.name === "write" || call.name === "edit"
            ? !result.isError && typeof call.arguments.path === "string" && folderOf(await toolPath(call.name, this.#cwd, call.arguments.path), this.#host.folders) !== undefined
            : before !== undefined && !same(before, await snapshotOf(this.#host.folders));
        if (!changed) return undefined;
        this.#counted.add(id);
        await this.#host.counted().catch((error: unknown) => this.#log("could not count a memory change", { error: String(error) }));
        return undefined;
      },
    });
    this.extension = defineExtension({
      name: "memory-fork",
      hooks: [
        hook(ToolTask, {
          beforeTool: async (call, api) => {
            const refusal = await forkRefusal(call.name, call.arguments, this.#host.folders, this.#cwd);
            if (refusal !== undefined) return { block: refusal };
            const state = fork(api.conversationId);
            for (const path of state ? await targets(call.name, call.arguments, this.#cwd) : []) {
              if ((await stateOf(path)) !== expected(state!, path)) {
                return { block: `${path} changed after this memory pass began, so this pass may not change it: another writer has a newer copy.` };
              }
            }
            if (call.name === "bash" && call.arguments.timeout === undefined) return { arguments: { ...call.arguments, timeout: SHELL_TIMEOUT_SECONDS } };
            return undefined;
          },
          afterTool: async (call, result, api) => {
            const state = fork(api.conversationId);
            // pi-durable runs afterTool also on the error results it writes itself: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/harness/types.ts#L1234-L1238
            if (!state || result.diagnostics?.some((each) => each.code !== undefined && PI_DURABLE_NOT_RUN_CODES.has(each.code))) return undefined;
            for (const path of await targets(call.name, call.arguments, this.#cwd)) {
              const now = await stateOf(path);
              const before = expected(state, path);
              if (now === before) continue;
              state.own.set(path, now);
              if (now === undefined) {
                state.written.delete(path);
                state.deleted.add(path);
              } else {
                state.deleted.delete(path);
                state.written.add(path);
              }
              if (!state.recorded) {
                state.recorded = true;
                await this.#host.changed(state.source);
              }
            }
            return undefined;
          },
        }),
        hook(GenerationTask, {
          afterTools: (_assistant, _results, api) => {
            const state = fork(api.conversationId);
            if (state) state.rounds++;
          },
          beforeRequest: async (_request, api, context) => {
            const state = fork(api.conversationId);
            if (state?.maxTurns === undefined || state.rounds < state.maxTurns) return undefined;
            const signal = context.abortSignal;
            void this.#harness?.abortTask(api.taskId as TaskId, this.#context).catch(() => {});
            await new Promise((done) => (signal?.aborted ? done(undefined) : signal?.addEventListener("abort", done, { once: true })));
            throw signal?.reason ?? new Error("the memory pass reached its turn cap");
          },
        }),
      ],
    });
  }

  attach(harness: Harness, root: Conversation): void {
    this.#harness = harness;
    this.#root = root;
  }

  async recover(): Promise<void> {
    await this.#host.settle({});
  }

  queue(at: number): void {
    if (this.#closing || !this.#host.enabled()) return;
    this.#counted.clear();
    if (this.#running) {
      this.#trailing = Math.max(this.#trailing ?? 0, at);
      return;
    }
    this.#running = (async () => {
      for (let next: number | undefined = at; next !== undefined && !this.#closing; next = this.#takeTrailing()) {
        try {
          await this.#pass(next);
        } catch (error) {
          if (!this.#closing) this.#log("memory pass could not finish", { error: String(error) });
        }
      }
    })().finally(() => (this.#running = undefined));
  }

  #extracts(): boolean {
    return this.#host.enabled() && this.#host.extracts();
  }

  #tidies(): boolean {
    return this.#host.enabled() && this.#host.tidies();
  }

  #takeTrailing(): number | undefined {
    const next = this.#trailing;
    this.#trailing = undefined;
    return next;
  }

  async close(): Promise<void> {
    this.#closing = true;
    await this.#running?.catch(() => {});
  }

  async #pass(at: number): Promise<void> {
    if (!this.#host.enabled()) return;
    const progress = await this.#host.progress();
    if (progress.cursor !== undefined && at <= progress.cursor) return;
    const next = this.#extracts() ? await this.#extract(at, progress) : await this.#host.settle({ cursor: at });
    if (next && !this.#closing && this.#tidies() && tidyDue(next)) await this.#tidy(at, next);
  }

  async #extract(at: number, progress: MemoryProgress): Promise<MemoryProgress | undefined> {
    const messages = since(await this.#root!.context(this.#context, { at: at as EntryId }), progress.cursor);
    const folders = this.#host.folders;
    const worked = new Set(messages.flatMap((message) => (message.role === "toolResult" && !message.isError ? [message.toolCallId] : [])));
    const calls = messages.flatMap((message) => (message.role === "assistant" ? message.content.filter((part) => part.type === "toolCall") : [])).filter((call) => worked.has(call.id));
    const wrote = await Promise.all(calls.map((call) => writesMemory(call.name, call.arguments, folders, this.#cwd)));
    if (wrote.includes(true)) {
      this.#log("memory pass skipped: the main agent wrote memory itself", { messages: messages.length });
      return this.#host.settle({ cursor: at });
    }
    this.beforePass?.();
    const ended = await this.#fork("extract", at, await this.#host.extraction(messages.length), EXTRACTION_TURNS);
    if (!ended) return undefined;
    const next = await this.#host.settle(ended.answered ? { cursor: at } : {});
    this.#tell("extract", ended);
    if (!ended.answered) {
      this.#log("memory pass got no answer", { source: "extract", reason: ended.reason });
      return undefined;
    }
    this.#log("memory pass", { messages: messages.length, written: ended.written.length, deleted: ended.deleted.length });
    return next;
  }

  async #tidy(at: number, progress: MemoryProgress): Promise<void> {
    const ended = await this.#fork("tidy", at, await this.#host.tidy(progress));
    if (!ended) return;
    await this.#host.settle(ended.answered ? { tidied: Date.now() } : {});
    this.#tell("tidy", ended);
    if (ended.answered) this.#log("memory tidy", { written: ended.written.length, deleted: ended.deleted.length });
    else this.#log("memory pass got no answer", { source: "tidy", reason: ended.reason });
  }

  #tell(source: MemorySource, ended: { written: string[]; deleted: string[]; summary?: string }): void {
    if (ended.written.length + ended.deleted.length > 0 || ended.summary !== undefined) {
      this.#host.noted({ source, written: ended.written, deleted: ended.deleted, ...(ended.summary === undefined ? {} : { summary: ended.summary }) });
    }
  }

  async #fork(
    source: MemorySource,
    at: number,
    message: string,
    maxTurns?: number,
  ): Promise<{ answered: boolean; reason?: string; written: string[]; deleted: string[]; summary?: string } | undefined> {
    const root = this.#root!;
    const context = this.#context;
    const snapshot = await snapshotOf(this.#host.folders);
    const id = await root.commit(async (tx) => {
      const conversation = await tx.forkConversation(ROOT_CONVERSATION_ID, at as EntryId, { ownership: { kind: "ownerless" } });
      // pi-durable gives a fork a provider session of its own: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/harness/provider.ts#L11-L18
      (await tx.doc(ProviderDoc, conversation.id)).sessionId = (await tx.doc(ProviderDoc, ROOT_CONVERSATION_ID)).sessionId;
      await configure(tx, conversation.id, { extensions: { add: [this.extension] } });
      return conversation.id;
    }, context);
    const state: Fork = { source, snapshot, own: new Map(), recorded: false, rounds: 0, ...(maxTurns === undefined ? {} : { maxTurns }), written: new Set(), deleted: new Set() };
    this.#forks.set(Number(id), state);
    try {
      const fork = (await this.#harness!.conversation(id, context))!;
      const submission = await fork.submit({ type: "input", content: message, requestId: `memory:${String(id)}`, whenBusy: "followUp", entry: { kind: "bot.memory" } }, context);
      const settled = await submission.wait(context);
      if (this.#closing) return undefined;
      const capped = state.maxTurns !== undefined && state.rounds >= state.maxTurns;
      const answered = settled.status === "done" || capped;
      const summary = source === "tidy" && settled.status === "done" ? await answerOf(fork, context) : undefined;
      return {
        answered,
        ...(answered ? {} : { reason: settled.status === "unanswered" ? settled.reason : "unknown" }),
        written: [...state.written],
        deleted: [...state.deleted],
        ...(summary ? { summary } : {}),
      };
    } finally {
      this.#forks.delete(Number(id));
      if (!this.#closing) await this.#delete(id);
    }
  }

  async #delete(id: ConversationId): Promise<void> {
    const live = await this.#sql.all<{ id: number }>("SELECT id FROM pi_tasks WHERE conversation_id = ? AND status != 'terminal'", Number(id));
    for (const task of live) {
      await this.#harness!.abortTask(task.id as TaskId, this.#context);
      await this.#harness!.waitForTask(task.id as TaskId, this.#context);
    }
    await deleteConversation(this.#sql, Number(id));
  }
}

async function deleteConversation(sql: Sql, id: number): Promise<void> {
  const documents =
    "SELECT id FROM pi_documents WHERE (scope_kind = 'conversation' AND owner_id = ?) OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM pi_tasks WHERE conversation_id = ?))";
  await sql.transaction(async (tx) => {
    await tx.run(`DELETE FROM pi_document_revisions WHERE document_id IN (${documents})`, id, id);
    await tx.run(`DELETE FROM pi_record_ids WHERE id IN (${documents})`, id, id);
    await tx.run(`DELETE FROM pi_documents WHERE id IN (${documents})`, id, id);
    for (const table of ["pi_entries", "pi_submissions", "pi_tasks"]) {
      await tx.run(`DELETE FROM pi_record_ids WHERE id IN (SELECT id FROM ${table} WHERE conversation_id = ?)`, id);
      await tx.run(`DELETE FROM ${table} WHERE conversation_id = ?`, id);
    }
    await tx.run("DELETE FROM pi_record_ids WHERE id = ?", id);
    await tx.run("DELETE FROM pi_conversations WHERE id = ?", id);
  });
}

export async function deleteLeftForks(sql: Sql): Promise<number> {
  const forks = await sql.all<{ id: number }>(
    "SELECT id FROM pi_conversations WHERE id != ? AND owner_conversation_id IS NULL AND owner_task_id IS NULL AND json_extract(record, '$.parent.conversationId') = ?",
    ROOT_CONVERSATION_ID,
    ROOT_CONVERSATION_ID,
  );
  for (const fork of forks) await deleteConversation(sql, fork.id);
  return forks.length;
}

async function answerOf(conversation: Conversation, context: Context): Promise<string | undefined> {
  const page = await conversation.entries({}, 20, undefined, context);
  for (const entry of page.items) {
    if (!AssistantEntry.is(entry)) continue;
    const message = entry.model?.[0] as AssistantMessage | undefined;
    if (message?.stopReason !== "stop" && message?.stopReason !== "length") continue;
    const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("").trim();
    return text || undefined;
  }
  return undefined;
}

export async function lastAnswer(root: Conversation, context: Context): Promise<EntryId | undefined> {
  const page = await root.entries({}, 50, undefined, context);
  for (const entry of page.items) {
    if (!AssistantEntry.is(entry)) continue;
    const stop = (entry.model?.[0] as AssistantMessage | undefined)?.stopReason;
    if (stop === "stop" || stop === "length") return entry.id;
    if (stop === "toolUse") return undefined;
  }
  return undefined;
}

export async function readPaths(messages: readonly Message[], cwd: string): Promise<Set<string>> {
  const paths = messages.flatMap((message) =>
    message.role === "assistant" ? message.content.flatMap((part) => (part.type === "toolCall" && part.name === "read" && typeof part.arguments.path === "string" ? [part.arguments.path] : [])) : [],
  );
  return new Set(await Promise.all(paths.map((path) => toolPath("read", cwd, path))));
}
