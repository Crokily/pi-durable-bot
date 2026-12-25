import { Socket } from "node:net";
import { vi } from "vitest";
import type { Relay } from "./relay.ts";

const realTimeout = setTimeout;
const pause = (ms: number) => new Promise<void>((resolve) => realTimeout(resolve, ms));
const STEP_MS = 1_000;
const QUIET_MS = 10;

export function fastClock(relay: Pick<Relay, "movedAt"> = { movedAt: 0 }) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: Date.now(), fakeNodeBuiltins: true });
  const abort = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
    return controller.signal;
  });
  const watched = new WeakMap<Socket, NodeJS.Timeout>();
  const idle = vi.spyOn(Socket.prototype, "setTimeout").mockImplementation(function (this: Socket, ms: number, ended?: () => void) {
    clearInterval(watched.get(this));
    if (ended) ms === 0 ? this.off("timeout", ended) : this.once("timeout", ended);
    if (ms === 0) return this;
    const moved = () => this.bytesRead + this.bytesWritten;
    let before = moved();
    let since = Date.now();
    const timer = setInterval(() => {
      if (moved() === before && Date.now() - since < ms) return;
      if (moved() === before) this.emit("timeout");
      before = moved();
      since = Date.now();
    }, Math.min(ms, STEP_MS));
    if (!watched.has(this)) this.once("close", () => clearInterval(watched.get(this)));
    watched.set(this, timer);
    return this;
  });
  return {
    async until(done: () => Promise<boolean> | boolean, minutes: number, what: string): Promise<void> {
      for (const end = Date.now() + minutes * 60_000; !(await done()); ) {
        if (Date.now() >= end) throw new Error(`${what} did not happen within ${minutes} minutes`);
        await vi.advanceTimersByTimeAsync(STEP_MS);
        do await pause(QUIET_MS);
        while (performance.now() - relay.movedAt < QUIET_MS);
      }
    },
    end(): void {
      abort.mockRestore();
      idle.mockRestore();
      vi.useRealTimers();
    },
  };
}
