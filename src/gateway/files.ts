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

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const FILE_WAIT_MS = 10_000;
export const FILE_DAYS = 30;
const DAY_MS = 86_400_000;

const KINDS = new Set(["message", "edit", "update"]);

export class Attachments extends Context.Service<
  Attachments,
  {
    start(event: UndecidedEvent): Effect.Effect<void>;
    files(event: UndecidedEvent, only?: readonly number[]): Effect.Effect<readonly WakeFile[]>;
    drop(event: UndecidedEvent): Effect.Effect<void>;
    readonly stop: Effect.Effect<void>;
  }
>()("pots/gateway/Attachments") {
  static readonly layer = Layer.effect(
    Attachments,
    Effect.gen(function* () {
      const channels = yield* Channels;
      const config = yield* GatewayConfig;
      const running = yield* FiberSet.make<WakeFile>();
      const saving = new Map<number, Saving>();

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
              saveOne(adapter, file, join(folder, fileFolder(file, index), portableFileName(file, index))).pipe(
                Effect.tap((saved) => Effect.annotateCurrentSpan(saved.error ? { error: saved.error } : { saved: true })),
                Effect.withSpan("files.save", { attributes: { channel: event.channel, event: event.id, file: index + 1 } }),
              ),
            ),
          );
          const entry: Saving = { fibers, done: [] };
          if (adapter) saving.set(event.id, entry);
          return entry;
        });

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

interface Saving {
  readonly fibers: readonly Fiber.Fiber<WakeFile>[];
  readonly done: WakeFile[];
}

export function sameFile(a: FileInfo, b: FileInfo): boolean {
  return a.url !== undefined || b.url !== undefined ? a.url === b.url : a.name === b.name && a.type === b.type && a.size === b.size;
}

export function filesOf(event: Pick<UndecidedEvent, "files" | "message" | "kind">): readonly FileInfo[] {
  if (!event.files || !event.message || !KINDS.has(event.kind)) return [];
  try {
    const files = JSON.parse(event.files) as unknown;
    return Array.isArray(files) ? (files as FileInfo[]) : [];
  } catch {
    return [];
  }
}

function notSaved(file: FileInfo, error: string): WakeFile {
  return { ...about(file), ...(file.url ? { url: file.url } : {}), error };
}

function about(file: FileInfo): WakeFile {
  return { ...(file.name ? { name: file.name } : {}), ...(file.type ? { type: file.type } : {}), ...(file.size === undefined ? {} : { size: file.size }) };
}

const TOO_LARGE = `it is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`;

class TooLarge extends Error {}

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

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 10);
}

function folderName(address: string): string {
  return `${address.replace(/[^\w.-]+/g, "_").slice(0, 80)}-${digest(address)}`;
}

function fileFolder(file: FileInfo, index: number): string {
  return `${index + 1}-${digest(file.url ?? `${file.name ?? ""} ${file.size ?? ""}`)}`;
}

function portableFileName(file: FileInfo, index: number): string {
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
