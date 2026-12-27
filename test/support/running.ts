import { join } from "node:path";
import { openDatabase } from "../../src/agent/agent.ts";
import type { ChannelAdapter } from "../../src/core/channel.ts";
import type { PlaceWake } from "../../src/core/wake.ts";
import { Gateway } from "../../src/gateway/gateway.ts";
import { FILES_DIR, SETTINGS } from "./core.ts";

export async function runGateway(dir: string, channel: ChannelAdapter, wakeFrom?: string[]) {
  const sql = await openDatabase(join(dir, "bot.sqlite"));
  const wakes: PlaceWake[] = [];
  const gateway = await Gateway.open(sql, {
    bot: "coworker",
    judge: () => undefined,
    settings: () => SETTINGS,
    ...(wakeFrom ? { wakeFrom: () => new Set(wakeFrom) } : {}),
    fireTimer: async () => ({ submission: "timer" }),
    filesDir: FILES_DIR,
    print: () => {},
  });
  const deliver = async (wake: PlaceWake) => {
    wakes.push(wake);
    return { submission: "s" };
  };
  await gateway.start({ name: "Coworker", isWorkingOn: () => false, deliver, responsibilities: async () => "" }, [channel]);
  return { gateway, wakes, sql, told: () => wakes.flatMap(({ events }) => events.map(({ kind, text }) => [kind, text])), close: async () => (await gateway.stop(), await sql.close()) };
}
