import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { expect, it, vi } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import { ControlServer } from "../src/bot/control.ts";
import { botPaths } from "../src/bot/definition.ts";
import { createChannel, terminalPerson } from "../src/channels/terminal/index.ts";
import { chatCommand } from "../src/cli/chat.ts";
import { botDir } from "../src/cli/control.ts";
import { Gateway } from "../src/gateway/gateway.ts";
import { dmHandedOver, MessageLog } from "../src/gateway/log.ts";
import { logHappening, message, SETTINGS, withCore } from "./support/core.ts";

it("waits for each DM to reach the log, get a decision and leave the pending wake", async () => {
  await Effect.runPromise(withCore({}, (_, sql) => Effect.gen(function* () {
    const log = yield* MessageLog;
    const first = message("dm-ada", "one");
    const second = message("dm-ada", "two");
    const handedOver = (address: string) => Effect.promise(() => dmHandedOver(sql, address));
    expect(yield* handedOver(first.message!)).toBe(false);
    const a = yield* logHappening(first);
    const b = yield* logHappening(second);
    expect(yield* handedOver(first.message!)).toBe(false);
    const events = [a, b].map(({ id }) => ({ id, kind: "message", at: 0, mentionsMe: false }));
    yield* log.recordWake({ id: "both", reason: "steer", place: first.place!, events }, [a.id, b.id], "steer");
    expect(yield* handedOver(first.message!)).toBe(false);
    expect(yield* handedOver(second.message!)).toBe(false);
    yield* log.wakeDelivered("both");
    expect(yield* handedOver(first.message!)).toBe(true);
    expect(yield* handedOver(second.message!)).toBe(true);
  })));
});

// Hold a real terminal wake across more than the two seconds of quiet that normally end chat -m.
// Drive the bot from the command's polls so a slow test machine cannot reverse the order.
it.each(["notice then answer", "early answer", "notice only"])("chat -m waits for handover: %s", { timeout: 25_000 }, async (order) => {
  const id = randomUUID();
  const dir = botDir(id);
  mkdirSync(dir, { recursive: true });
  const channel = { id: "mem", type: "terminal" };
  writeFileSync(join(dir, "bot.json"), JSON.stringify({ name: "Ada", channels: [channel] }));
  const sql = await openDatabase(":memory:");
  const connected = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const gateway = await Gateway.open(sql, {
    bot: id,
    judge: () => undefined,
    settings: () => SETTINGS,
    fireTimer: async () => ({ submission: "timer" }),
    filesDir: join(dir, "files"),
    print: (line) => {
      if (line === "channel connected") connected.resolve();
    },
  });
  const to = `mem:@${terminalPerson()}`;
  let polls = 0;
  let waiting = false;
  let delivered = false;
  let busy = false;
  const server = new ControlServer(botPaths(dir).socket, {
    "POST /status": async ({ message }) => {
      const handedOver = await dmHandedOver(sql, String(message));
      if (waiting && ++polls === 7) {
        busy = order === "notice then answer";
        release.resolve();
      }
      if (busy && handedOver && polls >= 10) {
        await gateway.send("answer", to, "noon");
        busy = false;
      }
      return { busy, handedOver };
    },
  });
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await server.start();
    await gateway.start({
      name: "Ada",
      isWorkingOn: () => false,
      responsibilities: async () => "",
      async deliver(wake) {
        await gateway.send("first", to, order === "early answer" ? "noon" : "build done");
        waiting = true;
        await release.promise;
        delivered = true;
        return { submission: wake.id };
      },
    }, [createChannel(channel, { botDir: dir, botName: "Ada", log: () => {} })]);
    await connected.promise;
    const run = Command.runWith(chatCommand, { version: "test", renderErrors: false });
    await Effect.runPromise(run(["--bot", id, "-m", "what time is it?", "--timeout", "18"]).pipe(Effect.provide(NodeServices.layer)));
    const lines = output.mock.calls.map(([line]) => String(line).split(": ").at(-1));
    expect(lines).toEqual(order === "notice then answer" ? ["build done", "noon"] : [order === "early answer" ? "noon" : "build done"]);
    expect(delivered).toBe(true);
  } finally {
    output.mockRestore();
    release.resolve();
    await server.stop();
    await gateway.stop();
    await sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
