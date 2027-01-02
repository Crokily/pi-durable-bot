# Pots verification map

This folder is the maintained list of every feature a person can reach in Pots, with how to drive each one with verify-pots and on which surfaces. Read the index, then use the feature's file as the recipe. A proof that drives one entry point is incomplete when the file lists others.

## Baseline preconditions

- `verify.ts` below means `node .agents/skills/verify-pots/verify.ts`, run from the root of the checkout under test.
- Start a run with `verify.ts up <id>`. It starts a fake model and a gateway with one bot, `coworker` (name Coworker, model `fake/coworker`, judge `off`, thinking `off`) on the test channel. Then `verify.ts doctor <id>` must print `ok` on every line.
- On this shared computer, set `POTS_HEAVY_LOCK` so runs and npm installs wait for each other.
- `<home>` is the `home` that `up` prints (the run's POTS_HOME). `<run dir>` is its parent. `<bot>` is `<home>/bots/coworker`. `<evidence>` is `.verify/<id>/`.
- Drive only what this run started. The `pots` on PATH, `~/.pots/` and `pots.service` belong to the person and their live bots.

## Driving conventions

- A person writes on the test channel with `verify.ts say <id> <place> <person> <text>`. A place named `dm-...` is a DM, `group-...` a group, any other name a channel. `@bot` in the text mentions the bot. A person presses a button of the bot's message with `verify.ts press <id> <place> <person> <message id> <button>`, such as `once:choice:2`.
- A person edits, deletes, reacts or joins with `node scripts/test-platform.ts <run dir>/platform edit|delete|react|join ...` (verify.ts writes only messages).
- `verify.ts pots <id> <args>` runs the checkout's `pots` as the bot's shell does (`send`, `wake`, `routine`, `page`, `form`, `children`, ...). Use it to test a mechanism. Use a model script when the step is that the agent reaches it.
- `--bot <bot>` on `say`, `press`, `platform`, `db` and `wait` serves another bot of the run (several-bots.md). A text `-` comes from stdin.
- The fake model's default script answers each wake with one `send` of `ack: <the wake's first line>` to the wake's first place, and as a judge says yes only to messages about pricing. For other behavior, write a script (default export `(request, key) => reply`, as `journeys/burst-sends.ts`) and pass `up <id> --script <file>`. A reply is `{text}`, `{call: {name, arguments}}`, `{calls: [...]}` or `{fail: {status, message, headers}}`. Helpers such as `isChild`, `isPing` and `coworker` are in `test/support/fake-model.ts`.
- `verify.ts pots` gives no terminal and stops a command after 120 seconds. For a question in a terminal, or a command that waits longer, use a shell of the run: `eval "$(node .agents/skills/verify-pots/verify.ts env <id>)"`, then `node <checkout>/src/cli/pots.ts <args>`, inside `tmux new-session -d -s <id>-tty` with `tmux send-keys` and `tmux capture-pane -p`. That tmux is the run's own server, which `down` stops: run every `tmux` command in a shell of the run.
- Links to the bot's pages (page, password, login, desktop, chat for another device) use `publicUrl` in `<home>/settings.json`, else a Cloudflare Quick Tunnel. For a local link, read the port from `verify.ts pots <id> status` (`pages: port <N>`) and add `"publicUrl": "http://localhost:<N>"` there. With `127.0.0.1` in it, the links for this computer only (`chat --browser`, the setup page), which are at that address, answer 403. Keep the other keys: without `pagePort`, the port and so the links can change at the next start.
- A browser journey is a file of yours with a default export that takes a `Journey` (see `browser.ts`). Run it with `verify.ts browser <id> <journey.ts> [--engines chrome,firefox,webkit] [--width 390 --height 844]`. Pass a link in an environment variable the journey reads, such as `LINK=<url>`. Prefer roles and visible names.
- A run cannot reach the person's service manager: its `XDG_RUNTIME_DIR` is its own, and its `PATH` starts with `bin/`, where `systemctl`, `journalctl`, `sudo` and the like refuse. `verify.ts pots <id> service ...` is refused in every form; in a shell of the run or the bot's commands, `pots service` reaches only those stand-ins. Never run the install line or `pots` outside a run's environment: both reach the person's live `pots.service` and `~/.pots`.
- End every run with `verify.ts down <id>`. Copy what you need from `<home>` (memory, pages, secrets checks, `setup/setup.sqlite`, `terminal/platform.jsonl`) into `<evidence>` first. `down` deletes the home.

## Proof and skip reporting

- Capture the person's action and the result they see, with platform records (`verify.ts platform <id> --save <name>`), `verify.ts slack <id> history --save <name>`, screenshots and the `journal.jsonl` of each journey, `screen <id> shot <name>`.
- Capture the side effect too, with rows of `bot.sqlite` (`verify.ts db <id> "<SELECT>" --save <name>`), model requests in `<evidence>/model.jsonl` (kind `agent`, `judge`, `child` or `ping`, the model ID, each image's type and bytes, the last user message, the reply), `<evidence>/gateway.log` lines (`wake`, `judge`, `timer fired`, `routine started`, `channel connected`), `verify.ts pots <id> trace` and `status`. `gw_events` also has a row of kind `connection` each time a channel connects or disconnects, the test channel too: name the kinds you count.
- Wait on a state with `verify.ts wait <id> --sql "<SELECT>"` or `--log "<message>"`, never a fixed sleep.
- Mock only the model provider (the fake model). No test-only endpoints or internal setters.
- Never print a secret value. Check a secrets file with `grep -c '^KEY='`.
- Report each sub-feature as verified, failed or skipped, with the surface and the entry point used. A skip names the unmet precondition and what covers it elsewhere (a `test/*.test.ts` file, GitHub CI). A vitest run against a fake platform is not a verification on the real platform.
- A pull request's own CI does not run the real installs, the jobs `install` and `install-script`. They run on main after each merge, before each release, and on request: `gh workflow run ci.yml --ref <branch> -f mode=install`. When a skip points at them, name the run on the commit you verify, or say that there is none.
- `down` keeps `<evidence>` with `gateway.log`, `model.log`, `model.jsonl`, a copy of `bot.sqlite` and `platform.jsonl`, `browser/` and your saved files.
- Secrets reach a run only from files in `~/.pots/secrets` (as `slack <id> app-create` does), never as a `verify.ts` argument you would have to print.

## Feature entry contract

Each feature file starts with an H1 and one paragraph of user-visible behavior, then a line `**Surfaces.** Verifiable here: ... Not reachable: ...`. It then has exactly four H2s in this order.

1. `Sub-features` lists short IDs, one line each.
2. `How to get to it (user POV)` lists every entry point a person uses.
3. `Driving it with verify-pots` starts with `Preconditions:`, then labeled bullets that pair the person's action with the exact command and the observable result.
4. `Gotchas` lists traps that waste or invalidate a run.

Keep implementation details out. Name only user paths, stable handles, required state, commands and observable proof. Where verify.ts has no command for a step, write the exact manual step and say that the CLI lacks it.

## Features

| Feature file | Verifiable here | Not reachable here |
|---|---|---|
| [install-line.md](install-line.md) | `install.sh --no-init` in a throwaway HOME, Linux arm64 | the line with `pots init` and the service, the update run, macOS, Windows, `install.ps1` (CI) |
| [web-installer.md](web-installer.md) | setup page in headless Chrome, Firefox, WebKit, desktop and phone width | real phone, subscription sign-in, the computer's own browser |
| [init-terminal.md](init-terminal.md) | `pots init` with flags, or in tmux, with the run's gateway up | the service step, `--system`, Windows' admin prompt (CI) |
| [chat-apps.md](chat-apps.md) | test channel, Slack, Discord, Feishu, email (AgentMail), Telegram (the bot's side), a channel that cannot connect or cannot be made, a `bot.json` with an error | a person on Telegram, Teams, WeChat, WhatsApp, iMessage, the bot's own browser setup |
| [messages.md](messages.md) | test channel, terminal, a private Slack channel, email; Telegram sends and edits; Discord and Feishu with a person by hand | a person on Telegram, Teams, WeChat, WhatsApp |
| [buttons-forms.md](buttons-forms.md) | the test channel's choices and presses; Discord with clicks in the shared desktop's Chrome; Slack and Telegram buttons posted | Slack and Telegram clicks, Teams, WhatsApp, Feishu clicks |
| [files.md](files.md) | test channel in, chat page upload, Slack and Telegram out | Telegram in, Teams, WeChat, WhatsApp, phone file pickers |
| [schedule.md](schedule.md) | Linux, any channel, real clock | a computer asleep or off (a stopped gateway stands in) |
| [children.md](children.md) | Linux with the fake model | a real model choosing children's models |
| [model-outage.md](model-outage.md) | fake model failures, lines on test channel, terminal, Slack | real provider limits and headers |
| [pages.md](pages.md) | five pages in headless browsers, loopback or Quick Tunnel, in English and Portuguese; desktop on a run-owned Xvnc | real phone, subscription sign-in, shared desktop, macOS and Windows VNC |
| [meetings.md](meetings.md) | a page that stands in for Meet, with a model script; a real Google Meet call with a real model: in, hear, see, speak, present, stop, restart, retention | a Google Workspace's own rules; the voices of macOS and Windows |
| [memory.md](memory.md) | memory files, index, tidy, turn page with model scripts | a real model's choice of what to keep |
| [wake-judge.md](wake-judge.md) | `judge: main`, `steer`, a place too long for the judge and `wakeFrom` on the test channel, Slack | real classifiers (Jev, OpenCode, llama.cpp) |
| [service.md](service.md) | `pots status`, gateway stop, crash, restart, upgrade on one home, the release notice, `pots admin` refusing on Linux | `pots service` here, the bot's own update, launchd, Task Scheduler, systemd `--system` (CI), `pots admin` on Windows |
| [mcp.md](mcp.md) | `pots mcp add`, `list`, `remove` on the run's pi folder; a model script's `codemode` call; an app's call through the bot's socket | `pots mcp login` with a real OAuth server, a real model choosing a tool |
| [several-bots.md](several-bots.md) | several bots in one run's gateway, terminal and test channel | two bots of one run on Slack |
| [chat.md](chat.md) | `pots chat -m`, `pots chat` in tmux, chat page in headless browsers | real phone, macOS and Windows terminals |

## Runs that proved this map

Linux arm64, 2026-12-19, 2026-12-22 (`up-`), 2026-12-26 (`g26-`) and 2027-01-02 (`g02-`), evidence in `.verify/<run>/` of the checkout that ran them, or where `POTS_VERIFY_EVIDENCE` pointed (not committed), each with a `README.md`.

| Run | Feature | Commit | Surfaces | Result |
|---|---|---|---|---|
| `i232-before` | web installer, first step | 8fdc339^ | headless Chrome 159, Firefox 162, WebKit 27.2; 1280x800 and 390x844 | Firefox and WebKit 403 (`Origin: null`), Chrome passes |
| `i232-after` | web installer, first step | 8fdc339 (#260) | the same | all pass |
| `r183-before` | routine wake left pending at a crash | 55e77da | test channel, real clock | two wakes after the start |
| `r183-after` | the same | 6815794 (#183) | the same | one wake |
| `s99-before` | order of sends to one place | 7d39bbb^ | real Slack DM, Slack web in Chrome | 3 of 4 bursts out of order |
| `s99-after` | the same | 7d39bbb (#99) | the same | in order |
| `tg-connect` | Telegram connect | b3b42c7 | real Telegram | connects; messages need a person's /start |
| `tg-bot` | Telegram: the bot's send, edit, buttons, a post by the General topic's address, a file; cleanup | c51909d + this skill's fix round | real Telegram, test group TEST | all posted as Telegram returned them; down deleted all 4; no token in the evidence |
| `up-gaps` | a second bot on another model, a long text, an image for the judge, OAuth sign-ins, a VNC password | 2c32cc1 + the skill's upkeep | test channel, login page in headless Chrome | Helper answers on `fake/named`; 300,000 characters logged; the judge's line has the PNG's 23,249 bytes; only Rotating is replaced |
| `up-newer` | an upgrade on one home | f31987c, then 2c32cc1 | test channel | 0.9.9, then 0.9.10; a DM answered on each |
| `up-slack`, `up-slack2` | Slack with the test person: mention, burst, thread, file; posts elsewhere | 2c32cc1 + the skill's upkeep | real Slack, private channel | answered, in order; a DM, another channel and a person's token refused; apps deleted, channel archived |
| `up-rest`, `up-key` | the judge on Slack, two bots in one place, a refused key | the same | real Slack, test channel, login page | judged 0.1 and 0.9; each bot hears the other; `The provider refused this key` |
| `g26-all` | 10 bots in one run: messages, time, children, memory, judge, model outage, a channel that is down, pages, chat, sign-ins, a stand-in call; Slack and Telegram | 4dfddfc + this skill's upkeep | test channel, real Slack and Telegram; Chrome 159, Firefox 162 and WebKit 27.2 at desktop and phone width | all as the map says; three bots' channels that could not connect were named in `pots status`, and each bot woken once |
| `g26-serv`, `g26-rel`, `g26-late`, `g26-rc` | an upgrade on one home, a crash, the logout line; the release notice; late routines; a crash just after a routine's time | 1e3e1cd, then 4dfddfc | test channel, a registry of the run's own | 0.9.11, then 0.9.12, nothing answered twice; one notice; one run for the times that passed; one wake |
| `g26-init`, `g26-mem` | web and terminal setup, `bot new`, a bot that makes a bot; what the prompt says of the memory's files | 4dfddfc | setup page in the three browsers at both widths, tmux | bots made and answering; a missing file and an unlisted one are named |
| `g02-all` | 12 bots in one run: messages, choices and presses, Slack, Telegram, outage with 9 tries and a fallback, channels that cannot connect or be made, `bot.json` errors, time, children for a thread and from an app, memory, MCP from an app, judge with `steer` and a long thread, pages in Portuguese, a stand-in call | 5d932a9 + this skill's upkeep | test channel, real Slack and Telegram; Chrome 159, Firefox 162 and WebKit 27.2 at desktop and phone width | all as the map now says; after a crash, the Quick Tunnel twice had no address in 60 s, which `g02-qt` did not show again |
| `g02-up` | an upgrade from 0.9.16: `look`, `notes.md`, the release notice, a DM while down, a crash, a tidy that fails, the logout line | ad07f22, then 5d932a9 | test channel, a registry of the run's own | `look` and `look-whole` as #452 made them; one notice; each answered once; the failed tidy woke nobody |
| `g02-init`, `g02-qt`, `install` | setup page with a refused try, `pots init` and `bot new` refusals, a bot that makes a bot, tmux, the proxy; a fresh Quick Tunnel link; the install line twice | 5d932a9 | setup page in the three browsers at both widths, tmux, real Cloudflare, a throwaway HOME | as the map says; the link came after 46 s with its `note` |
| `g02-fix` | the 12,000-character list, a child through a crash, the tidy's note through a crash | 5d932a9 + this skill's upkeep | test channel | refused at 12,001; the child's command outlived the crash; the note came once |
