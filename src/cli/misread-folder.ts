import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { Console, Effect } from "effect";
import { POTS_HOME } from "../core/home.ts";
import { ascii } from "../windows/pots-cmd.ts";
import { userError } from "./control.ts";
import { words } from "./words.ts";

/** rmSync leaves the file or ends Node.js before 24.13.1 and 25.4, and cpSync ends it before 24.15 and 25.9: https://github.com/nodejs/node/issues/58768 */
export const misreadBy = (version: string, folders: readonly string[]) => (/^v(24\.(\d|1[0-4])|25\.[0-8])\./.test(version) ? folders.find((folder) => !ascii(folder)) : undefined);

function problem(): string | undefined {
  if (process.platform !== "win32") return undefined;
  const folder = misreadBy(process.version, [homedir(), POTS_HOME, fileURLToPath(new URL("../..", import.meta.url))]);
  return folder === undefined ? undefined : words().misreadFolder(process.version, folder);
}

export const failIfNodeMisreads = Effect.suspend(() => {
  const text = problem();
  return text === undefined ? Effect.void : Effect.fail(userError(text));
});

export const sayIfNodeMisreads = Effect.suspend(() => {
  const text = process.env.POTS_SERVICE_RUNNER === undefined ? problem() : undefined;
  return text === undefined ? Effect.void : Console.log(text);
});
