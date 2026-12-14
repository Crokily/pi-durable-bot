import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { terminalPerson } from "../channels/terminal/index.ts";
import { writeState } from "../core/env-file.ts";
import { BOTS_DIR } from "../core/home.ts";
import type { Language } from "../core/language.ts";
import { BOT_ID, DEFAULT_JUDGE } from "./definition.ts";

// A new bot: its folder, and what it is told at its first start. pots init and pots bot new make one in the command
// line's process; the setup page makes one in the gateway's. The gateway starts a folder once it has a bot.json.

export interface NewBot {
  id: string;
  name: string;
  model: string;
  judge?: string;
  /** The one-sentence definition from pots init. The bot turns it into its AGENTS.md and responsibilities. */
  about?: string;
  /** What the bot is told when it starts for the first time. */
  firstWake?: string;
}

/** The languages a new bot greets in: the language's name in English, and the question once the setup is done. */
const GREETING: Record<Language, { name: string; firstQuestion: string }> = {
  en: { name: "English", firstQuestion: "Let's talk a little: what do you want me to do for you?" },
  zh: { name: "Simplified Chinese", firstQuestion: "我们简单聊聊吧：你希望我帮你做些什么？" },
  pt: { name: "Brazilian Portuguese", firstQuestion: "Vamos conversar um pouco: o que você quer que eu faça por você?" },
};

/** A free bot ID from a name: "Pots" → "pots", a second "Pots" → "pots-2". */
export function idFor(name: string, botsDir: string = BOTS_DIR): string {
  const base = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|-+$/g, "") || "bot";
  let id = base;
  for (let n = 2; existsSync(join(botsDir, id)); n++) id = `${base}-${n}`;
  return id;
}

/** The IDs of the bots of this computer: the folders with a bot.json. */
export function listBots(botsDir: string = BOTS_DIR): string[] {
  if (!existsSync(botsDir)) return [];
  // A folder or a link to one: what has a bot.json in it.
  return readdirSync(botsDir)
    .filter((name) => BOT_ID.test(name) && existsSync(join(botsDir, name, "bot.json")))
    .sort();
}

/** The name in a bot's bot.json, or its ID when the file has none or cannot be read. */
export function nameOf(id: string, botsDir: string = BOTS_DIR): string {
  try {
    const name = (JSON.parse(readFileSync(join(botsDir, id, "bot.json"), "utf8")) as { name?: unknown }).name;
    return typeof name === "string" && name.trim() ? name : id;
  } catch {
    return id;
  }
}

/**
 * Who makes a new bot: another bot of this computer, when the command runs in its shell ($POTS_BOT), or else the
 * person at this computer, in a terminal or through an AI agent that works for them. page: pots init's setup page made
 * it, and the person waits there, in this computer's browser (local) or on another device, through a link for this
 * local network (lan) or for anywhere (public).
 */
export type Maker = { bot: string; name: string } | { person: string; command: "pots init" | "pots bot new"; page?: "local" | "lan" | "public" };

export function makerOf(command: "pots init" | "pots bot new"): Maker {
  const id = process.env.POTS_BOT;
  if (id && BOT_ID.test(id) && existsSync(join(BOTS_DIR, id, "bot.json"))) return { bot: id, name: nameOf(id) };
  return { person: userInfo().username, command };
}

/**
 * What a new bot is told at its first start: who made it and where they are, then the setup to finish with them first
 * (the screen, then the chat app with who decides on group messages), then learning what they want it to do. language:
 * the language the person set the bot up in (the setup page's), or else this computer's, which pots init and pots
 * chat speak, for a bot that a person made.
 */
export function firstWake(bot: { id: string; about?: string }, maker: Maker, others: readonly string[], options: { language?: Language; platform?: NodeJS.Platform } = {}): string {
  const platform = options.platform ?? process.platform;
  const address = `terminal:@${terminalPerson()}`;
  const byBot = "bot" in maker;
  const page = byBot ? undefined : maker.page;
  const w = options.language && !byBot ? GREETING[options.language] : undefined;
  const lines: string[] = [];
  let them: string;
  let subject: string;
  if (byBot) {
    them = "that person";
    subject = maker.name;
    lines.push(
      `This is your first start. ${maker.name}, the bot whose folder is ${join(BOTS_DIR, maker.bot)}, created you with pots bot new, most likely because a person asked it to in a chat app. That person does not see your terminal channel (${address}). Until you join a chat app, ${maker.name} passes messages both ways: it writes to you there with pots chat, says who asked for you and where, and passes on what you send there when it next writes to you. When something you send cannot wait, such as a step only that person can do, also wake ${maker.name}: pots wake --bot ${maker.bot} --from ${bot.id} --note "<what to pass on>".`,
    );
  } else if (maker.command === "pots init") {
    them = maker.person;
    subject = "They";
    lines.push(
      page
        ? `This is your first start. ${maker.person} just created you with pots init on this computer and is waiting on the setup page${page === "local" ? " in this computer's browser, on its screen" : `, which pots init gave them as a link for another device, such as their phone${page === "lan" ? ", on this local network" : ""}`}: your terminal channel ${address} (pots chat shows the same chat in a terminal). You talk there until you join other chat apps.`
        : `This is your first start. ${maker.person} just created you with pots init on this computer and is waiting in their terminal: ${address}. You talk there until you join other chat apps.`,
    );
  } else {
    them = maker.person;
    subject = "They";
    lines.push(
      `This is your first start. ${maker.person} just created you with pots bot new on this computer, in a terminal or through an AI agent that works for them. They talk with you in your terminal channel (${address}) with pots chat --bot ${bot.id} until you join other chat apps; what you send there waits until they open it.`,
    );
  }
  if (w) lines.push(`${page ? `They set you up in ${w.name}` : `This computer is set to ${w.name}`}: talk to ${them} in it until they write in another language.`);
  lines.push(
    bot.about
      ? `${subject} described you in one sentence: "${bot.about}". Write your AGENTS.md and responsibilities.md from it, and refine them as you learn more.`
      : `${subject} did not say yet what you are for: you learn it after the setup.`,
  );
  lines.push(
    `First finish your setup with ${them}, before other work. It has 2 steps: screen access, then the chat app. ${byBot ? `Say hello in your terminal channel, which ${maker.name} passes on; then` : "Say hello there in a line or two; then"} start the first step, and after each step say what is left. When they ask something else, answer it in a line or two and come back to the current step in the same message; do the rest of it after the setup. Keep the setup's checklist in notes.md: the steps done and left, and what they asked for on the way. Update it after each step, and read it when they come back after a break.`,
  );
  lines.push(
    `Do the setup's work yourself, also in the browser on this computer, with the sign-ins it has: that ${them} chose an app is their consent, so you allow and approve what it asks of them. Ask ${them} only for what needs them, such as a sign-in you cannot do or a code that comes to their phone. When a step waits on ${them}, or they stop answering, and nothing happens for a while, remind them once${byBot ? `, through ${maker.name}` : " in your terminal channel"}: which step waits on them${byBot ? "" : page ? `, and that pots chat ${page === "local" ? "--browser" : "--link"} (or pots chat) brings them back` : ", and that pots chat brings them back"}. When they come back, go on from that step.`,
  );
  lines.push(
    `1. Screen access. Check that you can see and use this computer's screen. If something that only ${them} can do stands in the way, such as a permission the system asks for, help them do it now, step by step${byBot || (page && page !== "local") ? "" : ": they are at the computer now, and may not be later"}. If there is no desktop, tell them, and work without one until you need a screen.`,
  );
  if (others.length > 0) {
    lines.push(
      [
        `Other bots already work on this computer: ${others.map((id) => `${nameOf(id)} (${id})`).join(", ")}, with their folders in ${BOTS_DIR}. Only one agent can use a screen at a time, also across bots, so bots that share a screen wait for each other: a screen per bot works best. A bot whose bot.json has no screen setting uses the gateway's screen, as you do now.`,
        platform === "darwin" || platform === "win32"
          ? `On ${platform === "darwin" ? "a Mac" : "Windows"} a second screen of your own is not practical: a user has one desktop there, so bots take turns on it. If another bot already uses it, tell ${them} so.`
          : `If another bot already uses the screen you would use, ask ${them} whether you should set up a screen of your own, and recommend it: a virtual desktop such as TigerVNC's Xvnc, with a window manager and a browser of your own (the desktop-page skill says how). Say what it costs: each screen with its own browser takes about 0.5–1 GB of memory, and when no virtual display server such as Xvnc is installed yet (check first), the packages need sudo and a one-time install.`,
      ].join(" "),
    );
  }
  lines.push(
    `2. The chat app. Ask ${them} which chat app they want to reach you in. Recommend Discord, Slack, Feishu or Lark: there you can do the most, for example they can have a team of their bots work together in one group. Telegram and WeChat work too. Connect it yourself with this computer${others.length > 0 ? ", as an app of your own with a token file of your own: the other bots' are theirs" : ""}.`,
  );
  lines.push(
    `In a group you hear every message, also those that do not mention you, and speak only when you should: tell ${them} so in a line. Then, as part of this step, set up your judge, unless your bot.json names one already: a decision model that reads each group message first and wakes you only for those about your work. Call it a decision model and recommend Jev; Google and OpenAI have decision models too. Take one that their login brings, if pots login --list shows a judge. Else recommend Jev 1.13 Free on OpenCode (opencode/jev-1.13-free), free for a limited time: with their OK, make them an OpenCode account (it needs no card; the Google account in their browser can sign them up) and an API key for pi's opencode provider. The key ends after 90 days by default: give it a longer life if the console lets you, or replace it before it ends. If they do not want an account, use main: your own model decides.`,
  );
  lines.push(
    `When the setup is done, ask ${them} in the chat app${w ? `: "${w.firstQuestion}"` : " what they want you to do for them."} Then do it: connect what you need for it in the way you find best, by yourself as in the setup, and finish one thing for them right away. Write what you learn about them and your work in your AGENTS.md and responsibilities.md.`,
  );
  lines.push(
    `If this computer has two or more AI providers signed in, or a coding agent's command line such as Claude Code or Codex, then also ask ${them} in plain words whether they want particular ones for particular work; they can skip it. Write what they say in your AGENTS.md.`,
  );
  return lines.join("\n");
}

/**
 * Write a new bot's folder: its files first, bot.json last, as the gateway starts a folder once it has one. Every bot
 * can talk in its terminal from the start. Throws with a line for the person when the ID is wrong or taken.
 */
export function createBot(bot: NewBot, botsDir: string = BOTS_DIR): string {
  if (!BOT_ID.test(bot.id)) throw new Error(`bad bot ID ${JSON.stringify(bot.id)}: use lowercase letters, digits, "_" and "-"`);
  const dir = join(botsDir, bot.id);
  if (existsSync(join(dir, "bot.json"))) throw new Error(`${dir} already has a bot.json`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "responsibilities.md"), bot.about ? `${bot.about}\n` : "");
  writeFileSync(join(dir, "notes.md"), "");
  if (bot.firstWake) writeFileSync(join(dir, "first-wake.md"), bot.firstWake);
  const definition = { name: bot.name, model: bot.model, thinking: "medium", judge: bot.judge ?? DEFAULT_JUDGE, channels: [{ id: "terminal", type: "terminal" }] };
  // Whole or not at all: a bot.json is what tells that the bot was made.
  writeState(join(dir, "bot.json"), definition, 2);
  return dir;
}
