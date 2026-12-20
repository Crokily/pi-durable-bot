import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { expect, it } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import { ControlServer, type Route } from "../src/bot/control.ts";
import { botPaths } from "../src/bot/definition.ts";
import { TerminalDm } from "../src/channels/terminal/dm.ts";
import { createChannel, TERMINAL_BOT, terminalDir, terminalPerson } from "../src/channels/terminal/index.ts";
import type { Address } from "../src/core/channel.ts";
import type { PlaceWake } from "../src/core/wake.ts";
import { Gateway } from "../src/gateway/gateway.ts";
import { dmHandover, MessageLog } from "../src/gateway/log.ts";
import { logHappening, message, SETTINGS, withCore } from "./support/core.ts";

const POTS = fileURLToPath(new URL("../src/cli/pots.ts", import.meta.url));
const CHANNEL = { id: "mem", type: "terminal" };

it("says a message is handed over once its wake left the pending wakes, and unlisted when wakeFrom keeps it from waking the bot", async () => {
  await Effect.runPromise(
    withCore({}, (_, sql) =>
      Effect.gen(function* () {
        const log = yield* MessageLog;
        const first = message("dm-ada", "one");
        const second = message("dm-ada", "two");
        const of = (address: string | undefined) => Effect.promise(() => dmHandover(sql, address!));
        expect(yield* of(first.message)).toBe("waiting");
        const a = yield* logHappening(first);
        const b = yield* logHappening(second);
        expect(yield* of(first.message)).toBe("waiting");
        const events = [a, b].map(({ id }) => ({ id, kind: "message", at: 0, mentionsMe: false }));
        yield* log.recordWake({ id: "both", reason: "steer", place: first.place!, events } as PlaceWake, [a.id, b.id], "steer");
        expect([yield* of(first.message), yield* of(second.message)]).toEqual(["waiting", "waiting"]);
        yield* log.wakeDelivered("both");
        expect([yield* of(first.message), yield* of(second.message)]).toEqual(["handed over", "handed over"]);

        const stranger = message("dm-bob", "three", { person: "bob" });
        yield* log.apply("mem", "event-stranger", [stranger], new Set(["mem:@ada"]));
        expect(yield* of(stranger.message)).toBe("unlisted");
      }),
    ),
  );
});

interface Bot {
  readonly id: string;
  readonly dir: string;
  readonly sql: Awaited<ReturnType<typeof openDatabase>>;
  readonly gateway: Gateway;
  readonly to: Address;
}

async function withBot(
  options: { wakeFrom?: readonly Address[]; deliver?: (wake: PlaceWake) => Promise<void>; routes: (bot: Bot) => Record<string, Route> },
  body: (bot: Bot, chat: (...args: string[]) => Promise<{ status: number | null; stdout: string; stderr: string }>) => Promise<void>,
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "pots-chat-once-"));
  const id = "ada";
  const dir = join(home, "bots", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "bot.json"), JSON.stringify({ name: "Ada", channels: [CHANNEL] }));
  const sql = await openDatabase(":memory:");
  const connected = Promise.withResolvers<void>();
  const wakeFrom = options.wakeFrom && new Set(options.wakeFrom);
  const gateway = await Gateway.open(sql, {
    bot: id,
    judge: () => undefined,
    settings: () => SETTINGS,
    ...(wakeFrom ? { wakeFrom: (channel: string) => (channel === CHANNEL.id ? wakeFrom : undefined) } : {}),
    fireTimer: async () => ({ submission: "timer" }),
    filesDir: join(dir, "files"),
    print: (line) => {
      if (line === "channel connected") connected.resolve();
    },
  });
  const bot = { id, dir, sql, gateway, to: `${CHANNEL.id}:@${terminalPerson()}` };
  const server = new ControlServer(botPaths(dir).socket, options.routes(bot));
  const chat = (...args: string[]) => run(home, ["chat", "--bot", id, ...args]);
  try {
    await server.start();
    await gateway.start(
      {
        name: "Ada",
        isWorkingOn: () => false,
        responsibilities: async () => "",
        async deliver(wake) {
          await options.deliver?.(wake);
          return { submission: wake.id };
        },
      },
      [createChannel(CHANNEL, { botDir: dir, botName: "Ada", log: () => {} })],
    );
    await connected.promise;
    await body(bot, chat);
  } finally {
    await server.stop();
    await gateway.stop();
    await sql.close();
    rmSync(home, { recursive: true, force: true });
  }
}

function run(home: string, args: readonly string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [POTS, ...args], { env: { ...process.env, POTS_HOME: home, NO_COLOR: "1" } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  child.stdin.end();
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

it.each(["notice then answer", "early answer", "notice only"])("chat -m waits until its message reached the bot, held past two quiet seconds by polls of the command itself: %s", { timeout: 30_000 }, async (order) => {
  const release = Promise.withResolvers<void>();
  let polls = 0;
  let waiting = false;
  let delivered = false;
  let busy = false;
  let bot!: Bot;
  const poll = async () => {
    if (waiting && ++polls === 7) {
      busy = order === "notice then answer";
      release.resolve();
    }
    if (busy && delivered && polls >= 10) {
      busy = false;
      await bot.gateway.send("answer", bot.to, "noon");
    }
  };
  await withBot(
    {
      async deliver() {
        await bot.gateway.send("first", bot.to, order === "early answer" ? "noon" : "build done");
        waiting = true;
        await release.promise;
        delivered = true;
      },
      routes: (made) => {
        bot = made;
        return {
          "GET /status": async () => {
            await poll();
            return { busy };
          },
          "POST /status": async ({ message }) => {
            const state = await dmHandover(made.sql, String(message));
            await poll();
            return { busy, handover: state };
          },
        };
      },
    },
    async (_, chat) => {
      try {
        const result = await chat("-m", "what time is it?", "--timeout", "20");
        expect(result.stderr).toBe("");
        expect(result.stdout).toBe(order === "notice then answer" ? "Ada: build done\nAda: noon\n" : `Ada: ${order === "early answer" ? "noon" : "build done"}\n`);
        expect(result.status).toBe(0);
        expect(delivered).toBe(true);
      } finally {
        release.resolve();
      }
    },
  );
});

it("chat -m says at once that the terminal channel's wakeFrom keeps its message from waking the bot", { timeout: 30_000 }, async () => {
  await withBot(
    {
      wakeFrom: [`${CHANNEL.id}:@someone-else`],
      routes: ({ sql }) => ({
        "GET /status": async () => ({ busy: false }),
        "POST /status": async ({ message }) => ({ busy: false, handover: await dmHandover(sql, String(message)) }),
      }),
    },
    async ({ sql }, chat) => {
      const result = await chat("-m", "hello", "--timeout", "15");
      expect(result.stderr.trim()).toBe(
        `ERROR\n  Ada does not wake for this message: wakeFrom of its terminal channel ${CHANNEL.id} in bot.json does not list ${CHANNEL.id}:@${terminalPerson()}, so the message is only logged`,
      );
      expect(result.status).toBe(1);
      expect(await sql.all("SELECT wake FROM gw_events WHERE kind = 'message'")).toEqual([{ wake: "unlisted" }]);
    },
  );
});

it("chat -m changes nothing on a gateway older than itself, not even what it showed, and says to restart it", { timeout: 30_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "pots-chat-once-"));
  const dir = join(home, "bots", "ada");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "bot.json"), JSON.stringify({ name: "Ada", channels: [CHANNEL] }));
  const dm = new TerminalDm(terminalDir(dir));
  dm.say("are you there?");
  dm.markShown(dm.read().cursor);
  appendFileSync(dm.file, `${JSON.stringify({ id: "m-notice", type: "message", at: Date.now(), place: dm.place, person: TERMINAL_BOT, text: "build done" })}\n`);
  const shown = readFileSync(join(dm.dir, "shown"), "utf8");
  const end = dm.read().cursor;
  const server = new ControlServer(botPaths(dir).socket, { "GET /status": async () => ({ busy: false }) });
  try {
    await server.start();
    const result = await run(home, ["chat", "--bot", "ada", "-m", "hello", "--timeout", "5"]);
    expect(result.stderr.trim()).toBe(
      "ERROR\n  the Pots service that runs is older than this pots command and cannot tell when Ada has a message, so nothing was sent: run pots service restart, then send it again",
    );
    expect(result.status).toBe(1);
    expect(readFileSync(join(dm.dir, "shown"), "utf8")).toBe(shown);
    expect(result.stdout).toBe("");
    expect(dm.read(end).lines).toEqual([]);
  } finally {
    await server.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
