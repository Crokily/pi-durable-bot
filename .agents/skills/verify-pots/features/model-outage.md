# Waiting while a model fails

When the model does not answer (no network, an overloaded provider, a usage limit), the run asks again 9 times over about 8.5 minutes. It stops at once for a usage limit, a refused login or a refused request. Pots posts one line for the bot in each place where people wait ("I am stuck: …", "I stopped: …"), holds that model for the whole computer, and checks it with a tiny ping: at the time the provider named, else every 5 minutes for up to 6 hours. A new message brings a try earlier, and a new child a ping before it starts, at most one a minute. Once the model answers, the bot goes on where it stopped, by itself. Messages that come meanwhile are kept. `pots status` shows the wait and the hold. A bot can have the lines in its people's language (`"outage"` in `bot.json`).

**Surfaces.** Verifiable here: a fake model that fails on purpose, with the lines on the test channel, in `pots chat`, in a real private Slack channel, and as an automatic reply in real email. Not reachable: real providers' limits and headers (the fake model replays them), Claude's 5-hour and weekly limits as they really come.

## Sub-features

- `outage-retry` 9 tries over about 8.5 minutes, then the run stops.
- `outage-waiting` after a minute of failures, posts the `waiting` line, "I am stuck: … I will carry on by myself …".
- `outage-stop` a usage limit (402, quota) stops the run at once with the `noUsage` line.
- `outage-time` a 429 that names a time within 5 minutes keeps every request back until a second after it; the line names the time.
- `outage-login` a 401 or 403 posts the `login` line at once.
- `outage-hold` a held model gets no requests from any bot, child or judge except one try a minute for new work; before a time the provider named, only for a new message or a new child.
- `outage-ping` the ping checks the model; the bot carries on when it answers.
- `outage-status` `pots status` shows since when, why, the next check and the last error.
- `outage-fallback` with models in `fallback`, a run at a usage limit goes on with the next one, without a line; the bot goes back between runs once a model before it answers.
- `outage-words` the lines in `bot.json`'s `outage` keys.

## How to get to it (user POV)

- Write to the bot while its provider is down or its usage limit is reached. A line comes where you wrote.
- Run `pots status` on the bot's computer.

## Driving it with verify-pots

Preconditions:

- A model script of your own that fails while a flag file exists, passed with `verify.ts up <id> --script <file>`, such as `export default (request) => existsSync("/tmp/<id>-down") ? { fail: { status: Number(readFileSync("/tmp/<id>-down", "utf8")), message: "test outage" } } : coworker(request)`, with `coworker` from the checkout's `test/support/fake-model.ts`. Write the HTTP status into the flag file.

- **Waiting line.** Run `echo 503 > /tmp/<id>-down` and `verify.ts say <id> dm-alice alice "hello"`. After about a minute, `verify.ts platform <id>` has a line of `bot` in `dm-alice` with the text `I am stuck: my model's provider is overloaded or failing. I will carry on by myself when it answers again.` `verify.ts pots <id> status` has `waiting for its model since ...`.
- **Carry on.** Run `rm /tmp/<id>-down`. At the next try the bot answers `ack: ...` in `dm-alice`, after the line, and no second line comes.
- **Stop at once.** Run `echo 402 > /tmp/<id>-down` and send a DM. A line `I stopped: my model's usage limit is reached. ...` comes at once. `pots status` has `model fake/coworker: held, ...` with the next check. `model.jsonl` then has a line of kind `ping` about every 5 minutes.
- **Resume after a ping.** Remove the flag. After the next ping answers, `gateway.log` has `carrying on where the run stopped`, and the bot answers the DM.
- **Login refused.** With `401` in the flag, a DM gets `I cannot work: my model's provider refused my login. ...` at once.
- **Time named.** Make the script answer `{fail: {status: 429, message: "rate limited", headers: {"retry-after": "120"}}}`. No request is in `model.jsonl` until about 2 minutes later.
- **Time named, far away.** With `"retry-after": "3600"`, a DM gets `I stopped: my model's usage limit is reached. I will carry on by myself at about …. To go on sooner, someone can add usage and write to me, …` at once, and `pots status` says `until … as its provider said, one check then; a new message or a new child makes a try before it`. `verify.ts pots <id> wake --note x` makes no request. Remove the flag, wait a minute and send a DM: the bot answers it long before the named time, and the hold is gone.
- **New child while held.** Give the bot a second model (`--model helper`), and let the script answer that model as in the step before and start a child on `fake/helper` when a message asks for one. The first child fails. Ask for another a minute later: `model.jsonl` has one `ping` of `helper`, and the bot's next request has the tool result `Not started: Pots stopped asking fake/helper: …`. Remove the flag, wait a minute and ask again: one more `ping`, and the child starts, long before the named time.
- **Fallback.** Give the bot a second model (`--model helper`, `--bot-json '{"fallback": ["fake/helper"]}'`), and let the script answer 429 `you have reached your session usage limit` for the model `coworker` while the flag is there. In a channel, mention the bot with a job that runs a command for a while. The answer comes from `helper` (`model.jsonl`), no `I stopped` line comes, `working.jsonl` of the platform goes on, and a message without a mention is a `steer` in `gw_events`. `pots status` has `fake/helper (fallback for fake/coworker: usage limit reached)`. Remove the flag while the job runs: `gateway.log` has `returned to primary model` only after the run. Refuse both models: one line, and the first that answers goes on.
- **Own words.** Start with `--bot-json '{"outage": {"waiting": "我卡住了：{cause}。我会{when}自己继续。"}}'`. The waiting line comes in those words.
- **New message while held.** While held, send another DM. It is in `gw_messages`, and the bot answers it after it carries on.
- **Proof.** `verify.ts platform <id> --save outage.txt` (each line with its time), `pots status` output at each step, the `fail` replies and `ping` lines of `model.jsonl`, `gateway.log`.

## Gotchas

- The times are real. 9 tries take about 8.5 minutes, and checks come every 5 minutes. Give `verify.ts wait` a `--timeout` of 900 or more.
- A ping is a request with no system prompt and no tools. Use `isPing` in the script to fail or answer pings on their own.
- The line comes once per outage and place, and not at all when the bot has replied there since.
- A gateway restart ends the holds and tries at once. Do not restart in the middle of a check you want to see.
- The line holds no error text. Read the error in `pots status`, never in the chat.
- Name the flag file after this run. `/tmp` is shared.
