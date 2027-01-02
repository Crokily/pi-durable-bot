# The wake judge

Every event comes into the bot's log. A DM or a mention wakes the bot at once. Other messages that come close together are grouped (3 seconds after the last, 20 at most). With a judge in `bot.json`, the judge reads the place as a person in it sees it and asks two questions, "is this about me?" and "should I respond or act?", and wakes the bot only for yes; otherwise the bot stays quiet and the message stays in the log. With `judge: "off"`, every message wakes the bot, and the agent decides. A channel's `wakeFrom` lists who may wake the bot there; anyone else's events are logged as `unlisted`, with who, where, when and the kind but not what they say. When the judge fails, the bot is woken anyway and told why.

**Surfaces.** Verifiable here: the test channel and real Slack, with `judge: "main"` (the bot's own fake model judges) and `wakeFrom`. Not reachable: the real classifiers (TypeSafe's Jev, Jev on OpenCode, a llama.cpp model); `test/judge.test.ts` covers the classifier path with fakes.

## Sub-features

- `judge-direct` a DM or a mention wakes the bot without the judge.
- `judge-yes` a message about the bot's work wakes it (reason `relevant`).
- `judge-no` any other message is logged and wakes nothing.
- `judge-group` messages close together are judged once.
- `judge-off` every message wakes the bot (reason `heard`).
- `judge-steer` while the bot works on a place, a new message there goes to it at once (reason `steer`), with no judge; after a judge says no, a message still goes to it when the bot works on that place or a child works for a thread in it.
- `judge-long` a place longer than the judge model takes is cut down (fewer thread replies, history and images) and judged again.
- `judge-fails` a judge that fails is asked again twice, then the message goes to the bot.
- `wake-from` people and places off the list are logged as `unlisted` and reach no judge and no wake.
- `judge-typing` a message the judge finds the bot very likely must answer shows the bot typing.

## How to get to it (user POV)

- Write in a group where the bot is, about its work or about something else.
- Ask the bot to set up a decision model when it joins the chat app, or set `judge` in `bot.json`.
- Set `wakeFrom` on a channel in `bot.json`, or ask the bot to add a person.

## Driving it with verify-pots

Preconditions:

- `verify.ts up <id> --bot-json '{"judge": "main"}'`. The default script judges as yes only messages about pricing.

- **Not about it.** Run `verify.ts say <id> general alice "lunch at noon?"`. `gateway.log` gets a `judge` line for `test:#general` with low `related` and `respond`, and no `wake`. `verify.ts db <id> "SELECT kind, person, text FROM gw_events WHERE place = 'test:#general'"` has the message.
- **About it.** Run `verify.ts say <id> general alice "what is our pricing for Acme?"`. A `judge` line with high values, then a `wake` with reason `relevant`, and the bot answers in `general`. As the judge says 0.9 to `respond`, `working.jsonl` in the platform folder has `show` for that place while it works.
- **Direct.** Run `verify.ts say <id> general alice "@bot hi"` and `verify.ts say <id> dm-alice alice "hi"`. Both wake the bot with no `judge` line for them (reasons `mention` and `dm`).
- **Grouped.** Run three `say` lines in `general` within a second. One `judge` line comes for them, with `events` 3.
- **While it works.** Let the script hold an answer (such as `"@bot slow please"` with a wait in the script) in `work`, then run `verify.ts say <id> work bob "lunch at noon, anyone?"`. `gateway.log` has a `wake` with reason `steer` for it and no `judge` line, and `gw_events` has `steer` in `wake`.
- **Judge fails.** With a model script that answers `{fail: {status: 500, message: "judge down"}}` when `isJudge(request)`, a message in a channel gets a `judge failed` line after about 10 seconds, then a `wake` with reason `relevant` whose text says `The judge could not decide this time`.
- **Too long.** Let the script fail a `judge` request over some length, such as 6,000 characters, with `{fail: {status: 400, message: "max_tokens_exceeded: …"}}`. Start a thread with 40 long replies, then ask about pricing in it. `gateway.log` has `judge input too long` with `thread_replies` 20, then 10, then a `judge` line with high values and a `wake` with reason `relevant`.
- **Off.** Set `"judge": "off"` in `<bot>/bot.json`. After `definition applied`, `lunch at noon?` wakes the bot too, with reason `heard`.
- **wakeFrom.** Add `"wakeFrom": ["test:@alice"]` to the test channel's entry in `<bot>/bot.json` (verify.ts makes it at `up` and has no flag for this). After `definition applied`, run `verify.ts say <id> dm-bob bob "hello"`. `verify.ts db <id> "SELECT kind, wake, person, place, text FROM gw_events ORDER BY id"` has a row of kind `message` with `unlisted` in `wake`, with person, place and time and no text, and nothing wakes. A DM of `alice` still wakes the bot.
- **Slack.** Run `verify.ts slack <id> app-create`, then `verify.ts slack <id> say "..."`, with and without `@bot`. The same `judge` lines come for the messages without it.
- **Proof.** `gateway.log` `judge` and `wake` lines, `verify.ts db <id> "SELECT kind, wake, person, place, text FROM gw_events ORDER BY id" --save events.txt`, `verify.ts platform <id> --save platform.txt`.

## Gotchas

- `up` starts the bot with judge `off`. Without `--bot-json '{"judge": "main"}'`, every message wakes it.
- The fake judge says yes only when a new message has the word pricing. Do not judge its taste, only that the gateway acts on its answer.
- The `judge` line's values are the answer as Pots read it. A `wake` with reason `relevant` is the proof of a yes.
- A `typesafe` provider in `<run dir>/pi/models.json` pointed at the fake model, which also speaks TypeSafe's API, would let `judge` be `typesafe/jev-latest`. verify.ts does not set that up.
