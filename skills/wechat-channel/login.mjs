#!/usr/bin/env node
// Bind a person's WeChat to a Pots bot with WeChat's ClawBot QR code, the self bind of Tencent's iLink protocol
// (https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md): get_bot_qrcode, then get_qrcode_status until
// the person scanned the code with WeChat on their phone and confirmed. It prints a link that shows the QR code. When
// the phone shows digits to type, it stops with exit code 2 and says so; run it again with --pin <digits> within the
// QR code's time. Once confirmed, it writes WECHAT_TOKEN, WECHAT_BOT_ID, WECHAT_USER_ID and WECHAT_BASE_URL to the env
// file, readable only by this user, and never prints the token.
//   node login.mjs --env <path> [--pin <digits>]
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

const usage = "usage: node login.mjs --env <path of the env file to write> [--pin <the digits the phone shows>] [--api <another iLink address, for tests>]";
/** The openclaw-weixin version whose protocol this follows, and Pots' own after it, as the protocol asks. */
const PROTOCOL = [3, 0, 0];
const version = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
  } catch {
    return "unknown";
  }
})();
const HEADERS = { "iLink-App-Id": "bot", "iLink-App-ClientVersion": String((PROTOCOL[0] << 16) | (PROTOCOL[1] << 8) | PROTOCOL[2]) };
/** How long one binding may take, from the first QR code, as in Tencent's client. */
const WAIT_MS = 480_000;
/** How many QR codes one binding shows at most. */
const MAX_CODES = 3;

function options(args) {
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (["--env", "--pin", "--api"].includes(arg) && args[i + 1] !== undefined) out[arg.slice(2)] = args[++i];
    else throw new Error(`unknown argument ${arg}\n${usage}`);
  }
  return out;
}

/** KEY=value lines of a file, or {} when there is none. */
function readEnv(file) {
  if (!existsSync(file)) return {};
  const values = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) values[match[1]] = match[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return values;
}

/** Written whole to a file of its own first, then renamed, so a crash leaves the old file or the new one. */
function writeWhole(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const part = `${file}.${randomBytes(6).toString("hex")}.part`;
  try {
    writeFileSync(part, text, { mode: 0o600 });
    renameSync(part, file);
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  }
}

/** The env file with these keys set; its other lines stay. */
function writeEnv(file, values) {
  const kept = existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim() && !(/^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=/.exec(line)?.[1] in values))
    : [];
  writeWhole(file, `${[...kept, ...Object.entries(values).map(([key, value]) => `${key}=${value}`)].join("\n")}\n`);
}

async function getQrCode(api, tokens) {
  const response = await fetch(`${api}/ilink/bot/get_bot_qrcode?bot_type=3`, {
    method: "POST",
    headers: {
      ...HEADERS,
      "content-type": "application/json",
      AuthorizationType: "ilink_bot_token",
      "X-WECHAT-UIN": Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString("base64"),
    },
    body: JSON.stringify({ local_token_list: tokens }),
    // The body holds the bot's login: it goes nowhere else.
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`WeChat did not give a QR code: HTTP ${response.status} ${text.slice(0, 200)}`);
  const answer = JSON.parse(text);
  if (!answer.qrcode || !answer.qrcode_img_content) throw new Error(`WeChat did not give a QR code: ${text.slice(0, 200)}`);
  return { qrcode: answer.qrcode, link: answer.qrcode_img_content };
}

/** One long poll of the QR code's status; a timeout or a network error is "wait", as in Tencent's client. */
async function status(base, qrcode, pin) {
  const query = `qrcode=${encodeURIComponent(qrcode)}${pin ? `&verify_code=${encodeURIComponent(pin)}` : ""}`;
  try {
    const response = await fetch(`${base}/ilink/bot/get_qrcode_status?${query}`, { headers: HEADERS, signal: AbortSignal.timeout(35_000) });
    if (!response.ok) return { status: "wait" };
    return JSON.parse(await response.text());
  } catch {
    return { status: "wait" };
  }
}

function showLink(link, count) {
  console.log(`${count > 1 ? "A new QR code: the last one expired. " : ""}Open this link in a browser; it shows a QR code. The person scans it with WeChat on their phone (扫一扫) and confirms there:`);
  console.log(link);
}

async function main() {
  const given = options(process.argv.slice(2));
  if (given.help) {
    console.log(usage);
    return 0;
  }
  if (!given.env) throw new Error(usage);
  if (given.pin !== undefined && !/^\d{1,12}$/.test(given.pin)) throw new Error("--pin takes the digits the phone shows");
  const env = resolve(given.env.startsWith("~/") ? `${homedir()}/${given.env.slice(2)}` : given.env);
  const api = (given.api ?? "https://ilinkai.weixin.qq.com").replace(/\/+$/, "");
  // The bot's login goes only to WeChat, or to a server on this computer in tests.
  const host = new URL(api);
  if (!(host.protocol === "https:" && /(^|\.)weixin\.qq\.com$/.test(host.hostname)) && !["127.0.0.1", "localhost", "[::1]"].includes(host.hostname)) {
    throw new Error("--api must be WeChat's (https://….weixin.qq.com) or on this computer");
  }
  const pending = `${env}.login.json`;
  const before = readEnv(env);
  let login;
  if (given.pin !== undefined) {
    login = existsSync(pending) ? JSON.parse(readFileSync(pending, "utf8")) : undefined;
    if (!login || Date.now() - login.since > WAIT_MS) {
      if (login) rmSync(pending, { force: true });
      throw new Error("No binding waits for digits now (it ended, or was not started): run login.mjs again without --pin for a new QR code.");
    }
    login.pin = given.pin;
  } else {
    const code = await getQrCode(api, before.WECHAT_TOKEN ? [before.WECHAT_TOKEN] : []);
    login = { ...code, base: api, codes: 1, since: Date.now(), id: randomBytes(8).toString("hex") };
    showLink(code.link, 1);
  }
  // The binding waiting for digits, which a run with --pin takes over. A run that a newer one replaced leaves it alone.
  const save = () => writeWhole(pending, JSON.stringify({ id: login.id, qrcode: login.qrcode, link: login.link, base: login.base, codes: login.codes, since: login.since }));
  const mine = () => {
    try {
      return JSON.parse(readFileSync(pending, "utf8")).id === login.id;
    } catch {
      return false;
    }
  };
  const done = () => {
    if (mine()) rmSync(pending, { force: true });
  };
  save();
  let scanned = false;
  for (let first = true; Date.now() - login.since < WAIT_MS; first = false) {
    // A second between polls, as in Tencent's client, so an error answered at once does not make a busy loop.
    if (!first) await new Promise((resolve) => setTimeout(resolve, 1_000));
    const answer = await status(login.base, login.qrcode, login.pin);
    const state = String(answer.status ?? "wait");
    if (state.includes("need_verifycode")) {
      // The digits typed did not match, or none were typed yet.
      console.log(
        login.pin
          ? "The digits do not match what the phone shows. Ask the person for them again, then run: node login.mjs --env <the same env file> --pin <digits>"
          : "The phone shows digits to type. Ask the person for them, then run within a few minutes: node login.mjs --env <the same env file> --pin <digits>",
      );
      return 2;
    }
    if (state === "scaned") {
      login.pin = undefined;
      if (!scanned) console.log("Scanned. Waiting for the person to confirm on the phone.");
      scanned = true;
    } else if (state === "scaned_but_redirect") {
      if (/^[a-z0-9.-]+\.qq\.com$/i.test(String(answer.redirect_host ?? ""))) login.base = `https://${answer.redirect_host}`;
      save();
    } else if (state === "expired" || state === "verify_code_blocked") {
      login.pin = undefined;
      if (state === "verify_code_blocked") console.log("Wrong digits too many times.");
      if (!mine()) {
        console.error("A newer run of login.mjs for this env file took over; this one stops.");
        return 1;
      }
      if (login.codes >= MAX_CODES) {
        done();
        console.error(`The QR code expired ${MAX_CODES} times; nothing was bound. Try again later.`);
        return 1;
      }
      const code = await getQrCode(api, before.WECHAT_TOKEN ? [before.WECHAT_TOKEN] : []);
      login = { ...login, ...code, base: api, codes: login.codes + 1 };
      scanned = false;
      save();
      showLink(code.link, login.codes);
    } else if (state === "binded_redirect") {
      done();
      console.log(`This WeChat is bound to the bot whose login is in ${env} already; nothing changed.`);
      return 0;
    } else if (state === "confirmed") {
      if (!answer.bot_token || !answer.ilink_bot_id) {
        done();
        throw new Error("WeChat said confirmed but gave no bot token or bot ID; run login.mjs again.");
      }
      if (!mine()) {
        console.error("A newer run of login.mjs for this env file took over; this one stops and writes nothing.");
        return 1;
      }
      // The API host WeChat names for this bot, when it is WeChat's.
      const named = typeof answer.baseurl === "string" ? answer.baseurl.replace(/\/+$/, "") : "";
      const base = /^https:\/\/[a-z0-9.-]+\.qq\.com$/i.test(named) ? named : api;
      writeEnv(env, { WECHAT_TOKEN: answer.bot_token, WECHAT_BOT_ID: answer.ilink_bot_id, WECHAT_USER_ID: answer.ilink_user_id ?? "", WECHAT_BASE_URL: base });
      done();
      console.log(`Bound. The bot is ${answer.ilink_bot_id}; the person who scanned is ${answer.ilink_user_id ?? "not named"}. The login is in ${env}.`);
      if (before.WECHAT_BOT_ID && before.WECHAT_BOT_ID !== answer.ilink_bot_id) console.log(`It replaces the login of ${before.WECHAT_BOT_ID}.`);
      console.log("People report that WeChat keeps one bound bot per WeChat account: a bot this WeChat was bound to before, by any program, stops working now.");
      return 0;
    }
  }
  done();
  console.error("Nobody confirmed the binding in time; nothing was bound. Run login.mjs again for a new QR code.");
  return 1;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
