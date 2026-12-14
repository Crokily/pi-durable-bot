import { existsSync, readFileSync, statSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { Console, Effect, Option } from "effect";
import { CliError } from "effect/cli";
import { botPaths } from "../bot/definition.ts";
import { listBots } from "../bot/new-bot.ts";
import { BOTS_DIR, gatewayControl, PID_FILE, runningGateway } from "../core/home.ts";

// What every command needs: the bots on this machine, which one a command is for, and its control endpoint.

/** A failure the user can act on, shown as one line. */
export const userError = (message: string) => new CliError.UserError({ cause: message, userMessage: message });

/** The bots of this computer, by ID: one enumerator for the commands, the gateway and the setup page. */
export { listBots };

export const botDir = (id: string) => join(BOTS_DIR, id);

/** The bot a command is for: --bot, then $POTS_BOT (set in the bot's own shell), then the only bot. */
export const resolveBot = (flag: Option.Option<string>) =>
  Effect.suspend(() => {
    const id = Option.getOrUndefined(flag) ?? process.env.POTS_BOT;
    if (id) return existsSync(join(botDir(id), "bot.json")) ? Effect.succeed(id) : Effect.fail(userError(`there is no bot "${id}" in ${BOTS_DIR}`));
    const bots = listBots();
    if (bots.length === 1) return Effect.succeed(bots[0]!);
    return Effect.fail(userError(bots.length === 0 ? "there are no bots yet; run pots init" : `say which bot with --bot <id> (bots: ${bots.join(", ")})`));
  });

/**
 * The bot whose shell runs this command ($POTS_BOT, which Pots sets in a bot's commands), when the command is for
 * another bot; undefined in the bot's own shell and for people.
 */
export const otherCaller = (bot: string) => {
  const caller = process.env.POTS_BOT;
  return caller && caller !== bot ? caller : undefined;
};

/**
 * The child whose commands run this command: $POTS_CHILD, which Pots sets only in a child's commands. Only for the
 * child's own bot ($POTS_BOT): to another bot, or with no $POTS_BOT, the ID is not one of its children.
 */
export const commandChild = (bot: string) => (process.env.POTS_BOT === bot ? process.env.POTS_CHILD || undefined : undefined);

/** Call a running bot's control endpoint. */
export const control = (bot: string, method: "GET" | "POST", path: string, body?: unknown) =>
  Effect.tryPromise({
    try: () => callEndpoint(botPaths(botDir(bot)).socket, method, path, body),
    catch: (error) => userError(error instanceof Error ? error.message : String(error)),
  });

/**
 * How long a gateway that runs may take to open its control endpoint before one without it counts as older: it opens it
 * right after it writes its process ID, before it loads the rest.
 */
const GATEWAY_START_MS = 15_000;

export type GatewayAnswer = { ok: true; result: unknown } | { ok: false; why: "not-running" | "starting" | "old" } | { ok: false; why: "refused"; error: string; code?: string };

/**
 * Call the running gateway's own control endpoint. not-running: no gateway runs; starting: it runs, and its endpoint
 * does not answer yet, or says that the gateway is starting; old: it runs, and has no such route or, on Unix, no
 * endpoint at all a while after it started (a gateway from before it, such as one that was not restarted after an
 * update); refused: the route said why, and code what kind of failure it was, such as "address" when no address for
 * another device could be had.
 */
export const gatewayCall = (method: "GET" | "POST", path: string, body?: unknown) =>
  Effect.promise(async (): Promise<GatewayAnswer> => {
    const pid = runningGateway();
    if (pid === undefined) return { ok: false, why: "not-running" };
    const address = gatewayControl(pid);
    const answer = await rawCall(address, method, path, body).catch(() => undefined);
    if (!answer) return { ok: false, why: process.platform !== "win32" && !existsSync(address) && gatewayAge() > GATEWAY_START_MS ? "old" : "starting" };
    if (answer.status === 404) return { ok: false, why: "old" };
    if (!answer.body.ok && answer.body.code === "starting") return { ok: false, why: "starting" };
    if (!answer.body.ok) return { ok: false, why: "refused", error: answer.body.error ?? "failed", ...(answer.body.code ? { code: answer.body.code } : {}) };
    return { ok: true, result: answer.body.result };
  });

/** How long ago the gateway that runs started: its process ID file is written as it starts. */
function gatewayAge(): number {
  try {
    return Date.now() - statSync(PID_FILE).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Call a running bot's control endpoint, with what kind of failure it was: unreachable when the bot does not answer
 * (it does not run), code from the bot when it said why.
 */
export const controlAnswer = (bot: string, method: "GET" | "POST", path: string, body?: unknown) =>
  Effect.promise(async (): Promise<{ ok: true; result: unknown } | { ok: false; error: string; code?: string }> => {
    const answer = await rawCall(botPaths(botDir(bot)).socket, method, path, body).catch((error: unknown) => error as Error);
    if (answer instanceof Error) return { ok: false, code: "unreachable", error: `the bot is not running (${answer.message}); start it with pots service install or pots start` };
    if (!answer.body.ok) return { ok: false, error: answer.body.error ?? "failed", ...(answer.body.code ? { code: answer.body.code } : {}) };
    return { ok: true, result: answer.body.result };
  });

/** Print a command's result: text as it is, anything else as JSON. */
export const printResult = (result: unknown) => Console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));

async function callEndpoint(socketPath: string, method: string, path: string, body: unknown): Promise<unknown> {
  const answer = await rawCall(socketPath, method, path, body).catch((error: unknown) => {
    throw new Error(`the bot is not running (${error instanceof Error ? error.message : String(error)}); start it with pots service install or pots start`);
  });
  if (!answer.body.ok) throw new Error(answer.body.error ?? "failed");
  return answer.body.result;
}

/** How long one control request may take; a link for another device may wait for a Quick Tunnel, about a minute. */
const CONTROL_TIMEOUT_MS = 120_000;

/** One request to a control endpoint: its HTTP status and its answer. Rejects when it cannot connect or takes too long. */
function rawCall(socketPath: string, method: string, path: string, body: unknown): Promise<{ status: number; body: { ok: boolean; result?: unknown; error?: string; code?: string } }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, timeout: CONTROL_TIMEOUT_MS, headers: payload ? { "content-type": "application/json" } : {} }, (res) => {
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

/**
 * A bot's bot.json.error: a mark that changes each time the gateway writes it (it writes a new file and renames it over
 * the old one), and its first line with where it is. No mark when there is none.
 */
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
