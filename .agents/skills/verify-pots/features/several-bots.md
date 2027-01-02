# Several bots

One computer runs several bots in one gateway, each with its own name, persona, model, memory and chat apps. A person asks a bot they have to make another, or runs `pots bot new <name> --about "<what it is for>"`. `pots bot list` lists the bots, `pots status` shows each, and `--bot <id>` picks one for `pots chat` and the other commands. A new bot says hello in its terminal channel and sets itself up as the first did. The bots share the computer's memory (`~/.pots/memory/`) and pi's logins, and they hear each other in a group where the chat app lets them.

**Surfaces.** Verifiable here: several bots in one run's gateway, over the terminal (`pots chat --bot`) and the test channel. Not reachable: two bots of one run on Slack (a run's two apps are `coworker` and the test person), Telegram's bot-to-bot mode, a screen of each bot's own on macOS and Windows.

## Sub-features

- `bot-new` `pots bot new <name> [--about] [--model] [--judge] [--id]` waits until the gateway starts the bot. A blank name is refused; a bot that does not start says why at once.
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
- **Hello and answer.** Run `verify.ts pots <id> chat --bot bloom -m hi --timeout 100`. It prints what Bloom sent since, then `Bloom: ack: [wake] DM ...`. Its hello is there only with a model script that answers a wake with `This is your first start`.
- **Apart.** `verify.ts bot-add <id> helper` makes a bot with a test platform of its own and none of `bot new`'s first setup. Run `verify.ts say <id> dm-alice alice "hello" --bot helper`. Only Helper answers: `verify.ts platform <id> --bot helper` has the answer, `verify.ts platform <id>` nothing. `verify.ts db <id> "<SELECT>" --bot <bot>` reads each bot's log, Bloom's too.
- **Different models.** `verify.ts up <id> --model slow`, then `verify.ts bot-add <id> helper --bot-json '{"model": "fake/slow"}'`. Each line of `model.jsonl` names its model, and a script can fail one model only (`request.model`).
- **Shared memory.** Write `<home>/memory/MEMORY.md` with one line. Each bot has it after its page turns, a new bot from its first request (see memory.md for seeing the prompt).
- **A bot makes a bot.** With a model script whose answer to `make a bot <name>` is `{call: {name: "bash", arguments: {command: "pots bot new <name> --about test --model fake/coworker"}}}`, run `verify.ts say <id> dm-alice alice "make a bot Ivy"`. `<home>/bots/ivy/` appears and `pots bot list` has it.
- **Hear each other.** Start with `up <id> --bot-json '{"judge": "main"}'`, then `verify.ts bot-add <id> bloom --bot-json '{"judge": "main", "channels": [{"id": "test", "type": "test", "dir": "<run dir>/platform", "me": "bloom"}]}'`: a channel `test` of your own replaces the bot's own platform. A message in `general` about pricing wakes both. Each bot's `gw_messages` has the other's answer.
- **Refused.** `verify.ts pots <id> bot new "   " --model fake/coworker` exits 1 with `Give it a name.`. `bot new "Wrong Model" --model nonsense` exits 1 at once with `wrong-model did not start: <home>/bots/wrong-model/bot.json: "model" must be "provider/modelId" (<home>/bots/wrong-model/bot.json.error)`. Its folder stays, `bot list` has it, and `pots status` has `wrong-model: not running: <the same reason>`.
- **Proof.** `bot list` and `status` output, the `pots chat` output, both `bot.sqlite` files, `verify.ts platform <id> --save platform.txt`.

## Gotchas

- Without `--bot`, `verify.ts say`, `platform`, `db` and `wait` serve `coworker`. `say` and `platform` need a test channel in the bot's `bot.json`: a bot made with `bot new` has none. On `verify.ts pots`, `--bot` is the option of the `pots` command itself. `slack` serves only `coworker`.
- Always pass `--model fake/coworker`. The default model is a real provider's, which the run has no login for.
- With judge `off` on both bots in one place, the default scripts answer each other's `ack:` without end. Keep `judge: "main"` there, or a script that answers only people.
- `bot new` with a name in use gets an ID with `-2`.
- `down` keeps a copy of each bot's `bot.sqlite` and test platform, and deletes the rest of its folder.
