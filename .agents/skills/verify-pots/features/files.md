# Files

People send the bot files with a message. The gateway downloads each one into the bot's `files/tmp/` as soon as the message comes, up to 10 MB, and the wake gives their paths on the computer. The log keeps each file's name, type, size and URL, so the bot can download it again; a file that was not saved comes with its URL. The bot sends files with the chat app's own method through `call`, such as Slack's `files.uploadV2`. On the chat page, a person attaches files to a message.

**Surfaces.** Verifiable here: files in on the test channel, files in on the chat page (headless browsers), files out on real Slack and on real Telegram (`pots <id> call telegram sendDocument`, the test group in chat-apps.md); Discord, Feishu and email by hand. Not reachable: files in on Telegram (a person sends them), Teams, WeChat, WhatsApp, a phone's file picker, the 30-day cleanup.

## Sub-features

- `file-in` a person's file is downloaded and its path is in the wake.
- `file-big` a file over 10 MB is not downloaded; the wake gives its URL.
- `file-log` the log keeps name, type, size and URL.
- `file-out` the bot posts a file in the chat app.
- `file-page` `Attach files` on the chat page.
- `file-cleanup` downloaded files are deleted 30 days later (a call's sound and pictures after a day, meetings.md).

## How to get to it (user POV)

- Attach a file to a message to the bot in a chat app.
- Press `Attach files` on the chat page, then `Send`.
- Ask the bot for a report, which it sends as a file.

## Driving it with verify-pots

Preconditions:

- `verify.ts up <id>`. For the chat page, add the terminal channel with `--bot-json '{"channels": [{"id": "terminal", "type": "terminal"}]}'`.

- **File in.** Run `verify.ts say <id> dm-alice alice "see attached" --file /tmp/report.txt`. `verify.ts db <id> "SELECT files FROM gw_messages WHERE files IS NOT NULL"` shows its name, type and size. `find <bot>/files/tmp -type f` has the file, in a folder of its message. The next `agent` line of `model.jsonl` names its path.
- **Too big.** Run `head -c 12000000 /dev/urandom > /tmp/big.bin` and `verify.ts say <id> dm-alice alice "big one" --file /tmp/big.bin`. No copy comes into `<bot>/files/tmp/`, `gateway.log` has a `file not saved` line, and the wake in `model.jsonl` gives a URL for it instead of a path.
- **Chat page.** Get a link with `verify.ts pots <id> chat --browser`. In a journey that reads it from `LINK`, press `Start`, set the file on the input behind `Attach files` with `setInputFiles`, type a line and press `Send`. The journal has `POST /c/[link]/upload` and `POST /c/[link]/send` with status 200. `verify.ts db <id> "SELECT name, type, size FROM bot_chat_files"` has the file, and the next wake names it.
- **File out on Slack.** With `verify.ts slack <id> app-create` and a model script whose answer to `send file <tag>` is `{call: {name: "call", arguments: {channel: "slack", method: "files.uploadV2", params: {channel_id: <the channel's ID>, file: "/tmp/report.txt", filename: "report.txt"}}}}`, run `verify.ts slack <id> say "send file f1"`. `verify.ts slack <id> history --json` has the message with its `files`: name, type and size. The script reads the channel's ID from the wake's place, `slack:#<channel ID>`.
- **Proof.** The `db` rows with `--save`, a copy of `<bot>/files/tmp/` into `<evidence>/files/`, journal lines, screenshots.

## Gotchas

- `say --file` copies the file into the run's platform folder. Use a file you may copy.
- The test channel cannot post a file of the bot's. Its methods are `post`, `edit`, `delete` and `records`. Check file out on Slack or another real app.
- `slack <id> history` prints text only; `--json` has the files. Nobody's Slack client shows the run's private channel.
- `down` deletes `files/tmp/`. Copy what you need first.
- The 30-day cleanup needs a real 30 days. Report it as not reached.
- Never send a file that holds a secret.
