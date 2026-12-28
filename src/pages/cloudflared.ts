import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, statSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gunzipSync } from "node:zlib";

export const CLOUDFLARED_VERSION = "2026.10.7";

interface Asset {
  readonly name: string;
  /** SHA-256 as the release notes publish it: https://github.com/cloudflare/cloudflared/releases/tag/2026.10.7 */
  readonly sha256: string;
  readonly archiveSha256?: string;
}

/** cloudflared has no Windows ARM build (https://github.com/cloudflare/cloudflared/releases/tag/2026.10.7), and Windows on ARM runs x64 programs: https://learn.microsoft.com/en-us/windows/arm/apps-on-arm-x86-emulation */
const ASSETS: Record<string, Asset> = {
  "darwin-arm64": {
    name: "cloudflared-darwin-arm64.tgz",
    sha256: "2136431d5eb467bf447d2ee514b713e192719b143aec1d9e09bf7dc290d5bb12",
    archiveSha256: "3586ccf397e98e5f437e60e7c307ca6ac463e110580503af8bb8e6f9ebf831bd",
  },
  "darwin-x64": {
    name: "cloudflared-darwin-amd64.tgz",
    sha256: "5c55e77da7012cebca19170357e196176c48c9647cc2ead404702fa125ddbd86",
    archiveSha256: "02f3edfd87684dd5b705607688e4eb4b323f6e777b81e7b3a85af556aa356848",
  },
  "linux-x64": { name: "cloudflared-linux-amd64", sha256: "1f99fb518b83dec2ba8d870a7cc991d82a77e6196295a3d2754ba17ab9f91872" },
  "linux-arm64": { name: "cloudflared-linux-arm64", sha256: "3df43aedc9ff291d1735b5cb576cb97e0b157488796db2e32b28aecabb445775" },
  "linux-arm": { name: "cloudflared-linux-arm", sha256: "74f690f6707182839b63e0465726c7776dd63f0a174390b911d5d71f35cab94e" },
  "linux-ia32": { name: "cloudflared-linux-386", sha256: "4823d2f038395617e04e4070601ab45c0c43f31f15ee7586be299e19ef49d46e" },
  "win32-x64": { name: "cloudflared-windows-amd64.exe", sha256: "2493dbc168923bb3e59e5e7716f71deced92992eea9acd6e9d74f84ac7751343" },
  "win32-arm64": { name: "cloudflared-windows-amd64.exe", sha256: "2493dbc168923bb3e59e5e7716f71deced92992eea9acd6e9d74f84ac7751343" },
  "win32-ia32": { name: "cloudflared-windows-386.exe", sha256: "88c6b972b410db0e26745f593510d772c825a13c5a2374819e3f13a05b333082" },
};

const RELEASES = "https://github.com/cloudflare/cloudflared/releases/download";
const STALL_MS = 60_000;

const programName = (platform: NodeJS.Platform) => (platform === "win32" ? "cloudflared.exe" : "cloudflared");

function findCloudflared(binDir: string, platform = process.platform, path = process.env.PATH ?? ""): string | undefined {
  const name = programName(platform);
  for (const dir of [binDir, ...path.split(delimiter).filter(Boolean)]) {
    const file = join(dir, name);
    try {
      if (statSync(file).isFile()) return file;
    } catch {
    }
  }
  return undefined;
}

export interface DownloadOptions {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly releases?: string;
  readonly assets?: Record<string, Asset>;
  readonly print?: (message: string, data?: Record<string, unknown>) => void;
  readonly path?: string;
  readonly signal?: AbortSignal;
  readonly progress?: (download: Download) => void;
  readonly stallMs?: number;
}

export interface Download {
  readonly received: number;
  readonly total?: number;
}

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000);

export const downloaded = ({ received, total }: Download) => (total === undefined ? `${megabytes(received)} MB` : `${megabytes(received)} of ${megabytes(total)} MB`);

const downloading = new Map<string, Promise<string>>();

export function ensureCloudflared(binDir: string, options: DownloadOptions = {}): Promise<string> {
  const found = findCloudflared(binDir, options.platform, options.path);
  if (found) return Promise.resolve(found);
  const running = downloading.get(binDir);
  if (running) return running;
  const download = downloadCloudflared(binDir, options).finally(() => downloading.delete(binDir));
  downloading.set(binDir, download);
  return download;
}

export async function downloadCloudflared(binDir: string, options: DownloadOptions = {}): Promise<string> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const asset = (options.assets ?? ASSETS)[`${platform}-${arch}`];
  if (!asset) throw new Error(`there is no cloudflared release for ${platform}-${arch}; install cloudflared yourself and put it on PATH`);
  await mkdir(binDir, { recursive: true });
  for (const name of await readdir(binDir)) if (/^cloudflared\.[0-9a-f]+\.(?:download|part)$/.test(name)) await rm(join(binDir, name), { force: true });

  const url = `${options.releases ?? RELEASES}/${CLOUDFLARED_VERSION}/${asset.name}`;
  const id = randomBytes(6).toString("hex");
  const download = join(binDir, `cloudflared.${id}.download`);
  const part = join(binDir, `cloudflared.${id}.part`);
  const target = join(binDir, programName(platform));
  options.print?.("downloading cloudflared", { version: CLOUDFLARED_VERSION, asset: asset.name });
  const stallMs = options.stallMs ?? STALL_MS;
  const stalled = new AbortController();
  const stall = setTimeout(() => stalled.abort(new Error(`nothing came for ${Math.round(stallMs / 1000)} seconds`)), stallMs);
  try {
    const response = await fetch(url, { redirect: "follow", signal: options.signal ? AbortSignal.any([stalled.signal, options.signal]) : stalled.signal });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const total = Number(response.headers.get("content-length")) || undefined;
    let received = 0;
    const hash = createHash("sha256");
    const hashing = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        stall.refresh();
        hash.update(chunk);
        received += chunk.length;
        options.progress?.({ received, ...(total ? { total } : {}) });
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), hashing, createWriteStream(download, { mode: 0o600 }));
    const digest = hash.digest("hex");
    if (asset.name.endsWith(".tgz")) {
      if (digest !== asset.archiveSha256) throw new Error(`${asset.name} does not match its SHA-256 (got ${digest})`);
      const program = untar(gunzipSync(await readFile(download)), "cloudflared");
      if (!program) throw new Error(`${asset.name} has no cloudflared in it`);
      const inner = createHash("sha256").update(program).digest("hex");
      if (inner !== asset.sha256) throw new Error(`cloudflared in ${asset.name} does not match its SHA-256 (got ${inner})`);
      await writeFile(part, program, { mode: 0o755 });
      await rm(download, { force: true });
    } else {
      if (digest !== asset.sha256) throw new Error(`${asset.name} does not match its SHA-256 (got ${digest})`);
      await rename(download, part);
    }
    await chmod(part, 0o755);
    await rename(part, target);
  } catch (error) {
    await rm(download, { force: true });
    await rm(part, { force: true });
    throw new Error(`could not download cloudflared ${CLOUDFLARED_VERSION} from ${url}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(stall);
  }
  options.print?.("cloudflared downloaded", { path: target });
  return target;
}

export function untar(archive: Buffer, name: string): Buffer | undefined {
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) return undefined;
    const field = (start: number, length: number) => header.subarray(start, start + length).toString("utf8").replace(/\0.*$/s, "");
    const prefix = field(345, 155);
    const path = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1);
    const start = offset + 512;
    if ((type === "0" || type === "") && path.split("/").pop() === name) return archive.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
  }
  return undefined;
}
