// Real Slack without a person: throwaway apps for a run, made and deleted by Slack's API with a manager's user token (as
// the slack-channel skill's "A Slack app for another bot"). One app is the test person, who makes a private channel,
// invites coworker's app and writes there. Nobody else is in the channel.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { botDir, fail, home, keep, REPO, save, textOf, type Flags, type Run, type SlackApp } from "./lib.ts";

const RATE_LIMIT_TRIES = 5;
const MAX_WAIT_S = 60;

async function call(token: string, method: string, params: Record<string, unknown>): Promise<Record<string, any>> {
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
    if (!body.ok) fail(`${method}: ${body.error}${body.error === "service_limits_exceeded" ? " (a free workspace holds 10 apps, and a run needs two)" : ""}${body.errors ? ` ${JSON.stringify(body.errors)}` : ""}`);
    return body;
  }
}

/**
 * The manager's token acts as a person, so these three methods, which make, install and delete an app, are all it is
 * used for. It needs app_configurations:write and managed_apps:install, and no scope to write messages.
 */
function manage(method: "apps.manifest.create" | "apps.managedInstall" | "apps.manifest.delete", params: Record<string, unknown>): Promise<Record<string, any>> {
  const file = process.env.POTS_VERIFY_SLACK_MANAGER ?? join(process.env.HOME ?? "", ".pots/secrets/slack-probe-manager.env");
  if (!existsSync(file)) fail(`no Slack manager token: set POTS_VERIFY_SLACK_MANAGER to an env file with SLACK_MANAGER_USER_TOKEN (${file} is missing)`);
  const token = /^SLACK_MANAGER_USER_TOKEN=(.+)$/m.exec(readFileSync(file, "utf8"))?.[1]?.trim();
  if (!token) fail(`${file} has no SLACK_MANAGER_USER_TOKEN`);
  return call(token, method, params);
}

/** Everything else is done by an app of the run, as its bot user. */
function as(tokenFile: string, method: string, params: Record<string, unknown>): Promise<Record<string, any>> {
  const token = existsSync(tokenFile) ? /^SLACK_BOT_TOKEN=(xoxb-.+)$/m.exec(readFileSync(tokenFile, "utf8"))?.[1] : undefined;
  if (!token) fail(`no bot token in ${tokenFile}: the app's install failed. slack <id> app-delete, then app-create`);
  return call(token, method, params);
}

const personTokens = (run: Run) => join(home(run), "secrets", "verify-slack-person.env");
const botTokens = (run: Run) => join(home(run), "secrets", "slack.env");

/** Make and install an app; its tokens go to a file. Kept in the run as soon as it is there, so that down deletes it. */
async function install(run: Run, name: string, manifest: Record<string, any>, tokenFile: string, made: (app: SlackApp) => void): Promise<SlackApp> {
  manifest.display_information = { ...manifest.display_information, name: name.slice(0, 35) };
  manifest.features = { ...manifest.features, bot_user: { ...manifest.features?.bot_user, display_name: name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-") } };
  // A managed app cannot hold user scopes.
  delete manifest.oauth_config.scopes.user;
  const socket = manifest.settings.socket_mode_enabled === true;
  const app: SlackApp = { app: (await manage("apps.manifest.create", { manifest: JSON.stringify(manifest), ...(socket ? { generate_app_token: true } : {}) })).app_id as string };
  made(app);
  save(run);
  const installed = await manage("apps.managedInstall", { app_id: app.app });
  const tokens = installed.api_access_tokens as { bot_access_token?: string; app_level_token?: string } | undefined;
  if (!tokens?.bot_access_token || (socket && !tokens.app_level_token)) fail(`apps.managedInstall gave no tokens${installed.oauth_authorize_url ? ": an admin must approve the app" : ""}`);
  mkdirSync(join(home(run), "secrets"), { recursive: true });
  writeFileSync(tokenFile, `${socket ? `SLACK_APP_TOKEN=${tokens.app_level_token}\n` : ""}SLACK_BOT_TOKEN=${tokens.bot_access_token}\n`);
  chmodSync(tokenFile, 0o600);
  app.user = (await as(tokenFile, "auth.test", {})).user_id as string;
  save(run);
  return app;
}

async function createApps(run: Run): Promise<void> {
  const slack = (run.slack ??= {});
  if (slack.bot) fail(`the run has a Slack app already: ${slack.bot.app} (slack ${run.id} app-delete starts over)`);
  if (!slack.person) {
    const scopes = ["chat:write", "groups:history", "groups:read", "groups:write"];
    await install(run, `Test person ${run.id}`, { oauth_config: { scopes: { bot: scopes } }, settings: { socket_mode_enabled: false } }, personTokens(run), (app) => (slack.person = app));
  }
  if (!slack.channel) {
    const name = `verify-${run.id}-${Date.now().toString(36)}`.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(-80);
    slack.channel = (await as(personTokens(run), "conversations.create", { name, is_private: true })).channel.id as string;
    save(run);
    // For slack-guard.ts, before the bot has a token to post with.
    writeFileSync(join(run.dir, "slack.json"), JSON.stringify({ channel: slack.channel }));
  }
  const manifest = JSON.parse(readFileSync(join(REPO, "skills/slack-channel/slack-app-manifest.json"), "utf8")) as Record<string, any>;
  const app = await install(run, `Pots verify ${run.id}`, manifest, botTokens(run), (made) => (slack.bot = made));
  await as(personTokens(run), "conversations.invite", { channel: slack.channel, users: app.user });
  // The gateway applies bot.json changes within seconds.
  const file = join(botDir(run), "bot.json");
  const definition = JSON.parse(readFileSync(file, "utf8")) as { channels?: { id: string }[] };
  definition.channels = [...(definition.channels ?? []).filter((channel) => channel.id !== "slack"), { id: "slack", type: "slack", secrets: botTokens(run) } as { id: string }];
  writeFileSync(file, JSON.stringify(definition, null, 2));
  console.log(JSON.stringify({ app: app.app, botUser: app.user, channel: slack.channel, person: slack.person!.user }));
}

/** Archive the channel, then delete both apps; each step runs also when one before it failed. */
export async function deleteApps(run: Run): Promise<void> {
  const { slack } = run;
  if (!slack) return;
  const failed: string[] = [];
  const step = async (what: string, action: () => Promise<unknown>, done: () => void) => {
    try {
      await action();
      done();
      save(run);
      console.log(what);
    } catch (error) {
      failed.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  if (slack.channel) await step(`archived Slack channel ${slack.channel}`, () => as(personTokens(run), "conversations.archive", { channel: slack.channel }), () => delete slack.channel);
  if (slack.bot) await step(`deleted Slack app ${slack.bot.app} of the bot`, () => manage("apps.manifest.delete", { app_id: slack.bot!.app }), () => delete slack.bot);
  if (slack.person) await step(`deleted Slack app ${slack.person.app} of the test person`, () => manage("apps.manifest.delete", { app_id: slack.person!.app }), () => delete slack.person);
  if (failed.length) fail(`not ${failed.join("; not ")}`);
  delete run.slack;
  save(run);
}

/** Every message of the channel with its thread replies, oldest first. */
async function history(run: Run, channel: string): Promise<Record<string, any>[]> {
  const all: Record<string, any>[] = [];
  let cursor: string | undefined;
  do {
    const page = await as(personTokens(run), "conversations.history", { channel, limit: 200, ...(cursor ? { cursor } : {}) });
    for (const message of page.messages as Record<string, any>[]) {
      all.push(message);
      if (message.reply_count) {
        const replies = await as(personTokens(run), "conversations.replies", { channel, ts: message.ts, limit: 200 });
        all.push(...(replies.messages as Record<string, any>[]).filter((reply) => reply.ts !== message.ts));
      }
    }
    cursor = page.response_metadata?.next_cursor || undefined;
  } while (cursor);
  return all.sort((a, b) => Number(a.ts) - Number(b.ts));
}

export async function slack(run: Run, args: string[], flags: Flags): Promise<void> {
  const channel = run.slack?.channel ?? "";
  if (!channel && (args[0] === "say" || args[0] === "history")) fail("this run is not on Slack: slack <id> app-create");
  switch (args[0]) {
    case "app-create":
      await createApps(run);
      break;
    case "app-delete":
      await deleteApps(run);
      break;
    case "say": {
      if (!args[1]) fail("slack <id> say <text, or - for stdin> [--thread <ts>]");
      const text = textOf(args[1]).replace(/@bot\b/g, `<@${run.slack!.bot?.user}>`);
      const thread = flags.one("thread");
      const posted = await as(personTokens(run), "chat.postMessage", { channel, text, ...(thread ? { thread_ts: thread } : {}) });
      console.log(`${posted.channel} ${posted.ts}`);
      break;
    }
    case "history": {
      const messages = await history(run, channel);
      const lines = messages.map((message) => {
        if (flags.has("json")) return JSON.stringify(message);
        const who = message.user === run.slack!.bot?.user ? "bot" : message.user === run.slack!.person?.user ? "person" : message.user;
        const thread = message.thread_ts && message.thread_ts !== message.ts ? ` (in ${message.thread_ts})` : "";
        return `${message.ts}${thread} ${who}: ${String(message.text ?? "").replace(/\n/g, " ").slice(0, 200)}`;
      });
      console.log(lines.join("\n"));
      keep(run, flags, lines.join("\n"));
      break;
    }
    default:
      fail("slack <id> app-create|say <text|-> [--thread <ts>]|history [--json] [--save <name>]|app-delete");
  }
}
