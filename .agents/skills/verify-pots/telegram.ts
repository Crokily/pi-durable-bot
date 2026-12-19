// A Telegram test bot for a run's bot, in a test group where it is an admin: the run's bot connects with its token, and
// the CLI deletes what the bot posted. The Bot API cannot write as a person, so a person's message, click or file needs
// a person. The run's bot wakes only for the test group (wakeFrom), and telegram-guard.ts keeps its posts there.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { botDir, fail, type Flags, home, save, type Run } from "./lib.ts";

/** The test bot's env file: TELEGRAM_BOT_TOKEN, and TELEGRAM_TEST_CHAT, the test group's chat ID. */
function testBot(): { file: string; token: string; chat?: string } {
  const file = process.env.POTS_VERIFY_TELEGRAM ?? join(process.env.HOME ?? "", ".pots/secrets/telegram-test.env");
  if (!existsSync(file)) fail(`no Telegram test bot: set POTS_VERIFY_TELEGRAM to an env file with TELEGRAM_BOT_TOKEN (${file} is missing)`);
  const text = readFileSync(file, "utf8");
  const value = (key: string) => new RegExp(`^${key}=(.+)$`, "m").exec(text)?.[1]?.trim();
  const token = value("TELEGRAM_BOT_TOKEN");
  if (!token) fail(`${file} has no TELEGRAM_BOT_TOKEN`);
  return { file, token, chat: value("TELEGRAM_TEST_CHAT") };
}

const RATE_LIMIT_TRIES = 5;
const MAX_WAIT_S = 60;

const runSecrets = (run: Run) => join(home(run), "secrets", "telegram.env");

async function api(token: string, method: string, params: Record<string, unknown>): Promise<any> {
  for (let tries = 1; ; tries++) {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params) });
    const body = (await response.json()) as { ok: boolean; result?: unknown; description?: string; parameters?: { retry_after?: number } };
    // A few short waits, not forever: down goes on with its other steps and names what is left.
    const wait = body.parameters?.retry_after ?? 1;
    if (response.status === 429 && tries < RATE_LIMIT_TRIES && wait <= MAX_WAIT_S) {
      await new Promise((done) => setTimeout(done, 1000 * wait));
      continue;
    }
    // Never the URL: it holds the token.
    if (!body.ok) fail(`${method}: ${body.description}`);
    return body.result;
  }
}

/** Everything is checked before the run changes: a refused connect leaves nothing for down to clean up. */
async function connect(run: Run, flags: Flags): Promise<void> {
  if (run.telegram) fail(`run ${run.id} has the Telegram channel already`);
  if (!run.bot) fail(`run ${run.id} has no bot (--no-bot): there is nothing to connect`);
  const bot = testBot();
  const chat = flags.one("chat") ?? bot.chat;
  if (!chat || !/^-?\d+$/.test(chat)) fail(`name the test group: telegram <id> connect --chat <chat ID>, or TELEGRAM_TEST_CHAT in ${bot.file}`);
  const me = (await api(bot.token, "getMe", {})) as { username: string };
  const group = (await api(bot.token, "getChat", { chat_id: chat })) as { type: string; title?: string };
  if (group.type === "private") fail(`chat ${chat} is a person's private chat: a run posts only in a test group`);
  const file = join(botDir(run), "bot.json");
  const definition = JSON.parse(readFileSync(file, "utf8")) as { channels: { id: string }[] };

  // The guard first, so the gateway's first call already knows the group.
  writeFileSync(join(run.dir, "telegram.json"), JSON.stringify({ chat }));
  mkdirSync(join(home(run), "secrets"), { recursive: true });
  writeFileSync(runSecrets(run), `TELEGRAM_BOT_TOKEN=${bot.token}\n`);
  chmodSync(runSecrets(run), 0o600);
  run.telegram = { chat };
  save(run);
  // The gateway applies bot.json changes within seconds. Only the test group wakes the bot: a message that waits for
  // the test bot from anyone else, such as a person's private chat, is logged without its text and wakes nothing.
  const channel = { id: "telegram", type: "telegram", secrets: runSecrets(run), wakeFrom: [`telegram:#${chat}`] };
  definition.channels = [...definition.channels.filter((existing) => existing.id !== "telegram"), channel];
  writeFileSync(file, JSON.stringify(definition, null, 2));
  console.log(JSON.stringify({ bot: `@${me.username}`, channel: "telegram", group: `telegram:#${chat}`, title: group.title }));
}

/**
 * Delete every message the run's bot posted: those the guard noted, and those in the bot's log. The run's own copy of
 * the token, so it works with the person's secrets out of reach. Each chat on its own: one that refuses does not stop
 * the others, and a message that is gone already counts as deleted.
 */
export async function cleanup(run: Run): Promise<void> {
  if (!run.telegram) return;
  const token = existsSync(runSecrets(run)) ? /^TELEGRAM_BOT_TOKEN=(.+)$/m.exec(readFileSync(runSecrets(run), "utf8"))?.[1]?.trim() : undefined;
  const posts = new Map<string, Set<number>>();
  const add = (chat: string, message: number) => posts.set(chat, (posts.get(chat) ?? new Set()).add(message));
  const noted = join(run.dir, "telegram-posts.jsonl");
  if (existsSync(noted)) {
    for (const line of readFileSync(noted, "utf8").split("\n").filter(Boolean)) {
      const { chat, message } = JSON.parse(line) as { chat: string; message: number };
      add(chat, message);
    }
  }
  const log = join(botDir(run), "bot.sqlite");
  if (existsSync(log)) {
    const db = new DatabaseSync(log, { readOnly: true });
    try {
      for (const { address } of db.prepare("SELECT address FROM gw_messages WHERE channel = 'telegram' AND from_me = 1").all() as { address: string }[]) {
        const [, chat, message] = /^telegram:#(-?\d+)\/(\d+)$/.exec(address) ?? [];
        if (chat && message) add(chat, Number(message));
      }
    } finally {
      db.close();
    }
  }
  const left: string[] = [];
  let deleted = 0;
  for (const [chat, ids] of posts) {
    const messages = [...ids];
    for (let i = 0; i < messages.length; i += 100) {
      const batch = messages.slice(i, i + 100);
      try {
        await api(token ?? testBot().token, "deleteMessages", { chat_id: chat, message_ids: batch });
        deleted += batch.length;
      } catch (error) {
        if (/message to delete not found/.test(String((error as Error).message))) deleted += batch.length;
        else left.push(`telegram:#${chat}/${batch.join(",")}: ${(error as Error).message}`);
      }
    }
  }
  console.log(`deleted ${deleted} messages of the bot on Telegram`);
  if (left.length) fail(`these messages of the bot are still on Telegram:\n${left.join("\n")}`);
}

export async function telegram(run: Run, args: string[], flags: Flags): Promise<void> {
  if (args[0] === "connect") await connect(run, flags);
  else if (args[0] === "cleanup") await cleanup(run);
  else fail("telegram <id> connect [--chat <chat ID>]|cleanup");
}
