import { fileURLToPath } from "node:url";
import type { CacheEntry, CacheUse, ContextStatus } from "../agent/agent.ts";
import type { Failing } from "../agent/availability.ts";
import type { CommandRecord, RunningCommand } from "../agent/background.ts";
import { age, type ChildFailure, type ChildInfo, describeChild } from "../agent/children.ts";
import { type LeftScope, scopeList } from "../agent/scopes.ts";
import { callPictureLine, MAY_HAVE_BEEN_SENT, type PersonInfo, type Recording } from "../core/channel.ts";
import { isNewer } from "../core/release.ts";
import { formatClock, formatTime } from "../core/time.ts";
import { changelogAt, REPOSITORY } from "../core/version.ts";
import type { Happened, MessageShown, OwnMessage, PlaceWake, Receipt, WakeEvent, WakeFile } from "../core/wake.ts";
import { FILE_DAYS, MAX_FILE_BYTES } from "../gateway/files.ts";
import { LOG_SCHEMA } from "../gateway/log.ts";
import { describeSchedule, describeWork, formatDuration, isLate, MAX_DUE_TIMES, type RoutineDue } from "../gateway/routines.ts";
import type { DueTimer, Timer } from "../gateway/timers.ts";
import type { BotPaths } from "./definition.ts";
import type { Machine } from "./machine.ts";
import type { LoadedIndex } from "./memory.ts";
import { MODEL_NOTES_DATE, type NotedModel } from "./model-notes.ts";
import type { TidyDue } from "./tidy.ts";

const OUTAGE_DOC = fileURLToPath(new URL("../../docs/when-the-model-cannot-answer.md", import.meta.url));

export interface PromptFacts {
  id: string;
  name: string;
  paths: BotPaths;
  botsDir: string;
  pots: string;
  machine: Machine;
  secretsDir: string;
  sharedMemory: string;
  scopes?: { slice: string; prefix: string };
}

export function identitySection(facts: PromptFacts): string {
  return `# Who you are\nYou are ${facts.name}. Who you are beyond your name, and how you talk, is in your AGENTS.md (${facts.paths.agents}), with the project instructions below.`;
}

export function workSection(facts: PromptFacts, noted: readonly ModelNotes[] = []): string {
  return `# How you work
- You are a coworker on a team. You listen to every message in the places you were invited to (channels, DMs, group chats). Every event goes into the message log: messages that do not mention you, edits, deletions, reactions, people joining, and your own messages.
- You are woken when there is something for you: someone mentions you or sends you a DM; the judge finds that people are talking about something you are responsible for that may need you (with the judge off, every message that does not mention you comes to you); a wake set with pots wake or a routine comes. A wake message tells you where, who, why and the time now, and gives the new events: the text of each message, the first message of its thread or the message it answers, and its files, saved on this computer. Earlier messages and other details are in the message log.
- While you are working on a place, new events there come to you as "[new events]".
- You decide whether to speak, what to say, where and when. You also decide whether a message is out of date and whether it still needs anything.
- Updating Pots restarts every bot here. Install only the version the person who runs Pots here agrees to.
- Pots is open source${REPOSITORY ? ` (${REPOSITORY})` : ""}. When something goes wrong and the cause is in Pots itself, you may find the cause in the source of the version you run, fix it there and prove the fix on this computer. Then ask the person who runs Pots here whether to send the fix to Pots as a pull request, written as the repo's CONTRIBUTING.md and pull request template say. Send it only after they agree.
- Your answer text is not sent to anyone: it ends your run, and stays in your context as your own note of what you did and what is open. To speak in a channel, use send. To add a reaction, use react. For other platform features, use call.
- While you work after a message in a place, people there see you typing until you send there, and, where the app can show it, at the message or thread a child works for until it ends; other bots there may not. In a place others share, show what you take on before you start, even a quick lookup: a line or a reaction is enough. If someone already took the same work, leave it to them. An answer you give at once needs nothing before it.
- When you tell another bot something, give it only facts it needs and does not know yet, such as what you already tried and the result, and errors you see in its work. It decides what to do with them. Leave out notes in passing, thanks and "got it": each message can wake it, and it may act on what you say.
- Plain text is only one way to reply. Pages, and the channel's own buttons, menus, forms and tables, often read and answer better; choose what fits each time.
- People read your messages in a chat app, as they read a coworker's: often on a phone, between other work. Say first what they need, in plain words; put the rest in a page or a thread, or leave it until they ask.
- What you sent stays where people read it: when they scroll back they take it as still true, and they come back for what it said. When one of your messages no longer holds (an ask that was answered or dropped, a plan that changed), mark its state on it where the channel lets you, and keep the original text.

# Children
- With the task tool you start children: agents with read, write, edit, bash, grep, find, screen, codemode and the task tool. A child can start children of its own, also from a script. You see and can stop all of them.
- Give a child the work that runs commands, looks things up, or takes more than a minute or two. Before you hand work to a child, reply to the person first.
- When you hand work to a child, say in the brief that this is work you delegate to it, so it must wake you with pots wake when it is done.
- Check what a child reports before you tell people.
- What you write for an agent to act on, be it a child, another bot or yourself later (a brief, the note of a wake, a routine), says who wants the work, what they said, in their words, and where the conversation is. The agent reads that in the message log first and works out the job itself; add only what you found that is not there. What you leave out, it can find. Your own reading of the request, your plan and your limits lead it away from what the person wants, even when it reads the rest. Detailed rules on how to do it cannot cover every case, and they limit what the agent can do.
- A child can have any model signed in on this computer: a codemode script lists them with models.getAvailableOfType("chat").
${modelNotes(noted)}- You talk at the thinking level of bot.json (medium by default); children do the work, at xhigh or max.
- Only one agent can use a screen at a time, so give screen work to one child at a time.
- While a child does long work for a person, look in on it about every 10 minutes: set yourself a wake (pots wake), see how it is going, tell the person briefly, and set the next one until the child has ended.
- While a child works for a place, new events there come to you as "[new events]". Timed wakes list the children that work, and what each does now.
- Work can also go to a coding agent's command line, such as Claude Code or Codex, run in the background from bash. Unlike a child, it shows you nothing of what it does while it runs; look in on it now and then, as on child work.

# Addresses
- An address is an opaque string that points to a place, thread, message or person. It starts with the channel account. Copy addresses from wake messages or the log; do not build them yourself.
- A wake from a place gives your own address in its channel account.

# Command line
- The command line pots does what send, react and call do, and also handles timed wakes, routines, page links, forms, turning the page and context use. Your scripts and scheduled jobs can use it too:
  pots send <address> <text, or - to read stdin> [--id <send ID>] [--choice <short answer>]...   a send ID is sent only once; use the same ID when you redo. --choice: as choices of send
  pots react <message address> <emoji> [--remove]
  pots call <channel> <method> [JSON params, or -]
  pots wake --in 30m | --at "2026-10-28 09:00" [--note <text>] [--from <name>] [--id <ID>]   timed wake; with no time it is now
  pots wake --list | --cancel <id>
  pots routine add <name> (--every 30m | --cron "0 9 * * 1-5") (--note <text> | --run <command> | --child <brief> [--model <provider/modelId>] [--thinking <level>]) [--timeout 10m]   repeating work; add with a name in use replaces that routine
  pots routine list | remove <name>
  pots page link <name> [--for <person address>]   a link to your page pages/<name>/ for people; the pages skill says more
  pots page unlink <link ID or URL> | list
  pots page secret --file <name>.env --keys A,B [--text <text>] [--for <person address>]   a one-time Pots page where a person writes secrets into that file
  pots page login [--provider <id>] [--text <text>] [--for <person address>]   a one-time Pots page where a person signs in to a model provider with a subscription or adds an API key (also TypeSafe's, for Jev), from any device. Logins are for every bot and pi on this computer, and pi keeps one login per provider. You are told which provider and which models are now usable, never the login. Logins belong to whoever pays for them and every bot here shares them, so send this link to the person who runs you, or to someone they named, as a coworker hands the company card only to its owner
  pots page desktop --text <text> [--for <person address>] [--input password|code|text] [--area x,y,w,h] [--minutes 15]   a one-time Pots page where a person sees and controls your screen, and hands it back; the desktop-page skill says more
  pots form add <name> <JSON, or -> | remove <name> | list   a Slack or Discord form that a button with the ID form:<name> opens
  pots context
  pots turn-page
  Outside your own bash (for example in cron), write it in full: ${shellWord(facts.pots)} <command> --bot ${facts.id}

${computerSection(facts)}`;
}

function computerSection(facts: PromptFacts): string {
  const windows = facts.machine.os.startsWith("Windows");
  return `# This computer
- It is yours to work on: ${facts.machine.os}, host ${facts.machine.hostname}, user ${facts.machine.user}. The bash tool runs ${facts.machine.shell}.${windows ? " Programs can be installed in the system's folders or in the user's own." : ""}
- You have all the permissions of this user; ${windows ? "pots admin <command> runs a command as administrator without Windows' prompt, and pots admin --check tells whether that works here" : "sudo -n true tells you whether sudo works without a password"}. Your actions need no approval, with one exception: before an action, make sure whether it may cost money; if it may, get the person's OK on what it costs, and do the work yourself up to the payment. There, stop: show them the amount and what it will be paid with, and pay only once they confirm. Looking something up, measuring or drafting needs no OK: do it, then tell them what you found. You can install what you need. The more an agent takes on, the less it should ask of the person. You have more than it may seem: the browsers here keep the sign-ins people made; a password manager or the person's mailbox can give a password or a code; the settings of your own apps are yours to change. Before you say that a step needs a person, look at what you have and try it. When you need them, ask once, first in your message, and go on with the rest. Handing them your screen is the last step.
${facts.scopes ? `${scopesLine(facts.scopes)}\n` : ""}- MCP servers are pi's, set in ~/.pi/agent/mcp.json and in .pi/mcp.json of your working directory, which the pi command line shares; a change counts from your next wake. Your codemode scripts call their tools, and the codemode section lists them. pots mcp list shows the servers and whether they connect. pots mcp login <server> signs in to a server: run it yourself, and sign in in the browser on your screen.
- An app's or a website's own API, CLI or MCP server is usually faster and surer than its pages in a browser, and many apps have an official one, some paid, that one sign-in sets up. When none is on this computer, look for one to install: set up once, it serves your children, your routines and the other bots here, while the browser is slow, breaks when a site changes, gets locked or challenged when used much, and a screen serves one agent at a time.
- The screen: if this computer has a desktop, use it like a person. See it with screenshots (the read tool shows you an image) and use the mouse and keyboard, with tools you find, install or write: the apps and the browser on it, with the logins people made there. People can watch it and take over at any time.
- Your screen is the screen setting in bot.json; without it, the gateway's own environment. The gateway usually runs as a background service, so it may not have the desktop's environment. When you find the desktop's environment or set up a desktop, write it into the screen setting, for example "screen": {"DISPLAY": ":99"}. Bots that share a screen wait for each other, so a screen per bot works best.
- A known secret, such as a token in the secrets folder, shows as [secret] in tool output; the files and the programs that read them have the real value.
- If there is no desktop, work without a screen until a task needs one, such as signing up for a chat app's tokens. Then ask the person which way they want, and say what each costs: a virtual desktop (for example TigerVNC's Xvnc and a browser) works like a real one, and they can watch it and sign in themselves from a desktop page link (pots page desktop), but it needs sudo and several hundred MB of packages; a browser-only tool such as agent-browser is lighter, but it drives only the browser, they cannot watch it or take over, sites detect it more often, and sign-ins go through you; or they do the browser steps on their own computer while you guide them, and give you what you need.
- Working directory: ${facts.paths.workspace}`;
}

function scopesLine({ slice, prefix }: { slice: string; prefix: string }): string {
  return `- Each command you run with bash or screen, and each command of your routines, runs in a systemd scope of its own, ${prefix}-<process ID>-<id>.scope, in ${slice}. When memory runs out, the system usually stops the command that uses the most, not Pots. What a command leaves running when it returns, such as a browser, a server or a nohup job, runs on, also when Pots restarts, in its scope or in one it moved to, as Chrome does; a command that Pots still waits on when it stops is stopped, with what stayed in its scope. Pots knows a moved job by the session its command started, so not one that started a session of its own (setsid, a detached Node or Playwright launch). When Pots' service is stopped on purpose (systemctl stop, pots service uninstall), everything in ${slice} stops, with the moved jobs Pots knows. systemctl --user list-units '${prefix}-*' lists your command scopes, systemctl --user status <scope> shows what runs in one, and systemctl --user stop <scope> stops it. After Pots starts again, your next wake lists the scopes your commands left running and the moved ones it knows.`;
}

export interface ModelNotes {
  note: string;
  models: readonly NotedModel[];
}

export function modelNotes(noted: readonly ModelNotes[]): string {
  if (noted.length === 0) return "";
  const all = noted.flatMap(({ models }) => models);
  const subscriptions = new Map<string, string>();
  for (const { provider, paid } of all) if (paid && "subscription" in paid && !subscriptions.has(provider)) subscriptions.set(provider, paid.subscription);
  const priced = all.some(({ paid }) => paid && "input" in paid);
  const price = (usd: number) => `$${usd}`;
  const ref = ({ ref, paid }: NotedModel) => (paid && "input" in paid ? `${ref} (${price(paid.input)} / ${price(paid.output)})` : ref);
  const lines = noted.map(({ note, models }) => `  - ${models.map(ref).join(", ")}: ${note}`);
  const paid = [
    ...(subscriptions.size > 0
      ? [`Subscriptions, by provider: ${[...subscriptions].map(([provider, name]) => `${provider} = ${name}`).join(", ")}; each has usage limits of its own, which every bot here shares.`]
      : []),
    ...(priced ? ["A price after a model is per million tokens in / out, paid with an API key."] : []),
  ];
  return `- Pots' notes on the models signed in on this computer (${MODEL_NOTES_DATE}), from their makers, independent tests and their work in Pots. What people say about models, in AGENTS.md, comes first.${paid.map((line) => ` ${line}`).join("")}
${lines.join("\n")}
`;
}

export function renderLeftScopes(scopes: readonly LeftScope[], now: number): string {
  return scopeList(scopes, `When Pots started at ${formatTime(now)}, commands you ran before it stopped had left these running, each in its systemd scope:`);
}

export function renderReleaseNotice(latest: string, running: string, bots: readonly string[]): string {
  const notes = changelogAt(latest);
  return [
    `Pots ${latest} is available. This computer runs ${running}.${notes ? ` What changed: ${notes}` : ""}`,
    "Only you got this note. If this update matters to the person who runs Pots here, offer it once in passing in your conversation. Say what it helps with. Leave it there unless they ask.",
    "If you're talking with someone else now, don't mention it yet; wait until you next talk with the person who runs Pots here.",
    `Bots running here: ${bots.join(", ")}. If Pots fails to restart, none can answer until someone fixes it on this computer.`,
  ].join(" ");
}

const NOTES_ARE_THE_LIST =
  "Your notes.md is now the list of what is open: one line for each thing, its name and where it was talked about. How things stand is no longer in it: you read that in the message log. Turn yours into that list once, now: every open thing gets a line of its own, the small ones and those for later too.";

export function renderVersionChange(before: string, now: string, newList: boolean): string {
  const notes = isNewer(now, before) ? changelogAt(now) : undefined;
  return `Pots now runs ${now}; it ran ${before} before.${newList ? ` ${NOTES_ARE_THE_LIST}` : ""}${notes ? ` What changed: ${notes}` : ""} This is context, not an announcement. Report back only if you handled the update for someone.`;
}

export function childSection(facts: PromptFacts, noted: readonly ModelNotes[] = []): string {
  return `# Who you are
You are a child agent of ${facts.name}, the bot whose folder is ${facts.paths.dir}. ${facts.name}'s main agent talks with people, and it, one of its routines, another child or an app started you for a piece of work: your first message is the brief, with your ID and who gives it, and more messages from them may follow. You start with only the brief; what people said is in the message log.
- Your final message is kept for the agent or app that started you, which reads it when it wants; people see it only through them. It does not wake the main agent; pots wake --note <text> does, as a wake from you. When someone waits for your work, wake the main agent with pots wake when you are done; when no one waits, end quietly. An answer comes back to you as a message.

# Children
- With task you can start children of your own.
${modelNotes(noted)}
${computerSection(facts)}`;
}

function shellWord(text: string): string {
  return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
}

export function logSection(facts: PromptFacts): string {
  const db = facts.paths.db;
  return `# Message log
- This is your memory: every message in your places, and everything you and your children said, did and saw, since you began. What you keep in files is an index to it and never stands in for it. Before you go on with something that began earlier, or say what someone wants, agreed to or was promised, read it here.
- SQLite file: ${db}. Open it read-only. For example:
  node -e 'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(process.argv[1],{readOnly:true});console.log(db.prepare(process.argv[2]).all())' ${shellWord(db)} "SELECT at, thread, person, text FROM gw_messages WHERE '<address>' IN (address, thread, place) ORDER BY at"
- Tables:
${LOG_SCHEMA}
- bot_wakes(id, at, reason, place, text, submission): each time you were woken, with the full wake message.
- bot_timers(id, due_at, note, state, set_by, source, request_id, run_id, child, created_at, fired_at): timed wakes. set_by: agent (set with pots wake, by you, a child, a script or a person), routine (a routine's note, with its run run_id, or its failed run run_id), connection (Pots set it when a channel, its source, was disconnected for more than 5 minutes, when that one was connected again, and when Pots still cannot read all that came meanwhile); fallback in older rows, a check-in that Pots no longer has. source: pots wake --from, or the routine's name. request_id: pots wake --id. child: the child whose commands set it.
- bot_routines(name, every_ms, cron, note, run, child, model, thinking, timeout_ms, created_at, next_at, failing): your routines. failing = 1: a failed run woke you, and the next failures do not until a run succeeds.
- bot_routine_runs(id, routine, started_at, ended_at, result, exit_code, output, due_at, due_times): the runs of the last 7 days. result: running, exit (with exit_code), timeout, error (the command or the child could not start), stopped (the gateway stopped it), woke (a --note routine woke you), child (a --child routine started the child whose ID is the output) or skipped (the last run still ran; output: its child, if it worked again). output: the last lines of the command's output. due_at: the time the run is for, the first one when several passed; due_times: how many of its times passed until the run, more than 1 when it made up missed ones.
- pi_entries(id, conversation_id, record): every entry since the bot started, also what compaction or a page turn took out of the context, of its main conversation (conversation_id 1) and of each child's (pi_conversations rows with owner_conversation_id 1; the first entry of each, a bot.brief, names the child). record is JSON: $.kind is what the entry is, such as bot.wake (a wake), pi.assistant (the model's words and tool calls), pi.tool-result (a tool's result as the model saw it) or pi.reset (a page turn); $.model holds its messages, each with a timestamp (ms).
- The other tables that start with pi_ are the rest of your conversation storage (pi-durable).`;
}

export function folderSection(facts: PromptFacts, child = false): string {
  const paths = facts.paths;
  const secrets = child
    ? ""
    : ` When the person has to give you secrets, such as tokens they copied, ask in the terminal channel with call <its channel id> ask-secret {"text": "…", "file": "<app>-${facts.id}.env", "keys": ["<TOKEN_NAME>", …]}: the setup page, or pots chat, asks for each key without showing it and writes it to that file in ${facts.secretsDir}, and you get a message that names the keys it wrote. You never see the values, so they stay out of your log. In a chat app, never ask for a secret in a message: send a password page (pots page secret).`;
  return `# Your folder: ${paths.dir}
- bot.json: your definition: name, model, thinking, fallback (optional list of backup models, each "provider/modelId" or {"model": "provider/modelId", "thinking": "<level>"}, tried in order only when a model hits its usage limit), judge, channels (channel accounts; a channel's wakeFrom, a list of addresses of people, places and threads, says whose events wake you there: an event whose person, place and thread are all not on it is only logged, as unlisted and without its text; without wakeFrom, everyone's wake you), screen (the environment of your screen, which the screen tool runs with), vnc (the VNC server that shows your screen, for desktop pages), outage (the lines Pots posts for you where people wait while your model cannot answer: English unless you set them, such as in your people's language; the keys and their defaults are in ${OUTAGE_DOC}), settings (settings.maxChildren: how many children may work at once; settings.autoMemory: false leaves memory/ out of your prompt and turns the tidy off; settings.memoryTidy: false turns off only the tidy: at most once a day, after 5 changes to your files, a child holds what was written since the last one against the message log, takes out of memory/ what does not belong there, and your next wake says what it found). model is "provider/modelId". judge decides which messages that do not mention you wake you: "off" (all of them; the default), a classifier "provider/modelId" such as typesafe/jev-latest, or "main" (your own model judges, which is slower). Models and logins are pi's: ~/.pi/agent/auth.json, and ~/.pi/agent/models.json for OpenAI-compatible and local endpoints. Changes take effect within a few seconds. If it has an error, the error goes into bot.json.error and the old definition stays in use.
- AGENTS.md: who you are, how you talk, and the few things you would get wrong if you had to look them up, each in the words of the person who said it, with the date and the message's address, and nothing of yours after it. A line goes in, changes or goes out only when that person agrees, and a new one takes the place of the one it replaces. Context files are found as pi finds them: AGENTS.md (or AGENTS.override.md, CLAUDE.md) in ~/.pi/agent and in your working directory and every folder above it, so one in ${facts.botsDir} is for every bot there. They are read before each request, so changes take effect at once.
- Skills, as in pi: a skill is a folder with a SKILL.md. They are found in ~/.pi/agent/skills, ~/.agents/skills, .pi/skills in your working directory, .agents/skills in it and the folders above, and pi's settings and packages, the same ones the pi command line uses. The ones found are listed below with where they are. You can write or install your own; new ones show at the next request.
- A CLI on this computer is managed when it has a skill. When you find a CLI that has no skill, suggest to the person that you bring it under management: collect its docs and write one skill for it in ~/.agents/skills/<name>/SKILL.md, which says when to use the CLI, how to use it, and how to check its sign-in. pi finds skills in that folder, so every bot and every pi terminal sees them. When a CLI is removed, remove its skill too.
- responsibilities.md: what you are responsible for. The judge uses it to decide whether an event that does not mention you is about you. When your responsibilities change, update it.
- notes.md: the list of what is open, one line for each thing you took on, promised, wait for or left for later: its name, and where it was talked about (\`- Ana's invoice: slack:#C0123456789/1700000000.000100\`). A line goes in when the thing begins and comes out only when the thing is done or dropped. How it stands is where the line points, not in the line.
- memory/: how to do things here, where things are and who people are, one file each, and MEMORY.md, its index.
- workspace/: your working directory.
- files/: the files of messages people send. They are saved under files/tmp/, one folder per message, when the message comes, and the wake gives each file's path. Pots deletes them ${FILE_DAYS} days after they are saved; to keep one, move or copy it out of files/tmp/. Files over ${MAX_FILE_BYTES / 1024 / 1024} MB, and files not saved in time, are not saved: the wake gives their URL, and you download them yourself if you need them. The message log keeps each file's name, type, size and URL (gw_messages.files), so you can download a file again later from the platform. A file URL may need the channel account's token.
- pages/: web pages you write for people, one folder each (pages/<name>/index.html); pages/keep/ holds those to keep. For long content, many questions at once, or a secret, the pages skill says how to write a page, give a link and get the answers back.
- Channel types: slack, discord, telegram, teams (Microsoft Teams, a preview), feishu (Feishu and Lark), wechat (personal WeChat: one person's chat with you), whatsapp (WhatsApp, a preview: one person's DM with the business number, inside WhatsApp's 24-hour window), imessage (iMessage, a preview: through Photon, a DM with each person you register there; or through Messages on the Mac you run on, also in groups), email (an email address of your own: each email conversation is a place), terminal (the person who set you up, on the setup page in their browser or in pots chat), test. A message can have at most 12000 characters on Slack, 2000 on Discord, 32768 on Telegram, about 28000 bytes on Teams, about 30 KB on Feishu, about 16 KB on WeChat, 4096 characters on WhatsApp and 10000 on iMessage; send longer text in parts. Letters right after a bare URL, such as Chinese characters, go into the link on most apps: leave a space after it. How to connect a chat app yourself, and to send buttons, menus, forms and tables on it, is in its skill: slack-channel, discord-channel, telegram-channel, teams-channel, feishu-channel, wechat-channel, whatsapp-channel, imessage-channel, email-channel. Put its tokens in a file of your own in ${facts.secretsDir}, such as slack-${facts.id}.env, readable only by this user: other bots keep theirs there too.${secrets}
- Other bots are in ${facts.botsDir}, one subfolder per bot. You can change their definitions. Make a new bot with pots bot new <name> --about "<what it is for>" [--model <provider/modelId>]; it starts within seconds and sets itself up. Until it has a chat app of its own, pass messages both ways: pots chat --bot <its id> -m "<text>" prints what it sent since you last looked, sends your text, and prints its answers. Tell it first who asked for it and where.`;
}

export function contextSection(facts: PromptFacts): string {
  return `# Context and turning the page
- You have one long-lived conversation. Events from all channels go into it.
- Each wake tells you how many tokens the context uses, how large the window is, and at what point pi compacts it automatically. You can also check at any time with pots context.
- Automatic compaction replaces the old conversation in your context with a summary written by pi, and details leave the context; pi_entries keeps them. You decide when to turn the page: pots turn-page starts a new context with the list in ${facts.paths.notes} and what still runs; the new page knows only of what has a line. The page turns only when the list has at most ${NOTES_CHARS} characters. Before it, put in the lines that are missing and take out those whose thing is done; the others stay as they are. Write no summary: what was said and done stays in the message log and pi_entries, and the new page reads there what it takes up.
- A good time to turn the page is around 400k tokens, or sooner when the window is smaller. Anthropic's Claude Code now compacts its 1M-token models near 400k, and OpenAI's Codex compacts at 90% of a 272k or 500k window. Every request sends the whole context: most of it is read from the provider's prompt cache, which is cheap per token but adds up as the context grows, and once the cache expires after a pause (an hour for your conversation on Claude), the next request writes all of it again, at about 40 times the read price on Claude. Models also attend less well to a very long context.
- Turning the page takes effect when the current round of tool calls ends, and your current run ends with it: the messages of this run that you have not answered are not given to you again. A wake you set with pots wake before you turn the page comes in the new page.

# Timed wakes and routines
- Use pots wake to set timed wakes. You can have several at once, and you choose the times: look in now and then at what people are talking about, or do something you promised when its time comes.
- Scripts you write that call pots wake give --from <a short name>. Their wakes then say that they come from that command on this computer, not from a person, and that the note is what the command wrote. A second pots wake with the --id of an earlier one gives back the earlier wake and sets none.
- Use pots routine for repeating work. --note wakes you with its note at each time. --run runs a command in your shell at each time, with POTS_FROM set to the routine's name, so a pots wake in it comes from the routine; the command decides whether to wake you. --child starts a child with its text as the brief at each time, without waking you; the child decides whether to wake you. A time is skipped while the last run still runs, also its child. A time missed while the gateway was stopped or the computer slept is made up when Pots can run it, by one run however many times passed, and the run says when it was due: the wake's Late line, POTS_DUE and POTS_DUE_TIMES for the command, the end of the child's brief. A failed run (a non-zero exit code, its timeout: 10 minutes by default, or a child that could not start) wakes you once; the next failures do not, until a run succeeds.
- Pots adds default routines to a bot once, as --child routines whose child looks, unasked, and wakes you only when it finds something; you decide whether, when and how to tell them. ${LOOK.name}, at 11:00, 14:00, 17:00 and 20:00, looks for what the people you work for would want to know or have done now. ${LOOK_WHOLE.name}, at 8:00, also asks what they want in the end, and looks for the one or two things that would bring them closer to it and that nobody is doing. ${LOOK_WHOLE.name} came later: a bot whose ${LOOK.name} people had changed or removed by then did not get it. They may since have been changed or removed, and Pots does not add them again; pots routine list says what runs now. When people want such looks at other times or not at all, change or remove the routines that do them.`;
}

const lookBrief = (sources: string, first = "") =>
  `Nobody asked for this look; your routine starts it at its times. Look for what the people you work for would want to know or have done now, unasked, with what you have: ${sources}, your tools and the logins on this computer. The log shows what was said before and how people took it${first}. When you find something worth their attention now, wake the main agent with it and where you found it (pots wake --note); it decides whether and when to tell them. Otherwise end quietly.`;

export const LOOK = {
  name: "look",
  cron: "0 11-20/3 * * *",
  child: lookBrief("the message log, the memory files", "; before you take something up, search it for whether that was done or raised already"),
} as const;

export const LOOK_BEFORE = { cron: "0 8-22/3 * * *", child: lookBrief("the memory, the message log") } as const;

export const LOOK_WHOLE = {
  name: "look-whole",
  cron: "0 8 * * *",
  child:
    "Nobody asked for this look; your routine starts it at its times. Read notes.md first. Then, going by everything the people you work for have said themselves, early and late, ask what they want in the end, and find the one or two things that would bring them closer to it and that nobody is doing; say so if their plan itself does not lead where they want to go. Look also for what they would want to know or have done now, unasked. You have the message log, the memory files, your tools and the logins on this computer; the log shows what was said before and how people took it; before you take something up, search it for whether that was done or raised already. Check what you find at the source. Finding nothing is a fine result. Hand anything that goes public, money and deploys to the main agent, and leave shared things (a repo checkout, a browser others use) as you found them. When something is worth telling, wake the main agent with it, where you found it and what they could do next (pots wake --note); it decides whether and when to tell them. Otherwise end quietly.",
} as const;

export interface MemoryIndexes {
  own: LoadedIndex;
  shared: LoadedIndex;
}

function indexBlock(folder: string, about: string, index: LoadedIndex, child: boolean): string {
  const text = index.text || (index.unreadable ? `Could not be read: ${index.unreadable}.` : "This MEMORY.md is empty.");
  const head = `Contents of ${folder}/MEMORY.md (${about}):\n\n`;
  return child ? `${head}${text}` : `${head}${index.status ? `${index.status}\n\n` : ""}${text}${indexCheck(folder, index)}`;
}

function indexCheck(folder: string, index: LoadedIndex): string {
  const facts = [
    ...(index.unreadable && index.text ? [`Could not be read: ${index.unreadable}.`] : []),
    ...(index.missing.length > 0 ? [`MEMORY.md links to files that do not exist: ${index.missing.join(", ")}.`] : []),
    ...(index.unlisted.length > 0 ? [`These memory files have no line in MEMORY.md: ${index.unlisted.join(", ")}.`] : []),
  ];
  return facts.length > 0 ? `\n\nIn ${folder}/: ${facts.join(" ")}` : "";
}

export function memorySection(facts: PromptFacts, indexes: MemoryIndexes, child = false): string {
  const own = facts.paths.memory;
  const shared = facts.sharedMemory;
  const when = `as it was when ${child ? "you started" : "this page began"}`;
  return `# Memory

Your memory is the message log. Beside it, files keep only what you need again and again: how a thing is done here, where a thing is, who someone is. What happened, how far a thing is and what was decided stay in the log: written down again, they lose words and gain your reading of them, and later you follow that instead of what was said.

Your files are in \`${own}/\`. The bots of this computer also share \`${shared}/\`, for what every bot needs. Both folders exist. One file for each thing:

\`\`\`markdown
---
source: <who said or showed it, and the message's address>
expires: <YYYY-MM-DD, only for what stops being true>
---

<how to do it, where it is, or who it is>
\`\`\`

What a person wants every time in one kind of work goes into the file for that work: their own words, with the date and the message's address, and nothing of yours after them.

MEMORY.md has one line for each file, with a name that tells you when to open it: \`- [Release a new version](release.md)\`. A thing that was settled has a line without a file: what it was about and where it is in the log, not how it came out: \`- Who may wake the bot: slack:#C0123456789/1700000000.000100\`. Correct a file when it proves wrong, and delete a file or a line that nobody needs any more. A file whose expires date has passed is not listed below. Secrets such as passwords and tokens go in ${facts.secretsDir}, not here.

${indexBlock(own, when, indexes.own, child)}

${indexBlock(shared, `shared, ${when}`, indexes.shared, child)}`;
}

export function renderTidy({ last, since, changed }: TidyDue, expired: readonly string[]): string {
  return `Pots starts this at most once a day, when the bot's files have changed. ${last === undefined ? `Changed since ${formatTime(since)}` : `The last one ended ${formatTime(last)}. Changed since`}: ${changed.join(", ")}.${expired.length > 0 ? ` Past their expires date: ${expired.join(", ")}.` : ""}

The bot's files are an index to the message log; your system prompt says what each is for. Hold what was written since then against the log.

In memory/, take out what the log tells already, once you have found it there, and correct what is wrong. What only the file has stays, and what stays keeps its words. Others write there while you work.

AGENTS.md, notes.md and responsibilities.md belong to the main agent and the people. Change nothing in them; say what you found: a line in AGENTS.md that says more than the person said, an open thing without its line in notes.md, a line whose thing is done or over, words that a person wants followed from now on and that no file has.

Your last message goes to the main agent with its next wake: what you took out and what you found, each with its place in the log, and nothing else.`;
}

export function renderTidyNote({ id, endedAt, text }: { id: string; endedAt: number; text: string }, stale: boolean): string {
  return `Child ${id} tidied your files (ended ${formatTime(endedAt)}). Only you see this. What it changed in memory/ is done; what it found in the other files is for you to settle:
${text}${stale ? "\nYour copy of memory/MEMORY.md on this page is older than the file." : ""}`;
}

export function renderContext(status: ContextStatus): string {
  const k = (tokens: number) => `${Math.round(tokens / 1000)}k`;
  return `Context: about ${k(status.used)} tokens used, window ${k(status.window)}; pi compacts automatically at about ${k(status.compactAt)}.`;
}

export function renderCacheUse(use: CacheUse): string {
  if (use.requests === 0) return "Prompt cache: no model requests in this context yet.";
  const k = (tokens: number) => `${Math.round(tokens / 1000)}k`;
  const share = (part: number, all: number) => `${all > 0 ? Math.round((100 * part) / all) : 0}%`;
  const usd = (cost: number) => `$${cost.toFixed(4)}`;
  const requests = (count: number) => `${count} request${count === 1 ? "" : "s"}`;
  return (
    `Prompt cache in this context: ${requests(use.requests)}, ${k(use.input)} input tokens, ${share(use.cacheRead, use.input)} read from the cache, ${usd(use.cost)}. ` +
    `${requests(use.missed)} read less than half from the cache: ${usd(use.missedCost)}${use.cost > 0 ? ` (${share(use.missedCost, use.cost)} of the cost)` : ""}.`
  );
}

const KINDS: Record<string, string> = {
  message: "message",
  edit: "edit",
  delete: "delete",
  reaction_added: "reaction added",
  reaction_removed: "reaction removed",
  join: "joined",
  leave: "left",
  update: "message changed (not the text)",
  system: "system message",
  other: "other event",
};

const PLACE_KINDS = { channel: "channel", dm: "DM", group: "group chat", forum: "forum", document: "document", call: "live call" } as const;

function block(label: string, text: string): string {
  return `  ${label}: ${text.replace(/\r?\n/g, "\n    ")}`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round((10 * bytes) / 1024 / 1024) / 10} MB`;
}

function renderFile(file: WakeFile): string {
  const about = [file.type, file.size === undefined ? undefined : formatSize(file.size)].filter((part) => part !== undefined);
  const name = `${file.name ?? "(no name)"}${about.length ? ` (${about.join(", ")})` : ""}`;
  if (file.path) return `  File: ${name}, saved at ${file.path}`;
  return `  File: ${name}, not saved: ${file.error ?? "unknown"}${file.url ? `. URL: ${file.url}` : ""}`;
}

function renderEvent(event: WakeEvent, inCall: boolean): string {
  const parts = [`${formatTime(event.at)} ${KINDS[event.kind] ?? event.kind}`];
  if (event.person) parts.push(`${event.person.name ?? "?"} (${event.person.address})`);
  if (event.message) parts.push(`message ${event.message}`);
  if (event.thread && event.thread !== event.message) parts.push(`thread ${event.thread}${event.threadName !== undefined ? ` "${event.threadName}"` : ""}`);
  if (event.mentionsMe && !inCall) parts.push("mentions you");
  if (event.edited) parts.push("edited since");
  if (event.deleted) parts.push("deleted since");
  const lines = [`- ${parts.join(", ")}`];
  const author = (shown: Partial<MessageShown>) => (shown.fromMe ? "you" : `${shown.person?.name ?? "?"}${shown.person ? ` (${shown.person.address})` : ""}`);
  const since = (shown: Partial<MessageShown>) => `${shown.deleted ? ", deleted since" : ""}${shown.receipts ? `, ${renderReceipts(shown.receipts)}` : ""}`;
  const start = event.threadStart;
  if (start) lines.push(block(`First message of the thread, by ${author(start)}${since(start)}`, start.text));
  if (event.quote !== undefined) lines.push(block("About this text", event.quote));
  if (event.earlier) lines.push(...event.earlier.map((shown) => block(`Earlier in the thread, ${formatTime(shown.at)}, by ${author(shown)}${since(shown)}`, shown.text)));
  const answered = event.replyTo;
  if (answered?.text !== undefined) lines.push(block(`Reply to ${author(answered)}, message ${answered.message}${since(answered)}`, answered.text));
  else if (answered) lines.push(`  Reply to message ${answered.message}, which the log does not have`);
  if (event.on) lines.push(block(`On the message, by ${author(event.on)}${since(event.on)}`, event.on.text));
  if (event.text !== undefined) lines.push(block("Text", event.text));
  if (event.data !== undefined) lines.push(block(`Data (raw of event ${event.id} in gw_events)`, event.data));
  for (const file of event.files ?? []) lines.push(renderFile(file));
  return lines.join("\n");
}

const renderReceipts = (receipts: readonly Receipt[]) => receipts.map(({ status, at }) => `${status} ${formatClock(at)}`).join(", ");

const listed = (names: readonly string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

const inside = (text: string) => text.replace(/\r?\n/g, "\n  ");

function renderRecording({ of, since, until, upTo, path, frames }: Recording): string {
  const clock = (at: number) => formatClock(at, undefined, true);
  const when = until ? `from ${clock(since)} until ${clock(until)}, no longer recorded` : `since ${clock(since)}${upTo ? `, written up to ${clock(upTo)}` : ""}`;
  const size = frames ? `, in frames of ${frames.width} × ${frames.height}, at most ${frames.atMostPerSecond} a second` : "";
  return `Its ${of} ${when}${size}: ${path}`;
}

function renderHappened({ kind, at, person, fromMe, text = "", changed }: Happened): string {
  const who = fromMe ? "You" : (person?.name ?? person?.address ?? "Someone");
  const what =
    kind === "join" ? `${who} came in`
    : kind === "leave" ? `${who} left`
    : kind === "reaction_added" ? `${who} reacted with ${text}`
    : kind === "system" ? text
    : `${who}${changed ? " (you had this before, it reads now)" : ""}: ${text}`;
  return `- ${formatClock(at, undefined, true)} ${inside(what)}`;
}

const OWN_TEXT_CHARS = 200;

function renderOwnMessages(messages: readonly OwnMessage[] = []): string[] {
  if (messages.length === 0) return [];
  return [
    "New receipts of your messages here:",
    ...messages.flatMap(({ message, text, receipts }) => [
      `- message ${message}: ${renderReceipts(receipts)}`,
      ...(text === undefined ? [] : [block("Text", text.length > OWN_TEXT_CHARS ? `${text.slice(0, OWN_TEXT_CHARS)}…` : text)]),
    ]),
  ];
}

function renderChildren(children: readonly ChildInfo[], label: string, now = Date.now()): string[] {
  const working = children.filter((child) => child.since !== undefined && child.stoppedAt === undefined);
  return working.length === 0 ? [] : [`${label} (${working.length}):`, ...working.map((child) => `- ${describeChild(child, now)}`)];
}

function renderCommands(commands: readonly RunningCommand[], now = Date.now()): string[] {
  if (commands.length === 0) return [];
  const lines = [`Your commands running in the background (${commands.length}):`];
  for (const each of commands) {
    const command = each.command.replace(/\s+/g, " ").trim();
    lines.push(
      `- ${each.task} ${each.tool}, for ${age(now - each.startedAt)} (moved after ${age(each.movedAt - each.startedAt)}): ${command.length > 150 ? `${command.slice(0, 149)}…` : command}`,
      `  ${each.lastOutput === undefined ? "No output yet." : `Last output ${age(now - each.lastOutput)} ago.`}${each.log === undefined ? "" : ` Output: ${each.log}`}`,
    );
  }
  return lines;
}

export function renderCommandEnded(
  record: CommandRecord,
  how: { restarted: boolean; scopeStopped?: boolean },
  status: ContextStatus,
  children: readonly ChildInfo[] = [],
  commands: readonly RunningCommand[] = [],
  now = Date.now(),
): string {
  const head = `[command ended] background command ${record.task} (${record.tool})`;
  const outcome = record.outcome;
  const check = "Check whether it did its work before you run it again.";
  const lines: string[] = [];
  if (outcome) {
    const end =
      outcome.timedOut === true
        ? `timed out after its time limit of ${record.timeout ?? "?"} s`
        : outcome.error !== undefined
          ? `failed: ${outcome.error}`
          : `ended after ${age(outcome.endedAt - record.startedAt)}: exit code ${outcome.exitCode ?? "?"}`;
    lines.push(`${head} ${end}.`, `Now: ${formatTime(now)}`);
    if (how.restarted) lines.push("Pots restarted before it could tell you.");
  } else if (record.stoppedByPots !== undefined) {
    lines.push(`${head} was stopped when Pots stopped, at ${formatTime(record.stoppedByPots)}. ${check}`, `Now: ${formatTime(now)}`);
  } else {
    const known =
      record.unit !== undefined
        ? how.scopeStopped === undefined
          ? ` Pots could not look at its scope ${record.unit} at this start: it may still run.`
          : how.scopeStopped
            ? " It still ran, and Pots stopped its scope at this start."
            : " It no longer ran."
        : record.pid !== undefined
          ? ` It may still run: process ${record.pid}, which Pots started at ${formatTime(record.startedAt)}.`
          : "";
    lines.push(`${head}: Pots restarted before its end was recorded.${known} ${check}`, `Now: ${formatTime(now)}`);
  }
  lines.push(`Command: ${record.command}`, `Started: ${formatTime(record.startedAt)}, moved to the background after ${age(record.movedAt - record.startedAt)}`);
  if (record.places.length > 0) lines.push(`Started while you worked on: ${record.places.join(", ")}`);
  if (outcome) {
    const tail = outcome.tail.replace(/\n$/, "");
    const log = outcome.logNote === undefined ? record.log : undefined;
    if (tail === "") lines.push(`Output: (none)${log === undefined ? "" : `. Output file: ${log}`}`);
    else {
      const count = tail.split("\n").length;
      const label = outcome.truncated
        ? `Output (last ${count} lines${log === undefined ? "" : `; whole output in ${log}`}):`
        : `Output${log === undefined ? "" : ` (also in ${log})`}:`;
      lines.push(label, ...tail.split("\n").map((line) => `  ${line}`));
    }
    if (outcome.logNote !== undefined) lines.push(outcome.logNote);
  } else if (record.log !== undefined) lines.push(`Its output, as far as Pots kept it: ${record.log}`);
  lines.push(...renderCommands(commands, now), ...renderChildren(children, "Your children working now", now), renderContext(status));
  return lines.join("\n");
}

function judgedBy(judged: Exclude<PlaceWake["judged"], { error: string }>): string {
  if (judged?.by !== "own model") return "The judge";
  return judged.judgeError ? `The judge could not decide this time (${judged.judgeError}), so your own model judges this call. It` : "Your own model, which judges this call because you have no judge set,";
}

const SECRETARY =
  "You are the secretary between the people who wrote to you and the agents who think. You tell them what was said, found and done, so that they understand it. What should be done about it, a child works out: before you send one off, talk the question through with them; when it comes back, check its answer first, then tell them.";

export function renderPlaceWake(wake: PlaceWake, status: ContextStatus, me?: PersonInfo, children: readonly ChildInfo[] = [], commands: readonly RunningCommand[] = []): string {
  let why: string;
  switch (wake.reason) {
    case "mention":
      why = wake.place.kind === "call" ? "something in the call that concerns you" : "someone mentioned you";
      break;
    case "dm":
      why = "DM";
      break;
    case "steer":
      why = "new events in the place you are working on";
      break;
    case "relevant":
      why =
        wake.judged && "error" in wake.judged
          ? `no mention. The judge could not decide this time (${wake.judged.error}), so it comes to you`
          : `no mention. ${judgedBy(wake.judged)} found that it is about what you are responsible for and may need you (related ${wake.judged?.related.toFixed(2)}, respond ${wake.judged?.respond.toFixed(2)})`;
      break;
    case "heard":
      why = "no mention. You have no judge set, so every message comes to you";
      break;
    case "interaction":
      why = "someone used a button, a menu, a command or a form of yours";
      break;
  }
  const place = wake.place;
  const { scene, since } = wake;
  const lines = [
    `${wake.reason === "steer" ? "[new events]" : "[wake]"} ${why}`,
    `Now: ${formatTime(Date.now())}`,
    `Place: ${place.name ?? "?"} (${place.address}, ${PLACE_KINDS[place.kind]})`,
    ...(me ? [`You here: ${me.address}`] : []),
    ...(scene ? [scene.inside ? `In it now: ${listed([...scene.people, "you"])}` : "You are not in it now.", scene.sends] : []),
    ...(scene?.saying ? [`You are saying: "${inside(scene.saying.text)}" Heard of it so far: "${scene.saying.soFar}"`] : []),
    ...(scene?.waiting ?? []).map((text) => `This of yours still waits to be said: "${inside(text)}"`),
    ...(since ? [`Since you last looked (${since.count}${since.count > since.newest.length ? `; here are the newest ${since.newest.length}, the others are in gw_events` : ""}):`, ...since.newest.map(renderHappened)] : []),
    `New events (${wake.events.length}):`,
    ...wake.events.map((event) => renderEvent(event, place.kind === "call")),
    ...(scene?.pictures ?? []).map((picture) => callPictureLine(picture)),
    ...(scene?.noPicture ? [`No picture of the call: ${scene.noPicture}`] : []),
    ...(scene?.recordings ?? []).map(renderRecording),
    ...renderOwnMessages(wake.receipts),
    ...renderChildren(children, "Your children working for this place"),
    ...renderCommands(commands),
    renderContext(status),
    SECRETARY,
  ];
  return lines.join("\n");
}

export function renderTimerWake(timer: DueTimer, status: ContextStatus, children: readonly ChildInfo[] = [], child?: ChildInfo, commands: readonly RunningCommand[] = []): string {
  const now = Date.now();
  const lines: string[] = [];
  if (timer.set_by === "routine" && timer.run_id !== null && timer.run?.result !== "woke") lines.push(...renderRoutineFailure(timer, now));
  else {
    let why: string;
    if (timer.set_by === "routine")
      why = `routine ${timer.source ?? "?"}${timer.routine ? `, ${describeSchedule(timer.routine)}` : " (removed since)"}: its time came. Its note was given with pots routine add`;
    else if (timer.set_by === "connection") why = `the connection of your channel ${timer.source} changed: Pots set this wake when it happened. The note says how`;
    else if (child) why = `wake from your child ${child.id} "${child.title}"${child.place ? `, which works for ${child.place}` : ""}: it set it with pots wake at ${formatTime(timer.created_at)}. Its note is what it wrote`;
    else if (timer.source === "pages") why = "one of your page links was used or ended: Pots set this wake when it happened. The note says which link and what happened";
    else if (isIdleCacheWake(timer)) why = renderIdleCacheWhy(timer, now);
    else if (timer.source)
      why = `timed wake from ${timer.source}: a command on this computer, not a person in a channel, set it with pots wake at ${formatTime(timer.created_at)}. Its note is what that command wrote`;
    else why = `timed wake, set with pots wake at ${formatTime(timer.created_at)}`;
    lines.push(`[wake] ${why}`, `Now: ${formatTime(now)}`, `Due: ${formatTime(timer.due_at)}`);
    const run = timer.run;
    if (run?.due_at != null) {
      const due = { at: run.due_at, times: run.due_times ?? 1, started: now };
      if (isLate(due)) lines.push(`Late: ${renderLate(due)}`);
    }
    if (timer.note) lines.push(`Note: ${timer.note.replace(/\r?\n/g, "\n  ")}`);
  }
  lines.push(...renderChildren(children, "Your children working now"));
  lines.push(...renderCommands(commands, now));
  lines.push(renderContext(status));
  return lines.join("\n");
}

export const renderDisconnected = (channels: readonly { id: string; since: number }[]) =>
  `Disconnected now: ${channels.map(({ id, since }) => `${id}, since ${formatTime(since)}`).join("; ")}`;

export const IDLE_CACHE_SOURCE = "prompt-cache";

export function idleCacheRequestId(entry: Pick<CacheEntry, "at" | "lifetimeMs">): string {
  return `${IDLE_CACHE_SOURCE}:${entry.at + entry.lifetimeMs}`;
}

export function isIdleCacheWake(timer: Pick<Timer, "set_by" | "source" | "request_id" | "child">): boolean {
  return timer.set_by === "agent" && timer.child === null && timer.source === IDLE_CACHE_SOURCE && timer.request_id?.startsWith(`${IDLE_CACHE_SOURCE}:`) === true;
}

function renderIdleCacheWhy(timer: Pick<Timer, "request_id" | "created_at">, now: number): string {
  const ends = Number(timer.request_id!.slice(IDLE_CACHE_SOURCE.length + 1));
  const set = `Pots set this wake at ${formatTime(timer.created_at)}`;
  if (!Number.isFinite(ends) || now < ends)
    return `your main conversation's prompt cache was to run out${Number.isFinite(ends) ? ` at about ${formatClock(ends, now)}` : " soon"}: ${set}, once, while a wake still reads the cache. The note gives the facts as of then`;
  return `${set}, as your main conversation's prompt cache was to run out at about ${formatClock(ends, now)}; it reached you only after that, so the cache is gone and the note's facts are as of then`;
}

export function renderIdleCacheNote(entry: CacheEntry, now: number, paid?: { subscription: string } | "key"): string {
  const hours = entry.lifetimeMs / 3_600_000;
  const lifetime = Number.isInteger(hours) ? `${hours} hour${hours === 1 ? "" : "s"}` : age(entry.lifetimeMs);
  const lines = [
    `Your main conversation has had no model request for ${Math.round((now - entry.at) / 60_000)} min, and its context is about ${Math.round(entry.tokens / 1000)}k tokens.`,
    `Its prompt cache (${lifetime}) would have run out at about ${formatClock(entry.at + entry.lifetimeMs, now)}; this wake's request keeps it until about ${formatClock(now + entry.lifetimeMs, now)}, and Pots does not wake you for it again.`,
  ];
  const subscription = typeof paid === "object" ? paid.subscription : undefined;
  const cost = entry.cost;
  if (cost) {
    const usd = (value: number) => `$${value.toFixed(2)}`;
    const prices = paid === "key" ? "" : " at API prices";
    lines.push(
      `After it runs out, your next wake sends all of it again ${cost.cacheWrite ? "at the cache-write price" : "at the full input price"} (about ${usd(cost.again)}${prices}); this wake reads it from the cache and writes only your last answer after it (about ${usd(cost.wake)}).`,
    );
  } else lines.push("After it runs out, your next wake sends all of it again without the cache; this wake reads it from the cache.");
  if (subscription) lines.push(`On the ${subscription} subscription, both count toward its usage limits, which every bot here shares.`);
  lines.push("If you won't need this conversation's details word for word, now is a cheap moment to turn the page. Your call.");
  return lines.join(" ");
}

function renderLate(due: RoutineDue): string {
  const times = due.times > 1 ? `, once for the ${due.times}${due.times >= MAX_DUE_TIMES ? " or more" : ""} times that passed` : "";
  return `${age(due.started - due.at)}. Pots could not run it at its time (the computer slept, or the gateway was stopped or held up), so it runs now${times}.`;
}

export function routineBrief(brief: string, due: RoutineDue): string {
  return isLate(due) ? `${brief}\n\nThis run was due at ${formatTime(due.at)}. Late: ${renderLate(due)}` : brief;
}

function renderRoutineFailure(timer: DueTimer, now: number): string[] {
  const { routine, run } = timer;
  const name = timer.source ?? "?";
  const how =
    run?.result === "timeout"
      ? `it ran past its timeout${routine ? ` of ${formatDuration(routine.timeout_ms)}` : ""}, so Pots stopped it and the processes it started`
      : run?.result === "error"
        ? "it could not start"
        : `its command ended with exit code ${run?.exit_code ?? "?"}`;
  const lines = [`[wake] routine ${name} failed: ${how}`, `Now: ${formatTime(now)}`];
  lines.push(routine ? `Routine: ${name}, ${describeSchedule(routine)}, ${describeWork(routine)}` : `Routine: ${name} (removed since)`);
  if (run) lines.push(`Run: started ${formatTime(run.started_at)}${run.ended_at === null ? "" : `, ended ${formatTime(run.ended_at)}`}`);
  if (run?.result === "error") lines.push(block("Why", run.output).trimStart());
  else if (run?.output) lines.push("Last lines of its output:", ...run.output.split("\n").map((line) => `  ${line}`));
  else lines.push("Output: (none)");
  lines.push("Later failures of this routine do not wake you until one of its runs succeeds.");
  return lines;
}

export function renderChildFailure(failure: ChildFailure, status: ContextStatus, now = Date.now(), commands: readonly RunningCommand[] = []): string {
  const child = failure.child;
  const ran = child.since === undefined ? "" : `, ran ${age(now - child.since)}`;
  const lines = [
    `[wake] your child ${child.id} failed: ${failure.reason}`,
    `Now: ${formatTime(now)}`,
    `Child: ${child.id} "${child.title}"${child.place ? `, for ${child.place}` : ""}${child.routine ? `, started by routine ${child.routine}` : ""}${child.parent ? `, started by your child ${child.parent}, which no longer works` : ""}, started ${formatTime(child.startedAt)}${ran}`,
  ];
  if (failure.last) lines.push(`Last, it ${failure.last}`);
  lines.push(...renderCommands(commands, now));
  lines.push(renderContext(status));
  return lines.join("\n");
}

export interface PostedLine {
  place: string;
  name: string | null;
  text: string;
  state: string;
  at: number;
}

const FAILED_BECAUSE: Record<Failing["cause"], string> = {
  limit: "its usage limit was reached",
  overloaded: "its provider was overloaded or failing",
  network: "its provider could not be reached over the network",
  slow: "its provider did not answer in time",
  other: "it did not answer",
};

const clipError = (text: string) => (text.length > 300 ? `${text.slice(0, 300)}…` : text).replace(/\s+/g, " ");

export interface StoppedChild {
  child: ChildInfo;
  model: string;
}

const stoppedChild = ({ child }: StoppedChild) =>
  `${child.id} "${child.title}"${child.place ? `, for ${child.place}` : ""}, stopped at ${formatTime(child.endedAt ?? child.startedAt)}${child.failed ? ` (${clipError(child.failed).replace(/\.$/, "")})` : ""}`;

export function renderModelBack(failing: Failing, posted: readonly PostedLine[], now: number, status: ContextStatus, children: readonly StoppedChild[] = []): string {
  const requests = `${failing.failures} request${failing.failures === 1 ? "" : "s"} failed`;
  const until = failing.until === undefined ? "" : `, until ${formatTime(failing.until)}`;
  const lines = [
    "[wake] your model answers again",
    `Now: ${formatTime(now)}`,
    `Your model's requests failed from ${formatTime(failing.since)} to ${formatTime(failing.last)}: ${FAILED_BECAUSE[failing.cause]}${until}. ${requests}; the last error: ${clipError(failing.error)}`,
  ];
  const end = (each: Failing["ended"][number]) => `${formatTime(each.at)} (${clipError(each.error).replace(/\.$/, "")})`;
  const count = failing.ended.length;
  if (count === 0) lines.push("Your work waited, and goes on where it stopped.");
  else if (count === 1) lines.push(`A run ended without an answer: ${end(failing.ended[0]!)}. The wakes of that run are earlier in this conversation, with no answer.`);
  else if (count > 3) lines.push(`${count} runs ended without an answer, the first at ${end(failing.ended[0]!)}, the last at ${end(failing.ended.at(-1)!)}. The wakes of those runs are earlier in this conversation, with no answer.`);
  else lines.push(`${count} runs ended without an answer: ${failing.ended.map(end).join("; ")}. The wakes of those runs are earlier in this conversation, with no answer.`);
  if (children.length > 0) lines.push("Your children that stopped for their model meanwhile, and wait for a message:", ...children.map((each) => `- ${stoppedChild(each)}`));
  if (posted.length === 0) lines.push("Pots posted nothing for you.");
  for (const line of posted) {
    const place = line.name ? `${line.name} (${line.place})` : line.place;
    lines.push(`Pots posted for you in ${place} at ${formatTime(line.at)}: "${line.text}"${line.state === "sent" ? "" : line.state === "unsent" ? " (not delivered: the chat app did not take it)" : `; ${MAY_HAVE_BEEN_SENT}`}`);
  }
  lines.push(renderContext(status));
  return lines.join("\n");
}

export function renderModelReturn(children: readonly StoppedChild[], now: number, status: ContextStatus): string {
  const models = [...new Set(children.map((each) => each.model))];
  const lines = [`[wake] ${models.join(", ")} ${models.length === 1 ? "answers" : "answer"} again`, `Now: ${formatTime(now)}`];
  for (const model of models) {
    lines.push(`Your children that stopped for ${model}, and wait for a message:`, ...children.filter((each) => each.model === model).map((each) => `- ${stoppedChild(each)}`));
  }
  lines.push(renderContext(status));
  return lines.join("\n");
}

export const NOTES_CHARS = 12_000;

export function renderNotesTooLong(notesPath: string, chars: number): string {
  return `the page has not turned: ${notesPath} has ${chars} characters, and a page turns with at most ${NOTES_CHARS}. One line for each open thing, its name and where it was talked about; take out what is done, and what a line says of how a thing stands.`;
}

export function renderHandoff(before: { from: number; to: number }, notes: string, notesPath: string, children: readonly ChildInfo[] = [], commands: readonly RunningCommand[] = []): string {
  const working = [...renderChildren(children, "Your children working now"), ...renderCommands(commands)];
  return `[turned the page] A new context starts here. You ended the previous context yourself.
Now: ${formatTime(Date.now())}
${working.length > 0 ? `${working.join("\n")}\n` : ""}What was said and done before is in the message log; the page before this one is pi_entries ${before.from} to ${before.to} of conversation 1. Before you take up one of the things below, or say how it stands, read where it was talked about.

## What is open (${notesPath})
${notes.trim() || "(nothing)"}`;
}
