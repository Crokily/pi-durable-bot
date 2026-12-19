---
name: verify-pots
description: Prove a Pots (pi-durable-bot) change works as a person sees it. Starts a real, isolated gateway from any checkout or old commit, with a scripted model, and drives it through the test channel, real Slack, headless Chrome/Firefox/WebKit, phone widths and the shared desktop's Chrome, keeping screenshots, platform history, DB rows and model requests as evidence. Use it before you call a change done, to reproduce a bug on the commit before its fix, or when someone asks "does it really work".
---

# verify-pots

One CLI, `verify.ts`, in this folder. Every command takes a run ID; a run is one isolated Pots: its own `POTS_HOME`, pi folder and `HOME` under `/tmp/pots-verify/runs/<id>/`, a fake model (`test/support/fake-model.ts`, the provider boundary) and a real `pots start` gateway. Evidence goes to `.verify/<id>/` in this repo (gitignored) and stays after `down`.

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
3. On a computer shared with other heavy work set `POTS_HEAVY_LOCK=/tmp/pots-npm-test.lock` (this one is). `checkout`'s npm install holds that lock while it runs. A run holds it only while it is driven: `up` waits for it (`--lock-timeout <s>`, default 3600), and a lease process lets it go, stopping the gateway and the model, after `--idle <s>` (default 300) without a `verify.ts` command on the run, or as soon as the `--driver <pid>` process (or `$POTS_VERIFY_DRIVER`) ends. Pass your script's or shell's PID as the driver. `gateway <id> start` takes the lock again and starts what the lease stopped. The lease's line in `gateway.log` says when and why it let go.

## Doctor

`node $V doctor <id>`: the checkout is still at the run's commit, the home is not `~/.pots`, the lock is held (or why the lease let it go), the fake model answers, the gateway is ours and `pots status` answers. Exit 1 when one fails. Run it first whenever anything looks off; never drive a run you did not start.

## Drive

- A person on the test channel: `node $V say <id> <place> <person> <text> [--thread <message id>] [--file <path>]`; a place `dm-<x>` is a DM, `group-<x>` a group, other names channels. What the bot posted: `node $V platform <id>`.
- The bot's own commands, as the bot or a person runs them: `node $V pots <id> <args...>` (the checkout's `pots`, on this home: `routine add`, `page link`, `trace`, `status`, `chat -m`).
- Stop and start the gateway on the same home: `node $V gateway <id> stop|start`; `kill` is a crash (SIGKILL), and `kill --at <unix ms>` crashes at that millisecond (`journeys/routine-crash.sh` uses it to crash just after a routine's time).
- A shell of the run's own (for `pots chat`, `pots init --terminal` in tmux): `eval "$(node $V env <id>)"`. The run has its own `XDG_RUNTIME_DIR`, so nothing in it reaches the person's service manager, and `node $V pots <id> service ...` refuses.
- Wait for an observable, not a fixed sleep: `node $V wait <id> --sql "SELECT ... FROM gw_messages WHERE ..." [--count n] [--timeout s]` or `--log "<gateway message>"`.
- Pages in browsers: `node $V browser <id> <journey.ts> [--engines chrome,firefox,webkit] [--width 390 --height 844]`. A journey is a default-exported function of `{ page, engine, setupLink, shot, note }` (`journeys/setup-first-step.ts`). Chrome is the installed Google Chrome, Firefox and WebKit are Playwright's; each engine records a video and logs every POST with its status and Origin.
- Real Slack: `node $V slack <id> app-create` makes a Slack app for this run's bot with the manager token in `~/.pots/secrets/slack-probe-manager.env` (or `$POTS_VERIFY_SLACK_MANAGER`; the manifest is this repo's `skills/slack-channel/slack-app-manifest.json`, also for an old checkout) and adds the `slack` channel; the bot connects within seconds (`wait <id> --log "channel connected"`). Then `slack <id> dm <text>` writes to the bot as the manager's person, `slack <id> history --save <name>` reads the DM in Slack's order.
- Eyes on a real app: `node $V screen <id> open <url>` opens a window of its own in the shared desktop's signed-in Chrome (DISPLAY=:0), `screen <id> shot <name>` saves it, `screen <id> close` closes only the run's windows. Other agents use that screen: take it briefly.

## Evidence

A proof shows the action and the state it led to, as a person and the platform see it: the platform's history (test platform file, Slack history), screenshots, and the side effects in `bot.sqlite` (`gw_messages`, `gw_outbox`, `bot_wakes`, `bot_timers`, `bot_routine_runs`). `.verify/<id>/` gets:

- `run.json` (checkout, commit, flags), `gateway.log` (every line the gateway printed), `model.jsonl` (each request's last message and the scripted answer), `model.log`
- what you save: `db ... --save`, `platform ... --save`, `slack ... history --save`, `screen ... shot`, `browser/<engine>-<width>/` (screenshots, `video.webm`, `journal.jsonl`), `browser/summary.json`
- at `down`: `bot.sqlite` (a copy) and `platform.jsonl`

Drive the real user path: a person's message, a click, a `pots` command the bot would run. Do not write rows into the bot's tables or call internal endpoints to make a state; when a state is hard to reach (a crash at a given moment), reach it with the gateway commands (`kill`) and say how. Write a short `README.md` in the evidence folder: what you ran, at which commit, what you saw, pass or fail.

## Cleanup

`node $V down <id>` stops the gateway, the model and the bot's commands (its systemd slice), deletes the run's Slack app and closes its desktop windows, releases the lock, copies `bot.sqlite` and the platform file into the evidence and deletes the home. Run it after every run, also a failed one. `node $V list` shows runs left behind. Delete a person's messages you posted in a real app before `down` (`slack <id> cleanup`). Remove old-commit worktrees with `git worktree remove /tmp/pots-verify/src/<sha>` when done.

## Helpers

- `verify.ts`: run lifecycle, test channel, DB, `pots`, gateway, setup links. `browser.ts`, `slack.ts`, `screen.ts`: the surfaces. Each command's usage: `node $V help`.
- `journeys/`: ready journeys and model scripts. Add one when a feature needs it, and list it in the feature's file.
- Not in the CLI yet: Discord, Feishu, email and Telegram channels, a real model provider. Drive those by hand with the accounts in `~/.pots/secrets/` (never copy a token into the repo or the evidence) and record what you did in the evidence `README.md`.
