import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChannelEnv, ChannelSink } from "../../core/channel.ts";
import { writeState } from "../../core/env-file.ts";

export type Saved = Readonly<Record<string, unknown>>;

export class StateFile {
  readonly #file: string;
  #saved: Saved;

  constructor(id: string, env: ChannelEnv) {
    this.#file = join(env.botDir, "channels", `${id}.json`);
    this.#saved = read(this.#file);
  }

  get saved(): Saved {
    return this.#saved;
  }

  save(part: object, sink?: ChannelSink): void {
    this.#saved = { ...this.#saved, ...part };
    try {
      writeState(this.#file, this.#saved);
    } catch (error) {
      sink?.log("iMessage state not written", { file: this.#file, error: String(error) });
    }
  }
}

function read(file: string): Saved {
  try {
    const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved as Saved;
  } catch {}
  return {};
}
