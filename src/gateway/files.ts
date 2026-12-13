import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { lstat, mkdir, readdir, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Context, Effect, Exit, Fiber, FiberSet, Layer } from "effect";
import type { ChannelAdapter, FileInfo } from "../core/channel.ts";
import type { WakeFile } from "../core/wake.ts";
import { Channels } from "./channels.ts";
import { GatewayConfig } from "./config.ts";
import { message } from "./errors.ts";
import type { UndecidedEvent } from "./log.ts";

/** A file larger than this, in bytes, is not downloaded: the wake gives its URL. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** A wake waits at most this long for the downloads of its files, from when it would go out without them. */
export const FILE_WAIT_MS = 10_000;
/** What is in the files folder is deleted this many days after it was saved. */
export const FILE_DAYS = 30;
/** One day: the gateway looks for files to delete when it starts, and then this often. */
const DAY_MS = 86_400_000;

/** Events whose files the wake gives: the ones that bring or change a message. */
const KINDS = new Set(["message", "edit", "update"]);

/**
 * Saves the files of messages people send, as soon as the event comes, so the wake can give each file's local path.
 * One folder per message in the bot's files folder, and in it one numbered folder per file, so two files never share a
 * path; a file already there is not downloaded again. Both names end with a short hash, of the message's address and
 * of the file's URL, so two messages never share a folder, and a file that an edit puts in another's place does not
 * take the one saved before. A file larger than MAX_FILE_BYTES is not downloaded. The wake
 * waits for the others at most FILE_WAIT_MS, then stops the downloads that have not ended. A file not saved gives its
 * URL and why instead. Nothing here holds up the adapter's acknowledgement: the event is in the inbox before the
 * download starts. Before the event's channel runs, nothing starts: the wake saves the files when it asks for them.
 * What is in the files folder is deleted FILE_DAYS days after it was saved (its modification time), when the gateway
 * starts and then once a day; nothing outside it, so nothing when the folder itself is a symbolic link.
 */
export class Attachments extends Context.Service<
  Attachments,
  {
    /** Start saving the files of the event's message, in the background. */
    start(event: UndecidedEvent): Effect.Effect<void>;
    /**
     * The files of the event's message (only: those at these indexes, in this order), once saving them ended, or after
     * FILE_WAIT_MS for all of them together: a download that has not ended by then is stopped, and the file is not saved.
     * It always comes back within FILE_WAIT_MS, whatever the downloads do. What a file came to is kept until the event is
     * dropped, so asking again gives it at once and downloads nothing again.
     */
    files(event: UndecidedEvent, only?: readonly number[]): Effect.Effect<readonly WakeFile[]>;
    /** Stop the downloads of an event, and forget what its files came to: its decision is made. */
    drop(event: UndecidedEvent): Effect.Effect<void>;
    /** Stop the downloads in progress. A wake that waits for one stops waiting too, and its events stay undecided. */
    readonly stop: Effect.Effect<void>;
  }
>()("pots/gateway/Attachments") {
  static readonly layer = Layer.effect(
    Attachments,
    Effect.gen(function* () {
      const channels = yield* Channels;
      const config = yield* GatewayConfig;
      const running = yield* FiberSet.make<WakeFile>();
      /** Per event, one download per file, and what each came to once a wake asked. */
      const saving = new Map<number, Saving>();

      // On the wall clock, as the trace cleanup: it is about the disk, and a test's TestClock must not move it. In the
      // background, so a large folder does not hold up the start.
      let skipped = false;
      const clean = () =>
        void removeOld(config.filesDir, Date.now() - FILE_DAYS * DAY_MS).then(
          (result) => {
            if (result === "not a folder") {
              if (!skipped) config.print("files cleanup skipped: the files folder is a symbolic link or not a folder", { dir: config.filesDir });
              skipped = true;
            } else if (result) config.print("files cleanup failed", result);
          },
          (error: unknown) => config.print("files cleanup failed", { error: message(error) }),
        );
      clean();
      const cleaning = setInterval(clean, DAY_MS).unref();
      yield* Effect.addFinalizer(() => Effect.sync(() => clearInterval(cleaning)));

      const start = (event: UndecidedEvent) =>
        Effect.gen(function* () {
          const known = saving.get(event.id);
          if (known) return known;
          const adapter = channels.running(event.channel);
          const folder = join(config.filesDir, folderName(event.message!));
          const fibers = yield* Effect.forEach(filesOf(event), (file, index) =>
            FiberSet.run(
              running,
              saveOne(adapter, file, join(folder, fileFolder(file, index), fileName(file, index))).pipe(
                Effect.tap((saved) => Effect.annotateCurrentSpan(saved.error ? { error: saved.error } : { saved: true })),
                Effect.withSpan("files.save", { attributes: { channel: event.channel, event: event.id, file: index + 1 } }),
              ),
            ),
          );
          const entry: Saving = { fibers, done: [] };
          // Without its channel, the result is not kept: the next ask tries again.
          if (adapter) saving.set(event.id, entry);
          return entry;
        });

      /**
       * What the downloads at these indexes came to, waited for all together at most FILE_WAIT_MS from here. Nothing a
       * download does reaches the one who waits: one that failed, or was stopped (by another wake's drop, or by stop),
       * comes to a file not saved; one not ended in time is stopped in the background, without waiting for it to end, and
       * comes to a file not saved too. Each file's first result is kept, so all who wait for it get the same.
       */
      const files = (event: UndecidedEvent, only?: readonly number[]) => {
        const list = filesOf(event);
        const asked = (only ?? list.map((_, index) => index)).filter((index) => index >= 0 && index < list.length);
        return Effect.gen(function* () {
          const entry = yield* start(event);
          const indexes = [...new Set(asked)];
          const keep = (index: number, file: WakeFile) => (entry.done[index] ??= file);
          yield* Effect.forEach(
            indexes.filter((index) => !entry.done[index]),
            (index) =>
              Fiber.await(entry.fibers[index]!).pipe(
                Effect.map((exit) => keep(index, Exit.isSuccess(exit) ? exit.value : notSaved(list[index]!, "its download stopped"))),
              ),
            { concurrency: "unbounded", discard: true },
          ).pipe(Effect.timeoutOption(FILE_WAIT_MS));
          const late = indexes.filter((index) => !entry.done[index]);
          for (const index of late) keep(index, notSaved(list[index]!, "it was not downloaded in time"));
          if (late.length) yield* Effect.forkDetach(Fiber.interruptAll(late.map((index) => entry.fibers[index]!)));
          const result = asked.map((index) => entry.done[index]!);
          const failed = result.filter((file) => file.error);
          if (failed.length) config.print("file not saved", { channel: event.channel, event: event.id, failed: failed.length, error: failed[0]!.error });
          return result;
        }).pipe(
          // Something that went wrong here, not in a download: the files are not saved, and the wake still goes out.
          Effect.catchDefect((defect) => Effect.succeed(asked.map((index) => notSaved(list[index]!, `it was not saved: ${message(defect)}`)))),
        );
      };

      return Attachments.of({
        start: (event) => (filesOf(event).length && channels.running(event.channel) ? Effect.asVoid(start(event)) : Effect.void),
        files: (event, only) => (filesOf(event).length ? files(event, only) : Effect.succeed([])),
        drop: (event) =>
          Effect.suspend(() => {
            const entry = saving.get(event.id);
            saving.delete(event.id);
            return entry ? Fiber.interruptAll(entry.fibers) : Effect.void;
          }),
        stop: Effect.gen(function* () {
          saving.clear();
          yield* FiberSet.clear(running);
        }),
      });
    }),
  );
}

/** An event's downloads, one per file, and what each came to once a wake asked for it. */
interface Saving {
  readonly fibers: readonly Fiber.Fiber<WakeFile>[];
  readonly done: WakeFile[];
}

/** Whether two descriptions are of one file: the same URL, or, without URLs, the same name, type and size. */
export function sameFile(a: FileInfo, b: FileInfo): boolean {
  return a.url !== undefined || b.url !== undefined ? a.url === b.url : a.name === b.name && a.type === b.type && a.size === b.size;
}

/** The files of the event's message that the wake gives, as the adapter described them. */
export function filesOf(event: Pick<UndecidedEvent, "files" | "message" | "kind">): readonly FileInfo[] {
  if (!event.files || !event.message || !KINDS.has(event.kind)) return [];
  try {
    const files = JSON.parse(event.files) as unknown;
    return Array.isArray(files) ? (files as FileInfo[]) : [];
  } catch {
    return [];
  }
}

/** A file that is not saved, with its URL and why. */
function notSaved(file: FileInfo, error: string): WakeFile {
  return { ...about(file), ...(file.url ? { url: file.url } : {}), error };
}

function about(file: FileInfo): WakeFile {
  return { ...(file.name ? { name: file.name } : {}), ...(file.type ? { type: file.type } : {}), ...(file.size === undefined ? {} : { size: file.size }) };
}

const TOO_LARGE = `it is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`;

/** A download that passed MAX_FILE_BYTES. */
class TooLarge extends Error {}

/** Save one file at path, or say why not. */
function saveOne(adapter: ChannelAdapter | undefined, file: FileInfo, path: string): Effect.Effect<WakeFile> {
  if (existsSync(path)) return Effect.succeed({ ...about(file), path });
  if (!file.url) return Effect.succeed(notSaved(file, "the channel gave no URL"));
  if (file.size !== undefined && file.size > MAX_FILE_BYTES) return Effect.succeed(notSaved(file, TOO_LARGE));
  if (!adapter) return Effect.succeed(notSaved(file, "the channel is not running"));
  if (!adapter.fetchFile) return Effect.succeed(notSaved(file, `the ${adapter.id} channel does not download files`));
  const fetchFile = adapter.fetchFile.bind(adapter);
  return Effect.tryPromise({ try: (signal) => download(() => fetchFile(file, signal), path, signal), catch: (error) => error }).pipe(
    Effect.match({
      onSuccess: (): WakeFile => ({ ...about(file), path }),
      onFailure: (error) => notSaved(file, error instanceof TooLarge ? TOO_LARGE : `download failed: ${message(error)}`),
    }),
  );
}

/**
 * Write to a part file first, so a file at the path is always whole. The bytes are counted as they come, also when the
 * channel gave no size: past MAX_FILE_BYTES the download stops and the part file is deleted.
 */
async function download(fetch: () => Promise<Uint8Array | AsyncIterable<Uint8Array>>, path: string, signal: AbortSignal): Promise<void> {
  const part = `${path}.${randomUUID().slice(0, 8)}.part`;
  try {
    const content = await fetch();
    await mkdir(dirname(path), { recursive: true });
    let bytes = 0;
    const limit = new Transform({
      transform(chunk: Uint8Array, _encoding, done) {
        bytes += chunk.byteLength;
        done(bytes > MAX_FILE_BYTES ? new TooLarge(TOO_LARGE) : null, bytes > MAX_FILE_BYTES ? undefined : chunk);
      },
    });
    await pipeline(Readable.from(content instanceof Uint8Array ? [content] : content), limit, createWriteStream(part), { signal });
    await rename(part, path);
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
}

/**
 * Delete what in dir was last modified before `before` (Unix ms), and the folders that are then empty, but not dir
 * itself. A new empty folder stays: a download may be about to write into it. A symbolic link is deleted as a link, and
 * what it points to is not looked at; when dir itself is one, or not a folder, nothing is deleted. Returns what could
 * not be deleted, if anything.
 */
async function removeOld(dir: string, before: number): Promise<{ failed: number; error: string } | "not a folder" | undefined> {
  try {
    const root = await lstat(dir);
    if (root.isSymbolicLink() || !root.isDirectory()) return "not a folder";
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
  let failed = 0;
  let error: string | undefined;
  /** Whether it deleted something in folder. */
  const walk = async (folder: string): Promise<boolean> => {
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw cause;
    }
    let removed = false;
    for (const entry of entries) {
      const path = join(folder, entry.name);
      try {
        // lstat, not the listing: a folder that became a link since is not followed.
        const info = await lstat(path);
        const old = info.mtimeMs < before;
        if (!info.isDirectory()) {
          if (old) await rm(path, { force: true });
          removed ||= old;
          continue;
        }
        if (((await walk(path)) || old) && (await readdir(path)).length === 0) {
          await rmdir(path);
          removed = true;
        }
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue;
        failed++;
        error ??= message(cause);
      }
    }
    return removed;
  };
  await walk(dir);
  return error === undefined ? undefined : { failed, error };
}

/** A short hash: readable names lose characters, and two of them can be the same. */
function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 10);
}

/** One folder per message: its address with only letters, digits, ".", "_" and "-", then a hash of the whole address. */
function folderName(address: string): string {
  return `${address.replace(/[^\w.-]+/g, "_").slice(0, 80)}-${digest(address)}`;
}

/** One folder per file: its place in the message, then a hash of which file it is, its URL. */
function fileFolder(file: FileInfo, index: number): string {
  return `${index + 1}-${digest(file.url ?? `${file.name ?? ""} ${file.size ?? ""}`)}`;
}

/** A file name that is safe on every system. */
function fileName(file: FileInfo, index: number): string {
  let name = basename((file.name ?? "").replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f<>:"|?*]+/g, "_")
    .trim();
  if (!name || /^\.+$/.test(name)) name = `file-${index + 1}`;
  if (name.length > 120) {
    const dot = name.lastIndexOf(".");
    const extension = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : "";
    name = name.slice(0, 120 - extension.length) + extension;
  }
  return name;
}
