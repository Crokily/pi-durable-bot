// FLAKE PROBE (c1455), not for main: does Xvfb, started as test/support/fake-meet.ts starts it, drop a client that
// connects while the last other client goes away? A tiny X client (the 12-byte connection setup) runs in several loops.
import { type ChildProcess, spawn } from "node:child_process";
import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "vitest";

function xvfb(more: string[]): Promise<{ display: string; stop(): void }> {
  const screen: ChildProcess = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", "1280x900x24", "-nolisten", "tcp", ...more], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
  let number = "";
  screen.stdio[3]!.on("data", (data: Buffer) => (number += String(data)));
  return (async () => {
    for (const until = Date.now() + 10_000; !number.includes("\n") && Date.now() < until; ) await sleep(20);
    return { display: number.trim(), stop: () => void screen.kill() };
  })();
}

// 1: the server said yes; 0: it said no; -1: it closed the connection or gave nothing in 5 s.
function client(display: string): Promise<number> {
  return new Promise((resolve) => {
    const socket = connect(`/tmp/.X11-unix/X${display}`);
    const timer = setTimeout(() => (socket.destroy(), resolve(-1)), 5_000);
    socket.once("connect", () => socket.write(Buffer.from([0x6c, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0])));
    socket.once("data", (data) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(data[0] === 1 ? 1 : 0);
    });
    socket.once("error", () => (clearTimeout(timer), resolve(-1)));
    socket.once("close", () => (clearTimeout(timer), resolve(-1)));
  });
}

for (const more of [[], ["-noreset"]])
  test(`xvfb ${more.join(" ") || "as the tests start it"}`, { timeout: 300_000 }, async () => {
    const { display, stop } = await xvfb(more);
    const counts = { yes: 0, no: 0, dropped: 0 };
    const loop = async () => {
      for (let i = 0; i < 1500; i++) {
        const answer = await client(display);
        if (answer === 1) counts.yes++;
        else if (answer === 0) counts.no++;
        else counts.dropped++;
      }
    };
    await Promise.all([loop(), loop(), loop()]);
    stop();
    process.stderr.write(`PROBE xvfb ${more.join(" ") || "default"}: ${JSON.stringify(counts)}\n`);
  });

// Chrome itself, started while another client comes and goes so that the server resets often.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromePath } from "./support/chrome.ts";

for (const more of [[], ["-noreset"]])
  test(`chrome on xvfb ${more.join(" ") || "as the tests start it"}, while another client comes and goes`, { timeout: 600_000 }, async () => {
    const chrome = chromePath()!;
    const { display, stop } = await xvfb(more);
    let flapping = true;
    const flapper = (async () => {
      while (flapping) await client(display);
    })();
    const results: Record<string, number> = {};
    const samples: string[] = [];
    for (let i = 0; i < 25; i++) {
      const profile = mkdtempSync(join(tmpdir(), "pots-xr-"));
      const child = spawn(chrome, [`--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--use-mock-keychain", "--enable-logging=stderr", "--v=0", "about:blank"], { env: { ...process.env, DISPLAY: `:${display}` }, stdio: ["ignore", "ignore", "pipe"], detached: true });
      let err = "";
      child.stderr!.on("data", (d: Buffer) => (err += String(d)));
      const code = await Promise.race([new Promise<string>((r) => child.once("exit", (c, s) => r(`exit ${c} ${s}`))), sleep(4_000, "running")]);
      results[code] = (results[code] ?? 0) + 1;
      if (code !== "running" && samples.length < 2) samples.push(err.split("\n").filter((l) => /ERROR|FATAL|X server|platform/.test(l)).slice(0, 6).join(" | "));
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
      await sleep(300);
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    flapping = false;
    await flapper;
    stop();
    process.stderr.write(`PROBE chrome xvfb ${more.join(" ") || "default"}: ${JSON.stringify(results)} ${samples.join(" || ")}\n`);
  });
