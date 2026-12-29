import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import type { Readable } from "node:stream";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { ProgramOutput } from "../windows/code-page.ts";
import type { CommandScopes } from "./scopes.ts";

/** Below the 100 ms after which pi stops to read what outlives the shell: https://github.com/earendil-works/pi/blob/v1.12.0/packages/durable/src/env/node.ts#L394-L400 */
const LINE_WAIT_MS = 50;

const encodingOfCommand = new AsyncLocalStorage<string>();

/** pi's exec starts the shell itself and gives nobody the bytes, only its reading of them as UTF-8: https://github.com/earendil-works/pi/blob/v1.12.0/packages/durable/src/env/node.ts#L861-L907 */
subscribe("child_process", (message) => {
  const encoding = encodingOfCommand.getStore();
  if (encoding === undefined) return;
  const { process: child } = message as { process: ChildProcess };
  // Before any output: https://nodejs.org/api/child_process.html#event-spawn
  child.once("spawn", () => {
    for (const stream of [child.stdout, child.stderr]) if (stream) giveUtf8(stream, new ProgramOutput(encoding));
  });
});

function giveUtf8(stream: Readable, output: ProgramOutput): void {
  const push = stream.push.bind(stream);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  stream.push = (chunk: Buffer | null) => {
    if (chunk === null) {
      stop();
      push(output.end());
      return push(null);
    }
    if (chunk.includes("\n") || chunk.includes("\r")) stop();
    const read = output.take(chunk);
    if (output.waits)
      timer ??= setTimeout(() => {
        timer = undefined;
        push(output.takeWaiting());
      }, LINE_WAIT_MS);
    return push(read);
  };
  stream.once("close", stop);
}

type EnvOptions = ConstructorParameters<typeof NodeExecutionEnv>[0];

class CodePageExecutionEnv extends NodeExecutionEnv {
  readonly #encoding: string;

  constructor(options: EnvOptions, encoding: string) {
    super(options);
    this.#encoding = encoding;
  }

  override exec(...[command, options, context]: Parameters<NodeExecutionEnv["exec"]>): ReturnType<NodeExecutionEnv["exec"]> {
    const { onOutput, ...rest } = options ?? {};
    const outside: typeof onOutput = onOutput && ((...output) => encodingOfCommand.exit(() => onOutput(...output)));
    return encodingOfCommand.run(this.#encoding, () => super.exec(command, { ...rest, ...(outside ? { onOutput: outside } : {}) }, context));
  }
}

export interface CommandSystem {
  scopes?: CommandScopes | undefined;
  /** Of the programs that do not write UTF-8, on a Windows that has such: https://encoding.spec.whatwg.org/#names-and-labels */
  encoding?: string | undefined;
}

export function commandEnv({ scopes, encoding }: CommandSystem, options: EnvOptions): NodeExecutionEnv {
  if (scopes) return scopes.env(options);
  return encoding === undefined ? new NodeExecutionEnv(options) : new CodePageExecutionEnv(options, encoding);
}
