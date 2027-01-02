<div align="center">

**English** · [简体中文](https://github.com/Crokily/pi-durable-bot/blob/main/README.zh-CN.md) · [Português (Brasil)](https://github.com/Crokily/pi-durable-bot/blob/main/README.pt-BR.md)

<img src="docs/media/logo.png" width="112" alt="Pots logo">

# pi-durable-bot (Pots)

**The open-source Grok Bot, without the app.**

The full personal agent, right inside the chat apps you already use,<br>
on the AI subscription you already pay for.

[Demo](#see-it-work) · [Compare](#open-and-yours) · [Channels](#channels) · [Quick start](#quick-start) · [How it decides](#how-it-decides-to-act) · [How it works](#how-it-works)

[![Star pi-durable-bot on GitHub](https://img.shields.io/github/stars/Crokily/pi-durable-bot?style=social&label=Star)](https://github.com/Crokily/pi-durable-bot/stargazers)
[![npm](https://img.shields.io/npm/v/pi-durable-bot?style=flat-square&color=1F7A70)](https://www.npmjs.com/package/pi-durable-bot)
[![Platforms: macOS, Linux, Windows](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-1F7A70?style=flat-square)](#quick-start)
[![License: MIT](https://img.shields.io/badge/license-MIT-1F7A70?style=flat-square)](LICENSE)
[![Built on pi-durable](https://img.shields.io/badge/built%20on-pi--durable-1F7A70?style=flat-square)](https://github.com/earendil-works/pi)
[![Join the Pots Discord](https://img.shields.io/badge/Discord-join-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/xuEDHaRts3)
[![Node 24+](https://img.shields.io/badge/node-24%2B-1F7A70?style=flat-square)](https://nodejs.org)

⭐ If Pots is useful to you, a star helps other people find it.

</div>

> [!TIP]
> **Setting this up with Claude Code, Codex or Cursor?** Have it read [docs/for-agents.md](https://github.com/Crokily/pi-durable-bot/blob/main/docs/for-agents.md) first. The agent installs Pots and makes the bot, you sign in with `pots login`, and the bot connects your chat apps itself.

<p align="center" id="see-it-work">
  <a href="https://x.com/PotsSh/status/2128748658393039247"><img src="docs/media/pots-film-loop.webp" width="900" alt="On Telegram, someone texts their Pots bot Juno: mouse just died, find me one I can grab tonight. On their PC, Juno checks two shops and finds one in stock 10 minutes away, $148, down from $270. They reply: grabbing it, set it up on my PC? Juno installs the mouse software and says it is ready when they get home."></a>
</p>
<p align="center"><sub>Real chats of <a href="https://x.com/Crokily_">Colin</a>, who builds Pots, redrawn with made-up names. <a href="https://x.com/PotsSh/status/2128748658393039247">Watch the whole 42-second film with sound</a></sub></p>

## Send it a job

Ask from your phone, and it only bothers you when it has to. 30+ companies use it too.

## The chat apps you already use

Slack, Discord, Telegram, Feishu/Lark and WeChat, with Microsoft Teams, WhatsApp and iMessage as previews; QQ is next. It also gets an email address of its own, and takes part in Google Meet calls. [What works where](#channels).

<p align="center"><img src="docs/media/chat-apps.webp" width="900" alt="Tell it which app. It sets itself up there: Slack, Discord, Telegram, Feishu/Lark, WeChat, Teams (preview) and WhatsApp (preview). One bot in several apps at once, one memory across all of them."></p>

## The AI you already pay for

Sign in with the subscription you have, or use an API key or a local model. [Choose the models](#choose-the-models).

<p align="center"><img src="docs/media/your-ai.webp" width="900" alt="Already pay for ChatGPT or Claude? It runs on that. Your subscription: ChatGPT, Claude, Google AI Pro, GitHub Copilot, Grok, Kimi and more. Or an API key from 40+ providers, or any OpenAI-compatible endpoint. Or a local model on your own machine: Ollama, LM Studio, llama.cpp. Sign in once with pots login, or from your phone on a link it sends."></p>

## When it needs you, it texts you a link

When it hits a step only you can do, like a code sent to your phone or a captcha, it texts you a link. Open it and you're on its screen. Do the step, tap Done, and it takes it from there. Passwords and API keys get a one-time page of their own, so they stay out of the chat.

<p align="center">
  <a href="https://x.com/PotsSh/status/2128748938891309559"><img src="docs/media/screen-link-loop.webp" width="900" alt="A real recording on a phone: the bot texts a link because Acme wants a 6-digit code. The phone opens the link and shows the bot's screen at Acme's two-step verification. The code is typed on the phone, Acme signs in, the person taps Done, hands back to the bot, and the bot sends last month's invoice."></a>
  <br><sub>A real recording of Pots 0.9 on a demo site.</sub>
</p>

## A coworker in your group chat

It listens, and speaks up only when it should. With a [judge](#how-it-decides-to-act) set, a busy room barely touches your limits. On Slack, Discord and Feishu/Lark the bots also hear each other.

<p align="center"><img src="docs/media/group-chats.webp" width="900" alt="A Slack channel with two people and two bots, Rex for dev and Ivy for marketing. Maya says signup is broken on mobile: that wakes Rex, who fixes and deploys it. Leo asks about lunch: that wakes no one. Leo asks for a changelog post: that wakes Ivy, who drafts it and waits for an OK. Beside it: a small, fast model reads each message and wakes only the bot it's for; one of our bots, in one week, 54 of 58 messages never woke it."></p>

## More proactive and more useful than a cloud agent

Like an assistant you hired, it learns what you care about and gets on with it unasked. Living on your computer, it knows best what you want and can act right there, instead of just sorting your messages: cut the highlights from last night's game, or have a fix for today's pain point ready while you rest.

## Solid foundations

It picks up where it stopped after a crash, waits out outages and spent usage limits and carries on by itself, tells the people waiting why it paused, hands long jobs to background workers so it's always free to talk, and keeps one memory across every chat app. When a job needs paying, it waits for your OK.

<p align="center"><img src="docs/media/keeps-going.webp" width="900" alt="Left: the bot says I am stuck: my model's usage limit is reached. I will carry on by myself at about 15:00 (GMT+11). After 15:00 it sends the weekly report. Right: at a $5.00 API top-up with Visa ending 4242, the bot asks OK to pay?, the person says ok, go, and it is paid after the OK."></p>

It works on a locked Windows PC too, or on a locked Mac if you [let it use your Mac login](docs/computer.md).

<p align="center"><img src="docs/media/windows.webp" width="900" alt="Got a Windows PC? Leave it locked and go out. 1: it unlocks it with your PIN. 2: it does the job, here installing an app. 3: it locks it again. Windows asks for admin once, during setup, and its screen on your phone works there too."></p>

## Open and yours

Grok Bot, OpenAI dots, Claude Duet, Claude Tag and Meta Muse are closed products. They run on someone else's computer, with someone else's model, inside the apps they chose. pi-durable-bot is MIT-licensed and runs where you put it.

| | pi-durable-bot | Grok Bot (SpaceXSI) | dots (OpenAI) | Claude Duet (Anthropic) | Claude Tag (Anthropic) | Muse (Meta) |
|---|---|---|---|---|---|---|
| **Source code** | Open, MIT | Closed | Closed | Closed | Closed | Closed |
| **Where it runs** | Your server, your VM, your office box | SpaceXSI's cloud; your desktop if you allow | OpenAI's cloud; your computer optional | Anthropic's cloud; the Mac app can use apps you allow | Anthropic's cloud; optional self-hosted runners, the service stays hosted | Meta's cloud; the Mac app can use what you allow |
| **Model** | Any: your subscription login, 40+ providers, or a local model | SpaceXSI picks per task; no model picker | OpenAI's | Claude | Claude | Meta's |
| **Where you talk to it** | Slack, Discord, Telegram, Feishu and Lark, personal WeChat, email (its own address), Microsoft Teams, WhatsApp, iMessage and Google Meet calls (previews); QQ next ([Channels](#channels)) | Desktop and mobile apps, Apple Watch, X, iMessage, Slack; Teams for team bots; calls on eligible plans | ChatGPT, Slack, email; texting in beta | Its own app (iOS, Android, Mac) and the web | Slack | Muse app, WhatsApp, Instagram, Messenger, Facebook |
| **Your data** | Stays on your machine, in each bot's folder | Sent to SpaceXSI | Sent to OpenAI | Sent to Anthropic | Sent to Anthropic | Sent to Meta |
| **Custom work** | Anything. Change the code, add tools, connect your own systems | What the vendor allows | What the vendor allows | What the vendor allows | What the vendor allows | What the vendor allows |

<sub>The other products as their makers described them on their own public pages, checked 14 December 2026 (Grok Bot: 28 December 2026); they may have changed since. Your data: with a local model for the agent and the judge, no model request leaves your machine; with a hosted model, requests go to the provider you chose. Pots sends pots.sh only its version number, once a day ([daily count](#daily-count)). Grok Bot, dots, Claude Duet, Claude Tag and Muse are products of SpaceXSI (formerly xAI), OpenAI, Anthropic and Meta. pi-durable-bot is not affiliated with any of them.</sub>

**Any model.** Log in once with a subscription you already pay for, use an API key from any of the 40+ providers [pi](https://github.com/earendil-works/pi) supports, point it at any OpenAI-compatible endpoint (vLLM, SGLang, a proxy), or run a local model with Ollama, LM Studio or llama.cpp. The bot uses pi's own model layer, so every model pi can use, the bot can use. With a local model for the agent and the judge, no model request leaves your machine. You are not locked to one model vendor.

**Any channel.** The core speaks in five plain words: channel, place, thread, message, person. Platform details stay inside one adapter per platform. Slack, Discord, Telegram, Feishu and Lark, personal WeChat and email work today, and Microsoft Teams, WhatsApp and iMessage as previews; a new platform is one more adapter, not a rewrite. One bot can be in many channels and stays the same person everywhere. [What works where](docs/channels.md).

**Your business.** Give it your own tools, data and workflows. It can run several bots on one machine, each with its own name, persona, responsibilities and memory. A bot can even edit its own definition, or create a new bot.

<a id="not-a-bot-a-coworker"></a>

## Compared with a chat bot

Most AI bots are a command line with a chat bubble. You @ them, they answer, they forget. pi-durable-bot works differently.

| | A chat bot | pi-durable-bot |
|---|---|---|
| **What it sees** | The message that mentions it | Messages, edits and reactions in the places it was invited to, and the inboxes and pages it watches |
| **When it acts** | When you @ it | When it decides it should. It can also answer when you @ it |
| **What it remembers** | This thread, maybe | One long memory across every channel, kept on disk |
| **How it works** | Calls the tools someone wired in | Writes and runs its own code on its own computer |
| **What happens later** | Nothing | It sets its own reminders and comes back |
| **After a crash** | Starts over, or sends twice | Picks up where it stopped. A bot's message never goes out twice. When the app cannot say whether one went out, the bot decides whether to say it again ([see why](docs/status.md)) |

## What it does

### 📥 Its own inbox

Every message in every place you invite it to lands in one inbox: channel messages that never mention it, edits, deletions, reactions, people joining, and its own messages. It keeps all of it in a local SQLite log and reads that log with SQL whenever it needs context. Nothing is thrown away when a conversation gets long.

### 🧠 Its own judgment

It is woken in three ways, the same three ways a person notices work:

| | Like a coworker who... | How |
|---|---|---|
| **Someone asks** | gets a message or an @ | A mention or a DM wakes it at once |
| **It notices** | overhears something that is their job | Every message that does not mention it comes to it too, and it decides itself whether it is about its work. You can also set a judge that reads these messages first and asks two questions: *is this about me?* and *should I respond or act?* It sees the bot's own list of responsibilities. The judge is a fast classifier such as TypeSafe's Jev, a local model, or the bot's own model |
| **It looks around** | looks around now and then, unasked, and keeps promises | A few times a day a helper of its own looks for what you would want to know or have done, with its memory, the message log and its tools, and tells the bot only when it finds something. The bot also sets its own timed wakes and routines: "check Acme's pricing every Monday", "follow up at 5 pm" |

Being woken is not the same as speaking. Each time, the agent reads the log and decides if it should say anything, where, and when. Most of the time the right answer is to stay quiet.

### 💻 Its own computer

It has a real machine with a shell, files, the internet, and a screen it uses like a person: the browser and the apps on it, with the mouse and keyboard. It does not wait for a plugin. It writes the script it needs, runs it, fixes it, and keeps the useful ones. That covers research, spreadsheets, reports, monitoring a web page or filling a form, and also code.

This is **code mode**: the agent gets a few general tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `screen`) plus three channel actions (`send`, `react`, `call`), and builds the rest itself. One more tool, `task`, hands work to its helpers (below). With `codemode`, pi's code mode, it writes a JavaScript script that calls these tools and the tools of [MCP servers](docs/computer.md#mcp-servers) in a sandbox; only what the script returns comes back to it.

More in [docs/computer.md](docs/computer.md): `grep` and `find`, the screen and who holds it, masked secrets, Windows' administrator commands, the lock screen on Windows and macOS, and a systemd scope per command on Linux.

### 👥 Its own helpers

Longer work does not keep it from talking. With its `task` tool the bot starts **children**: agents that work in the background with `read`, `write`, `edit`, `bash`, `grep`, `find`, `screen`, `codemode` and `task`, without the channel actions, on a brief it writes for them. It answers the person first, hands the work to a child, and stays free for the next message. When it runs a long command itself, a person's message still reaches it: after 10 seconds the command moves to the background and runs on, and the bot hears when it ends.

It works like a [pi](https://github.com/earendil-works/pi) session: it reads `AGENTS.md` and uses [Agent Skills](https://agentskills.io) from the same places pi does, so the skills you give pi, the bot can use too. Screenshots and photos are shrunk to fit the model, as in pi.

More in [docs/helpers.md](docs/helpers.md): what a child keeps and reports, children of children, `wait`, and how the bot chooses each child's model.

### 💬 Its own voice

When it speaks, it speaks like a teammate: in the right channel or thread, in its own words, with the file attached. It can reply in a thread, start a new message, DM a person, add a reaction, edit its own message, or call any other platform API.

### 🪟 Its own pages

Some things do not fit in a chat message. For a plan, a report or a dashboard, the bot writes a web page and sends a link. Each page gets its own layout and look, made for who reads it and what they do with it. The bot picks the best form for each piece of information (a chart, a calendar, a table to sort and search, a calculator, a map), uses the width of a computer and one column on a phone, and looks at the page before it sends it. A page can ask, too: people choose, comment, fill in, approve or reject on it, and each answer wakes the bot at once.

- **Buttons and forms in the chat.** On Slack and Discord the bot sends the platform's own buttons, menus and forms; on Telegram, inline buttons; on Teams, Adaptive Cards; on Feishu and Lark, cards with buttons and forms.
- **A password page for secrets.** When the bot needs an API key from you, it sends a one-time link to a page of Pots' own. You type the key there. It goes into a file in the secrets folder, never into the chat, the log or a trace.
- **A desktop page for the steps only you can do.** When a sign-in, a CAPTCHA or an approval needs you, the bot sends a one-time link. You control the whole desktop. On a phone, start at the field the bot marked or pick a spot on a preview. Press Done to hand it back; the bot is woken with your note and carries on.
- **A login page for models.** When a model login expires, or you want another model or a judge, the bot sends a one-time link.
- **No public address needed.** The first link starts a Cloudflare Quick Tunnel, so pages work from a laptop behind a home router.

More in [docs/pages.md](docs/pages.md): the desktop page on a phone, the login page, and a fixed address for the links.

### ⏰ Its own schedule

It promises to come back, and it does. A timed wake (`pots wake`) wakes it once, at a time it chooses. A **routine** (`pots routine`) repeats: every 30 minutes, say, or on a cron schedule in the computer's time zone. Both live in the same database as everything else, so they survive restarts. It can also add normal cron jobs on its machine.

More in [docs/schedule.md](docs/schedule.md): the `pots routine` command, runs that fail, and `look` and `look-whole`, the routines each bot gets at its first start.

### 📓 Its own memory

Each bot has one long conversation, across every channel, and its **memory is the message log**: the messages in its places, and everything it said, did and saw, in one file on your disk. Before it goes on with something older, or says what someone wanted, it reads there what was said. Beside the log it keeps plain markdown files as an index: how things are done here, where things are and who people are, in `memory/` in its folder. The bots of one computer share one more such folder, `~/.pots/memory/`. "Remember this" and "forget that" work by talking to it; to forget is to take it out of the files, and the message stays in the log, as it stays in your chat app.

When the context gets full, the bot decides when to **turn the page**: it starts a fresh context with the list of what is still open, one line for each thing and where it was talked about, and reads in the log what it takes up. The full message log stays on disk, so nothing is lost. Its `AGENTS.md`, its responsibilities and that list are plain files it edits itself.

More in [docs/memory.md](docs/memory.md): what each file holds, turning the page, and the daily tidy.

### 🛟 Durable by design

Built on [pi-durable](https://github.com/earendil-works/pi), every step is journaled. Kill the process in the middle of a task and it continues after restart. Every incoming event is written to disk before it is acknowledged. Every message the bot sends carries a send ID and goes out at most once: when a crash hides whether it went out, Pots looks for it where the platform lets it (Slack, email), and else the bot decides (see [Status](docs/status.md)). Messages to one place go out in the order the bot sent them, each once the one before it is posted or has failed, so a reply in several messages reads in order; sends to other places do not wait. A message sent to a person, not to a place, has a line of its own: on Telegram, one to a person (`telegram:@123`) and one to their chat (`telegram:#123`) can arrive in either order.

### When the model cannot answer

The network drops, the provider is slow or failing, or a usage limit is reached. The run asks its model again for a short while, 9 tries in about 8.5 minutes, and stops at once for a usage limit. Then Pots tells the people waiting why, when the bot goes on and how to go on sooner, and checks the model with a tiny request: at the time the provider named, or every 5 minutes for up to 6 hours. Once it answers, the bot goes on where it stopped. The messages that come meanwhile are not lost. With other models in `"fallback"` in its `bot.json`, the bot goes on with the next one at a usage limit, without stopping, and goes back later. A child that stops fails and frees its place, and the bot decides whether it goes on.

More in [docs/when-the-model-cannot-answer.md](docs/when-the-model-cannot-answer.md): when a run stops, why Pots checks the model after that and how small the check is, what people see, and the lines Pots posts for the bot, also in its people's language.

## Channels

One bot can be in several chat apps at once, with one memory. Tell it which app to join; it sets itself up there and asks you only for what it cannot do.

**Best for a team: Slack, Discord, and Feishu and Lark.** There the bot reads every message of a group, anyone on the team can talk to it, and bots hear each other, so several can work together in one group. Telegram works for groups, but its bots hear each other only once Telegram's Bot-to-Bot Communication Mode is on. Personal WeChat is for one person and one bot. WhatsApp is a business number that each person talks with apart. On iMessage, through a company called Photon, each person you name has a DM with it; a bot that runs on a Mac can use Messages there instead, also in groups.

**Email.** The bot gets an email address of its own, like a new coworker: a free one from AgentMail, or one on your own domain. Forward it an email to work on, or copy it when you set a meeting time with someone, and it answers everyone. It wakes only for the people you allow.

**Google Meet** (preview). Send the bot the link of a call and it takes part: it hears who says what, sees the call, speaks, types, reacts and presents. [Meetings](docs/meetings.md).

The bot also talks with you on its computer, in a terminal (`pots chat`) or in a browser (`pots chat --browser`, or `--link` for another device). QQ is next. Want another app? [Open an issue](https://github.com/Crokily/pi-durable-bot/issues/new). Each app is one adapter in [`src/channels/`](src/channels); the core stays the same.

Every app side by side, with what each one cannot do and how it connects: [docs/channels.md](docs/channels.md).

## Quick start

> [!IMPORTANT]
> The bot gets full control of the computer it runs on, with no approval step. Give it a computer or VM of its own.

On macOS or Linux, in a terminal:

```sh
curl -fsSL https://pots.sh/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://pots.sh/install.ps1 | iex
```

The script installs Node.js 24 when you do not have it, only for Pots (your own Node.js stays as it is), and on Windows also Git for Windows. Then it starts `pots init`, which opens the setup page in your browser; on a server, it gives a link with a QR code for your phone. Read the scripts first if you like: [install.sh](scripts/install.sh), [install.ps1](scripts/install.ps1). To update Pots later, run `pots update`. Once a day, Pots tells pots.sh which version it runs ([daily count](#daily-count)).

Questions or stuck? Ask in [our Discord](https://discord.gg/xuEDHaRts3). A Pots bot answers there too.

You have Node.js 24 or newer already? Then `npm install -g pi-durable-bot` and `pots init` do the same (on Windows, with [Git for Windows](https://git-scm.com/download/win), and, when your user folder is not in plain English letters, such as `张三`, with the newest release of your Node.js version).

`pots init` starts the gateway as a background service (it starts again by itself: at login on macOS and Windows, at boot on Linux; if Linux does not let Pots turn that on, Pots stops when you log out, and `pots init` prints the one command that keeps it on) and opens the setup page in your browser. On a computer without a desktop, such as a server over SSH, it asks where you set up: a link for your phone or another device (through the computer's public address or a Quick Tunnel, with a QR code), a link on your local network (when the computer has a private address there), or this terminal. `pots init --link` gives the link at once; `pots init --terminal` sets up in the terminal. The page asks you to accept that the bot gets full control of the computer, then two things, in your language (English, Chinese or Brazilian Portuguese):

1. **Its AI.** Sign in with the subscription that you pay for: ChatGPT, Claude, Google AI Pro or Ultra (Gemini, through Antigravity), GitHub Copilot, Grok, Kimi and more. Or use an API key, or a local model (Ollama, LM Studio, llama.cpp). An AI that is signed in on this computer already comes first.
2. **Its name.**

Then the bot runs, and the page becomes your chat with it. Your bot finishes the setup with you there, in two steps. First the screen: it checks that it can use the screen and walks you through any permission it needs, such as Screen Recording and Accessibility on a Mac. On Windows, Windows asks once whether to let Pots make changes: with Yes, the bot runs administrator commands without a prompt each time, as sudo without a password does on Linux. On a server with no desktop, it works without a screen and asks you before it sets one up. Then your chat app: tell it which one, and it sets it up itself, with what the computer has, such as your accounts in its browser and your password manager. For your groups, it also sets up a decision model, such as Jev, so that it reads every message but wakes only for those about its work. It does the clicks in its browser itself, such as Allow and the admin's approval of its app: that you chose the app is your OK. It asks you only for what it cannot do, like a code that comes to your phone; a key you type into a form in the chat goes into a file on the computer, not into the chat. Close the page when you like; come back with `pots chat --browser`, `pots chat --link` for another device, or `pots chat` in a terminal. When the setup is done, it asks what you want it to do.

It works in the places it is in, like a new hire who is added to the right channels. On Slack it can also join public channels and create channels itself; a private channel needs an invite.

To add another bot, ask a bot you have to make one, or run `pots bot new <name> --about "<what it is for>"`. The new bot sets itself up the same way, and when another bot already uses the screen, it offers to set up one of its own ([Add another bot](docs/for-agents.md#add-another-bot)).

| Command | What it does |
|---|---|
| `pots init` | Set up your first bot, or another one, on a page in your browser; `--link` prints a link with a QR code for another device, `--terminal` sets up in this terminal |
| `pots login` | Sign in to models and judges, or add API keys or local servers, one after another, for every bot on this computer; `--list` shows what can be used; `--link` prints a link to a login page instead, for a person on any device |
| `pots mcp add \| remove \| list \| login \| logout` | The [MCP servers](docs/computer.md#mcp-servers) of every bot on this computer, and sign-ins to them |
| `pots chat` | Talk to a bot in this terminal; `--browser` opens the same chat in this computer's browser, `--link` prints a link to it with a QR code for another device |
| `pots status` | The gateway, the service, each bot and any available update |
| `pots service install \| uninstall \| restart \| logs` | The gateway as a background service: launchd on macOS, systemd on Linux (`--system` for a server), Task Scheduler on Windows. `install` and `restart` wait until the new gateway runs, then say its version and which bots run |
| `pots update [<version> \| next \| stable]` | Update Pots to the newest version on npm, or the one you name, and restart its service. `next` moves to the experimental builds, `stable` back |
| `pots start` | Run the gateway in this terminal instead |
| `pots bot new \| list` | Create and list bots |
| `pots trace` | What a bot did: its last wakes, or one wake from the events to its run, the runs of the children it started, and the messages it sent, with how much of each model request the provider's prompt cache served |
| `pots admin <command>` | Windows: run a command as administrator without Windows' prompt; `--check` says whether it works, `--setup` asks Windows for it once |
| `pots children [--stop <id> \| --stop-all]` | The children a bot started for longer work, with each one's thinking level, the model the bot chose for it, and what each one that works does now, or stop them |

To upgrade, run `pots update`. It builds the new version beside the old one, which stays until the new one is whole. If an update breaks off, run it again. If `pots` does not run, or is too old to have that command, run the install line again. Between stable versions come experimental builds, one for each change that passes all tests. `pots update next` moves to them, and from then on `pots update` installs the newest one. `pots update stable` moves back to the stable version, also when it is older. A Pots from before the experimental builds says that `next` is not a version: there, run `pots update` once with the version of an experimental build: the `version` that https://registry.npmjs.org/pi-durable-bot/next shows in a browser.

Pots checks npm once a day. It sends only the package name. `pots status` shows an update when Pots finds one. The first bot you DM can mention it in your conversation if it would help you. With your OK, it updates Pots and restarts all the bots here. If you say "not now" or don't reply, it leaves it there, even if more versions come out. Pots offers another update only after you upgrade and at least a week after the last offer; after a move between the stable versions and the experimental builds, it can offer one at once.

<a id="daily-count"></a>
Once a day, Pots also tells pots.sh, its website, which version it runs, so that we know how many Pots run each day, and which versions. It sends `{"version":"0.9.17"}` to `https://pots.sh/count`: no name, no ID, nothing from your chats. pots.sh adds one to that day's count (UTC) for that version, and keeps only the day, the version and the count. It runs on Cloudflare, which sees your IP address as with any website. pots.sh saves it nowhere: it holds it in memory only until the day ends (UTC), so that one address cannot add more than a few counts. A Pots is counted once a day, however many bots it runs and however often it restarts. Anyone can see the counts at https://pots.sh/count. To turn it off, ask your bot, or put `"count": false` in `~/.pots/settings.json`, or set `DO_NOT_TRACK=1` before the install line or any `pots` command, which then writes that setting for you. From then on, Pots sends no count.

To remove it, run `pots service uninstall`, then, if you installed with npm, `npm uninstall -g pi-durable-bot`. The bots stay in `~/.pots/` until you delete that folder, and so does the Node.js that the install line put there. Outside it stay the `PATH` entry that the install line added (in your shell's files on macOS and Linux), npm's cache and, on Linux, lingering (an administrator turns it off with `loginctl disable-linger <user>`). Keep `~/.pi/`: it is pi's own folder, with your model logins.

### Choose the models

`pots init` sets up the model, and `pots login` signs in to others or adds keys, one after another, for every bot on the computer. Each bot's `bot.json` names its model and, if you want one, a judge, and you can change them at any time; edits apply within seconds. Logins, API keys and local endpoints are stored in pi's files in `~/.pi/agent/`, so the [pi](https://github.com/earendil-works/pi) command line, if you use it, shares them.

The bot's children, which do its longer work, have the bot's model unless it chooses another one for a child, by the work, with Pots' notes on the models signed in. When its setup is done, and you have two or more AIs signed in or a coding agent's command line such as Claude Code or Codex, it asks you which you want for which work, and your answer comes first; sign in to those with `pots login` too.

More in [docs/models.md](docs/models.md): the fields of `bot.json` and the judges, a proxy, OpenAI-compatible and local endpoints, llama.cpp, providers from pi extensions, Gemini on a Google AI Pro or Ultra subscription, and images.

### MCP servers

The bot uses [MCP](https://modelcontextprotocol.io) servers through pi's own MCP support. They are set in pi's files: `~/.pi/agent/mcp.json` for every bot on the computer and the [pi](https://github.com/earendil-works/pi) command line, and `.pi/mcp.json` in a bot's `workspace/` for that bot alone.

More in [docs/computer.md](docs/computer.md#mcp-servers): the `pots mcp` commands and sign-ins.

## Plugins

[pots.sh/plugins](https://pots.sh/plugins) lists what people made for Pots: apps, skills and tools, each in its author's own repository. Copy a plugin's message there and send it to your bot. It reads the code, asks you first if something looks risky, and sets it up. We list plugins before we check them, so install only what you trust.

Made something for Pots? [Put it there](docs/plugins.md).

## How it decides to act

```mermaid
flowchart LR
  E[New event] --> L[(Message log)]
  E --> F{On its channel's<br/>wakeFrom, if set?}
  F -- no --> X[Only logged:<br/>who, where, when]
  F -- yes --> M{Mention or DM?}
  M -- yes --> W[Wake the agent]
  M -- no --> J{Judge, if set:<br/>about me?<br/>need to respond or act?}
  J -- yes --> W
  J -- no --> Q[Stay quiet, remember it]
  T[Its own timers] --> W
  W --> A{Agent reads the wake<br/>and decides}
  A --> S[Speak, react or act]
  A --> N[Do nothing]
```

- A mention or a DM wakes it at once, with the messages of that place that were waiting. Other messages that arrive close together are grouped: it waits 3 seconds after the last one (20 seconds at most) before it decides.
- If it is already working in a place, itself or with a child, new messages there are handed to it as it works, so it can change course.

More in [docs/how-it-works.md](docs/how-it-works.md#how-it-decides-to-act): who may wake it (`wakeFrom`), when people see it typing, and what a wake gives the bot.

## How it works

```mermaid
flowchart LR
  subgraph Adapters[Channel adapters]
    S[Slack]
    D[Discord]
    TG[Telegram]
    MT[Teams]
    FS[Feishu / Lark]
    WX[WeChat]
    WA[WhatsApp]
    IM[iMessage]
    EM[Email]
    T[Terminal]
  end
  subgraph Gateway[Gateway core, one per bot]
    I[Inbox] --> G[(Message log)]
    G --> K[Waker]
    O[Outbox]
  end
  subgraph Bot[Bot]
    P[Persona, responsibilities, notes, timers]
    A[pi-durable agent<br/>read write edit bash grep find screen<br/>send react call task codemode]
    C[Children<br/>read write edit bash grep find screen<br/>task codemode]
    A --> C
  end
  S --> I
  D --> I
  TG --> I
  MT --> I
  FS --> I
  WX --> I
  WA --> I
  IM --> I
  EM --> I
  T --> I
  K --> A
  A --> O
  O --> S
  O --> D
  O --> TG
  O --> MT
  O --> FS
  O --> WX
  O --> WA
  O --> EM
  O --> T
```

| Layer | Job |
|---|---|
| Channel adapter | One per channel account. Translates events in and actions out, reports when its connection is lost and back, and reads what it missed. Platform concepts never leave this layer. |
| Gateway core | Inbox, message log, waker, outbox and the channels' connections. The same for every platform. |
| Bot | Identity, persona, responsibilities, notes, timers, workspace and one long conversation. |
| Agent | [pi-durable](https://github.com/earendil-works/pi): runs the model, journals every step, owns the tools. |

One gateway process runs every bot on the machine. Everything lives in `~/.pots/` (or `$POTS_HOME`): one folder per bot in `bots/`, channel tokens in `secrets/`, the memory the bots share about you in `memory/`, the gateway's output in `logs/` on macOS and Windows (on Linux, `pots service logs` reads the journal).

More in [docs/how-it-works.md](docs/how-it-works.md#the-layers-and-the-bots-folder): the bot's folder, the `pots` commands the bot uses, and the prompt cache.

## Status

pi-durable-bot runs every day as a teammate in a real workspace.

What works today, app by app, and what is next: [docs/status.md](docs/status.md).

## Develop

```sh
git clone https://github.com/Crokily/pi-durable-bot && cd pi-durable-bot
npm install
npm run pots -- status    # the pots command, straight from src/ (Node 24 runs TypeScript)
npm run check             # type check
npm test                  # tests, including a real gateway with a fake model
npm run tla               # the TLA+ models of the inbox, outbox, waker, timers and routines, and a model that fails (needs Java and tla2tools.jar)
```

`npm run build` writes the JavaScript that the npm package ships to `dist/`. Set `POTS_HOME` to try things without touching `~/.pots/`. With `OTEL_EXPORTER_OTLP_ENDPOINT` set, the gateway also sends its traces to any OpenTelemetry tool (Jaeger, Grafana Tempo, Honeycomb). Tests, the TLA+ models and traces in detail: [docs/development.md](docs/development.md). Coding agents: read [AGENTS.md](AGENTS.md); to open an issue or a pull request, also [CONTRIBUTING.md](CONTRIBUTING.md). Agents that set Pots up for someone: read [docs/for-agents.md](docs/for-agents.md).

## Star history

<a href="https://www.star-history.com/#Crokily/pi-durable-bot&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Crokily/pi-durable-bot&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Crokily/pi-durable-bot&type=Date" />
    <img alt="Star history of pi-durable-bot" src="https://api.star-history.com/svg?repos=Crokily/pi-durable-bot&type=Date" width="100%" />
  </picture>
</a>

[![As seen on Open Source Alternatives](https://www.opensourcealternatives.to/badge-osa.svg)](https://www.opensourcealternatives.to)

## Built on

- [pi-durable](https://github.com/earendil-works/pi) for the durable agent runtime
- [Chat SDK](https://chat-sdk.dev) for channel adapters
- [pi](https://github.com/earendil-works/pi)'s model layer for logins, providers and local models
- [Effect](https://effect.website) for the gateway core and the `pots` command line
- [TypeSafe AI](https://typesafe.ai)'s Jev, one of the judges you can choose

## Official accounts

> [!WARNING]
> **Heads up: Pots has no coin, token or airdrop, and never will.** Accounts impersonating Pots (such as @potsdotsh on X) are promoting a "$POTS" coin. It is not ours; please don't get scammed. Official accounts: [@PotsSh](https://x.com/PotsSh) and [@Crokily_](https://x.com/Crokily_).

Sponsoring Colin on [GitHub Sponsors](https://github.com/sponsors/Crokily) is the only official way to support Pots.

## License

MIT. The demo video, music, sky images and logo in [`docs/media`](docs/media) were made for this project and use the same license.

On Windows, Pots downloads [UltraVNC](https://uvnc.com) 1.8.3.2 (GPL-3.0) from uvnc.eu the first time a bot needs it; Pots does not ship it.

The desktop page bundles [noVNC](https://github.com/novnc/noVNC) 1.7.0 in [`kit/desktop/novnc.js`](kit/desktop/novnc.js), under the MPL 2.0, with the MIT-licensed pako in it; their license texts are in [`kit/desktop/novnc/`](kit/desktop/novnc). `node scripts/vendor-novnc.ts` builds that file from noVNC's release.

---

Want your logo here? Email <colin@pots.sh>.
