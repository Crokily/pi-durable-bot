#!/usr/bin/env node
import { enableCompileCache } from "node:module";
import { delimiter, dirname } from "node:path";

/*
 * Node's compile cache serves the modules it compiles after it is enabled, from os.tmpdir()/node-compile-cache:
 * https://nodejs.org/docs/latest-v24.x/api/module.html#module-compile-cache
 * The gateway does without it: Node 24 crashes on a class with 73 private names and a static private method in use when
 * it reads the class from the cache, that is from the second start on:
 * https://github.com/nodejs/node/blob/v24.24.0/deps/v8/src/objects/scope-info.cc#L1053-L1062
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

if (process.argv[2] === "mcp") await (await import("./mcp.ts")).runMcp(process.argv.slice(3));
else if (process.argv[2] === "admin") await (await import("./admin.ts")).runAdmin(process.argv.slice(3));
else await import("./commands.ts");
