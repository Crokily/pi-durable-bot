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
