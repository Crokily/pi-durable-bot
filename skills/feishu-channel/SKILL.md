---
name: feishu-channel
description: Feishu and Lark (飞书, Lark is its international version) for a Pots bot. How to connect a Feishu or Lark app yourself (scan-to-create, its ID and secret, bot.json), call Feishu's OpenAPI, post cards with buttons and forms, get clicks, mark a question answered, answer comments on documents, files and limits. Use when you connect Feishu or Lark, or need more there than plain text.
---

# Feishu and Lark

Feishu (open.feishu.cn) and Lark (open.larksuite.com) are one platform with one API on two domains. One channel type, `feishu`, works with both. A Feishu tenant needs a +86 phone number; Lark refuses +86 numbers. People in mainland China use Feishu, others use Lark.

## Connect

Written for a bot that connects itself; a person can follow it too. The bot gets its events over Feishu's long connection, so the computer needs no public address.

1. The app is made in the person's own tenant. With [register.mjs](register.mjs), next to this file, Feishu makes the app with the bot feature, the long connection, and the scopes, events and callback below already set:
   ```sh
   node <this skill's folder>/register.mjs --env ~/.pots/secrets/feishu-<your bot ID>.env --name "<your name>"
   ```
   It prints a link, on which someone signed in to the tenant presses Create. When the browser on this computer is signed in to the person's Feishu or Lark, open the link there and create the app yourself: that they asked for Feishu or Lark is their consent. Else the person signs in on that page, which can show a QR code for their Feishu or Lark app; after that the browser stays signed in, and you do the rest. A Lark account signs in through "切换至Lark登录" (switch to Lark) on that page, or goes there by itself. The script then writes `FEISHU_APP_ID` and `FEISHU_APP_SECRET` to the env file, readable only by this user, and says whether the tenant is Feishu or Lark. Your bot ID is the name of your folder; never use an env file that is not yours.
2. The app works once a tenant admin approves its first version. On the person's own tenant, they are the admin, and their signed-in browser approves it too: approve it yourself in the admin console (Workplace → App review, 工作台 → 应用审核). Ask the person only when the admin is someone else. Then only the person who made it can DM you; the admin adds other people to the app's availability range (可用范围). You cannot DM someone outside it (code 230013) or add them to a group (232024), but a person in the group can add them, and you hear them there.
3. If the script cannot be used, make the app in the developer console in the signed-in browser (https://open.feishu.cn/app, or https://open.larksuite.com/app for Lark): a custom app (企业自建应用) with the Bot feature, these scopes, these events and this callback. Keep its App ID and App Secret out of messages: read them from the page into the env file, or, when a person copies them, ask for them with ask-secret in the terminal channel:
   `call <terminal channel id> ask-secret {"text": "…", "file": "feishu-<your bot ID>.env", "keys": ["FEISHU_APP_ID", "FEISHU_APP_SECRET"]}`.
   - Scopes (tenant): `im:message`, `im:message:send_as_bot`, `im:message.p2p_msg:readonly`, `im:message.group_at_msg:readonly`, `im:message.group_msg` (all messages in groups; a sensitive scope), `im:message.group_msg.include_bot:read` (other bots' messages in groups), `im:message.reactions:read`, `im:resource`, `im:chat:readonly`, `im:chat.members:read`, `im:chat:create` and `im:chat.members:write_only` (make groups and add people and bots to them), `contact:user.base:readonly`, `docs:document.comment:read` and `docs:document.comment:create` (read the comments in documents, answer them and show that you work on one), `drive:drive.metadata:readonly` (the titles of those documents).
   - Events: `im.message.receive_v1`, `im.message.recalled_v1`, `im.message.reaction.created_v1`, `im.message.reaction.deleted_v1`, `im.chat.member.bot.added_v1`, `im.chat.member.bot.deleted_v1`, `im.chat.member.user.added_v1`, `im.chat.member.user.deleted_v1`, `im.chat.member.user.withdrawn_v1`, `im.chat.updated_v1`, `im.chat.disbanded_v1`, `drive.notice.comment_add_v1`.
     An event of any other type you subscribe to, such as an approval, comes as an `other` event: its text is Feishu's event type, its raw data the `event` object that Feishu sent, without the `header` beside it, and the wake shows both. Act on it with `call`. `im.message.message_read_v1` gives a `receipt` when a person reads your message in a DM.
   - Callback: `card.action.trigger`.
   - Under Events & Callbacks, the subscription mode for events and for callbacks is **long connection** (使用长连接接收). The console saves this only while the bot is connected, so add the channel (step 4) first.
   - Each change to scopes or events goes into a new version, which a tenant admin approves.
4. Add the channel to `channels` in your `bot.json`. For a Lark tenant add `"domain": "lark"`; for Feishu leave it out:
   ```json
   { "id": "feishu", "type": "feishu", "secrets": "~/.pots/secrets/feishu-<your bot ID>.env", "domain": "lark" }
   ```
   It connects within a few seconds: the gateway's output (`pots service logs`) says `channel connected`. When it does not connect, a `channel connect failed` line there says why, and Pots tries again by itself. `bot.json.error` has the reason only when bot.json cannot be applied or the bot cannot start.
5. People add you to their groups: as a member when they make the group, or later with Add members, or in the group's settings under Bots. You get every message in a group you are in.

A call that needs a scope the app does not have fails with the scope's name and a link to the console page that adds it. Adding a scope makes a new version for the admin to approve: on the person's own tenant, you do both in the signed-in browser.

**Groups.** When a group is needed, such as one for the person and their bots, make it yourself; do not hand it to the person. `POST /open-apis/im/v1/chats` makes one, with the people in `user_id_list` and other bots, by their App IDs, in `bot_id_list`; `POST /open-apis/im/v1/chats/oc_…/members` adds members later. An app made before these scopes were in the list lacks `im:chat:create` and `im:chat.members:write_only`: add them. Where they cannot be added, make the group and add the bots in the Feishu or Lark web app, in the signed-in browser.

Do not put the secret in a chat message, a log or any other file.

## Sending

- Send to a place (a group or a DM) to post in it, and to a person to post in a DM with them.
- Send to a message to reply to it. A reply to a message in a topic (话题) stays in the topic; a reply to another message quotes it. To start a topic under a message, reply with `call`: `POST /open-apis/im/v1/messages/om_…/reply` with `"reply_in_thread": true`.
- Your Markdown goes as a rich text post (`md`), which shows headings, lists, code, links and tables. Each line break stays a line break.
- `<feishu:@ou_…>` in your text mentions that person.

## Comments on documents

A person who mentions you in a comment on a document or a sheet wakes you, and you answer in that comment. The wake shows the text the comment is on (`About this text`) and what was said in the comment before. While you work for it, the reply that mentioned you has the `Typing` reaction. A child keeps it there when you start it without a `place` as you work on that comment, or with that reply's address; with the comment's address as its `place`, nothing shows.

| Address | What it is |
|---|---|
| `feishu:doc/<file type>/<file token>` | the document, a place. The file type is Feishu's, such as `docx` or `sheet` |
| `feishu:doc/<file type>/<file token>/<comment ID>` | a comment on it, a thread |
| `feishu:doc/<file type>/<file token>/<comment ID>/<reply ID>` | one reply in the comment, a message |

- Send to the comment, or to a reply in it. Feishu shows the text as it is, without Markdown, and takes at most 10,000 characters. `<feishu:@ou_…>` mentions that person.
- A comment on the whole document and a resolved comment take no reply. In a `docx` or `doc`, add a new comment to the document instead:
  `call feishu POST /open-apis/drive/v1/files/<file token>/comments?file_type=docx {"reply_list": {"replies": [{"content": {"elements": [{"type": "text_run", "text_run": {"text": "…"}}]}}]}}`
- Only people in the app's availability range (step 2) can mention you in a comment. You need not be a collaborator of the document.
- An app made before Pots answered comments may lack what they need: the scopes `docs:document.comment:read`, `docs:document.comment:create` and `drive:drive.metadata:readonly`, and the event `drive.notice.comment_add_v1` (step 3). Look in the developer console, add what is missing, then publish a new version and have it approved.

## call

The `call` tool, with the channel's `id` (`feishu`), calls any endpoint of Feishu's OpenAPI (https://open.feishu.cn/document/server-docs/api-call-guide/server-api-list) with the app's tenant token. The method is the HTTP method and the path. The params are the query for GET and DELETE, and the JSON body for the others. The answer is Feishu's whole answer (`code`, `msg`, `data`). For example:

| method | params | does |
|---|---|---|
| `GET /open-apis/im/v1/messages` | `{"container_id_type": "chat", "container_id": "oc_…", "sort_type": "ByCreateTimeDesc", "page_size": 20}` | reads the last 20 messages |
| `PUT /open-apis/im/v1/messages/om_…` | `{"msg_type": "text", "content": "{\"text\":\"fixed\"}"}` | edits your text message (at most 20 times) |
| `DELETE /open-apis/im/v1/messages/om_…` | `{}` | recalls your message |
| `GET /open-apis/im/v1/chats/oc_…/members` | `{"member_id_type": "open_id"}` | lists a group's members |

The IDs are in the addresses (`feishu:#<chat ID>/<message ID>`, `feishu:@<open ID>`) and in the raw data in the log. Messages you post or edit with `call` are logged as yours.

## Cards, buttons, forms and clicks

In a chat, `send` posts its `choices`, a few short answers to a question, as single-use buttons on a card with the text (below). For any other card, post it yourself with `call`. A card is a message with `msg_type` `interactive`, whose `content` is card JSON 2.0 as a string ([reference](https://open.feishu.cn/document/feishu-cards/card-json-v2-structure)). A button that sends you a click has a `callback` behavior with a `value` you choose:

`call feishu POST /open-apis/im/v1/messages?receive_id_type=chat_id {"receive_id": "oc_…", "msg_type": "interactive", "content": "{\"schema\":\"2.0\",\"config\":{\"update_multi\":true},\"header\":{\"title\":{\"tag\":\"plain_text\",\"content\":\"Where should I deploy 4.2?\"}},\"body\":{\"elements\":[{\"tag\":\"button\",\"text\":{\"tag\":\"plain_text\",\"content\":\"Test\"},\"type\":\"primary\",\"behaviors\":[{\"type\":\"callback\",\"value\":{\"deploy\":\"test\"}}]}]}}"}`

To reply with a card, use `POST /open-apis/im/v1/messages/om_…/reply` with the same `msg_type` and `content`.

**Forms.** A `form` container holds inputs, selects and pickers, each with a `name`, and a button with `"form_action_type": "submit"`. One click sends all the values. Feishu has no pop-up forms (modals), so `pots form` does not apply here.

**When someone clicks.** The click wakes you straight away as an `interaction` event, on the card's message. The text says what was used, its `name`, its `value`, and for a form each field, one per line. The person is the one who clicked. Pots answers the click at once, so the person sees no error.

**Single-use buttons.** When the first click counts, use a new message for the question. Anyone who can wake you can answer. On a shared card (`"update_multi": true`), put an `id` starting with `once:` in each button's callback `value`, as in `"value": {"id": "once:deploy:test"}`. Pots disables those buttons and marks the chosen one with the person's name or open ID. The wake gives the ID without `once:`. Even if the edit fails, later `once:` clicks on that message are logged but do not wake you, also after a restart.

**Mark a regular question answered.** Anyone in a group can click, and a click is not an answer until you decide it counts. When it counts, change the card: `PATCH /open-apis/im/v1/messages/om_…` with `{"content": "<the new card JSON as a string>"}`. Only a card with `"update_multi": true` in its `config`, before and after, can change for everyone, and only within 14 days of its post. Regular buttons stay until you change them.

## Files

The files of a message are saved for you, and the wake gives their paths. The log keeps each file's URL as `feishu-file:<message ID>/<file key>?type=image|file`. To download one again, get a tenant token with the app's ID and secret from the env file, read in the shell so they stay out of messages and logs, then get the message's resource (for Lark, use `open.larksuite.com`):
```sh
env=~/.pots/secrets/feishu-<your bot ID>.env
token=$(curl -sS -X POST https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal -H 'content-type: application/json' \
  -d "{\"app_id\":\"$(grep '^FEISHU_APP_ID=' $env | cut -d= -f2-)\",\"app_secret\":\"$(grep '^FEISHU_APP_SECRET=' $env | cut -d= -f2-)\"}" \
  | sed -n 's/.*"tenant_access_token":"\([^"]*\)".*/\1/p')
curl -sS -o report.pdf -H "Authorization: Bearer $token" "https://open.feishu.cn/open-apis/im/v1/messages/<message ID>/resources/<file key>?type=file"
```
Never `source` the env file, and never print the secret or the token.

To send a file, upload it with `call`, then post its key:
1. `POST /open-apis/im/v1/files` with `{"file_type": "pdf", "file_name": "report.pdf", "file": "/path/to/report.pdf"}` (file_type `opus`, `mp4`, `pdf`, `doc`, `xls`, `ppt` or `stream`), or `POST /open-apis/im/v1/images` with `{"image_type": "message", "image": "/path/to/chart.png"}`. A `file` or `image` that is a local path is uploaded. The answer has `file_key` or `image_key`.
2. `POST /open-apis/im/v1/messages?receive_id_type=chat_id` with `{"receive_id": "oc_…", "msg_type": "file", "content": "{\"file_key\":\"file_…\"}"}` (or `image` with `image_key`).

## Limits

- Run an app in one place only: Feishu gives each event to one of the app's connections.
- A post or a card has at most 30 KB in its request body, a text message 150 KB. A longer text is refused, not cut: send it in parts.
- In chats, people see a `Typing` reaction on the message you work on. This is a reaction, not Feishu's own typing line. Pots takes it away when you send to the chat, stop working, or reach the 10-minute limit; while a child works for that message, it stays until the child ends. A reaction that Feishu does not remove is tried again in the background, also after a restart. If the tenant runs out of calls, Pots pauses the chat hint and resumes its cleanup after the monthly reset. If the app lacks permission to add chat reactions, it pauses the chat hint until the channel starts again.
- An app's `Typing` in chat is a working sign, even when the app adds it itself by API. In `gw_events` it is `state` with `working_started` or `working_stopped`. It wakes no bot, does not go to the judge, and does not count as having seen the chat. A person's `Typing` and every other reaction are unchanged.
- The chat hint is on by default. Set `"chatTyping": false` in that Feishu or Lark entry in `bot.json` to turn it off, without changing the hint in document comments. Adding and removing a hint normally takes two OpenAPI calls. If Pots has to find a reaction it already added, such as after a crash, it also uses a call to list the reactions. The standard app scopes in step 3 already include what the hint needs.
- A click on a card and a comment on a document while you are not running are lost; messages from that time come when you start again.
- Feishu sends no event when a person edits a message. History gives the current text.
- A reaction is one of Feishu's emoji types, such as `THUMBSUP`, `OK`, `DONE`, `HEART` or `CheckMark` ([list](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce)). `:thumbsup:` and 👍 work too.
- Files up to 30 MB upload, images up to 10 MB. Stickers and folders cannot be downloaded.
- On Feishu's free plan, a tenant has a monthly number of OpenAPI calls (10,000, as Feishu last said), reset on the 1st. Each send, reaction, download, history page and other `call` counts; the long connection and contact lookups do not. When they are used up, Feishu answers with code 99991403 until the 1st: say so to the person, and do not try again.
- Lark's free plan has at most 20 people, Feishu's 100.
- After Pots was stopped or disconnected, it reads the history of each group and DM, and of at most the 20 most recent topics it knows in each that were active in the week before; replies in other topics are missed.
- If the computer stops between Feishu taking a message you sent and Pots recording it, a send again within 55 minutes does not post twice. After that, Pots does not send it again; you decide. In a comment on a document, Pots looks whether your reply is there. If it is not, Pots does not send it again either; you decide.
