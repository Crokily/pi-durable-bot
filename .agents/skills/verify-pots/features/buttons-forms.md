# Buttons and forms

The bot asks with the chat app's own controls. These are buttons, menus and forms on Slack and Discord, inline buttons on Telegram, Adaptive Cards on Teams, and cards with buttons and forms on Feishu and Lark. A click wakes the bot within a second, without the judge, and names the button and who clicked. A single-use button (`once:`) takes the first click, marks who chose what, and only logs later clicks. For a form, the bot stores it first with `pots form add`; a button `form:<name>` then opens it at once, and the submission wakes the bot with the values. For a short answer, the bot gives `pots send` (or its `send` tool) its choices: they are single-use buttons `once:choice:<n>` under the message where the app has buttons, and a numbered list under the text where it has none, such as the terminal.

**Surfaces.** Verifiable here: the test channel's choices and presses (it has buttons unless its entry in `bot.json` has `"buttons": false`); real Discord, with a person's clicks in the shared desktop's signed-in Chrome. Posting Slack's controls in the run's private channel, and Telegram's inline buttons in the test group (chat-apps.md). Not reachable: a click on Slack (it needs a person's client, and only the run's apps are in its channel), a click on Telegram (it needs a person in a Telegram app), Teams and WhatsApp (fakes in `npm test` only), Feishu clicks (no Feishu client known on this computer).

## Sub-features

- `button-click` a click wakes the bot with the button's ID, value and text, and who clicked.
- `button-once` a `once:` button takes the first click; later clicks are logged and wake nothing.
- `form-store` `pots form add <name> <json>`, `pots form list`, `pots form remove <name>`.
- `form-open` a `form:<name>` button opens the stored form at once; the click itself wakes nothing.
- `form-submit` the submission wakes the bot with the form's name, the extra part of the button ID, the values and who sent it.
- `form-missing` a `form:` button with no stored form wakes the bot with the reason.
- `choices` `pots send <place> <text> --choice <a> --choice <b>`: buttons where the app has them, else a numbered list; the answer says which, and why for a list. A choice that is empty, has a line break or is there twice is refused.
- `choice-press` a press on a choice wakes the bot with its label and number, and the message gets a line of who chose what; a later press is only logged.

## How to get to it (user POV)

- Click a button the bot posted in Slack or Discord.
- Fill in and submit the form that opens.
- Press one of the short answers under the bot's question, or answer with its number where the app shows a list.

## Driving it with verify-pots

Preconditions:

- A model script of your own (like `journeys/burst-sends.ts`), passed with `verify.ts up <id> --script <file>`. On a person's message `ask <tag>`, it answers with `{call: {name: "call", arguments: {channel: "slack", method: "chat.postMessage", params: {channel: <the channel's ID>, text: "Pick one", blocks: [<an actions block with a plain button, a once:pick:b button and a form:release-notes button>]}}}}`. Every other wake gets `{text: "done"}`.
- For what the bot posts on Slack, `verify.ts slack <id> app-create`. For the clicks, the bot on Discord (chat-apps.md) and the shared desktop's Chrome signed in there: the same steps with a Discord channel, `components` in `POST /channels/<channel ID>/messages` and a modal's `title` and `components` for `form add` (skills/discord-channel).

- **Store a form.** Run `verify.ts pots <id> form add release-notes '{"type": "modal", "title": {"type": "plain_text", "text": "Release notes"}, "submit": {"type": "plain_text", "text": "Send"}, "blocks": [{"type": "input", "block_id": "notes", "label": {"type": "plain_text", "text": "Notes"}, "element": {"type": "plain_text_input", "action_id": "text"}}]}'`. `verify.ts pots <id> form list` shows it, and `verify.ts db <id> "SELECT name FROM gw_forms"` has `release-notes`.
- **Post.** Run `verify.ts slack <id> say "ask b1"`. `verify.ts slack <id> history --json` has the bot's `Pick one` with its three buttons in `blocks`.
- **See it.** On Discord, run `verify.ts screen <id> open https://discord.com/channels/<server ID>/<channel ID>` and `verify.ts screen <id> shot ask`. The screenshot shows the three buttons.
- **Click.** verify.ts has no click command, so run `DISPLAY=:0 xdotool mousemove --window <window ID> <x> <y> click 1` at the button in the screenshot, then `screen <id> shot clicked`. `verify.ts db <id> "SELECT kind, person, at FROM gw_events WHERE kind = 'interaction'"` has one row, `gateway.log` a `wake` with reason `interaction`, and the next `agent` line of `model.jsonl` names the button's text and ID (on Slack its value too).
- **Once.** Click the `once:` button, then click where it was again. The message now shows who chose what. A second `interaction` row is logged, and no second `wake` comes.
- **Form.** Click the `form:release-notes` button. The form opens at once (`screen <id> shot form`) and `gw_events` gets a row of kind `form_opened` (on Slack, `gw_form_opens` gets one too). Type in it and press `Send` with xdotool. A `form` event wakes the bot, and `model.jsonl` has the value typed.
- **No form.** Run `verify.ts pots <id> form remove release-notes` and click the form button again. The bot is woken with the reason that no form of that name is stored.
- **Choices.** Let the script answer a person's `choose <tag>` with `{call: {name: "send", arguments: {to: <the place>, text: "Ship <tag>?", choices: ["Ship", "Not yet"]}}}`, or run `verify.ts pots <id> send test:#general "Ship it?" --choice Ship --choice "Not yet"`. It prints `"choices": {"as": "buttons", ...}`, and `verify.ts platform <id>` has the message with its `choices`. To `terminal:@<user>` it prints `{"as": "list", "why": "this chat app has no buttons"}`, and `gw_outbox` has `Ship it?` with `1. Ship` and `2. Not yet` under it. `--choice a --choice a` exits 1 with `choice 2, "a", is there twice`. On Slack the `blocks` have `action_id` `once:choice:1` and `once:choice:2`; on Telegram the `inline_keyboard` has them as `callback_data`.
- **Press.** Run `verify.ts press <id> general bob <message id> once:choice:2`. `gateway.log` has a `wake` with reason `interaction`, its `agent` request says `clicked button "Not yet" (choice:2)`, and `verify.ts platform <id>` has an `update` of the message, `✓ Not yet — bob`. Press again as carol: `verify.ts db <id> "SELECT kind, person, wake, text FROM gw_events WHERE kind = 'interaction'"` has her row with `wake` `log`, and no new wake comes.
- **Proof.** Screenshots before and after each click, `slack <id> history --json --save buttons.jsonl`, the `db` rows with `--save`, `model.jsonl`.

## Gotchas

- A click must come from a person's client. Slack and Discord let no API click a button. `verify.ts press` is for the test channel only.
- The shared desktop is used by other agents. Work only in the window `screen open` made, and close it with `screen <id> close` or `down`.
- Coordinates move when the window or the message moves. Take a screenshot right before each click.
- `npx vitest run test/telegram.test.ts test/teams.test.ts test/whatsapp.test.ts test/feishu.test.ts` covers the other apps' buttons against fakes. Report that as test coverage, not as verified.
