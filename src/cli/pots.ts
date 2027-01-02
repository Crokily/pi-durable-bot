#!/usr/bin/env node
import { enableCompileCache } from "node:module";
import { delimiter, dirname } from "node:path";

/*
 * Node's compile cache serves the modules it compiles after it is enabled, from os.tmpdir()/node-compile-cache:
 * https://nodejs.org/docs/latest-v24.x/api/module.html#module-compile-cache
 * The gateway does without it: from the second start on, Node 24 would crash on a class with 73 private names and a
 * static private method in use. Its V8 lacks this fix: https://github.com/v8/v8/commit/aac159d7de4a396bce7578a3e6e5dbb5c7dd78d9
 */
if (!process.argv.includes("start")) enableCompileCache();

/*
 * Node before 24.15 warns that node:sqlite is experimental when it loads:
 * https://github.com/nodejs/node/blob/v24.14.1/lib/sqlite.js#L4
 */
const emitWarning = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === "string" ? warning : warning.message;
  if (/SQLite is an experimental feature/.test(text)) return;
  return (emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest);
}) as typeof process.emitWarning;

const nodeDir = dirname(process.execPath);
if (!(process.env.PATH ?? "").split(delimiter).includes(nodeDir)) process.env.PATH = `${nodeDir}${delimiter}${process.env.PATH ?? ""}`;

if (process.env.DO_NOT_TRACK) {
  const [{ keepDoNotTrack }, { SETTINGS_FILE }] = await Promise.all([import("../core/count.ts"), import("../pages/settings.ts")]);
  try {
    keepDoNotTrack(SETTINGS_FILE);
  } catch (error) {
    process.stderr.write(`pots: DO_NOT_TRACK is set, but "count": false could not be written in ${SETTINGS_FILE}: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

if (process.argv[2] === "mcp") await (await import("./mcp.ts")).runMcp(process.argv.slice(3));
else if (process.argv[2] === "admin") await (await import("./admin.ts")).runAdmin(process.argv.slice(3));
else await import("./commands.ts");
