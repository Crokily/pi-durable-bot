// A Telegram test bot for a run's bot, in a test group where it is an admin: the run's bot connects with its token, and
// the CLI deletes what the bot posted. The Bot API cannot write as a person, so a person's message, click or file needs
// a person.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { botDir, fail, home, save, type Run } from "./lib.ts";

function token(): string {
  const file = process.env.POTS_VERIFY_TELEGRAM ?? join(process.env.HOME ?? "", ".pots/secrets/telegram-test.env");
  if (!existsSync(file)) fail(`no Telegram test bot: set POTS_VERIFY_TELEGRAM to an env file with TELEGRAM_BOT_TOKEN (${file} is missing)`);
  const value = /^TELEGRAM_BOT_TOKEN=(.+)$/m.exec(readFileSync(file, "utf8"))?.[1]?.trim();
  if (!value) fail(`${file} has no TELEGRAM_BOT_TOKEN`);
  return value;
}

async function api(method: string, params: Record<string, unknown>): Promise<any> {
  for (;;) {
    const response = await fetch(`https://api.telegram.org/bot${token()}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params) });
    const body = (await response.json()) as { ok: boolean; result?: unknown; description?: string; parameters?: { retry_after?: number } };
    if (response.status === 429) {
      await new Promise((done) => setTimeout(done, 1000 * (body.parameters?.retry_after ?? 1)));
      continue;
    }
    // Never the URL: it holds the token.
    if (!body.ok) fail(`${method}: ${body.description}`);
    return body.result;
  }
}

async function connect(run: Run): Promise<void> {
  if (run.telegram) fail(`run ${run.id} has the Telegram channel already`);
  const me = (await api("getMe", {})) as { username: string };
  const secrets = join(home(run), "secrets");
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(secrets, "telegram.env"), `TELEGRAM_BOT_TOKEN=${token()}\n`);
  chmodSync(join(secrets, "telegram.env"), 0o600);
  run.telegram = true;
  save(run);
  // The gateway applies bot.json changes within seconds.
  const file = join(botDir(run), "bot.json");
  const definition = JSON.parse(readFileSync(file, "utf8")) as { channels: { id: string }[] };
  definition.channels = [...definition.channels.filter((channel) => channel.id !== "telegram"), { id: "telegram", type: "telegram", secrets: join(secrets, "telegram.env") } as { id: string }];
  writeFileSync(file, JSON.stringify(definition, null, 2));
  console.log(JSON.stringify({ bot: `@${me.username}`, channel: "telegram" }));
}

/** Delete the messages the run's bot posted, as its log has them. */
export async function cleanup(run: Run): Promise<void> {
  if (!run.telegram) return;
  const db = new DatabaseSync(join(botDir(run), "bot.sqlite"), { readOnly: true });
  const rows = db.prepare("SELECT address FROM gw_messages WHERE channel = 'telegram' AND from_me = 1 AND deleted_at IS NULL").all() as { address: string }[];
  db.close();
  const byChat = new Map<string, number[]>();
  for (const { address } of rows) {
    const [, chat, message] = /^telegram:#(-?\d+)\/(\d+)$/.exec(address) ?? [];
    if (chat && message) byChat.set(chat, [...(byChat.get(chat) ?? []), Number(message)]);
  }
  for (const [chat, messages] of byChat) {
    for (let i = 0; i < messages.length; i += 100) await api("deleteMessages", { chat_id: chat, message_ids: messages.slice(i, i + 100) });
  }
  console.log(`deleted ${rows.length} messages of the bot on Telegram`);
}

export async function telegram(run: Run, args: string[]): Promise<void> {
  if (args[0] === "connect") await connect(run);
  else if (args[0] === "cleanup") await cleanup(run);
  else fail("telegram <id> connect|cleanup");
}
