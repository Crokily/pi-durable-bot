# Pots, for AI agents

You are probably an AI agent, such as Claude Code, Codex or Cursor, and a person asked you about Pots or asked you to set it up. This page is for you. It says what Pots is, so you can explain it to them well, and how to set it up the way it is meant to be set up. Read it before you act.

If you are here to change Pots' own code, read [AGENTS.md](../AGENTS.md) instead.

## What Pots is

Pots (the npm package `pi-durable-bot`, the command `pots`) is an open-source AI coworker. It lives on a computer of its own and works in the chat apps a team already uses. It is not a chat bot that answers when someone @s it:

- **It sees everything in the places it is invited to.** That covers channel messages that never mention it, DMs, edits, reactions and people joining. All of it goes into one local SQLite log, and the bot reads that log with SQL when it needs context.
- **It decides when to act.** A mention or a DM wakes it at once. Every other message comes to it too, and it decides whether it is about its work; a judge can read those first and ask "is this about me, and should I respond?", using the bot's own list of responsibilities. The bot also sets its own timed wakes, such as "check Acme's pricing every Monday", and keeps them. Being woken does not mean speaking: most of the time the right answer is to stay quiet.
- **It works on its own computer.** It has a shell, files, the internet and, when there is one, the screen, mouse and keyboard. It writes and runs the code it needs instead of waiting for someone to add a plugin. That covers research, reports, watching a web page, filling forms, and code.
- **It remembers.** One long conversation runs across every channel. The bot saves what is worth keeping (preferences, rules, facts about people and the work, decisions) to its memory by itself, as Claude Code's automatic memory does: plain markdown files with an index, in its folder, and one more memory that the bots of the computer share about the person. People change that memory by talking to it. When the context gets full, the bot writes notes for itself and "turns the page"; its memory comes along. Its persona and responsibilities are plain files it edits itself.
- **It survives crashes.** Every step is journaled ([pi-durable](https://github.com/earendil-works/pi)). Every incoming event is on disk before it is acknowledged. Every message the bot sends has a send ID, so it never goes out twice. When the app cannot say whether it went out, the bot decides whether to say it again.
- **It is open and yours.** It is MIT-licensed and runs on the person's own machine. It can use a subscription they already pay for (ChatGPT, Claude, Google AI, GitHub Copilot, Grok, Kimi and more), an API key from any of 40+ providers, or a local model (Ollama, LM Studio, llama.cpp). The data stays on their machine, in each bot's folder. One machine can run several bots, each with its own name, persona and memory.

Slack, Discord, Telegram, Feishu and Lark (飞书), personal WeChat (微信) and email work today, and so does the person's own terminal (`pots chat`). For Feishu and Lark, the bot makes the app with Feishu's scan-to-create link and approves it as the tenant's admin in the computer's browser, when that browser is signed in to the person's Feishu or Lark; else the person signs in there once, with a QR code from their Feishu or Lark app. For personal WeChat, the bot shows a QR code from Tencent's WeChat ClawBot, and the person only scans it with WeChat on their phone; WeChat then lets the bot talk with that one person, in one chat. WhatsApp works as a preview: its receiving side is tested live on Meta's test number, its sending side only up to Meta's API, because Meta lets a new business send only once the business is verified. It needs a Meta app the person makes at developers.facebook.com, a business phone number that is not in the WhatsApp app, and a public address that stays the same (`settings.json`'s `publicUrl`), because Meta posts each message to a webhook; the bot's whatsapp-channel skill walks through it. Meta's terms allow a bot that answers a business's own customers there, but not a general-purpose AI assistant, except for users in the European Economic Area, Brazil and Türkiye. Email works too: the bot gets an address of its own, at AgentMail through its API (the person gives only the 6-digit code AgentMail emails them, or the bot reads it in their mailbox), on the person's domain, or in a mailbox with IMAP and SMTP and an app password; the email-channel skill walks through it. iMessage works as a preview, for people with an iPhone, iPad or Mac: Photon, a company whose Macs send and receive for the bot, gives each person a number to write to, free for up to 25 addresses, each in a DM. Other bots share these numbers, so one works only from the address you registered. The person approves one link and says what Messages sends from on their device. A bot that runs on a Mac can use the Messages app there instead, also in groups and with no other company in between, but it sends only plain text and files, and Messages must be signed in to an Apple Account that nobody uses iMessage with. The imessage-channel skill walks through both. Microsoft Teams works as a preview: tested with fakes and Microsoft 365 Agents Playground, not yet in a real organisation. It needs a work or school Microsoft 365 account, and an admin may have to allow custom apps first; the bot connects it with Microsoft's Teams CLI, and the person only signs in with a code on their phone and adds the app in Teams. The [README](../README.md) has the full picture, a demo video and diagrams.

**Which chat app to suggest.** If your person's team already works in one of these apps, use that one. When they can choose, suggest Slack, Discord, or Feishu and Lark: there the bot reads every message of a group, anyone on the team can talk to it, and bots hear each other, so several can work together in one group. On Telegram, groups work once the bot's group privacy is off, but bots see each other's messages only once Telegram's Bot-to-Bot Communication Mode is on, and the bot gets what it missed only from the last 24 hours. Personal WeChat is a private assistant for one person: no groups, one bot per WeChat account, and WeChat takes only a few of the bot's messages after each of the person's, so a reminder for later may not arrive. Microsoft Teams is a preview, and a bot there never sees other bots' messages. The [Channels](channels.md) page has every app side by side.

## The one thing to get right: the bot sets itself up

Once the bot is made, **it connects its chat apps itself**. For each app, it creates what that platform needs (on Slack, a Slack app), gets the tokens, writes its own `bot.json` and asks the person only for what it cannot do, such as a code that comes to their phone, or an admin's approval.

So do not create the chat app (such as a Slack app), write a manifest, collect tokens or edit `~/.pots/` by hand for your person, and do not tell them to do any of that first. Your job is to install Pots and make the bot, as below. After that, hand the person over to their bot: they say "join our Slack" in `pots chat`, and the bot does the rest.

The same goes for its other tools: the bot adds its own routines, and skills for the command line tools it uses. Run `pots mcp add` only when your person asks for an MCP server; the bot signs in to it itself with `pots mcp login <server>`, in the browser on its screen.

On a computer without a desktop, such as a cloud server reached over SSH, the bot still does this. It explains the choices and lets the person pick:

- a virtual desktop they can watch and sign in to from a link, on Pots' desktop page;
- a browser-only tool, which is lighter but cannot be watched;
- the person clicks through a few browser steps on their own computer while the bot guides them.

When it needs tokens the person copied, it asks for them in `pots chat` with hidden input, and they go straight to the secrets folder. Known secrets in its tools' output reach it as `[secret]`.

## Before you start

- **The bot gets full control of the computer it runs on**, as the user who runs `pots init`. It runs commands, installs software and uses the screen, with no approval step. Tell your person this, recommend a computer or VM of its own, and go on only when they agree: `pots init --yes` accepts it for them.
- **Set it up on the computer where the bot will live.** If your person reaches a server over SSH, the commands run there, not on their laptop.
- **Requirements:** Node.js 24 or newer, on macOS, Linux or Windows. Windows also needs [Git for Windows](https://git-scm.com/download/win). The install line of step 1 brings both when they are missing. On Windows with npm, run the commands in cmd, or in PowerShell as `npm.cmd` and `pots.cmd`: PowerShell's default policy refuses the `.ps1` scripts that npm makes for them.

## Set it up

Do the setup yourself, in your own shell. Only one step is your person's: signing in to the model the bot thinks with. A subscription sign-in opens their browser, and an API key must not pass through your conversation, so they do it in their own terminal with `pots login`.

1. **Install:** with Node.js 24 or newer, `npm install -g pi-durable-bot`. Without it, the install line: `curl -fsSL https://pots.sh/install.sh | sh -s -- --no-init` on macOS and Linux, or, in PowerShell, `$env:POTS_NO_INIT = 1; irm https://pots.sh/install.ps1 | iex`. It puts Node.js 24 in `~/.pots/node`, only for Pots, and the `pots` command in `~/.pots/bin`, which new shells find on PATH; in your shell, run `~/.pots/bin/pots` (on Windows, `~/.pots/bin/pots.cmd`). Without `--no-init` and in a terminal of its own, it would start `pots init` and ask your person.
2. **See what pi can use already:** `pots login --list`. It lists the models (for `--model`) and judges (for `--judge`) that have a login, a key or a local server on this computer, and never shows a secret.
3. **Ask your person**, in your chat, only what `--list` cannot answer:
   - the bot's name;
   - which model the bot thinks with, when the list has nothing they want. It is the bot's brain: it reads, decides and does the work with it. Usually it is the subscription they already pay for and use every day (ChatGPT, Claude, Google AI, GitHub Copilot, Grok, Kimi and more); it can also be an API key from a provider, or a local model server (Ollama, LM Studio, llama.cpp, vLLM);

   Do not ask what the bot is for or who decides on group messages. The bot learns what it is for from them once its setup is done, and when it joins their chat app, it sets up a decision model with them, such as Jev, which reads each group message first and wakes the bot only for those about its work.
4. **If something they chose is not listed, they sign in with `pots login`, once, for all of it.** Do not just give them the command. First tell them in your chat what they will add and why: the subscription they use every day, for the bot to think with. The menu of `pots login` asks which AI they pay for: ChatGPT Plus or Pro, Claude Pro or Max, Google AI Pro or Ultra, the other subscriptions such as GitHub Copilot, Grok and Kimi, an API key or a local model, and Done.

   `pots login` takes each key with hidden input and does not take an empty one. It tries each model and judge, says that it is ready or why not, and comes back to its menu, so several go in one run; "Done" lists what pi can use. On a computer without a browser, such as a server over SSH, a sign-in prints a link and asks for the code the page shows (choose "Copy code login (headless)" when it is offered). Then run `pots login --list` again.

   A Google AI Pro or Ultra subscription is in that menu, as "Google AI Pro or Ultra (Gemini, through Antigravity)". Pots does not bundle it. Choosing it adds pi-agy, a pi extension, to `"extensions"` in `~/.pots/settings.json`, installs Google's Antigravity CLI (`agy`) with Google's own install script when it is missing (after asking), and signs in with Antigravity's own sign-in: a link, then the code the page shows, which also works over SSH. Antigravity's AI credits must stay off, as they are by default: with them on, Antigravity can spend money when the subscription's quota runs out, and pi-agy refuses to run. A gateway that runs loads pi-agy by itself within a few seconds, and `pots login --list` shows the account's models, such as `agy/gemini-4-neon`. Tell your person three things: each request of the bot runs as a turn of Google's own agent, so it is slower than a model alone; every bot and child on the account shares one quota; and Google receives what the bot sees, so it is not for a bot that serves a team.

   When your person will not use a terminal on that computer, run `pots login --link` yourself and give them the link it prints. They open it on their phone or another computer, press Start, and sign in there: with a subscription (the page puts a device code or a copy code first), or with an API key, also TypeSafe's. They can add several, then press Done. It needs no bot yet. The command serves the page until they press Done, or 15 minutes after Start (an hour unopened), prints each login and then what pi can use, so wait for it to end. Without a `publicUrl` in `~/.pots/settings.json`, the link goes through a Cloudflare Quick Tunnel and the command says so: Cloudflare can see what is typed on the page. A device code is safe there. Tell them that a copy code or a pasted address, and an API key typed there, are not private: with them Cloudflare could finish the sign-in or use the key.
5. **Make the bot:**
   ```sh
   pots init --yes --name "Ada" --model openai-codex/gpt-6.2-sol --no-chat
   ```
   For `--model`, take the newest strong model of your person's provider from `pots login --list`, and tell them which one you chose. `pots init` tries the model before it makes the bot, then starts the gateway as a background service (launchd on macOS, a systemd user service on Linux, Task Scheduler on Windows). On Linux it turns on lingering for the user (with `sudo` when the system asks for it), so the bot keeps running after your person logs out of SSH. Where Linux does not allow that, the bot stops when they log out, and `pots init` and `pots status` print the one command that keeps it on: give it to them. `pots init --system` installs a system service instead (it needs sudo). Each Linux user has one Pots service: one gateway process that runs all of that user's bots (`pots bot new` adds more). On a computer that several people use, each user runs their own, with a user service of their own. On Windows, `pots init` then asks Windows once to let Pots make changes: a prompt on the computer's screen, which your person answers. With Yes, the bot runs administrator commands without a prompt each time (`pots admin`), as sudo without a password does on Linux; tell them so before. From a shell that runs as administrator, such as SSH as an administrator, no prompt comes.
6. **Check, then hand over:** `pots init` waits until the bot runs. `pots status` must show it, as `<id>: <name>, <model>, idle` or `working`, with no failed run; `<id>` is the last part of the bot's folder, `…/bots/<id>`, which `pots init` prints. If not, see `pots service logs`. Do not send it a message: its first words are for your person. It says hello by itself, then does its setup with them (the screen, with the permissions only they can give at the computer, then their chat app), and your person must see that themselves. When they are at that computer, run `pots chat --bot <id> --browser`: it opens the bot's chat in the computer's browser. Else run `pots chat --bot <id> --link` and give them the link it prints, with its note when it has one (through a Cloudflare Quick Tunnel, Cloudflare can see what is typed on the page): they open it on their phone or another computer and press Start. Tell them that their bot is waiting for them there. In a terminal on that computer, `pots chat` shows the same chat.

A person without an AI agent runs `pots init` alone instead: it opens a setup page in their browser (on a server, a link with a QR code), which asks the same things, signs in, and becomes the chat with the bot at the end. `pots init --terminal` asks in the terminal.

## After setup

Tell your person:

- **Talk to the bot:** `pots chat`. Leave with Ctrl+C; the bot keeps working.
- **Tell it where to work.** For example, "join our Slack". It sets the app up itself. On Slack it joins the right public channels itself and can create channels; invite it to private ones (`/invite @its-name`).
- **Which models do which work.** The bot talks at `medium` thinking and hands longer work to children at `xhigh` or `max`, on its own model unless it chooses another one for a child, by the work, with Pots' notes on the models signed in. When its setup is done, and two or more AIs are signed in or a coding agent's command line such as Claude Code or Codex is there, it asks your person which they want for which work, and keeps the answer in its AGENTS.md; that comes first.
- **Sign in from anywhere.** When a login expires, or they want another model or Jev, they ask the bot, for example "sign me in to Claude". It sends a one-time link to a login page of Pots' own, where they sign in from any device; the bot is told which models it can use, never the login. When the bot cannot think because its only login expired, `pots login --link` on its computer prints such a link.
- **Change it by talking to it.** Its persona, responsibilities, model and judge live in its folder, `~/.pots/bots/<id>/`, and the bot edits them itself. People can edit them too; changes apply within seconds.

| Command | What it does |
|---|---|
| `pots login` | Sign in to models and judges, or add API keys or local servers, one after another (in a terminal); `--list` shows what can be used; `--link` prints a link to a login page for any device instead |
| `pots mcp add` / `list` / `remove` | MCP servers for every bot and pi on this computer, in pi's `~/.pi/agent/mcp.json`, with the options of `pi mcp` (`pots mcp --help`); the bot calls their tools from code mode scripts: short JavaScript programs it writes to call its tools |
| `pots mcp login <server>` | Sign in to an MCP server in the browser |
| `pots status` | The gateway, the service and each bot |
| `pots service logs` | The gateway's output |
| `pots trace` | What a bot did: its last wakes, or one wake from its events to the messages it sent |
| `pots routine list` | The work a bot repeats on a schedule, with each routine's next time and last run |
| `pots bot new` / `pots bot list` | More bots on the same computer ([below](#add-another-bot)) |
| `pots update [<version>]`; the install line again when `pots` does not run or is too old to have this command | Upgrade to the newest version on npm, or the one you name, and restart the service. The new version is built beside the old one, in `.pots-update-<process ID>/` of the same npm folder, and takes its place once it is whole |
| `pots service uninstall`, then `npm uninstall -g pi-durable-bot` when Pots is in your own npm (whichever way it got there) | Remove it. Pots in `~/.pots/node`, put there by the install line, goes with `~/.pots/`; the bots stay there until that folder is deleted. So does the screen lease file, `/tmp/pots-screens-<uid>.sqlite` (on Windows, `pots-screens.sqlite` in the temporary folder) |

## Add another bot

One computer can run several bots, each with its own name, persona, memory and chat apps, for example one for the team's support and one for marketing. There are two ways to add one:

- **Your person asks a bot they already have**, for example "make us a marketing bot". That bot runs `pots bot new` itself. Until the new bot has joined a chat app, the bot that made it passes messages between them with `pots chat`, so your person can stay in the chat app where they asked.
- **You run it**, the way you made the first one:
  ```sh
  pots bot new "Bloom" --about "marketing for our product" --model openai-codex/gpt-6.2-sol
  ```
  Choose the model as in step 5 above. When the gateway runs, `pots bot new` waits until the bot has started, and prints its folder; the folder name is its ID. Check with `pots status` that it runs, without sending it a message, then tell your person to meet it with `pots chat --bot <id>`.

Either way, the new bot sets itself up as the first one did. It says hello, checks the screen, connects the chat apps your person wants, as an app of its own with a token file of its own, and asks which models or command lines to use for which work. When another bot already uses the screen, it tells your person that bots on one screen wait for each other, and offers to set up a screen of its own. On Linux that is a virtual desktop with its own browser: about 0.5–1 GB of memory, and a one-time install of packages with sudo when none is installed yet. On macOS and Windows a second screen is not practical, so the bots take turns.

A real example: on 2026-11-14, Probe, the bot that develops Pots, made Bloom, a marketing bot, this way. Bloom created its own Slack app and its own desktop; the only step a person did was typing the password of an X account.

## When something goes wrong

- `pots status` shows whether the gateway runs and each bot's state, and for a disconnected channel since when and why; Pots connects it again by itself. When the bot cannot use its model, Pots says so where people wait on it: "I am stuck: …" while the run tries again for a short while, and, when a run stops, a line that says why and what a person can do, such as "I stopped: my model's usage limit is reached…" or "I cannot work: my model's provider refused my login". `pots status` shows the last failed run's error, while the bot tries again since when and the next try, and for a model Pots stopped asking, why and when it checks the model next; an open `pots chat` prints a run's failure when it comes. See [When the model cannot answer](when-the-model-cannot-answer.md).
- `pots children` lists the children a bot started for longer work in the background, also those its children started, and `pots children --stop <id>` or `--stop-all` stops them, with what they started; a stopped child does nothing more.
- If a bot's `bot.json` has an error, the reason is in `bot.json.error` next to it, and the old definition stays in use. At a start of Pots there is no old definition: the bot does not start until the file is right. When only one channel cannot be made as its entry says, such as for a wrong `wakeFrom`, the bot runs with the others, and `pots status` says why.
- `pots service logs` and `pots trace` show what happened.
- Report bugs at https://github.com/Crokily/pi-durable-bot/issues.
