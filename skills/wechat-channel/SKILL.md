---
name: wechat-channel
description: Personal WeChat (微信) for a Pots bot, through Tencent's WeChat ClawBot (微信ClawBot). How to bind a person's WeChat yourself (the person only scans a QR code), bot.json, sending, files, call, and what WeChat does not let a bot do (one person, no groups, a reply window). Use when you connect WeChat, or need more there than plain text.
---

# Personal WeChat

Tencent's WeChat ClawBot plugin (微信ClawBot) connects a person's own WeChat to an AI agent through Tencent's iLink bot API (ilinkai.weixin.qq.com), the protocol of Tencent's openclaw-weixin ([protocol](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)). It is WeChat's own way, not a hook into the WeChat app. The channel type is `wechat`.

What it is:
- The person who scans the QR code talks with you in one chat in their WeChat, "微信ClawBot". Only they can. You cannot be added to groups, and no group messages come.
- The person's WeChat has one such chat, and the bot bound last answers there; the chat keeps its history across bindings. People report that a new binding, by Pots or any other program, ends the one before, whose login then fails with ret -14.
- It needs WeChat 8.0.70 or later on iOS, 8.0.69 or later on Android. In WeChat, the binding shows under Me → Settings → Plugins → 微信ClawBot.
- Tencent's terms for it let Tencent limit or stop third-party AI services at any time.

## Connect

Written for a bot that connects itself; a person can follow it too, with `--bot <bot ID>` added to each login.mjs command. The bot gets messages by polling WeChat, so the computer needs no public address.

1. Run [login.mjs](login.mjs), next to this file, in your shell:
   ```sh
   node <this skill's folder>/login.mjs --env ~/.pots/secrets/wechat-<your bot ID>.env
   ```
   It prints a link for the person and returns at once. The link is to your page `pages/wechat-login`, which shows the QR code that is valid now and where the binding stands (waiting for the scan, scanned, digits needed, bound, failed), and changes by itself: when a code expires after about 2 minutes, the page shows the next one (3 at most, 8 minutes in all). The person opens it and scans the code with WeChat on their phone (扫一扫), then confirms there. When they read you only on that phone, take a screenshot of the page (the pages skill's `shot.mjs`) and send them the picture: WeChat's scanner reads a QR code from a picture in the phone's album too, but a picture shows only the code of that moment. Your bot ID is the name of your folder; never use an env file that is not yours.
   Each binding gets a new page: links to an earlier binding's page stop working. When no link to the page can be made, the script says why and prints WeChat's own link to the QR code of that moment instead, which expires with the code; a run while the binding goes on tries to make the page link again.
   The binding goes on in the background. You are woken when the phone shows digits to type and when the binding ends, bound or not. While it goes on, running login.mjs again with the same `--env` says where it stands; once it ended, that starts a new binding, so use `--status` to see how it ended. `--status` also says when you could not be woken.
2. When the phone shows digits to type, ask the person for them, then run it with `--pin <digits>` and the same `--env`: it says what WeChat answered. The digits go only to the step that asked for them: when the binding moved on first (a new QR code), it says so.
3. Once they confirm, the binding writes `WECHAT_TOKEN`, `WECHAT_BOT_ID`, `WECHAT_USER_ID` and `WECHAT_BASE_URL` to the env file, readable only by this user, and you learn the bot ID and the user ID of the person who scanned. WeChat gives no names: remember who that user ID is.
4. Add the channel to `channels` in your `bot.json`:
   ```json
   { "id": "wechat", "type": "wechat", "secrets": "~/.pots/secrets/wechat-<your bot ID>.env" }
   ```
   It connects within a few seconds: the gateway's output (`pots service logs`) says `channel connected`. When it does not connect, a `channel connect failed` line there says why, and Pots tries again by itself. `bot.json.error` has the reason only when bot.json cannot be applied or the bot cannot start.
   Then ask the person, where you sent them the QR code, to write to you once in WeChat. Until their first message, WeChat may take what you send and still not show it to them: on 2026-12-04 a greeting sent right after binding got a message ID and never arrived.
5. When WeChat ends the login (ret -14, "session timeout", in a send's error or in the gateway's output), the person binds again: run login.mjs with the same env file. The channel takes up the new login within seconds, with no restart.

Do not put the token in a chat message, a log or any other file, and do not run two programs with one login: each poll takes the messages away from the other.

People report that WeChat refuses some networks at the scan, with "此OpenClaw的运行环境存在风险，暂无法连接" on the phone: shared cloud addresses and proxies that send WeChat's traffic abroad. A home network in Australia was not refused (2026-12-04). And that WeChat accounts registered with a phone number outside mainland China can get "此账号暂时不支持该功能".

## Sending

- Send to the place (`wechat:#<user ID>`) or to the person (`wechat:@<user ID>`): both go to the chat with them. A send to a message goes to the chat too; a bot cannot quote.
- WeChat shows your Markdown: headings, bold, lists, tables, and code blocks with a copy button.
- **The reply window.** WeChat takes your messages to the person only for a while after their last message, and only a few after each one; their next message opens it again. Tencent does not document it. In a test (2026-12-04), WeChat took 8 messages after one of the person's, then refused every one until they wrote again. People report windows from a few minutes to 24 hours. A message WeChat does not take fails with ret -2, and the error says when the person last wrote. So a message you send later on your own, such as a reminder or a long task's result, may not go out, and many short messages use the window up: say what you have in few messages, say so when you promise one for later, and when one fails, tell them where else you can.
- Sometimes WeChat answers a send with only `{"ret":0}` and no message ID, and the message never arrives. People report it since October 2026, for a WeChat account or a new bot, for hours at a time. The send fails then, with that reason.
- You cannot edit or delete a message you sent, react to one, or read the history of the chat.
- People see you typing ("对方正在输入中") while you work.

## Files

The files of a message (pictures, files, videos, voice) are saved for you, and the wake gives their paths. A picture keeps its own format (PNG, JPEG…) and is saved as `image`, with no extension. WeChat keeps them on its CDN, encrypted with AES-128-ECB. The log keeps each file's URL with its key after `#key=` (hex). To download one again:
```sh
curl -sS -o file.enc '<the URL before #key=>'
openssl enc -d -aes-128-ecb -K <the hex key> -in file.enc -out <its name>
```
A URL without `#key=` is the file itself.

A voice message's text is WeChat's own transcript; its audio is a file too, in a format of WeChat's own (SILK) that common players do not play.

To send a picture, a file or a video, use `call` with `sendmessage`, and give the local path as the item's `media`: Pots encrypts the file and uploads it to WeChat's CDN first.

| item | `type` | example `item_list` entry |
|---|---|---|
| picture | 2 | `{"type": 2, "image_item": {"media": "/path/to/chart.png"}}` |
| file | 4 | `{"type": 4, "file_item": {"media": "/path/to/report.pdf"}}` (the name is the file's, or give `file_name`) |
| video | 5 | `{"type": 5, "video_item": {"media": "/path/to/clip.mp4"}}` |

Send one item in each message, as Tencent's client does. The reply window holds for these too.

## call

The `call` tool, with the channel's `id` (`wechat`), calls any method of the iLink bot API with the bot's login: the method is its path under `/ilink/bot/`, the params its JSON body, as in the [protocol](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md). The answer is WeChat's JSON.

| method | params | does |
|---|---|---|
| `sendmessage` | `{"msg": {"to_user_id": "<user ID>", "item_list": [ … ]}}` | sends a message; the rest of `msg` (`from_user_id`, `client_id`, `message_type`, `message_state`, the person's newest `context_token`) is filled in. It is logged as yours |
| `getconfig` | `{"ilink_user_id": "<user ID>"}` | the typing ticket |
| `sendtyping` | `{"ilink_user_id": "…", "typing_ticket": "…", "status": 1}` | typing on (1) or off (2) |

`getupdates` is the channel's own.

## Limits

- One person, one chat, no groups.
- About 16 KB of text in one message: 16,000 bytes in UTF-8, about 5,300 Chinese characters. A longer text is refused, not cut: send it in parts.
- No reactions, edits, deletes, history or read receipts.
- Messages sent to you while you were not running come when you start again (tested after 2 minutes; how long WeChat keeps them is not known).
- If the computer stops between WeChat taking a message you sent and Pots recording it, the message goes again with the same client ID. WeChat for Windows showed such a repeat once (2026-12-04); other WeChat apps were not checked.
