# `pots init` in the terminal

`pots init --terminal`, or `pots init` when the person chooses this terminal, asks in the terminal. The person accepts that the bot gets full control of the computer, chooses the AI (the ones ready on this computer first, then subscriptions, a key or a local server), and names the bot. It tries the model, makes the bot, starts it (in the gateway that runs, else as the background service) and opens `pots chat`. Flags answer the questions for scripts and AI agents. They are `--yes`, `--name`, `--model`, `--judge`, `--about`, `--no-chat`, `--no-service`, `--system`, `--link`. A second `pots init` names the bots already there and adds another.

**Surfaces.** Verifiable here: Linux, with flags or in a pseudo-terminal (tmux), with the fake model and the run's gateway up. Not reachable: the step that installs or restarts the service, `--system` (sudo), Windows' admin prompt, subscription sign-ins. GitHub CI runs `pots init` with the service after a merge or on request ([README](README.md#proof-and-skip-reporting)), in `scripts/install-test.ts` on Linux, macOS and Windows.

## Sub-features

- `init-consent` asks to accept full control; `--yes` accepts.
- `init-ai` lists the AIs and tries the chosen model; `--model` names it, and a model that does not answer is refused.
- `init-name` asks the name, `--name` gives it; the bot's ID comes from it. A blank name is refused.
- `init-proxy` the proxy of the terminal that runs init (`https_proxy`, `http_proxy`) is kept for the service, as `httpProxy` in pi's `settings.json`.
- `init-start` makes the bot and waits until the running gateway starts it.
- `init-chat` opens `pots chat` at the end; `--no-chat` ends instead.
- `init-another` with bots there already, names them and adds one more.

## How to get to it (user POV)

- Run `pots init --terminal`.
- Run `pots init` over SSH and choose this terminal.
- Run `pots init --yes --name "Ada" --model <provider/modelId> --no-chat`, as an AI agent does.

## Driving it with verify-pots

Preconditions:

- `verify.ts up <id> --no-bot`, then `verify.ts doctor <id>`. The run's gateway is up, so `pots init` uses it and leaves the service alone.

- **Scripted.** Make the bot with flags. Run `verify.ts pots <id> init --yes --name Coworker --model fake/coworker --judge off --no-chat > <evidence>/init.txt`. Exit code 0. The output names the folder `<home>/bots/coworker` and says the bot runs. `verify.ts pots <id> status` has `coworker: Coworker, fake/coworker, idle` or `working`.
- **It answers.** Run `verify.ts pots <id> chat --bot coworker -m hello --timeout 100`. The output ends with a line `Coworker: ack: [wake] DM ...`.
- **Interactive.** Answer the questions in a terminal. verify.ts has no terminal driver, so start the run's shell (README) in tmux with `init --terminal` as its arguments, then answer each question with `tmux send-keys -t <id>-tty ...` and read it with `tmux capture-pane -p -t <id>-tty`, each in a shell of the run (the session is on the run's own tmux server). The pane shows the consent, the AI list with the fake model marked ready, the model list, the name, then the chat.
- **Wrong model.** Run `verify.ts pots <id> init --yes --name Bad --model fake/nope --no-chat`. Exit code 1, with `fake/nope cannot be used: "fake" has no model "nope". It has: coworker, …`, and `verify.ts pots <id> bot list` has no `bad`.
- **Blank name.** `--name "   "` exits 1 with `Give it a name.`
- **Proxy.** Run `https_proxy=http://127.0.0.1:7890 node .agents/skills/verify-pots/verify.ts pots <id> init --yes --name Proxied --model fake/coworker --no-chat --no-service`. `<run dir>/pi/settings.json` has `"httpProxy": "http://127.0.0.1:7890"`.
- **Another bot.** Run the scripted line again with `--name Bloom`. The output names `coworker` as a bot already there; `verify.ts pots <id> bot list` lists both.
- **Proof.** `<evidence>/init.txt`, the tmux pane captures, `pots status`, and `verify.ts db <id> "SELECT kind, person, text FROM gw_events ORDER BY id" --save events.txt` for the bot's first words (they need a `--script` that answers a wake with `This is your first start`; the default one says nothing then).

## Gotchas

- Run `pots init` with the run's gateway up: it then leaves the service alone. With it down, init makes the bot, tries to install `pots.service` and fails: `systemctl` on the run's `PATH` refuses, as it would reach the person's live service.
- With `--no-service`, init makes the bot and ends without waiting for it, also when the gateway runs.
- `verify.ts pots` gives no terminal. Init with a question left fails and names the flag that answers it, such as `pass --model`. Pass every answer as a flag, or use tmux.
- Name the bot `Coworker` (ID `coworker`) for `verify.ts say`, `db` and `wait` to read it. A second bot with the same name gets the ID `coworker-2`.
- `--system` does nothing here, and `pots init` says so: with the gateway up, it installs no service.
- The fake model answers every try. To check a refused model, start the run with `--script` and a script that fails the try.
