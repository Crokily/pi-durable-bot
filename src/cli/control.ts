import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { Console, Effect, Option } from "effect";
import { CliError } from "effect/cli";
import { BOT_ID, botPaths } from "../bot/definition.ts";
import { BOTS_DIR, gatewayControl, runningGateway } from "../core/home.ts";

// What every command needs: the bots on this machine, which one a command is for, and its control endpoint.

/** A failure the user can act on, shown as one line. */
export const userError = (message: string) => new CliError.UserError({ cause: message, userMessage: message });

export function listBots(): string[] {
  if (!existsSync(BOTS_DIR)) return [];
  return readdirSync(BOTS_DIR)
    .filter((name) => BOT_ID.test(name) && existsSync(join(BOTS_DIR, name, "bot.json")))
    .sort();
}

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
 * Call the running gateway's own control endpoint. not-running: no gateway runs; starting: it runs, and its endpoint
 * does not answer (yet); old: it runs, and has no such route (a gateway from before it, such as one that was not
 * restarted after an update); refused: the route said why.
 */
export const gatewayCall = (method: "GET" | "POST", path: string, body?: unknown) =>
  Effect.promise(async (): Promise<{ ok: true; result: unknown } | { ok: false; why: "not-running" | "starting" | "old" } | { ok: false; why: "refused"; error: string }> => {
    const pid = runningGateway();
    if (pid === undefined) return { ok: false, why: "not-running" };
    const answer = await rawCall(gatewayControl(pid), method, path, body).catch(() => undefined);
    if (!answer) return { ok: false, why: "starting" };
    if (answer.status === 404) return { ok: false, why: "old" };
    if (!answer.body.ok) return { ok: false, why: "refused", error: answer.body.error ?? "failed" };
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

/** One request to a control endpoint: its HTTP status and its answer. Rejects only when it cannot connect. */
function rawCall(socketPath: string, method: string, path: string, body: unknown): Promise<{ status: number; body: { ok: boolean; result?: unknown; error?: string } }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers: payload ? { "content-type": "application/json" } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as { ok: boolean; result?: unknown; error?: string } });
        } catch {
          resolve({ status: res.statusCode ?? 0, body: { ok: false, error: `not an answer of Pots: ${text.slice(0, 200)}` } });
        }
      });
    });
    req.on("error", reject);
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
