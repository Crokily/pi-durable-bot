import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Recording } from "../../core/channel.ts";
import type { Tab } from "./chrome.ts";

interface SoundPiece {
  readonly tape: number;
  readonly at: number;
  readonly data: string;
}

const TAKE_MS = 1_000;
const FRAMES_PER_SECOND = 1;
const FIRST_PICTURE_MS = 30_000;

const BOX = 8;
const MS_TIMESCALE = 1_000;

function boxes(bytes: Buffer): Map<string, Buffer> {
  const found = new Map<string, Buffer>();
  for (let at = 0; at + BOX <= bytes.length; ) {
    const size = bytes.readUInt32BE(at);
    if (size < BOX) break;
    const type = bytes.toString("latin1", at + 4, at + BOX);
    if (!found.has(type)) found.set(type, bytes.subarray(at + BOX, at + size));
    at += size;
  }
  return found;
}

// The layout of tkhd, mdhd, tfdt and trun, as Chrome reads them: https://chromium.googlesource.com/chromium/src/+/refs/tags/159.0.8154.112/media/formats/mp4/box_definitions.cc
const trackOf = (moov: Buffer) => boxes(boxes(moov).get("trak") ?? Buffer.alloc(0));

function timescaleOf(moov: Buffer): number | undefined {
  const mdhd = boxes(trackOf(moov).get("mdia") ?? Buffer.alloc(0)).get("mdhd");
  if (!mdhd) return undefined;
  return mdhd.readUInt32BE(mdhd[0] === 1 ? 20 : 12);
}

function sizeOf(moov: Buffer): { width: number; height: number } | undefined {
  const tkhd = trackOf(moov).get("tkhd");
  return tkhd && { width: tkhd.readUInt16BE(tkhd.length - 8), height: tkhd.readUInt16BE(tkhd.length - 4) };
}

function endOf(moof: Buffer): number | undefined {
  const traf = boxes(moof).get("traf");
  const inner = traf && boxes(traf);
  const [tfdt, trun] = [inner?.get("tfdt"), inner?.get("trun")];
  if (!tfdt || !trun) return undefined;
  const flags = trun.readUIntBE(1, 3);
  if (!(flags & 0x100)) return undefined;
  const start = tfdt[0] === 1 ? Number(tfdt.readBigUInt64BE(4)) : tfdt.readUInt32BE(4);
  const each = 4 * [0x100, 0x200, 0x400, 0x800].filter((flag) => flags & flag).length;
  let total = 0;
  for (let index = 0, at = 8 + (flags & 0x1 ? 4 : 0) + (flags & 0x4 ? 4 : 0); index < trun.readUInt32BE(4); index++, at += each) total += trun.readUInt32BE(at);
  return start + total;
}

class WholeFragments {
  #rest = Buffer.alloc(0);
  #timescale = MS_TIMESCALE;
  #next: number | undefined;
  ms = 0;
  size: { width: number; height: number } | undefined;

  take(bytes: Buffer): Buffer {
    const all = Buffer.concat([this.#rest, bytes]);
    let whole = 0;
    for (let at = 0; at + BOX <= all.length; ) {
      const size = all.readUInt32BE(at);
      if (size < BOX) {
        whole = all.length;
        break;
      }
      if (at + size > all.length) break;
      const type = all.toString("latin1", at + 4, at + BOX);
      const body = all.subarray(at + BOX, at + size);
      at += size;
      if (type === "moov") {
        this.#timescale = timescaleOf(body) ?? this.#timescale;
        this.size = sizeOf(body);
      }
      if (type === "moof") {
        this.#next = endOf(body);
        continue;
      }
      whole = at;
      if (type === "mdat" && this.#next !== undefined) this.ms = (this.#next * 1_000) / this.#timescale;
    }
    this.#rest = all.subarray(whole);
    return all.subarray(0, whole);
  }
}

const clock = (at: number) => new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(11, 19).replaceAll(":", "");

export class Recorder {
  readonly #tab: Tab;
  readonly #folder: string;
  readonly #breaks: (what: Recording["of"], error: unknown) => void;
  #taken: number;
  #sound: Recording | undefined;
  #picture: Recording | undefined;
  #stopped = false;
  #broken = false;
  #work: Promise<unknown> = Promise.resolve();

  constructor(tab: Tab, folder: string, taken: number, breaks: (what: Recording["of"], error: unknown) => void) {
    this.#tab = tab;
    this.#folder = folder;
    this.#taken = taken;
    this.#breaks = breaks;
  }

  get taken(): number {
    return this.#taken;
  }

  get broken(): boolean {
    return this.#broken;
  }

  get recordings(): Recording[] {
    return [this.#sound, this.#picture].filter((each) => each !== undefined);
  }

  async start(): Promise<void> {
    try {
      await mkdir(this.#folder, { recursive: true });
      await this.#tab.run("potsSeat.record(true)");
    } catch (error) {
      this.#broken = true;
      throw error;
    }
    this.#work = Promise.all([this.#takeSound(), this.#takePicture()]);
  }

  async stop(end: boolean): Promise<void> {
    if (this.#stopped) return;
    if (end) await this.#tab.run("potsSeat.record(false)").catch(() => {});
    this.#stopped = true;
    await this.#work;
  }

  async #takeSound(): Promise<void> {
    for (let last = false; ; last = this.#stopped) {
      try {
        const pieces = await this.#tab.run<SoundPiece[]>(`potsSeat.takeSound(${this.#taken})`);
        for (const { tape, at, data } of pieces) {
          if (this.#sound?.since !== tape) this.#sound = { of: "sound", since: tape, path: join(this.#folder, `sound-${clock(tape)}.webm`) };
          await appendFile(this.#sound.path, Buffer.from(data, "base64"));
          this.#taken = at;
          this.#sound = { ...this.#sound, upTo: at };
        }
      } catch (error) {
        if (!this.#stopped) this.#break("sound", error);
        return;
      }
      if (last) return;
      await this.#pause(TAKE_MS);
    }
  }

  async #takePicture(): Promise<void> {
    const since = Date.now();
    const path = join(this.#folder, `picture-${clock(since)}.mp4`);
    try {
      const { stream } = await this.#tab.send<{ stream: string }>("Page.startScreenRecording", { audio: false, maxWidth: 1280, maxHeight: 800, frameRate: FRAMES_PER_SECOND });
      let offset = 0;
      const fragments = new WholeFragments();
      for (let ending = false; ; ) {
        const { data, base64Encoded } = await this.#tab.send<{ data: string; base64Encoded?: boolean }>("IO.read", { handle: stream, offset }).catch((error: unknown) => {
          if (Date.now() - since > FIRST_PICTURE_MS && !this.#stopped) throw error;
          return { data: "", base64Encoded: false };
        });
        const bytes = Buffer.from(data, base64Encoded ? "base64" : "latin1");
        if (bytes.length > 0) {
          offset += bytes.length;
          const whole = fragments.take(bytes);
          if (whole.length === 0) continue;
          await appendFile(path, whole);
          this.#picture = { of: "picture", since, path, ...(fragments.ms ? { upTo: since + fragments.ms } : {}), ...(fragments.size ? { frames: { ...fragments.size, atMostPerSecond: FRAMES_PER_SECOND } } : {}) };
          continue;
        }
        if (ending) return;
        if (this.#stopped) {
          await this.#tab.send("Page.stopScreenRecording");
          ending = true;
        }
        await this.#pause(TAKE_MS);
      }
    } catch (error) {
      if (!this.#stopped) this.#break("picture", error);
    }
  }

  #break(what: Recording["of"], error: unknown): void {
    this.#broken = true;
    if (what === "sound" && this.#sound) this.#sound = { ...this.#sound, until: Date.now() };
    if (what === "picture" && this.#picture) this.#picture = { ...this.#picture, until: Date.now() };
    this.#breaks(what, error);
  }

  async #pause(ms: number): Promise<void> {
    for (const until = Date.now() + ms; Date.now() < until && !this.#stopped; ) await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

let lastPicture = 0;

export function picturePath(folder: string): string {
  const at = (lastPicture = Math.max(Date.now(), lastPicture + 1));
  return join(folder, `now-${clock(at)}-${at % 1_000}.jpg`);
}

export async function keepPicture(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, Buffer.from(data, "base64"));
}
