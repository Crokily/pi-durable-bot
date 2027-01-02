# Children

The bot hands longer work to children with its `task` tool, answers the person first, and stays free for the next message. A child works in the background on a brief, with `read`, `write`, `edit`, `bash`, `grep`, `find`, `screen`, `codemode` and `task`, but not `send`, `react` or `call`. It wakes the bot with `pots wake` when it is done or has a question. The bot lists its children, reads a child's result, waits for them, sends them messages and stops them. Children can start children; `settings.maxChildren` (50) caps them all. A child keeps its model and thinking level for its life, also across restarts.

**Surfaces.** Verifiable here: Linux with the fake model, any channel. Not reachable: a real model that chooses a child's model by the work, models of other providers (the run has only the fake model), and `child-left`, which needs the commands in systemd scopes of the person's user (`npx vitest run test/scopes.test.ts` covers it).

## Sub-features

- `child-start` a child starts with a title and a brief, and optionally a model, a thinking level and the place or thread it works for (by default the place the bot works on). People there see the bot typing until the child ends.
- `child-list` `pots children` lists each child with its thinking level, the model the bot chose for it, if it chose one, the place it works for (`for test:#dm-alice`) and what it does now.
- `child-thread` each message in the thread a child works for reaches the bot (wake `steer`), also when the judge says no.
- `child-wake` a child wakes the bot with `pots wake`.
- `child-result` a child's final message is kept, also across restarts, and wakes no one.
- `child-stop` `pots children --stop <id>` or `--stop-all` stops children and what they started.
- `child-refuse` an unknown model is refused before the child starts.
- `child-tree` a child starts children of its own and waits for them.
- `child-fail` a child whose model stops fails, wakes the bot once and frees its place.
- `child-left` when a child ends or is stopped, the agent that started it hears what its commands left running.
- `child-app` an app starts a child, sends it a message and stops it through the bot's socket, with no turn of the bot, and the bot finds that at its next step (docs/plugins.md).

## How to get to it (user POV)

- Ask the bot for long work ("research these ten companies"). It answers at once and works in the background.
- Run `pots children` to see the work, or `pots children --stop <id>` to stop it.
- Use an app that calls the bot's `task` tool: `POST /tools/call` on `control.sock` in the bot's folder.

## Driving it with verify-pots

Preconditions:

- A model script of your own, passed with `verify.ts up <id> --script <file>`. For an `agent` request whose last user message has `child <tag>`, it answers `{calls: [{name: "task", arguments: {action: "start", title: "<tag>", brief: "work on <tag>"}}, {name: "send", arguments: {to: "test:#dm-alice", text: "started <tag>"}}]}`. For a request where `isChild(request)` is true and the last message is the brief, it answers `{call: {name: "bash", arguments: {command: "sleep 30; pots wake --note 'done <tag>'"}}}`, then `{text: "result <tag>"}`. Every other request gets `{text: "done"}`.

- **Start.** Run `verify.ts say <id> dm-alice alice "child c1"`. The platform has `started c1` before the child ends. `model.jsonl` gets a line of kind `child`, and `verify.ts pots <id> children` lists the child with its thinking level. With `model: "fake/coworker"` in the script's `task` call, the line names that model too.
- **It wakes the bot.** After about 30 seconds, an `agent` line of `model.jsonl` has `done c1`, and `verify.ts pots <id> children` shows the child ended.
- **Stop one.** Start a child whose bash is `sleep 317` (a number nothing else on the computer uses), then run `verify.ts pots <id> children --stop <child ID>`. `pots children` shows it stopped, `pgrep -f "sleep 317"` prints nothing, and no `done` wake comes.
- **Stop all.** Start two, run `verify.ts pots <id> children --stop-all`. Both stop.
- **Through a restart.** While a child sleeps, run `verify.ts gateway <id> kill`, then `verify.ts gateway <id> start`. `pots children` lists it again, and the child goes on: its next request has the tool result `Tool bash was interrupted and may have partially run` (in `pi_entries`), and it answers as its script says. A run has no systemd scopes, so the command itself outlives the crash there, and its `pots wake` still comes at its time; on a computer with scopes, the new gateway stops the commands the last one waited on.
- **Refused model.** Let the script start a child with `model: "fake/none"`. `pots children` lists no new child, and the next request of the bot has the tool result `Not started: unknown model fake/none; …`.
- **For a thread.** Let the script's `task` call give `place: <the message's address>`, such as `test:#general/m-…`, for a mention in a channel. `pots children` says `for test:#general/m-…`, and `working.jsonl` in the platform folder has `show` records for that thread while the child works. A reply in that thread that the judge scores low (`lunch later, anyone?`) still gets a `wake` with reason `steer`.
- **Tree.** Let a child's script call `task` `start` and then `task` `wait`. The grandchild's line in `pots children` says `started by` its parent.
- **From an app.** `curl --unix-socket <run folder>/home/bots/coworker/control.sock http://pots/tools/call -d '{"name": "task", "arguments": {"action": "start", "title": "a", "brief": "work on a"}}'`. It answers `{"ok":true,"result":"Started c<n> (\"a\"), …"}`. `model.jsonl` gets a line of kind `child` whose brief starts with `[brief from an app on this computer; you are child c<n>]`, and none of kind `agent`. The bot's own note is in its conversation before its next wake, so `model.jsonl`, which keeps only the last message, does not show it: `verify.ts db <id> "SELECT record FROM pi_entries WHERE record LIKE '%[an app on this computer started%'"` has `[an app on this computer started your child c<n> "a" with this brief]`.
- **Proof.** `pots children` output with `> <evidence>/children.txt` at each step, the `child` lines of `model.jsonl`, `verify.ts pots <id> trace` for the wake (it lists the runs of the children it started).

## Gotchas

- `model.jsonl` marks a request `child` by its system prompt. A grandchild's request is `child` too, and its last user message is its brief.
- A child's result wakes no one by itself. A child that never runs `pots wake` ends quietly.
- `verify.ts pots <id> children` runs as a person on the computer. It sees and stops the whole tree. In a child's own commands it sees only its own children.
- The default script has no answer for a child. Always pass `--script` for this feature.
- `child-fail` needs a model that fails. Use the failing script of model-outage.md.
