import { existsSync, readFileSync, statSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { Console, Effect, Option } from "effect";
import { CliError } from "effect/cli";
import { botPaths } from "../bot/definition.ts";
import { listBots } from "../bot/new-bot.ts";
import { BOTS_DIR, gatewayControl, PID_FILE, runningGateway } from "../core/home.ts";

export const userError = (message: string) => new CliError.UserError({ cause: message, userMessage: message });

export { listBots };

export const botDir = (id: string) => join(BOTS_DIR, id);

export const resolveBot = (flag: Option.Option<string>) =>
  Effect.suspend(() => {
    const id = Option.getOrUndefined(flag) ?? process.env.POTS_BOT;
    if (id) return existsSync(join(botDir(id), "bot.json")) ? Effect.succeed(id) : Effect.fail(userError(`there is no bot "${id}" in ${BOTS_DIR}`));
    const bots = listBots();
    if (bots.length === 1) return Effect.succeed(bots[0]!);
    return Effect.fail(userError(bots.length === 0 ? "there are no bots yet; run pots init" : `say which bot with --bot <id> (bots: ${bots.join(", ")})`));
  });

export const otherCaller = (bot: string) => {
  const caller = process.env.POTS_BOT;
  return caller && caller !== bot ? caller : undefined;
};

export const commandChild = (bot: string) => (process.env.POTS_BOT === bot ? process.env.POTS_CHILD || undefined : undefined);

export const control = (bot: string, method: "GET" | "POST", path: string, body?: unknown) =>
  Effect.tryPromise({
    try: (signal) => callEndpoint(botPaths(botDir(bot)).socket, method, path, body, signal),
    catch: (error) => userError(error instanceof Error ? error.message : String(error)),
  });

const OLD_GATEWAY_GRACE_MS = 15_000;

export type GatewayAnswer = { ok: true; result: unknown } | { ok: false; why: "not-running" | "starting" | "old" } | { ok: false; why: "refused"; error: string; code?: string };

export const gatewayCall = (method: "GET" | "POST", path: string, body?: unknown) =>
  Effect.promise(async (signal): Promise<GatewayAnswer> => {
    const pid = runningGateway();
    if (pid === undefined) return { ok: false, why: "not-running" };
    const address = gatewayControl(pid);
    const answer = await rawCall(address, method, path, body, signal).catch(() => undefined);
    if (!answer) return { ok: false, why: process.platform !== "win32" && !existsSync(address) && gatewayAge() > OLD_GATEWAY_GRACE_MS ? "old" : "starting" };
    if (answer.status === 404) return { ok: false, why: "old" };
    if (!answer.body.ok) return { ok: false, why: "refused", error: answer.body.error ?? "failed", ...(answer.body.code ? { code: answer.body.code } : {}) };
    return { ok: true, result: answer.body.result };
  });

function gatewayAge(): number {
  try {
    return Date.now() - statSync(PID_FILE).mtimeMs;
  } catch {
    return 0;
  }
}

export const controlAnswer = (bot: string, method: "GET" | "POST", path: string, body?: unknown) =>
  Effect.promise(async (): Promise<{ ok: true; result: unknown } | { ok: false; error: string; code?: string }> => {
    const answer = await rawCall(botPaths(botDir(bot)).socket, method, path, body).catch((error: unknown) => error as Error);
    if (answer instanceof Error) return { ok: false, code: "unreachable", error: `the bot is not running (${answer.message}); start it with pots service install or pots start` };
    if (answer.status === 404) return { ok: false, code: "old", error: answer.body.error ?? "failed" };
    if (!answer.body.ok) return { ok: false, error: answer.body.error ?? "failed", ...(answer.body.code ? { code: answer.body.code } : {}) };
    return { ok: true, result: answer.body.result };
  });

export const printResult = (result: unknown) => Console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));

async function callEndpoint(socketPath: string, method: string, path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
  for (;;) {
    const answer = await rawCall(socketPath, method, path, body, signal).catch((error: unknown) => {
      throw new Error(`the bot is not running (${error instanceof Error ? error.message : String(error)}); start it with pots service install or pots start`);
    });
    if (answer.body.ok) return answer.body.result;
    if (answer.body.code !== "downloading") throw new Error(answer.body.error ?? "failed");
    process.stderr.write(`${answer.body.error}\n`);
  }
}

const CONTROL_TIMEOUT_MS = 120_000;

function rawCall(socketPath: string, method: string, path: string, body: unknown, signal?: AbortSignal): Promise<{ status: number; body: { ok: boolean; result?: unknown; error?: string; code?: string } }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, timeout: CONTROL_TIMEOUT_MS, ...(signal ? { signal } : {}), headers: payload ? { "content-type": "application/json" } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as { ok: boolean; result?: unknown; error?: string; code?: string } });
        } catch {
          resolve({ status: res.statusCode ?? 0, body: { ok: false, error: `not an answer of Pots: ${text.slice(0, 200)}` } });
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error(`no answer in ${CONTROL_TIMEOUT_MS / 1000} seconds`)));
    req.end(payload);
  });
}

export function botError(id: string): { mark?: string; reason: string } {
  const file = botPaths(botDir(id)).definitionError;
  try {
    const stat = statSync(file);
    const first = readFileSync(file, "utf8").trim().split("\n")[0] ?? "";
    return { mark: `${stat.ino}:${stat.mtimeMs}:${stat.size}`, reason: `${first.replace(/\.$/, "")} (${file})` };
  } catch {
    return { reason: "" };
  }
}
