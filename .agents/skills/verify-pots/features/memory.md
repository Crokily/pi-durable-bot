# Memory

Each bot has one long conversation across all its channels, and its memory is the message log. Files are an index to it: `memory/` in its folder, one file for each thing, with an index, `MEMORY.md`, that the bot sees in its prompt with a status line such as `MEMORY.md: 69/200 lines, 10/25 KB`; and `notes.md`, the list of what is open. The prompt keeps the index as it was when the page began; a change shows after the page turns. The bots of one computer share one more folder, `~/.pots/memory/`. A file with an `expires` date drops out of the index after it. A tidy, a child that holds the files against the log, runs at most once a day after 5 changes; its last message reaches the main agent with its next wake. When the context fills, pi compacts it by itself. The bot decides when to turn the page: a fresh context starts with the list and where the page before is in the log.

**Surfaces.** Verifiable here: Linux, any channel, with model scripts that write memory. Not reachable: a real model's choice of what to keep or forget (the fake model writes what its script says), and what a real tidy takes out.

## Sub-features

- `memory-index` `MEMORY.md` and its status line are in each page's prompt; index lines with no file, and files with no line, are named.
- `memory-shared` `~/.pots/memory/MEMORY.md` is in the prompt of every bot of the computer.
- `memory-expire` an expired memory's line is not shown; its file stays.
- `memory-off` `"settings": {"autoMemory": false}` turns memory off.
- `memory-tidy` the tidy runs after 5 changes; `"settings": {"memoryTidy": false}` turns it off.
- `memory-tidy-told` the tidy's last message is in the main agent's next wake, once, also when the gateway died between; a tidy that fails wakes nobody.
- `context` `pots context` says how much of the context window is used.
- `turn-page` `pots turn-page` starts a fresh context with `notes.md`, the list of what is open, and names the entries of the page before.
- `turn-page-limit` with more than 12,000 characters in `notes.md`, `pots turn-page` fails and says why, and the page does not turn.
- `memory-upgrade` a bot from an older Pots is told once that `notes.md` is now the list; none of its files change.

## How to get to it (user POV)

- Tell the bot "remember that the deploy host is build-2" or "forget the deploy host".
- Read or edit the files in `~/.pots/bots/<id>/memory/` and `~/.pots/memory/`.
- Set the `settings` in `bot.json`.

## Driving it with verify-pots

Preconditions:

- A model script of your own, passed with `verify.ts up <id> --script <file>`. `model.jsonl` keeps only the last user message, so the script also appends what it needs of `request.system` (the index lines and the status line) to `<evidence>/prompts.jsonl`. On `remember <x>`, it answers with `write` calls for `<bot>/memory/<x>.md` and for a line in `<bot>/memory/MEMORY.md`. A tidy is a child whose brief has `Pots starts this at most once a day`: answer it with what it found.
- To see a change of the index in the prompt, first turn the page: `verify.ts pots <id> turn-page`, then send the DM.

- **Save.** Run `verify.ts say <id> dm-alice alice "remember deploy-host"`. `<bot>/memory/deploy-host.md` exists, and `MEMORY.md` has a line for it.
- **In the prompt.** Turn the page and send another DM. Its line in `prompts.jsonl` has the status line `MEMORY.md: 1/200 lines` and the index line.
- **Missing file.** Delete `<bot>/memory/deploy-host.md`, turn the page and send a DM. The prompt names the index line whose file is missing.
- **Shared.** Write `<home>/memory/MEMORY.md` with one line. The prompt has it after the page turns.
- **Expired.** Give a memory file an `expires` date in the past and turn the page. The prompt has no line for it, its status line says `1 line links to an expired memory`, and the file is still there.
- **Off.** Add `"settings": {"autoMemory": false}` to `<bot>/bot.json`. After `definition applied` in `gateway.log`, the next prompt has no index.
- **Tidy.** Let the script change `notes.md`, `AGENTS.md`, `responsibilities.md` or a file in `memory/` in 5 pieces of work, a DM for each: what one piece of work writes counts once. Then `gateway.log` has `tidy started`, and `model.jsonl` has a line of kind `child` whose last message names the files that changed. After it ended (`verify.ts pots <id> children`), `gateway <id> kill`, start it again and send a DM: the wake has `Child c1 tidied your files (ended …). Only you see this. What it changed in memory/ is done; what it found in the other files is for you to settle:` and the tidy's last message, and the next one does not. To make a tidy due again, set `memory_dream_at` in `bot_state` back by a day while the gateway is stopped; the day since the tidy child began counts too.
- **Tidy that fails.** Let the script answer it with a `fail`. `verify.ts pots <id> children` says `failed`, and `bot_wakes` has no new row.
- **Turn the page.** Run `verify.ts pots <id> context`; it prints how full the context is. Write a line into `<bot>/notes.md` and run `verify.ts pots <id> turn-page`. `gateway.log` has `turn page`, and the next `agent` request starts a fresh conversation with that line and the entries of the page before; `verify.ts db` finds them in `pi_entries`. Then write 12,001 characters into `notes.md`: `turn-page` fails with `the page has not turned`, `gateway.log` has no new `turn page`, and the bot goes on in the same conversation.
- **Upgrade.** `verify.ts checkout <older commit>`, `up <id> --repo <that checkout>`, let the bot write files, `gateway <id> stop`, then `gateway <id> start --repo <this checkout>`. Its files are as they were, and the first wake says `Your notes.md is now the list of what is open`; later ones do not.
- **Proof.** `prompts.jsonl`, `model.jsonl`, and copies of `<bot>/memory/` and `<home>/memory/` into `<evidence>/` before `down`.

## Gotchas

- `model.jsonl` has no system prompt. Without the script's own `prompts.jsonl`, the index cannot be seen.
- `down` deletes the bot's folder and the shared memory. Copy them first.
- `pots turn-page` by hand tests the mechanism. In real use the bot decides when to turn the page.
- The tidy runs at most once a day per bot. A second tidy needs a new run.
