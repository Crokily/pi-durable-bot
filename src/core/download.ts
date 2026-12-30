import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { either, request, untilAnswer } from "./request.ts";

export interface Download {
  readonly received: number;
  readonly total?: number;
}

export interface DownloadOptions {
  readonly signal?: AbortSignal;
  readonly progress?: (download: Download) => void;
  readonly stallMs?: number;
}

const STALL_MS = 60_000;
const DOWNLOAD_WAIT_MS = 45_000;

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000);

export const downloaded = ({ received, total }: Download) => (total === undefined ? `${megabytes(received)} MB` : `${megabytes(received)} of ${megabytes(total)} MB`);

export async function downloadFile(url: string, file: string, options: DownloadOptions = {}): Promise<string> {
  const stallMs = options.stallMs ?? STALL_MS;
  const quiet = untilAnswer(stallMs, `nothing came for ${Math.round(stallMs / 1000)} seconds`);
  options.progress?.({ received: 0 });
  try {
    const response = await request(url, { redirect: "follow", signal: either(quiet.limit, options.signal) });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const total = Number(response.headers.get("content-length")) || undefined;
    let received = 0;
    const hash = createHash("sha256");
    const hashing = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        quiet.heard();
        hash.update(chunk);
        received += chunk.length;
        options.progress?.({ received, ...(total ? { total } : {}) });
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as ReadableStream), hashing, createWriteStream(file, { mode: 0o600 }));
    return hash.digest("hex");
  } finally {
    quiet.answered();
  }
}

export class StillDownloading extends Error {
  readonly controlCode = "downloading";
}

export const answerDue = (ms = DOWNLOAD_WAIT_MS): AbortSignal => AbortSignal.timeout(ms);

export async function untilDownloaded(download: Promise<unknown>, what: string, progress: () => Download | undefined, due: AbortSignal): Promise<void> {
  const late = Promise.withResolvers<never>();
  const answer = () => late.reject(new StillDownloading(`still downloading ${what} (${downloaded(progress() ?? { received: 0 })})`));
  if (due.aborted) answer();
  else due.addEventListener("abort", answer, { once: true });
  await Promise.race([download, late.promise]).finally(() => due.removeEventListener("abort", answer));
}
