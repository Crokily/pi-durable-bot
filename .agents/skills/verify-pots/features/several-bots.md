# Several bots

One computer runs several bots in one gateway, each with its own name, persona, model, memory and chat apps. A person asks a bot they have to make another, or runs `pots bot new <name> --about "<what it is for>"`. `pots bot list` lists the bots, `pots status` shows each, and `--bot <id>` picks one for `pots chat` and the other commands. A new bot says hello in its terminal channel and sets itself up as the first did. The bots share the computer's memory (`~/.pots/memory/`) and pi's logins, and they hear each other in a group where the chat app lets them.

**Surfaces.** Verifiable here: several bots in one run's gateway, over the terminal (`pots chat --bot`) and the test channel. Not reachable: a second Slack app in one run (verify.ts makes one for `coworker` only), Telegram's bot-to-bot mode, a screen of each bot's own on macOS and Windows.

## Sub-features

- `bot-new` `pots bot new <name> [--about] [--model] [--judge] [--id]` waits until the gateway starts the bot.
- `bot-list` `pots bot list`.
- `bot-hello` the new bot's first words, in its terminal channel.
- `bot-pick` `--bot <id>` and `POTS_BOT` choose the bot of a command.
- `bot-apart` each bot has its own folder, log, memory and channels.
- `bot-shared` the shared memory and the logins.
- `bot-by-bot` a bot runs `pots bot new` itself.
- `bots-hear` two bots in one place hear each other.

## How to get to it (user POV)

- Ask a bot to "make us a marketing bot".
- Run `pots bot new "Bloom" --about "marketing for our product" --model <provider/modelId>`, then `pots chat --bot bloom`.

## Driving it with verify-pots

Preconditions:

- `verify.ts up <id>` and `verify.ts doctor <id>`.

- **New bot.** Run `verify.ts pots <id> bot new Bloom --about "marketing" --model fake/coworker`. It prints `<home>/bots/bloom`. `verify.ts pots <id> bot list` lists `coworker` and `bloom`, and `pots status` has a line for each.
- **Hello and answer.** Run `verify.ts pots <id> chat --bot bloom -m hi --timeout 100`. It prints what Bloom sent since (its hello), then `Bloom: ack: [wake] DM ...`.
- **Apart.** Run `verify.ts say <id> dm-alice alice "hello"`. Only Coworker answers. Bloom's log is in `<home>/bots/bloom/bot.sqlite`, which `verify.ts db` does not read. Read it with `node -e` with `node:sqlite` and `readOnly: true`.
- **Shared memory.** Write `<home>/memory/MEMORY.md` with one line. The next request of each bot has it (see memory.md for seeing the prompt).
- **A bot makes a bot.** With a model script whose answer to `make a bot <name>` is `{call: {name: "bash", arguments: {command: "pots bot new <name> --about test --model fake/coworker"}}}`, run `verify.ts say <id> dm-alice alice "make a bot Ivy"`. `<home>/bots/ivy/` appears and `pots bot list` has it.
- **Hear each other.** Set `"judge": "main"` in both `bot.json` files, and add to Bloom's `channels` `{"id": "test", "type": "test", "dir": "<run dir>/platform", "me": "bloom"}`. A message in `general` about pricing wakes both. Each bot's `gw_messages` has the other's answer.
- **Proof.** `bot list` and `status` output, the `pots chat` output, both `bot.sqlite` files, `verify.ts platform <id> --save platform.txt`.

## Gotchas

- `verify.ts say`, `db`, `wait` and `slack` serve only `coworker`. Other bots need `--bot <id>` on `verify.ts pots`, and a reader of their own `bot.sqlite`.
- Always pass `--model fake/coworker`. The default model is a real provider's, which the run has no login for.
- With judge `off` on both bots in one place, the default scripts answer each other's `ack:` without end. Keep `judge: "main"` there, or a script that answers only people.
- `bot new` with a name in use gets an ID with `-2`.
- `down` deletes every bot of the run, and keeps only `coworker`'s `bot.sqlite`. Copy the others first.
