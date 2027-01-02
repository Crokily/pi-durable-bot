# Connecting chat apps

A person tells the bot which chat app to join ("join our Slack"). The bot sets itself up there with that app's skill. It makes its own app, writes the tokens to a file in the secrets folder, and adds a channel entry to its `bot.json`. It asks the person only for what it cannot do. A change to `bot.json` applies within seconds, with no restart. The gateway's output says `channel connected`, or `channel connect failed` with why, and Pots tries again. When a connection is lost, Pots connects again by itself and reads what came meanwhile; `pots status` says which channel is down and why, and the bot is woken once after 5 minutes, and once when it is back. One bot can be in several apps at once, with one memory. On Feishu and Lark, a mention in a comment on a document reaches the bot too, and it answers there. A Google Meet call is also a channel ([meetings.md](meetings.md)).

**Surfaces.** Verifiable here: the test channel, real Slack (throwaway apps in a private channel of the run's own), real Discord (app Probe in server Probe Test), real Feishu, real email (AgentMail). Real Telegram for the bot's side: the test bot @colyclawbot (token in `~/.pots/secrets/telegram-test.env`) is an admin of the forum group TEST, `telegram:#-1004423766275`, and posts, edits, buttons and files there. Not reachable: a person's side on Telegram (the Bot API cannot write as a person; a person writes in a Telegram app), Telegram topics the bot makes (it lacks the Manage Topics right), Teams, WeChat and WhatsApp (fake platforms in `test/support/` only), a person's side of iMessage (an Apple device) and the way through Messages on a Mac (what real runs showed is in pull requests #378, #383 and #384), and the bot making its own app in its browser (the run has no screen, and the shared desktop is others').

## Sub-features

- `connect-slack`, `connect-discord`, `connect-feishu` and `connect-email` connect the channel, and the bot hears and speaks there.
- `connect-telegram`, `connect-teams`, `connect-wechat`, `connect-whatsapp` and `connect-imessage` do the same on those apps.
- `connect-live` a channel added to `bot.json` connects without a restart; one removed disconnects.
- `connect-fail` a wrong token gives `channel connect failed` with the reason, and the other channels keep working. So does an entry Pots cannot make, such as `imessage` with no `photon`: that channel is down, and the bot runs with the others.
- `bot-json-error` a `bot.json` that is not JSON, or has a wrong entry, is not applied: `<bot>/bot.json.error` says why, `pots status` says the bot keeps its last good settings, and the file goes when `bot.json` is right again.
- `connect-lost` a channel that is down is named in `pots status` and in the bot's other wakes; it comes back by itself, with the messages it missed.
- `connect-several` one bot in several apps at once.
- `feishu-comment` a mention in a comment on a Feishu or Lark document is answered in that comment.

## How to get to it (user POV)

- Tell the bot in `pots chat` or on the chat page which app to join.
- Edit `channels` in `~/.pots/bots/<id>/bot.json` by hand.
- Mention the bot in a comment on a Feishu or Lark document.
- The network, or the chat app, goes away and comes back.

## Driving it with verify-pots

Preconditions:

- `verify.ts up <id>` and `verify.ts doctor <id>`. The test channel logs a `channel connected` too, so name the one you wait for: `--where channel=<id>`.
- Use one run at a time per test account. Two gateways on one Discord token or one mailbox both get its events.

- **Slack.** Run `verify.ts slack <id> app-create`. It prints the bot's app and bot user, the private channel and the test person. `verify.ts wait <id> --log "channel connected" --where channel=slack` returns. Then `verify.ts slack <id> say "hello"` and `verify.ts slack <id> history` show `person: hello`, then `bot: ack: ...`.
- **Discord.** verify.ts has no command for it. Run `install -m 600 ~/.pots/secrets/discord-test.env <home>/secrets/discord.env`, then add `{"id": "discord", "type": "discord", "secrets": "<home>/secrets/discord.env"}` to `channels` in `<bot>/bot.json`. `verify.ts wait <id> --log "channel connected" --where channel=discord` returns. `verify.ts pots <id> call discord "GET /users/@me/guilds"` lists `Probe Test`. A person's message needs the Discord client. Open it with `verify.ts screen <id> open https://discord.com/channels/<server ID>/<channel ID>`. verify.ts cannot type there, so use `xdotool` on the window ID that `screen open` printed.
- **Feishu.** The same by hand with `~/.pots/secrets/feishu-test.env` as `<home>/secrets/feishu.env` and `{"id": "feishu", "type": "feishu", "secrets": "<home>/secrets/feishu.env"}`. After `channel connected`, `verify.ts pots <id> call feishu "GET /open-apis/im/v1/chats"` lists the app's groups, and `verify.ts pots <id> send "feishu:#<chat ID>" "hello"` posts there.
- **Email.** Do it by hand with `AGENTMAIL_API_KEY` from `~/.pots/secrets/email-test-agentmail.env`. List the inboxes with `curl -s -H "Authorization: Bearer $AGENTMAIL_API_KEY" https://api.agentmail.to/v0/inboxes`, choose one for the bot and one for the person. Write `<home>/secrets/email.env` (mode 600) with `EMAIL_PASSWORD` and `AGENTMAIL_API_KEY`, both that key. Add `{"id": "email", "type": "email", "address": "<bot inbox>", "imap": {"host": "imap.agentmail.to"}, "smtp": {"host": "smtp.agentmail.to"}, "secrets": "<home>/secrets/email.env", "wakeFrom": ["email:@<person inbox>"]}`. `channel connected` comes.
- **iMessage.** By hand, with a project of its own at Photon and its key (`skills/imessage-channel/SKILL.md`): write `<home>/secrets/imessage.env` (mode 600) and add `{"id": "imessage", "type": "imessage", "photon": {"project": "<projectId>"}, "secrets": "<home>/secrets/imessage.env"}`. After `channel connected`, `verify.ts pots <id> call imessage "GET platforms/imessage/assignments"` lists the people. A person's message needs someone who writes from an Apple device; until the first one, Photon refuses the bot's. The way through Messages needs a Mac with its permissions given by a person: report it as not reached, unless one is set up.
- **Wrong token.** Write `DISCORD_BOT_TOKEN=wrong` to `<home>/secrets/discord.env`, then add the channel as above (a changed file alone does nothing to a channel that runs). `gateway.log` gets `channel connect failed` with Discord's reason, then `channel starts again` with the seconds until the next try, and a DM on the test channel is still answered.
- **Cannot be reached.** Write a made-up `FEISHU_APP_ID=cli_0123456789abcdef` and `FEISHU_APP_SECRET` to `<home>/secrets/feishu-none.env` (mode 600), and add `{"id": "feishu", "type": "feishu", "domain": "http://127.0.0.1:45999", "secrets": "<home>/secrets/feishu-none.env"}`: nothing listens there. `pots status` has `feishu (disconnected since …: <reason>)`. A DM on the test channel is answered, and its wake ends with `Disconnected now: feishu, since …`. `verify.ts pots <id> send "feishu:#oc_0123456789abcdef0123456789abcdef" hi --id u1` exits 1, and `gw_outbox` has `u1` as `unsent`. After 5 minutes the bot gets one wake with reason `connection`. Take the entry out of `bot.json`: `pots status` no longer has the channel.
- **Cannot be made.** Add `{"id": "imsg", "type": "imessage"}` with no `photon`. `gateway.log` has `channel connect failed` with `channel imsg: "photon" must give the project at Photon, such as { "project": "pho_prj_…" }`, then `channel starts again` after 5, then 10 seconds. `bot started` still comes, `pots status` has `imsg (disconnected since …: <that reason>)`, and a DM on the test channel is answered.
- **Wrong settings.** Give the test channel's entry `"wakeFrom": ["bob"]`. `<bot>/bot.json.error` has `channel test: "bob" in "wakeFrom" is not an address of this channel; use the address the log gives, such as "test:@123456789"`, and the bot's line in `pots status` ends with `bot.json has an error, so it keeps its last good settings: …`. Write a `bot.json` that is not JSON: the file has the parser's reason. Put the good `bot.json` back: the file goes, and so does the status text.
- **Several at once.** With two channels up, `verify.ts pots <id> status` lists them after `channels`, such as `channels test, slack`. One that is down has its state behind it, such as `discord (disconnected since …: <reason>)`.
- **Proof.** `gateway.log` lines, `verify.ts slack <id> history --save slack.txt`, `verify.ts db <id> "SELECT address, kind, name FROM gw_places" --save places.txt`, `screen <id> shot <name>`.
- **Telegram connect.** Run `verify.ts telegram <id> connect --chat -1004423766275`, then `verify.ts wait <id> --log "channel connected" --where channel=telegram`. `bot.json` has `wakeFrom: ["telegram:#-1004423766275"]` on the channel. `gateway.log` has `channel connected` for `telegram`. Then the bot posts in the test group (see messages.md); `down` deletes its posts. A person's message to the bot needs a person; skip it and say so.

## Gotchas

- Write absolute paths in the run's home. A `~` in `bot.json` is the run's HOME, `<run dir>/user`, not the person's.
- Never point a run at a secrets file of a live bot, such as `slack-probe.env`. Two gateways on one token take each other's events.
- `service_limits_exceeded` from `app-create`: the workspace has no room for the run's two apps (a free one holds 10). Look for runs left behind with `verify.ts list`, and `slack <id> app-delete` or `down` them.
- `down` archives the run's Slack channel and deletes its Slack apps (unless `--keep-slack`) and the home with the copied tokens. The Discord and Feishu apps are shared test apps, and they stay.
- The skills' first step, the bot making its app in its own browser, needs a screen the run does not have. Report it as not reached.
- A connection that drops and comes back, with the messages missed meanwhile, has no step here: `npx vitest run test/connection.behavior.test.ts test/connection.test.ts` covers it against fakes. Nor has `feishu-comment`: a comment needs a person's Feishu or Lark client, and `test/feishu-comments.behavior.test.ts` covers it against a fake.
- `npx vitest run test/telegram.test.ts test/teams.test.ts test/wechat.test.ts test/whatsapp.test.ts test/imessage.test.ts test/imessage-mac.test.ts` runs those channels against fakes. Report that as test coverage, not as a verification on the real app.
- `verify.ts pots <id> service logs` is refused, and in a shell of the run `pots service logs` prints only the run's `journalctl` refusal. Read `<evidence>/gateway.log`.
