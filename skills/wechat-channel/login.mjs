#!/usr/bin/env node
// Bind a person's WeChat to a Pots bot with WeChat's ClawBot QR code, the self bind of Tencent's iLink protocol
// (https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md): get_bot_qrcode, then get_qrcode_status until
// the person scanned the code with WeChat on their phone and confirmed.
//
// It writes the bot's page pages/wechat-login, which always shows the QR code that is valid now and where the binding
// stands, prints a link to that page, and returns: the binding goes on in a process of its own, which keeps the page
// current, shows a new QR code when one expires, and wakes the bot (pots wake) when the phone shows digits to type and
// when the binding ends. Run again with the same --env while the binding goes on, it says where it stands; with
// --status, also after it ended; with --pin, it gives WeChat the digits. Each binding gets a page folder of its own, so
// links to an earlier binding's page stop working. Once confirmed, it writes WECHAT_TOKEN, WECHAT_BOT_ID, WECHAT_USER_ID and WECHAT_BASE_URL to the env
// file, readable only by this user, and never prints the token.
//   node login.mjs --env <path> [--pin <digits>] [--status] [--bot <bot ID>]
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderSVG } from "uqr";

const usage =
  "usage: node login.mjs --env <path of the env file to write> [--pin <the digits the phone shows>] [--status] [--bot <bot ID, default $POTS_BOT>] [--api <another iLink address, for tests>]";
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
/** A binding whose process should have ended by now: its last poll, QR code and wakes take less than this after WAIT_MS. */
const STALE_MS = WAIT_MS + 180_000;
/** How many QR codes one binding shows at most. */
const MAX_CODES = 3;
/** The bot's page for the person who binds. */
const PAGE = "wechat-login";
const SCRIPT = fileURLToPath(import.meta.url);
/** The pots command of this package: its source in a checkout, else the built one. */
const POTS = [new URL("../../src/cli/pots.ts", import.meta.url), new URL("../../dist/cli/pots.js", import.meta.url)].map((url) => fileURLToPath(url)).find((file) => existsSync(file));

function options(args) {
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--status") out.status = true;
    else if (["--env", "--pin", "--api", "--bot", "--worker"].includes(arg) && args[i + 1] !== undefined) out[arg.slice(2)] = args[++i];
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
    renameOver(part, file);
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  }
}

/**
 * Windows refuses to replace a file while another process has it open, as a run that reads the binding's file does, and
 * takes it once that process closed it: https://github.com/isaacs/node-graceful-fs/blob/v4.2.11/polyfills.js#L86-L96
 */
function renameOver(from, to) {
  for (let wait = 10; ; wait *= 2) {
    try {
      return renameSync(from, to);
    } catch (error) {
      if (wait > 640 || !["EPERM", "EBUSY", "EACCES"].includes(error?.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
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
  // The answer may echo the request, and with it the bot's login: none of it goes into an error.
  if (!response.ok) throw new Error(`WeChat did not give a QR code: HTTP ${response.status}`);
  let answer;
  try {
    answer = JSON.parse(await response.text());
  } catch {
    throw new Error("WeChat did not give a QR code: its answer is not JSON");
  }
  if (!answer.qrcode || !answer.qrcode_img_content) throw new Error(`WeChat did not give a QR code${typeof answer.ret === "number" ? ` (ret ${answer.ret})` : ""}`);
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

/** Its waits are this much of their length: 1, but less in tests, as Pots' own (POTS_TEST_TIME_SCALE). */
const TIME_SCALE = Number(process.env.POTS_TEST_TIME_SCALE) || 1;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms * TIME_SCALE));

/** The pots command with these arguments, for this bot: its output, or an Error with why it failed. */
function pots(bot, ...args) {
  if (!POTS) return new Error("the pots command of this package is not there");
  const result = spawnSync(process.execPath, [POTS, ...args, ...(bot ? ["--bot", bot] : [])], { encoding: "utf8", timeout: 60_000, windowsHide: true });
  if (result.status === 0) return result.stdout;
  return new Error((result.stderr || result.stdout || String(result.error ?? "failed")).replace(/^ERROR\s*/, "").trim());
}

/** Whether the process that runs a binding is there. */
function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

const ENDED = ["bound", "failed"];

/** What the bot reads about a binding, and the exit code of a run that reports it. */
function report(login, env) {
  const again = `node ${SCRIPT} --env ${env} --pin <digits>`;
  switch (login.state) {
    case "waiting":
      return [0, `Waiting for the person to scan QR code ${login.codes} of ${MAX_CODES}. The page shows it, and a new one when it expires.`];
    case "scanned":
      return [0, "Scanned. Waiting for the person to confirm on the phone."];
    case "checking":
      return [0, "The digits went to WeChat. Waiting for its answer."];
    case "digits":
      return [
        2,
        login.wrong
          ? `The digits do not match what the phone shows. Ask the person for them again, then run: ${again}`
          : `The phone shows digits to type. Ask the person for them, then run within a few minutes: ${again}`,
      ];
    case "bound":
      return [0, login.note];
    default:
      return [1, login.note ?? "The binding failed."];
  }
}

const escape = (text) => String(text).replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);

/** The page the person sees: the QR code that is valid now, or where the binding stands. It reloads when it changes. */
function page(login) {
  const [title, text] = {
    waiting: ["用微信扫码", `用手机微信的「扫一扫」扫这个二维码，然后在手机上确认。二维码过期时，这里会自动换成新的（第 ${login.codes} 个，最多 ${MAX_CODES} 个）。`],
    scanned: ["已扫码", "请在手机上确认。"],
    digits: login.wrong ? ["数字不对", "请再看一下手机上的数字，把它发给 bot。"] : ["请输入数字", "手机上显示了一串数字。请把这串数字发给 bot。"],
    checking: ["正在核对数字", "数字已经交给微信，请稍等。"],
    bound: ["已绑定", "绑定成功。打开微信里的「微信ClawBot」聊天，给 bot 发一句话。"],
    failed: ["没有绑定", "这次没有绑定成功。请让 bot 重新开始绑定。"],
  }[login.state];
  const english = {
    waiting: "Scan this QR code with WeChat (Scan), then confirm on your phone. A new code shows here by itself when this one expires.",
    scanned: "Scanned. Confirm on your phone.",
    digits: "Your phone shows digits: send them to the bot.",
    checking: "WeChat checks the digits.",
    bound: "Bound. Write to the bot once in the 微信ClawBot chat in WeChat.",
    failed: login.note ?? "Nothing was bound.",
  }[login.state];
  const qr = login.state === "waiting" ? renderSVG(login.link, { border: 4 }).replace("<svg ", '<svg role="img" aria-label="WeChat QR code" ') : "";
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'self'">
<title>${escape(title)} · 微信绑定</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; font: 17px/1.8 system-ui, sans-serif; background: light-dark(#fafaf8, #161616); color: light-dark(#1b1b1b, #e8e8e8); }
  main { max-width: 26rem; margin: 0 auto; padding: 2.5rem 1.25rem; }
  h1 { font-size: 1.5rem; margin: 0 0 0.5rem; }
  p { margin: 0 0 1rem; }
  .qr svg { display: block; width: 100%; max-width: 20rem; height: auto; margin: 1.5rem 0; border-radius: 6px; }
  .en { color: light-dark(#666, #999); font-size: 15px; line-height: 1.6; }
</style>
<script src="../../__pots/kit/pots.js" defer></script>
</head>
<body data-pots-refresh="2">
<main>
<h1>${escape(title)}</h1>
<p>${escape(text)}</p>
${qr ? `<div class="qr">${qr}</div>` : ""}
<p class="en">${escape(english)}</p>
<p class="en">这个页面会自己更新。This page updates by itself.</p>
</main>
</body>
</html>
`;
}

function paths(given) {
  const env = resolve(given.env.startsWith("~/") ? `${homedir()}/${given.env.slice(2)}` : given.env);
  const bot = given.bot ?? process.env.POTS_BOT;
  const home = process.env.POTS_HOME ?? join(homedir(), ".pots");
  const page = bot ? join(home, "bots", bot, "pages", PAGE) : undefined;
  return { env, bot, state: `${env}.login.json`, pin: `${env}.login.pin`, link: `${env}.login.link.json`, log: `${env}.login.log`, page, lock: page && `${page}.lock` };
}

function read(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** A folder's identity, as the page store keeps it: a new folder of the same name has another, and ends its links. */
function folderOf(path) {
  try {
    const info = statSync(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
  } catch {
    return undefined;
  }
}

/** Whether the bot's page is this binding's: another binding may have taken it since. */
const owns = (where, login) => Boolean(where.page && login.folder && folderOf(where.page) === login.folder);

/** The page shows where the binding stands, while it is this binding's. */
function publish(where, login) {
  if (owns(where, login)) writeWhole(join(where.page, "index.html"), page(login));
}

/** A new page folder for a new binding, in place of the last one: links to the last one stop working. */
function newPage(where, login) {
  const part = join(dirname(where.page), `.${PAGE}-${login.id}.part`);
  try {
    writeWhole(join(part, "index.html"), page(login));
    login.folder = folderOf(part);
    rmSync(where.page, { recursive: true, force: true });
    renameSync(part, where.page);
  } catch (error) {
    rmSync(part, { recursive: true, force: true });
    throw error;
  }
}

/** A link to the page for this binding, made now: undefined, or why it could not be made. */
function linkPage(where, login) {
  const made = pots(where.bot, "page", "link", PAGE);
  if (made instanceof Error) return made.message;
  try {
    const { url, note } = JSON.parse(made);
    writeWhole(where.link, JSON.stringify({ id: login.id, url, note }));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The link to this binding's page, when one was made. */
function linkOf(where, login) {
  const link = read(where.link);
  return link?.id === login.id && link.url ? link : undefined;
}

/**
 * Only one run starts a binding on the bot's page at a time: true when this run may. A lock whose run is gone, or that
 * is older than any start takes, is taken over.
 */
function lock(file) {
  for (let tries = 0; tries < 2; tries++) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid }), { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    let age;
    try {
      age = Date.now() - statSync(file).mtimeMs;
    } catch {
      continue;
    }
    if (age < 180_000 && (age < 5_000 || alive(read(file)?.pid))) return false;
    rmSync(file, { force: true });
  }
  return false;
}

/**
 * The binding as its file says. One whose process is gone, or that should have ended long ago (after a reboot its PID
 * may be another process's), ended as failed: in its file and on its page.
 */
function current(where) {
  const login = read(where.state);
  if (!login || ENDED.includes(login.state) || (alive(login.pid) && Date.now() - login.since < STALE_MS)) return login;
  const ended = { ...login, state: "failed", step: login.step + 1, note: "The binding stopped before it ended: its process is gone. Run login.mjs again for a new QR code." };
  const wrote = processWrote(where);
  if (wrote) ended.processWrote = wrote;
  delete ended.qrcode;
  delete ended.link;
  try {
    writeWhole(where.state, JSON.stringify(ended));
    publish(where, ended);
  } catch {
    // Said again by the next run.
  }
  return ended;
}

/** What the binding's process wrote to its error output, such as why it stopped. */
function processWrote(where) {
  try {
    return readFileSync(where.log, "utf8").trim();
  } catch {
    return "";
  }
}

function show(login, where) {
  const [code, text] = report(login, where.env);
  const link = linkOf(where, login);
  if (link) console.log(`The page for the person: ${link.url}${link.note ? `\n${link.note}` : ""}`);
  else if (login.state === "waiting") console.log(`The QR code's link now (it changes when the code expires): ${login.link}`);
  console.log(text);
  if (login.processWrote) console.log(`Before it ended, its process wrote: ${login.processWrote}`);
  if (login.pageError) console.log(`The page could not be updated: ${login.pageError}`);
  if (login.wakeFailed) console.log(`You were not woken for this: ${login.wakeFailed}`);
  return code;
}

/** The binding's own process: it polls WeChat until the binding ends, and keeps its file and its page current. */
async function worker(given, where, api) {
  let login = read(where.state);
  if (login?.id !== given.worker) return 1;
  const before = readEnv(where.env);
  const save = () => writeWhole(where.state, JSON.stringify(login));
  const mine = () => read(where.state)?.id === login.id;
  login.pid = process.pid;
  save();
  /** A new state: in the file and on the page; the bot is woken when it must act. */
  const set = async (state, more = {}) => {
    if (!mine()) return;
    login = { ...login, ...more, state, step: login.step + 1 };
    if (ENDED.includes(state)) {
      delete login.qrcode;
      delete login.link;
      rmSync(where.pin, { force: true });
    }
    // The page is for the person to see: a page that cannot be written does not change where the binding stands.
    try {
      publish(where, login);
      delete login.pageError;
    } catch (error) {
      login.pageError = error instanceof Error ? error.message : String(error);
    }
    save();
    if (state === "digits" || ENDED.includes(state)) {
      // The same wake again while the gateway does not take it, such as while it restarts.
      const note = `WeChat binding (login.mjs --env ${where.env}): ${report(login, where.env)[1]}`;
      let woke;
      for (const wait of [0, 2_000, 5_000, 10_000, 20_000]) {
        await sleep(wait);
        woke = pots(where.bot, "wake", "--from", "wechat-login", "--id", `wechat-login-${login.id}-${login.step}`, "--note", note);
        if (!(woke instanceof Error)) break;
      }
      if (woke instanceof Error) login.wakeFailed = woke.message;
      else delete login.wakeFailed;
      if (mine()) save();
    }
  };
  try {
    let pin;
    for (let first = true; Date.now() - login.since < WAIT_MS; first = false) {
      if (!mine()) return 1;
      if (existsSync(where.pin)) {
        // Digits go only to the step that asked for them.
        const handed = read(where.pin);
        rmSync(where.pin, { force: true });
        if (login.state === "digits" && handed?.step === login.step) {
          pin = String(handed.pin);
          await set("checking", { wrong: false, submission: handed.id });
        }
      }
      if (login.state === "digits") {
        // Waits for the digits; WeChat is asked again only with them, as in Tencent's client.
        await sleep(300);
        continue;
      }
      // A second between polls, as in Tencent's client, so an error answered at once does not make a busy loop.
      if (!first) await sleep(1_000);
      const answer = await status(login.base, login.qrcode, pin);
      const state = String(answer.status ?? "wait");
      if (state.includes("need_verifycode")) {
        // The digits typed did not match, or none were typed yet.
        await set("digits", { wrong: pin !== undefined });
        pin = undefined;
      } else if (state === "scaned") {
        pin = undefined;
        if (login.state !== "scanned") await set("scanned");
      } else if (state === "scaned_but_redirect") {
        if (/^[a-z0-9.-]+\.qq\.com$/i.test(String(answer.redirect_host ?? ""))) login.base = `https://${answer.redirect_host}`;
        save();
      } else if (state === "expired" || state === "verify_code_blocked") {
        pin = undefined;
        if (login.codes >= MAX_CODES) {
          await set("failed", { note: `The QR code expired ${MAX_CODES} times${state === "verify_code_blocked" ? " (the last after wrong digits too many times)" : ""}; nothing was bound. Run login.mjs again later for a new binding.` });
          return 1;
        }
        const code = await getQrCode(api, before.WECHAT_TOKEN ? [before.WECHAT_TOKEN] : []);
        await set("waiting", { ...code, base: api, codes: login.codes + 1, wrong: false });
      } else if (state === "binded_redirect") {
        await set("bound", { note: `This WeChat is bound to the bot whose login is in ${where.env} already; nothing changed.` });
        return 0;
      } else if (state === "confirmed") {
        if (!answer.bot_token || !answer.ilink_bot_id) {
          await set("failed", { note: "WeChat said confirmed but gave no bot token or bot ID; run login.mjs again." });
          return 1;
        }
        if (!mine()) return 1;
        // The API host WeChat names for this bot, when it is WeChat's.
        const named = typeof answer.baseurl === "string" ? answer.baseurl.replace(/\/+$/, "") : "";
        const base = /^https:\/\/[a-z0-9.-]+\.qq\.com$/i.test(named) ? named : api;
        writeEnv(where.env, { WECHAT_TOKEN: answer.bot_token, WECHAT_BOT_ID: answer.ilink_bot_id, WECHAT_USER_ID: answer.ilink_user_id ?? "", WECHAT_BASE_URL: base });
        const note = [
          `Bound. The bot is ${answer.ilink_bot_id}; the person who scanned is ${answer.ilink_user_id ?? "not named"}. The login is in ${where.env}.`,
          ...(before.WECHAT_BOT_ID && before.WECHAT_BOT_ID !== answer.ilink_bot_id ? [`It replaces the login of ${before.WECHAT_BOT_ID}.`] : []),
          "People report that WeChat keeps one bound bot per WeChat account: a bot this WeChat was bound to before, by any program, stops working now.",
        ].join(" ");
        await set("bound", { note });
        return 0;
      }
    }
    await set("failed", { note: "Nobody confirmed the binding in time; nothing was bound. Run login.mjs again for a new QR code." });
    return 1;
  } catch (error) {
    await set("failed", { note: `The binding failed: ${error instanceof Error ? error.message : String(error)}` });
    return 1;
  }
}

/** A run while a binding goes on: where it stands, with a link to its page made now when none could be made before. */
function goesOn(login, where) {
  console.log("A binding for this env file goes on already.");
  if (!linkOf(where, login) && where.bot && owns(where, login)) {
    const error = linkPage(where, login);
    if (error) console.log(`Could not make a link to the page ${where.page}: ${error}`);
  }
  return show(login, where);
}

async function main() {
  const given = options(process.argv.slice(2));
  if (given.help) {
    console.log(usage);
    return 0;
  }
  if (!given.env) throw new Error(usage);
  if (given.pin !== undefined && !/^\d{1,12}$/.test(given.pin)) throw new Error("--pin takes the digits the phone shows");
  const where = paths(given);
  const api = (given.api ?? "https://ilinkai.weixin.qq.com").replace(/\/+$/, "");
  // The bot's login goes only to WeChat, or to a server on this computer in tests.
  const host = new URL(api);
  if (!(host.protocol === "https:" && /(^|\.)weixin\.qq\.com$/.test(host.hostname)) && !["127.0.0.1", "localhost", "[::1]"].includes(host.hostname)) {
    throw new Error("--api must be WeChat's (https://….weixin.qq.com) or on this computer");
  }
  if (given.worker) return worker(given, where, api);

  const now = current(where);
  if (given.status) {
    if (!now) throw new Error(`No binding was started for ${where.env}.`);
    return show(now, where);
  }
  if (given.pin !== undefined) {
    if (now?.state !== "digits") {
      throw new Error(`No binding waits for digits now${now ? ` (${report(now, where.env)[1]})` : ""}. Run login.mjs again without --pin for a new QR code.`);
    }
    // For the step that asked for them; the binding's process says which digits it took.
    const id = randomBytes(6).toString("hex");
    writeWhole(where.pin, JSON.stringify({ step: now.step, id, pin: given.pin }));
    // WeChat's answer to the digits, when it comes within 40 seconds; else where the binding stands then.
    const deadline = Date.now() + 40_000;
    let login = now;
    for (;;) {
      await sleep(300);
      login = current(where) ?? login;
      const answered = login.submission === id ? login.state !== "checking" : login.step > now.step;
      if (answered || ENDED.includes(login.state) || Date.now() > deadline) break;
    }
    if (login.submission !== id && login.step > now.step) console.log("These digits did not go to WeChat: the binding moved on before they were taken.");
    return show(login, where);
  }
  // One binding at a time: a run while one goes on says where it stands.
  if (now && !ENDED.includes(now.state)) return goesOn(now, where);
  if (!where.bot) throw new Error(`Name the bot whose page shows the QR code: run this in the bot's shell, or give --bot <bot ID>.\n${usage}`);

  mkdirSync(dirname(where.page), { recursive: true, mode: 0o700 });
  if (!lock(where.lock)) {
    console.log("Another run is starting a binding on this bot's page now. Run this again in a few seconds to see where it stands.");
    return 0;
  }
  let login;
  try {
    const again = current(where);
    if (again && !ENDED.includes(again.state)) return goesOn(again, where);
    const before = readEnv(where.env);
    const code = await getQrCode(api, before.WECHAT_TOKEN ? [before.WECHAT_TOKEN] : []);
    // This run holds the binding until its process takes it.
    login = { id: randomBytes(8).toString("hex"), ...code, base: api, codes: 1, since: Date.now(), state: "waiting", step: 0, pid: process.pid };
    rmSync(where.pin, { force: true });
    newPage(where, login);
    writeWhole(where.state, JSON.stringify(login));
    const linkError = linkPage(where, login);

    const log = openSync(where.log, "w", 0o600);
    const child = spawn(process.execPath, [SCRIPT, "--env", where.env, "--api", api, "--bot", where.bot, "--worker", login.id], { detached: true, stdio: ["ignore", "ignore", log], windowsHide: true });
    closeSync(log);
    let exited = false;
    child.once("exit", () => (exited = true));
    child.unref();
    // Started once it has taken the binding's file; else the binding ends as failed once this run has ended.
    const started = Date.now() + 10_000;
    while (!exited && read(where.state)?.pid === process.pid && Date.now() < started) await sleep(100);
    login = read(where.state) ?? login;
    if (login.pid === process.pid) writeWhole(where.state, JSON.stringify((login = { ...login, pid: 0 })));
    login = current(where) ?? login;
    if (linkError) {
      console.log(`Could not make a link to the page ${where.page}: ${linkError}`);
      return show(login, where);
    }
  } finally {
    rmSync(where.lock, { force: true });
  }
  const link = linkOf(where, login);
  console.log(
    "Give the person this link. The page shows the QR code to scan with WeChat (扫一扫) and where the binding stands, and changes by itself when a code expires or the binding goes on:",
  );
  console.log(link.url);
  if (link.note) console.log(link.note);
  console.log(
    `The binding goes on in the background, for up to ${WAIT_MS / 60_000} minutes; you are woken when the phone shows digits to type and when it ends. Run this again with the same --env while it goes on, or with --status at any time, to see where it stands.`,
  );
  return ENDED.includes(login.state) ? show(login, where) : 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
