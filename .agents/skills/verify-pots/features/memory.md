# Memory

Each bot has one long conversation across all its channels, and a memory. The memory is markdown files in `memory/` in its folder, one per memory, with an index, `MEMORY.md`, that the bot sees in its prompt with a status line such as `MEMORY.md: 69/200 lines, 10/25 KB`. The prompt keeps the index as it was when the page began; a change shows after the page turns. The bots of one computer share one more memory, in `~/.pots/memory/`, for facts about the person. "Remember this" and "forget that" work by talking to the bot. A memory with an `expires` date drops out of the index after it. A tidy runs at most once a day after 5 changes; an extraction pass after each piece of work is off unless turned on. When the context is full, the bot turns the page. It writes notes, starts a fresh context, and the notes and the memory come with it. The message log stays on disk.

**Surfaces.** Verifiable here: Linux, any channel, with model scripts that write memory. Not reachable: a real model's choice of what to keep or forget (the fake model writes what its script says).

## Sub-features

- `memory-index` `MEMORY.md` and its status line are in each page's prompt; index lines with no file, and files with no line, are named.
- `memory-shared` `~/.pots/memory/MEMORY.md` is in the prompt of every bot of the computer.
- `memory-expire` an expired memory's line is not shown; its file stays.
- `memory-off` `"settings": {"autoMemory": false}` turns memory off.
- `memory-tidy` the tidy runs after 5 changes; `"settings": {"memoryTidy": false}` turns it off.
- `memory-extract` `"settings": {"memoryExtraction": true}` adds a pass after each piece of work.
- `context` `pots context` says how much of the context window is used.
- `turn-page` `pots turn-page --note <text>` starts a fresh context with the note.

## How to get to it (user POV)

- Tell the bot "remember that the deploy host is build-2" or "forget the deploy host".
- Read or edit the files in `~/.pots/bots/<id>/memory/` and `~/.pots/memory/`.
- Set the `settings` in `bot.json`.

## Driving it with verify-pots

Preconditions:

- A model script of your own, passed with `verify.ts up <id> --script <file>`. `model.jsonl` keeps only the last user message, so the script also appends what it needs of `request.system` (the index lines and the status line) to `<evidence>/prompts.jsonl`. On `remember <x>`, it answers with `write` calls for `<bot>/memory/<x>.md` and for a line in `<bot>/memory/MEMORY.md`. A tidy's last user message starts `# Memory tidy` and an extraction pass's `You are now acting as the memory extraction subagent`: answer those with `{text: "Nothing changed."}` and `{text: "Nothing to save."}`.
- To see a change of the index in the prompt, first turn the page: `verify.ts pots <id> turn-page --note x`, then send the DM.

- **Save.** Run `verify.ts say <id> dm-alice alice "remember deploy-host"`. `<bot>/memory/deploy-host.md` exists, and `MEMORY.md` has a line for it.
- **In the prompt.** Turn the page and send another DM. Its line in `prompts.jsonl` has the status line `MEMORY.md: 1/200 lines` and the index line.
- **Missing file.** Delete `<bot>/memory/deploy-host.md`, turn the page and send a DM. The prompt names the index line whose file is missing.
- **Shared.** Write `<home>/memory/MEMORY.md` with one line. The prompt has it after the page turns.
- **Expired.** Give a memory file an `expires` date in the past and turn the page. The prompt has no line for it, its status line says `1 line links to an expired memory`, and the file is still there.
- **Off.** Add `"settings": {"autoMemory": false}` to `<bot>/bot.json`. After `definition applied` in `gateway.log`, the next prompt has no index.
- **Tidy.** Let the script change the memory in 5 pieces of work, a DM for each: what one piece of work writes counts once. Then `model.jsonl` has a line whose last message starts `# Memory tidy`, and `gateway.log` has `memory tidy`.
- **Extraction.** With `"settings": {"memoryExtraction": true}`, each piece of work is followed by a line that starts `You are now acting as the memory extraction subagent`, except one in which the bot wrote memory itself (`memory pass skipped` in `gateway.log`).
- **Turn the page.** Run `verify.ts pots <id> context`; it prints how full the context is. Run `verify.ts pots <id> turn-page --note "carry on with the report"`. `gateway.log` has `turn page`, and the next `agent` request starts a fresh conversation with that note.
- **Proof.** `prompts.jsonl`, `model.jsonl`, and copies of `<bot>/memory/` and `<home>/memory/` into `<evidence>/` before `down`.

## Gotchas

- `model.jsonl` has no system prompt. Without the script's own `prompts.jsonl`, the index cannot be seen.
- Your model script must answer tidies and extraction passes on purpose. The default script answers them with `Nothing changed.` and `Nothing to save.`
- `down` deletes the bot's folder and the shared memory. Copy them first.
- `pots turn-page` by hand tests the mechanism. In real use the bot decides when to turn the page.
- The tidy runs at most once a day per bot. A second tidy needs a new run.
