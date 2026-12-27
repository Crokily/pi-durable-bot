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
const FIRST_PICTURE_MS = 30_000;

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
      const { stream } = await this.#tab.send<{ stream: string }>("Page.startScreenRecording", { audio: false, maxWidth: 1280, maxHeight: 800, frameRate: 1 });
      let offset = 0;
      for (let ending = false; ; ) {
        const { data, base64Encoded } = await this.#tab.send<{ data: string; base64Encoded?: boolean }>("IO.read", { handle: stream, offset }).catch((error: unknown) => {
          if (Date.now() - since > FIRST_PICTURE_MS && !this.#stopped) throw error;
          return { data: "", base64Encoded: false };
        });
        const bytes = Buffer.from(data, base64Encoded ? "base64" : "latin1");
        if (bytes.length > 0) {
          offset += bytes.length;
          await appendFile(path, bytes);
          this.#picture ??= { of: "picture", since, path };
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

export function picturePath(folder: string): string {
  const at = Date.now();
  return join(folder, `now-${clock(at)}-${at % 1_000}.jpg`);
}

export async function keepPicture(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, Buffer.from(data, "base64"));
}
