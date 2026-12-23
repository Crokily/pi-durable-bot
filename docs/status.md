# Status

pi-durable-bot runs every day as a teammate in a real workspace. What works today, then where to find what is next.

## What works today


- [x] Slack adapter (socket mode), with backfill after downtime
- [x] Discord adapter (Gateway WebSocket), with backfill after downtime. A send again within 2 minutes of the first carries the same nonce, so Discord does not post it twice; later, a send with an unknown outcome is not posted again, and the bot decides
- [x] Telegram adapter (long polling). Telegram's Bot API cannot read history or look up a sent message, so the bot gets what it missed only within 24 hours, and a send with an unknown outcome is not posted again: the bot decides
- [x] Microsoft Teams adapter, a preview (Socket Mode, or HTTP at the public address), with backfill of channels and group chats through Microsoft Graph. Tested with fakes and Microsoft 365 Agents Playground, not yet in a real organisation: the live socket, the permissions people grant, the backfill, files, admin policies and rate limits are untested. A send with an unknown outcome is not posted again, as on Telegram
- [x] Feishu and Lark adapter (the long connection of Feishu's SDK, so no public address), with backfill of groups, DMs and recent topics through the history API. Tested live in a Lark tenant (DMs, every message of a group, topics, the bot's own edits, reactions, recalls, files, card buttons and forms, the bot added and removed, the backfill after a restart, the scan-to-create app); comments on documents only against a stand-in for Feishu so far; not yet in a Feishu (mainland) tenant, with many people, or at the free plan's monthly API limit. A send again within 55 minutes of the first does not post twice; later, one with an unknown outcome is not posted again, as on Telegram
- [x] Personal WeChat adapter, through Tencent's WeChat ClawBot (the iLink bot API's long polling, so no public address): the person scans a QR code with WeChat, and talks with the bot in one chat. WeChat gives a bot no groups, history, edits or reactions, and takes its messages only for a while after the person's last one. Tested live with a mainland WeChat account (the binding by a phone scan; text, Markdown, typing, pictures and files both ways, a quote, about 16 KB in one message, messages sent while the gateway was down, the limit on the bot's messages after one of the person's); not yet a voice message, a binding that WeChat asks digits for, or how long WeChat keeps messages for a bot that is down. A send with an unknown outcome is not posted again, as on Telegram
- [x] WhatsApp adapter, a preview, through Meta's WhatsApp Business Cloud API: one DM per person, pushed to a webhook on the page server (so the computer needs a public address), with text, images, documents, audio, video, stickers, locations, reactions and the typing sign; people known by their business-scoped user ID, so a person who hides their phone number behind a username keeps one DM; a send within WhatsApp's 24-hour window, and a clear error when it is closed. Tested against a fake Graph API with Meta's documented payloads, and live on Meta's test number with a person's WhatsApp: Meta's webhook check and signature, text, a picture and a PDF downloaded, reactions added, replaced and removed, quote replies, the typing sign, people known by their BSUID, a message sent while the gateway was down arriving when Meta sent it again, and a send that failed shown in the person's DM. The bot's messages, reactions and buttons were taken by Meta's API but not delivered: Meta lets a new business send only once it is verified, so delivery is not yet tested. A send with an unknown outcome is not posted again, as on Telegram. **Meta's terms limit what the bot may be there.** Since 15 January 2026, the WhatsApp Business Solution Terms ("AI Providers") bar general-purpose AI assistants from the WhatsApp Business Platform when the assistant is the main thing the number offers, except for users in the European Economic Area, Brazil and Türkiye, where the law makes Meta allow them. A bot that answers a business's own customers about that business is fine. A general personal assistant on WhatsApp is not, and Meta can suspend the number at once. Meta's [pricing for AI Providers](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/ai-providers) lists the markets
- [x] Email adapter: the bot's own address, read over IMAP (IDLE, read-only, so it never marks or moves an email) and sent through SMTP, at AgentMail or any provider with IMAP and SMTP. On AgentMail it also listens to AgentMail's WebSocket, whose news comes within seconds, where AgentMail's IMAP shows a new email about a minute later. One email conversation (by Message-ID, In-Reply-To and References) is one place; a sender is who From says only when a DKIM signature of their own domain passed and covers the header that names the bot. An answer names its own recipients (`call` `send` with `inReplyTo`); a send to a conversation is refused, and Pots' own lines while the model cannot answer are RFC 3834 automatic replies to the Return-Path. A send cut off by a crash is found in Sent by its Message-ID or its X-Pots-Send mark, both made with the bot's own key (one an older Pots sent, by what it used then), where the server keeps a copy (Gmail and AgentMail do); one that is not there is not sent again, as on Telegram. Tested against ImapKit and smtp-server, and live (2026-12-09) on AgentMail (`@agentmail.to`, signed up through its API) and on a Gmail mailbox with an app password: answers in a conversation, an attachment both ways, a stranger only logged, a conversation the bot followed for a third person's answer, a new email to a person, no flag changed on the mailbox's other email
- [x] Mention, DM, judge and timer wakes, grouping, and steering
- [x] Code mode on its own machine, `pots` command line
- [x] Turning the page with notes, compaction as a fallback
- [x] Memory it keeps by itself, its own and one shared about you, tidied at most once a day; a pass after each piece of work that saves what it missed, off by default
- [x] Crash-safe inbox and outbox, tested with a forced crash mid-send
- [x] Several bots per machine
- [x] `pots init`: the AI and the name on a setup page in the browser, also from a phone through a link, or in the terminal, in English, Chinese or Brazilian Portuguese; then the bot sets up its own chat apps with you in its chat on that page, or in the terminal
- [x] macOS, Linux and Windows, as a background service of the user
- [x] The screen, mouse and keyboard of its computer, used like a person (computer use), or no screen on a server
- [x] Children for longer work in the background, whose final messages are kept across restarts; they wake the bot themselves when it needs to know
- [x] Any model pi can use: subscription logins, API keys, OpenAI-compatible endpoints, local models
- [x] A judge you choose: the bot's own model, Jev or another classifier, a local llama.cpp model, or none
- [x] `AGENTS.md`, Agent Skills and images as in a pi session
- [x] MCP servers and code mode, through pi's own MCP support
- [x] Pages, buttons, forms and a password page, with a public address that needs no setup
- [x] A desktop page: a person takes over the bot's screen from a link, on a phone or a computer, and hands it back

## What is next

Plans are GitHub issues, with a label for their status:

- [In progress](https://github.com/Crokily/pi-durable-bot/issues?q=is%3Aissue+is%3Aopen+label%3A%22status%3A+in+progress%22): the maintainers are working on it
- [Planned](https://github.com/Crokily/pi-durable-bot/issues?q=is%3Aissue+is%3Aopen+label%3A%22status%3A+planned%22): we mean to do it, and it has not started
- [Ideas](https://github.com/Crokily/pi-durable-bot/issues?q=is%3Aissue+is%3Aopen+label%3A%22status%3A+idea%22): directions we may take, not scheduled
- [Help wanted](https://github.com/Crokily/pi-durable-bot/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22): contributors' help is welcome, such as a test where the maintainers have no access
- [Not planned](https://github.com/Crokily/pi-durable-bot/issues?q=is%3Aissue+label%3A%22status%3A+not+planned%22): decided against, each with the reason

An issue labelled [design first](https://github.com/Crokily/pi-durable-bot/issues?q=is%3Aissue+is%3Aopen+label%3A%22design+first%22) has no settled design yet: discuss it there before you open a pull request. To ask for something new, open an issue as [CONTRIBUTING.md](../CONTRIBUTING.md) says.
