# Terminal and web chat (`pots chat`)

A person talks with a bot on its computer without a chat app. It uses `pots chat` in a terminal, `pots chat --browser` on a chat page in this computer's browser, or `pots chat --link` for a phone or another computer (a link with a QR code). Both show one conversation, the bot's terminal channel. `pots chat -m <text>` prints what the bot sent since, sends the text and prints the answer. When the bot asks for a secret there, such as a chat app's token, the person types it hidden and it goes into the secrets folder, not the chat. A chat link binds to the first browser that presses `Start`, and ends at `Done`, a day after the last action on it, or an hour after it was made if nobody opens it.

**Surfaces.** Verifiable here: `pots chat -m`, `pots chat` in tmux, the chat page in headless Chrome, Firefox and WebKit at desktop and phone width, at a local link or through the Quick Tunnel. Not reachable: a real phone, macOS and Windows terminals.

## Sub-features

- `chat-once` `-m <text>` with `--timeout`.
- `chat-live` `pots chat` takes typed messages and shows the answers until Ctrl+C.
- `chat-browser` `--browser` opens a local chat page.
- `chat-link` `--link` prints a link and a QR code for another device.
- `chat-page` `Start`, the message box, `Send`, `Attach files`, `Done`.
- `chat-same` the terminal and the page show one conversation.
- `chat-secret` the bot's request for a secret is answered hidden, into the secrets folder.
- `chat-bind` a second browser cannot use a started link.
- `chat-choices` the bot's short answers show as a numbered list under its message, as the terminal has no buttons (buttons-forms.md).

## How to get to it (user POV)

- Run `pots chat`, `pots chat --browser` or `pots chat --link` on the bot's computer.
- At the end of the setup page, which becomes this chat.

## Driving it with verify-pots

Preconditions:

- `verify.ts up <id> --bot-json '{"channels": [{"id": "terminal", "type": "terminal"}]}'`.

- **One message.** Run `verify.ts pots <id> chat -m hello --timeout 100`. It prints `Coworker: ack: [wake] DM ...`.
- **Live.** In the run's shell (README) in tmux, run `chat`. `tmux send-keys -t <id>-tty "hello" Enter`, then `tmux capture-pane -p -t <id>-tty` shows the answer under the message. Run both in a shell of the run: the session is on the run's own tmux server. Then run `verify.ts pots <id> send "terminal:@<user>" "Pick one" --choice Yes --choice No`: the pane shows `Pick one`, then `1. Yes` and `2. No`.
- **Chat page.** Run `verify.ts pots <id> chat --browser`. It prints a link at `http://127.0.0.1:<port>/c/...`. A journey that opens `LINK` presses `Start`, types in the message box, presses `Send` and waits for the bot's answer. The journal has `POST /c/[link]/start` and `POST /c/[link]/send` with status 200, and `verify.ts db <id> "SELECT state, started_at, local FROM bot_chat_links"` has the link started.
- **Phone.** Run the same journey with `--width 390 --height 844`.
- **Same conversation.** After the page, run `verify.ts pots <id> chat -m again --timeout 100`. It first prints what the bot said on the page.
- **Second browser.** Open the link in a second context of the journey. That page says `This link is open in another browser`.
- **Secret.** With a model script whose answer to `token please` is `{call: {name: "call", arguments: {channel: "terminal", method: "ask-secret", params: {text: "Paste the demo key", file: "demo.env", keys: ["DEMO_KEY"]}}}}`, send `token please` on the page. A hidden field `DEMO_KEY` shows; fill it and save. `grep -c '^DEMO_KEY=' <home>/secrets/demo.env` prints 1, and `grep -rlF '<the value>' <evidence> <bot>` finds nothing.
- **Done.** Press `Done`. The link then shows `Chat link closed`.
- **Another device.** Run `verify.ts pots <id> chat --link`. It prints a link and a QR code. With no `publicUrl` the link is on `trycloudflare.com` and says so.
- **Proof.** `pots chat` outputs, pane captures, screenshots, journal lines, and a copy of `<bot>/terminal/platform.jsonl` before `down`.

## Gotchas

- Without a terminal channel, `pots chat` fails with `coworker has no terminal channel`.
- `--browser` would open a browser. The run's PATH has an `xdg-open` and an `open` that do nothing, and `BROWSER=true`, so it only prints the link.
- `verify.ts pots` gives no terminal and stops after 120 seconds. Live `pots chat` needs tmux and the run's shell.
- In the terminal channel the person is this computer's user name, and the place is `dm-<user name>`.
- One browser per link. Make a new link with `chat --browser` for each engine.
- Never print the secret, also not in a journey's `note()`.
