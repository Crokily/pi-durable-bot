---
name: verify-pots
description: Prove a Pots (pi-durable-bot) change works as a person sees it. Starts a real, isolated gateway from any checkout or old commit, with a scripted model, and drives it through the test channel, real Slack, headless Chrome/Firefox/WebKit, phone widths and the shared desktop's Chrome, keeping screenshots, platform history, DB rows and model requests as evidence. Use it before you call a change done, to reproduce a bug on the commit before its fix, or when someone asks "does it really work".
---

# verify-pots

One CLI, `verify.ts`, in this folder. Every command takes a run ID; a run is one isolated Pots: its own `POTS_HOME`, pi folder, `HOME` and `XDG_RUNTIME_DIR` under `/tmp/pots-verify/runs/<id>/` (`$POTS_VERIFY_ROOT`), a fake model (`test/support/fake-model.ts`, the provider boundary) and a real `pots start` gateway. Evidence goes to `.verify/<id>/` in this repo (gitignored, `$POTS_VERIFY_EVIDENCE`) and stays after `down`.

What keeps a run apart from this computer's own Pots, in the CLI and not only in these words:
- Every process of the run starts with `POTS_VERIFY_RUN=<run folder>` in its environment and passes it on. `down`, and the lease when it lets go, stop every process that has it: the gateway, the model, whatever the bot's commands left running, and what those start while they stop, until none is left.
- A tmux that the run's shell or the bot starts is a server of the run's own (`TMUX_TMPDIR` is the run's runtime folder), not the one every other process of this user shares.
- `--env` cannot set the variables that isolate the run (`POTS_HOME`, `HOME`, `PATH`, `PI_CODING_AGENT_DIR`, `XDG_*`, `DISPLAY`, the user bus). Its values stay in the run's state, never in `run.json`.
- The run's `PATH` starts with its `bin/`, where `systemctl`, `journalctl`, `loginctl`, `systemd-run`, `launchctl` and `sudo` refuse. So the bot's own commands and a shell of the run reach no service manager, and `verify.ts pots <id> service` is refused.
- Run IDs are one path segment, and `--save` names and screenshot names stay inside the run's evidence folder.
- On Telegram the run's bot wakes only for the test group, and every Telegram call of the run's processes that would change another chat is refused before it leaves this computer (`telegram-guard.ts`).
- The run's secrets are what Pots counts as secrets in its home's `secrets/` (Slack and Telegram tokens, what a password page saved), every `--env` value whatever its key, and the password of a URL among them. Like Pots, it leaves out values under 8 characters or with fewer than 4 different ones: masking those would hit other text. Everything `verify.ts` prints on a run, also the command lines of the processes `down` stops, shows them as `[secret]`. `down` takes them out of every evidence file, as they are, JSON-escaped or URL-encoded, and fails if one is left. The browser journal shows page link tokens as `[link]`.

```sh
V=".agents/skills/verify-pots/verify.ts"   # from the repo root; Node 24
node $V help
```

What to drive for each feature, and on which surfaces it can be verified: [features/README.md](features/README.md). Read the feature's file before you drive it; a proof that skips an entry point the map lists is incomplete.

## Launch

1. Pick the code. The current checkout runs by default. For an old commit (the commit before a fix): `node $V checkout <commit>` prints a ready worktree path (`/tmp/pots-verify/src/<sha>`); pass `--deps-from <a checkout with nearly the same package-lock.json>` to copy its packages and install only the difference.
2. Start: `node $V up <id> [--repo <path>] [--script <model.ts>] [--env KEY=VALUE]... [--bot-json '<json>'] [--no-bot] [--look]`.
   - One bot, `coworker`, with the test channel (`test`, a platform file) and model `fake/coworker`. `--bot-json` merges into its bot.json (more `channels`, `settings`, `judge`). `--no-bot` starts a gateway with no bot, as a fresh install has (the setup page).
   - The model answers each wake with `ack: <first line>` in the wake's place, unless `--script` names a module whose default export maps a `FakeRequest` to a `FakeReply` (see `journeys/burst-sends.ts`).
   - Ready when `up` prints its JSON: the gateway printed `started` and, with a bot, `bot started`. A start that fails prints the reason and the log path.
3. On a computer shared with other heavy work set `POTS_HEAVY_LOCK=/tmp/pots-npm-test.lock` (this one is). `checkout`'s npm install holds that lock while it runs. A run holds it only while it is driven: `up` waits for it (`--lock-timeout <s>`, default 3600), and a lease process lets it go, stopping the run's processes, after `--idle <s>` (default 300) with no `verify.ts` command working on the run, or as soon as the `--driver <pid>` process (or `$POTS_VERIFY_DRIVER`) ends. A command counts for as long as it works, so a long `wait` or browser journey keeps the lock. The driver is a process that lives while you drive: your script, or your agent's own process. A shell that ends after each tool call (`$$` there) is not one. `gateway <id> start [--driver <pid>]` takes the lock again for a new lease, with that driver or none, and starts what the lease stopped; while the run holds the lock, `--driver` hands the lease to the new driver. A command that waits for the lock and ends before it comes leaves no lease behind. The lease's line in `gateway.log` says when and why it let go.

## Doctor

`node $V doctor <id>`: the checkout is still at the run's commit, the home is not `~/.pots`, the lock is held (or why the lease let it go), the fake model answers, the gateway is ours and `pots status` answers. Exit 1 when one fails. Run it first whenever anything looks off; never drive a run you did not start.

## Drive

- A person on the test channel: `node $V say <id> <place> <person> <text> [--thread <message id>] [--file <path>]`; a place `dm-<x>` is a DM, `group-<x>` a group, other names channels. What the bot posted: `node $V platform <id>`.
- The bot's own commands, as the bot or a person runs them: `node $V pots <id> <args...>` (the checkout's `pots`, on this home: `routine add`, `page link`, `trace`, `status`, `chat -m`).
- Stop and start the gateway on the same home: `node $V gateway <id> stop|start`; `kill` is a crash (SIGKILL), and `kill --at <unix ms>` crashes at that millisecond (`journeys/routine-crash.sh` uses it to crash just after a routine's time).
- A shell of the run's own (for `pots chat`, `pots init --terminal` in tmux): `eval "$(node $V env <id>)"`. It prints only `. <run folder>/env.sh`, a file with the run's environment, shell-quoted. Its tmux is the run's own server: run each `tmux` command (`send-keys`, `capture-pane`) in a shell of the run too.
- Wait for an observable, not a fixed sleep: `node $V wait <id> --sql "SELECT ... FROM gw_messages WHERE ..." [--count n] [--timeout s]` or `--log "<gateway message>"`.
- Pages in browsers: `node $V browser <id> <journey.ts> [--engines chrome,firefox,webkit] [--width 390 --height 844]`. A journey is a default-exported function of `{ page, engine, setupLink, shot, note }` (`journeys/setup-first-step.ts`). Chrome is the installed Google Chrome, Firefox and WebKit are Playwright's; each engine records a video and logs every POST with its status and Origin.
- Real Slack: `node $V slack <id> app-create` makes a Slack app for this run's bot with the manager token in `~/.pots/secrets/slack-probe-manager.env` (or `$POTS_VERIFY_SLACK_MANAGER`; the manifest is this repo's `skills/slack-channel/slack-app-manifest.json`, also for an old checkout) and adds the `slack` channel; the bot connects within seconds (`wait <id> --log "channel connected"`). Then `slack <id> dm <text>` writes to the bot as the manager's person, `slack <id> history --save <name>` reads the DM in Slack's order.
- Real Telegram: `node $V telegram <id> connect [--chat <chat ID>]` gives the run's bot the Telegram channel with the test bot's token from `~/.pots/secrets/telegram-test.env` (or `$POTS_VERIFY_TELEGRAM`), for one test group where the test bot is an admin: `--chat`, or `TELEGRAM_TEST_CHAT` in that file. A person's private chat is refused. The bot wakes only for that group (`wakeFrom`): a message that waits for the test bot from anyone else is logged without its text. It posts there as it would: `pots <id> send telegram:#<chat ID> ...`, and `pots <id> call telegram <method> <json>` for edits, buttons and files; a call that would change any other chat gets a 403 from the guard. Its log (`gw_messages`) has each post as Telegram returned it. `telegram <id> cleanup`, and `down`, delete every message the bot posted, as the guard noted them and as the log has them. The Bot API cannot write as a person, so a person's message, click or reply needs a person. One run at a time per test bot: two gateways cannot both poll it.
- Eyes on a real app: `node $V screen <id> open <http(s) url>` opens a window of its own in the shared desktop's signed-in Chrome (DISPLAY=:0): an app window, one page and no tabs, so a link that anyone else opens in that Chrome never lands in it. The window first shows a local page titled with a tag that only this command knows; the command finds the window by that title, then the page goes on to the URL. `screen <id> shot <name> [--window <id>]` saves one of the run's windows, and `screen <id> close` closes them as a person does (the window manager's close, with `wmctrl`), so Chrome closes their pages too; it fails if a page asks to stay. Other agents use that screen: take it briefly.

## Evidence

A proof shows the action and the state it led to, as a person and the platform see it: the platform's history (test platform file, Slack history), screenshots, and the side effects in `bot.sqlite` (`gw_messages`, `gw_outbox`, `bot_wakes`, `bot_timers`, `bot_routine_runs`). `.verify/<id>/` gets:

- `run.json` (checkout, commit, flags without `--env` values), `gateway.log` (every line the gateway printed), `model.jsonl` (each request's kind, `agent`, `child`, `ping` or `memory`, its last message and the scripted answer; memory passes and tidies go to a `--script` too), `model.log`
- what you save: `db ... --save`, `platform ... --save`, `slack ... history --save`, `screen ... shot`, `browser/<engine>-<width>/` (screenshots, `video.webm`, `journal.jsonl`, where page link tokens show as `[link]`), `browser/summary-<width>.json`
- at `down`: `bot.sqlite` (a copy) and `platform.jsonl`

Drive the real user path: a person's message, a click, a `pots` command the bot would run. Do not write rows into the bot's tables or call internal endpoints to make a state; when a state is hard to reach (a crash at a given moment), reach it with the gateway commands (`kill`) and say how. Write a short `README.md` in the evidence folder: what you ran, at which commit, what you saw, pass or fail.

## Cleanup

`node $V down <id>` first stops the gateway, then every other process of the run: the model, the lease (so the lock is free), and what the bot's commands left running (it prints those). Nothing posts or writes evidence after that. Then it deletes the run's Slack app and the bot's Telegram posts, closes its desktop windows, copies `bot.sqlite` and the platform file into the evidence, takes the run's secrets out of every evidence file and deletes the run folder. Every step runs also when one before it failed: `down` then names the failed steps (a Telegram message that cannot be deleted, a window that asks to stay, a secret left in a file), keeps them in `cleanup-failed.txt` in the evidence and exits 1. After `down` no server answers the run's page links, so the tokens in the copied `bot.sqlite` are dead. Without `/proc` (macOS), `down` stops only the processes it recorded. Run it after every run, also a failed one. `node $V list` shows runs left behind. Delete a person's messages you posted in a real app before `down` (`slack <id> cleanup`). Remove old-commit worktrees with `git worktree remove /tmp/pots-verify/src/<sha>` when done.

## Helpers

- `verify.ts`: run lifecycle, test channel, DB, `pots`, gateway, setup links. `browser.ts`, `slack.ts`, `telegram.ts`, `screen.ts`: the surfaces. `telegram-guard.ts`: loaded into every Node process of a run. Each command's usage: `node $V help`.
- `journeys/`: ready journeys and model scripts. Add one when a feature needs it, and list it in the feature's file.
- Not in the CLI yet: Discord, Feishu and email channels, a real model provider. Drive those by hand with the accounts in `~/.pots/secrets/` (never copy a token into the repo or the evidence) and record what you did in the evidence `README.md`.
