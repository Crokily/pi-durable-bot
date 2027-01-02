# Sending and receiving

Every event in every place the bot is in goes into its log. That includes messages that do not mention it, edits, deletions, reactions, joins, and its own messages. A DM or a mention wakes it at once. When it speaks, it sends to a place, a thread, a message (a reply in its thread) or a person (a DM), adds a reaction, or calls the chat app's own API. Messages to one place go out in the order the bot sent them, each once. A send ID makes a send go out once, also across a crash. When a chat app's answer is lost, Pots looks for the message where it can, and otherwise does not post it again: the bot is told that it may have gone through. People see the bot typing while it works for them.

**Surfaces.** Verifiable here: the test channel, the terminal (`pots chat`), a real private Slack channel, real email; real Discord and Feishu with the person's side done by hand. Real Telegram for what the bot sends, in the test group (chat-apps.md). Not reachable: a person's side on Telegram, Teams, WeChat, WhatsApp.

## Sub-features

- `recv-dm` a DM wakes the bot, and it answers there.
- `recv-mention` a mention in a channel wakes it at once.
- `recv-log` every event is logged with who, where and when, also edits, deletes, reactions, joins, receipts, and events Pots has no word for.
- `send-place`, `send-thread`, `send-person` the three kinds of address.
- `send-order` several sends to one place arrive in order.
- `send-once` a send ID sends once, also after a crash.
- `send-unknown` a send whose outcome is not known is not posted a second time, and the bot hears that it may have gone through. A post made with `call` counts too (Slack's `chat.postMessage`, `files.uploadV2` and `files.remote.share`, a Discord or Teams message). No step here: `npx vitest run test/send-outcome.test.ts test/slack.test.ts test/discord.test.ts test/teams.test.ts` covers it against fakes.
- `send-choices` a send with short answers as buttons or a numbered list (buttons-forms.md).
- `react` adds or removes a reaction.
- `call` a chat app's own method; the token stays in the gateway.
- `typing` the working sign while the bot works after a DM or a mention, and while a child works for that message or thread.

## How to get to it (user POV)

- Write to the bot in a DM, or mention it in a channel or thread.
- Edit, delete or react to a message where the bot is.
- The bot's `send`, `react` and `call`, or `pots send`, `pots react`, `pots call` in its shell.

## Driving it with verify-pots

Preconditions:

- `verify.ts up <id>`. The default model script answers each wake with `ack: <the wake's first line>` in the wake's place.

- **DM.** Run `verify.ts say <id> dm-alice alice "hello"`, then `verify.ts wait <id> --sql "SELECT 1 FROM gw_messages WHERE from_me = 1"`. `verify.ts platform <id>` shows a record of person `bot` in place `dm-alice` whose text starts `ack: [wake] DM`.
- **Mention.** Run `verify.ts say <id> general alice "@bot status?"`. `gateway.log` has a `wake` line with reason `mention` and place `test:#general`, and the bot answers in `general`.
- **Other events.** Run `node scripts/test-platform.ts <run dir>/platform react general alice <message ID> thumbsup`, and the same with `edit general alice <message ID> "new text"`, `delete general alice <message ID>` and `join general bob`. `verify.ts db <id> "SELECT kind, person, place, at FROM gw_events WHERE kind != 'connection' ORDER BY id DESC LIMIT 6"` lists `reaction_added`, `edit`, `delete` and `join`.
- **Thread.** Run `verify.ts pots <id> send "test:#general/<message ID>" "in the thread"`. The new platform record has `thread` set to that message ID.
- **Person.** Run `verify.ts pots <id> send test:@bob "hi bob"`. The record is in place `dm-bob`.
- **Send once.** Run `verify.ts pots <id> send test:#general "only once" --id s1` twice. `platform` shows one record, and `verify.ts db <id> "SELECT send_id, state FROM gw_outbox WHERE send_id = 's1'"` one row.
- **React and call.** Run `verify.ts pots <id> react "test:#general/<message ID>" eyes`, then `verify.ts pots <id> call test post '{"to": "test:#general", "text": "posted with call"}'`. The platform has a `reaction_added` record of `bot` and a message of `bot`.
- **Typing.** After a DM, `<run dir>/platform/working.jsonl` gets `show` records for that place, then a `stop`. While a child works for a message or thread, `show` records for that address go on after the bot's own message there, until the child has ended.
- **Order.** Start the run with `--script .agents/skills/verify-pots/journeys/burst-sends.ts`, then `verify.ts slack <id> app-create` and `verify.ts slack <id> say "burst a1"`. `verify.ts slack <id> history` shows `a1 part 1 of 5` to `part 5 of 5` in order.
- **Crash.** Start the run with `--script .agents/skills/verify-pots/journeys/slow-answer.ts --env SLOW_MS=20000`, send a DM that says `slow` and run `verify.ts gateway <id> kill` during the wait, then `verify.ts gateway <id> start`. The platform has one `ack:` for that DM, not two.
- **Slack and email.** `verify.ts slack <id> say "hello"` and `slack <id> history`. For email (chat-apps.md), the person's inbox writes with AgentMail's `POST /v0/inboxes/<person inbox>/messages/send` and reads the answer with `GET /v0/inboxes/<person inbox>/messages`. verify.ts lacks both.
- **Telegram, the bot's side.** After `verify.ts telegram <id> connect --chat -1004423766275` (chat-apps.md), run `verify.ts pots <id> send "telegram:#-1004423766275" "hello"`, then `verify.ts pots <id> call telegram editMessageText '{"chat_id": -1004423766275, "message_id": <ID>, "text": "edited"}'`. `verify.ts db <id> "SELECT address, thread, text, edited_at FROM gw_messages WHERE channel = 'telegram'"` has the post in the General topic (`telegram:#-1004423766275/1`) with the new text and `edited_at`. A send to `telegram:#-1004423766275/1` posts by the topic's address. `down` deletes the posts (`.verify/tg-bot`).
- **Proof.** `verify.ts platform <id> --save platform.txt`, the `db` queries with `--save`, `verify.ts pots <id> trace`.

## Gotchas

- `verify.ts say` prints the new message's ID. Keep it for threads, edits and reactions.
- The default script answers only to the place in the wake. It never replies in a thread, so test threads with `pots send` or a script of your own.
- `burst-sends.ts` sends only to places that are not on the test channel. Use it with Slack.
- With judge `off`, every message on the test channel wakes the bot, so a channel message gets an `ack:` too. Assert on the place and the wake's reason, not on how many answers there are in all.
- Discord and Feishu have no API to write as a person. Their person side is the client on the shared desktop, driven by hand.
