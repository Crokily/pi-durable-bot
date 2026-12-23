#!/usr/bin/env node
// Make a Feishu or Lark app for a Pots bot by scan-to-create: Feishu's own device flow (registerApp in
// @larksuiteoapi/node-sdk, which comes with Pots). It prints a link; the person opens it in the Feishu or Lark app (or
// scans it as a QR code), and confirms an app that already has the scopes, events and callback the channel needs.
// Then it writes FEISHU_APP_ID and FEISHU_APP_SECRET to the env file, readable only by this user, and prints the app ID
// and whether the tenant is Feishu or Lark, which sets "domain" in bot.json.
//   node register.mjs --env <path> [--name <app name>] [--desc <text>]
// The flow starts at Feishu's site and moves to Lark's by itself for a Lark tenant (a flow started at Lark's site gives
// a link that does not work). It never prints the secret.
import { existsSync, linkSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { registerApp } from "@larksuiteoapi/node-sdk";

/** The channel's scopes (tenant), events and callback, as skills/feishu-channel/SKILL.md lists them. */
const SCOPES = [
  "im:message",
  "im:message:send_as_bot",
  "im:message.p2p_msg:readonly",
  "im:message.group_at_msg:readonly",
  "im:message.group_msg",
  "im:message.group_msg.include_bot:read",
  "im:message.reactions:read",
  "im:resource",
  "im:chat:readonly",
  "im:chat.members:read",
  "im:chat:create",
  "im:chat.members:write_only",
  "contact:user.base:readonly",
  "docs:document.comment:read",
  "docs:document.comment:create",
  "drive:drive.metadata:readonly",
];
const EVENTS = [
  "im.message.receive_v1",
  "im.message.recalled_v1",
  "im.message.reaction.created_v1",
  "im.message.reaction.deleted_v1",
  "im.chat.member.bot.added_v1",
  "im.chat.member.bot.deleted_v1",
  "im.chat.member.user.added_v1",
  "im.chat.member.user.deleted_v1",
  "im.chat.member.user.withdrawn_v1",
  "im.chat.updated_v1",
  "im.chat.disbanded_v1",
  "drive.notice.comment_add_v1",
];
const CALLBACKS = ["card.action.trigger"];

const usage = "usage: node register.mjs --env <path of the env file to write> [--name <app name>] [--desc <text>]";

function options(args) {
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (["--env", "--name", "--desc"].includes(arg) && args[i + 1] !== undefined) out[arg.slice(2)] = args[++i];
    else throw new Error(`unknown argument ${arg}\n${usage}`);
  }
  return out;
}

/** KEY=value lines in a new file that only this user reads; an existing file is never replaced. */
function writeEnv(file, values) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // Written whole to a file of its own, then linked to its name: a link fails when the name is taken, so a second run
  // at the same time cannot replace the first one's app, and a crash leaves no empty file there.
  const part = `${file}.${process.pid}.part`;
  try {
    writeFileSync(part, `${Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n")}\n`, { mode: 0o600 });
    linkSync(part, file);
  } finally {
    rmSync(part, { force: true });
  }
}

async function main() {
  const given = options(process.argv.slice(2));
  if (given.help) {
    console.log(usage);
    return;
  }
  if (!given.env) throw new Error(usage);
  const env = resolve(given.env.startsWith("~/") ? `${homedir()}/${given.env.slice(2)}` : given.env);
  if (existsSync(env)) throw new Error(`${env} is there already; give a new file, or delete it first if it is yours and its app is gone`);
  const result = await registerApp({
    source: "pots",
    createOnly: true,
    appPreset: { ...(given.name ? { name: given.name } : {}), ...(given.desc ? { desc: given.desc } : {}) },
    addons: { scopes: { tenant: SCOPES }, events: { items: { tenant: EVENTS } }, callbacks: { items: CALLBACKS } },
    onQRCodeReady: ({ url, expireIn }) => {
      console.log(`Open this link in a browser or in the Feishu or Lark app (or scan it as a QR code), sign in, and press Create, within ${Math.round(expireIn / 60)} minutes:`);
      console.log(url);
    },
    onStatusChange: ({ status }) => {
      if (status === "domain_switched") console.log("This is a Lark tenant: going on at Lark.");
    },
  });
  writeEnv(env, { FEISHU_APP_ID: result.client_id, FEISHU_APP_SECRET: result.client_secret });
  const lark = result.user_info?.tenant_brand === "lark";
  console.log(`App ${result.client_id} made. Its ID and secret are in ${env}.`);
  console.log(lark ? 'Tenant: Lark. Use "domain": "lark" in bot.json.' : 'Tenant: Feishu. "domain" can stay out of bot.json (it is "feishu").');
  if (result.user_info?.open_id) console.log(`The person who made it: open ID ${result.user_info.open_id}`);
  console.log("The app works once a tenant admin approves its first version (in the admin console under Workplace > App review, or from the notice in the app). Then only its creator can use it; the admin adds other people to its availability range.");
}

main().catch((error) => {
  // The SDK's errors are { code, description }.
  console.error(error instanceof Error ? error.message : `${error?.code ?? "error"}: ${error?.description ?? String(error)}`);
  process.exit(1);
});
