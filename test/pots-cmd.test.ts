import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { misreadBy } from "../src/cli/misread-folder.ts";
import { potsCmd } from "../src/windows/pots-cmd.ts";

const WRITER = fileURLToPath(new URL("../src/cli/pots-cmd.ts", import.meta.url));
const windows = process.platform === "win32";

let root: string;
beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "pots-cmd-")));
});
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

function write(bin: string, node: string, entry: string): string {
  mkdirSync(bin, { recursive: true });
  expect(spawnSync(process.execPath, [WRITER, bin, node, entry], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } })).toMatchObject({ status: 0, stderr: "" });
  return join(bin, "pots.cmd");
}

it("pots.cmd names Node.js and Pots by their full paths when these are ASCII", () => {
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const entry = "C:\\Users\\ada\\AppData\\Roaming\\npm\\node_modules\\pi-durable-bot\\dist\\cli\\pots.js";
  expect(readFileSync(write(join(root, "ascii"), node, entry), "utf8")).toBe(`@"${node}" "${entry}" %*\r\n`);
});

it("the gateway, which runs through the link that pots.cmd names, writes the same pots.cmd: cmd reads on in the file it runs", () => {
  const entry = "C:\\Users\\ada\\AppData\\Roaming\\npm\\node_modules\\pi-durable-bot\\dist\\cli\\pots.js";
  const bin = "C:\\Users\\ada\\.pots\\bin";
  expect(potsCmd(bin, `${bin}\\pots-node\\node.exe`, entry)).toBe(`@"%~dp0pots-node\\node.exe" "${entry}" %*\r\n`);
});

it("only a Node.js with the fault misreads a folder, and only one that is not ASCII", () => {
  const folders = ["C:\\Users\\ada", "C:\\Users\\张三\\.pots", "D:\\软件"];
  for (const version of ["v24.0.0", "v24.9.0", "v24.13.1", "v24.14.1", "v25.0.0", "v25.8.2"]) {
    expect([version, misreadBy(version, folders)]).toEqual([version, folders[1]]);
    expect([version, misreadBy(version, folders.slice(0, 1))]).toEqual([version, undefined]);
  }
  for (const version of ["v24.15.0", "v24.24.0", "v25.9.0", "v25.10.0", "v26.0.0"]) expect([version, misreadBy(version, folders)]).toEqual([version, undefined]);
});

describe.skipIf(!windows)("pots.cmd runs in cmd, whatever the code page of its console", () => {
  const nodeIn = (...folders: string[]) => {
    const folder = join(root, ...folders);
    mkdirSync(folder, { recursive: true });
    copyFileSync(process.execPath, join(folder, "node.exe"));
    return join(folder, "node.exe");
  };
  const potsIn = (...folders: string[]) => {
    const cli = join(root, ...folders, "node_modules", "pi-durable-bot", "dist", "cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "pots.js"), "console.log(JSON.stringify([__filename, ...process.argv.slice(2)])); process.exitCode = 7;");
    return join(cli, "pots.js");
  };

  function runsEverywhere(pots: string, entry: string): void {
    const env = { ...process.env, PATH: `${dirname(pots)};${process.env.PATH}` };
    for (const codePage of [437, 936, 65001]) {
      const { status, stdout } = spawnSync("cmd.exe", ["/d", "/s", "/c", `"chcp ${codePage} >nul && cmd /d /s /c "pots "a b" 100%""`], { cwd: root, encoding: "utf8", env, windowsHide: true, windowsVerbatimArguments: true });
      expect([codePage, status, stdout.trim()]).toEqual([codePage, 7, JSON.stringify([entry, "a b", "100%"])]);
    }
  }

  it("with Pots' own Node.js in the home of a user whose name is not ASCII", () => {
    const home = [["张三", ".pots"], ["José 𠮷", ".pots"]];
    for (const pots of home) {
      const entry = potsIn(...pots, "node");
      runsEverywhere(write(join(root, ...pots, "bin"), nodeIn(...pots, "node"), entry), entry);
    }
  });

  it("with the Node.js on PATH and npm's folder in that home", () => {
    const entry = potsIn("李四", "AppData", "Roaming", "npm");
    runsEverywhere(write(join(root, "李四", ".pots", "bin"), process.execPath, entry), entry);
  });

  it("with Node.js and npm's folder in other folders that are not ASCII, also after they moved", () => {
    for (const folder of ["软件", "程序 𠮷"]) {
      const entry = potsIn(folder, "npm");
      runsEverywhere(write(join(root, "王五", ".pots", "bin"), nodeIn(folder, "nodejs"), entry), entry);
    }
  });
});
