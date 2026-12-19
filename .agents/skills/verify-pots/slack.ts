// A throwaway Slack app for a run's bot, made and deleted by Slack's API with a manager's user token (as the
// slack-channel skill's "A Slack app for another bot"), and the manager as the person in the bot's DM.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { botDir, fail, home, keep, REPO, save, type Flags, type Run } from "./lib.ts";

const RATE_LIMIT_TRIES = 5;
const MAX_WAIT_S = 60;

/** The manager's token needs app_configurations:write, managed_apps:install, chat:write and im:write. */
function managerToken(): string {
  const file = process.env.POTS_VERIFY_SLACK_MANAGER ?? join(process.env.HOME ?? "", ".pots/secrets/slack-probe-manager.env");
  if (!existsSync(file)) fail(`no Slack manager token: set POTS_VERIFY_SLACK_MANAGER to an env file with SLACK_MANAGER_USER_TOKEN (${file} is missing)`);
  const token = /^SLACK_MANAGER_USER_TOKEN=(.+)$/m.exec(readFileSync(file, "utf8"))?.[1]?.trim();
  if (!token) fail(`${file} has no SLACK_MANAGER_USER_TOKEN`);
  return token;
}

function botToken(run: Run): string {
  const token = /^SLACK_BOT_TOKEN=(.+)$/m.exec(readFileSync(join(home(run), "secrets", "slack.env"), "utf8"))?.[1];
  if (!token) fail("this run has no Slack app: slack <id> app-create");
  return token;
}

async function api(token: string, method: string, params: Record<string, unknown>): Promise<Record<string, any>> {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) form.set(key, String(value));
  for (let tries = 1; ; tries++) {
    const response = await fetch(`https://slack.com/api/${method}`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
    if (response.status === 429) {
      // A few short waits, not forever: down goes on with its other steps and names what is left.
      const wait = Number(response.headers.get("retry-after") ?? 2);
      if (tries >= RATE_LIMIT_TRIES || !(wait <= MAX_WAIT_S)) fail(`${method}: Slack limits the rate (try ${tries}, retry after ${wait} s)`);
      await new Promise((done) => setTimeout(done, 1000 * wait));
      continue;
    }
    const body = (await response.json()) as Record<string, any>;
    // Never print the answer: an install's answer holds tokens.
    if (!body.ok) fail(`${method}: ${body.error}${body.errors ? ` ${JSON.stringify(body.errors)}` : ""}`);
    return body;
  }
}

async function createApp(run: Run): Promise<void> {
  if (run.slack) fail(`run ${run.id} has a Slack app already: ${run.slack.app}`);
  const manager = managerToken();
  const manifest = JSON.parse(readFileSync(join(REPO, "skills/slack-channel/slack-app-manifest.json"), "utf8")) as Record<string, any>;
  const name = `Pots verify ${run.id}`.slice(0, 35);
  manifest.display_information = { ...manifest.display_information, name };
  manifest.features = { ...manifest.features, bot_user: { ...manifest.features?.bot_user, display_name: name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-") } };
  // A managed app cannot hold user scopes.
  if (manifest.oauth_config?.scopes) delete manifest.oauth_config.scopes.user;
  const created = await api(manager, "apps.manifest.create", { manifest: JSON.stringify(manifest), generate_app_token: true });
  run.slack = { app: created.app_id as string };
  save(run);
  const installed = await api(manager, "apps.managedInstall", { app_id: run.slack.app });
  const tokens = installed.api_access_tokens as { bot_access_token?: string; app_level_token?: string } | undefined;
  if (!tokens?.bot_access_token || !tokens.app_level_token) fail(`apps.managedInstall gave no tokens${installed.oauth_authorize_url ? ": an admin must approve the app" : ""}`);
  const secrets = join(home(run), "secrets");
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(secrets, "slack.env"), `SLACK_APP_TOKEN=${tokens.app_level_token}\nSLACK_BOT_TOKEN=${tokens.bot_access_token}\n`);
  chmodSync(join(secrets, "slack.env"), 0o600);
  run.slack.botUser = (await api(tokens.bot_access_token, "auth.test", {})).user_id as string;
  save(run);
  // The gateway applies bot.json changes within seconds.
  const file = join(botDir(run), "bot.json");
  const definition = JSON.parse(readFileSync(file, "utf8")) as { channels: { id: string }[] };
  definition.channels = [...definition.channels.filter((channel) => channel.id !== "slack"), { id: "slack", type: "slack", secrets: join(secrets, "slack.env") } as { id: string }];
  writeFileSync(file, JSON.stringify(definition, null, 2));
  console.log(JSON.stringify({ app: run.slack.app, botUser: run.slack.botUser, name }));
}

export async function deleteApp(run: Run): Promise<void> {
  if (!run.slack) return;
  await api(managerToken(), "apps.manifest.delete", { app_id: run.slack.app });
  console.log(`deleted Slack app ${run.slack.app}`);
  delete run.slack;
  save(run);
}

/** The DM between the manager and the run's bot, opened by the manager. */
async function dm(run: Run): Promise<string> {
  if (!run.slack?.botUser) fail("this run has no Slack app: slack <id> app-create");
  if (!run.slack.dm) {
    run.slack.dm = (await api(managerToken(), "conversations.open", { users: run.slack.botUser })).channel.id as string;
    save(run);
  }
  return run.slack.dm;
}

/** Every message of the DM with its thread replies, oldest first, read with the bot's token. */
async function history(run: Run): Promise<Record<string, any>[]> {
  const channel = await dm(run);
  const all: Record<string, any>[] = [];
  let cursor: string | undefined;
  do {
    const page = await api(botToken(run), "conversations.history", { channel, limit: 200, ...(cursor ? { cursor } : {}) });
    for (const message of page.messages as Record<string, any>[]) {
      all.push(message);
      if (message.reply_count) {
        const replies = await api(botToken(run), "conversations.replies", { channel, ts: message.ts, limit: 200 });
        all.push(...(replies.messages as Record<string, any>[]).filter((reply) => reply.ts !== message.ts));
      }
    }
    cursor = page.response_metadata?.next_cursor || undefined;
  } while (cursor);
  return all.sort((a, b) => Number(a.ts) - Number(b.ts));
}

export async function slack(run: Run, args: string[], flags: Flags): Promise<void> {
  switch (args[0]) {
    case "app-create":
      await createApp(run);
      break;
    case "app-delete":
      await deleteApp(run);
      break;
    case "dm": {
      if (!args[1]) fail("slack <id> dm <text>");
      const posted = await api(managerToken(), "chat.postMessage", { channel: await dm(run), text: args[1] });
      console.log(`${posted.channel} ${posted.ts}`);
      break;
    }
    case "history": {
      const lines = (await history(run)).map((message) => {
        const who = message.user === run.slack!.botUser ? "bot" : "person";
        const thread = message.thread_ts && message.thread_ts !== message.ts ? ` (in ${message.thread_ts})` : "";
        return `${message.ts}${thread} ${who}: ${String(message.text ?? "").replace(/\n/g, " ").slice(0, 200)}`;
      });
      console.log(lines.join("\n"));
      keep(run, flags, lines.join("\n"));
      break;
    }
    case "cleanup": {
      // The bot's messages with its token; the person's with the manager's, who is that person.
      let deleted = 0;
      for (const message of (await history(run)).reverse()) {
        const mine = message.user === run.slack!.botUser;
        await api(mine ? botToken(run) : managerToken(), "chat.delete", { channel: run.slack!.dm, ts: message.ts });
        deleted++;
      }
      console.log(`deleted ${deleted} messages in ${run.slack!.dm}`);
      break;
    }
    default:
      fail("slack <id> app-create|dm <text>|history [--save <name>]|cleanup|app-delete");
  }
}
