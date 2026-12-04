# Channels

One bot can be in several chat apps at once, with one memory. Tell it which app to join; it sets itself up there and asks you only for what it cannot do.

**Best for a team: Slack, Discord, and Feishu and Lark.** There the bot reads every message of a group, anyone on the team can talk to it, and bots hear each other, so several can work together in one group. Telegram works for groups, but its bots hear each other only once Telegram's Bot-to-Bot Communication Mode is on. Personal WeChat is for one person and one bot. WhatsApp is a business number that each person talks with apart.

| | Group chats | Your team | Bots hear each other | Buttons and forms | Missed messages |
|---|---|---|---|---|---|
| **Slack** | ✅ Every message in its channels | ✅ | ✅ One bot picks up what another said | ✅ Buttons, menus, forms | ✅ |
| **Discord** | ✅ Every message in its channels and threads | ✅ | ✅ One bot picks up what another said | ✅ Buttons, menus, forms | ✅ |
| **Feishu and Lark** | ✅ Every message in its groups and topics | ✅ People the admin chooses | ✅ One bot picks up what another said | ✅ Cards with buttons and forms | ✅ Groups, DMs, and up to 20 recent topics in each group |
| **Telegram** | ✅ Once its group privacy is off | ✅ A DM needs Start first | ⚠️ Only once Telegram's Bot-to-Bot mode is on | ⚠️ Buttons, no forms | ⚠️ Last 24 hours only |
| **Personal WeChat** | ❌ | ❌ Only the person who scanned the code | ❌ One bot per WeChat account | ❌ | ✅ |
| **Microsoft Teams** (preview) | ✅ If whoever adds it allows it and the organisation lets them; else @mentions only | ✅ | ❌ Bots hear only people | ✅ Adaptive Cards | ⚠️ Channels and group chats, not DMs |
| **WhatsApp** (preview) | ❌ One DM per person with its business number | ✅ Anyone who writes to the number | ❌ | ⚠️ Up to 3 reply buttons, no forms | ⚠️ What Meta sends again, for up to 7 days |

The bot also talks with you in the terminal of its computer (`pots chat`). QQ is next. Want another app? [Open an issue](https://github.com/Crokily/pi-durable-bot/issues/new). Each app is one adapter in [`src/channels/`](../src/channels); the core stays the same.

| Channel | What it does there | What it cannot do | How it connects |
|---|---|---|---|
| **Slack** | Channels, threads and DMs. Buttons, menus and forms. Shows "is working…" while it works. Catches up on what it missed while it was down. | | It makes its own Slack app in its browser; someone allows the install (in some workspaces, an admin). No public address needed. |
| **Discord** | Servers, threads and DMs. Buttons, menus and forms. Typing. Catches up after downtime. | One message holds at most 2,000 characters, so a longer one goes in parts. A crash during a send can send it twice when the bot is back more than a few minutes later. | It makes its own Discord application; someone who can manage the server adds it. |
| **Feishu and Lark** | Groups (every message), topics and DMs. Cards with buttons and forms. Catches up after downtime. | No typing indicator: Feishu has none. No event when a person edits a message. On Feishu's free plan, a monthly number of API calls (10,000, as Feishu last said). | You open a link, sign in and press Create; the tenant's admin approves (on your own tenant, that is you). |
| **Telegram** | Groups, topics and DMs. Inline buttons. Typing. | Sees other bots' messages only once Telegram's Bot-to-Bot Communication Mode is on. Sees reactions only as a group admin. Gets what it missed only within 24 hours. A crash during a send can send it twice. | You make the bot with @BotFather, turn its group privacy off, and give it the token. |
| **Personal WeChat** | One chat with the person who scanned the code. Text, Markdown, pictures and files both ways. Sees which message you quote; it cannot quote itself. Typing. Catches up on what came while it was down. | No groups, edits, reactions or history. One WeChat account has one bot: binding another ends the first. After each of your messages it can send only a few replies (8 in a test), and after a long silence it may not get through, so a reminder it sets for later may not arrive. A crash during a send can send it twice. | You scan a QR code with WeChat on your phone. |
| **Microsoft Teams** (preview) | Channels and chats. Adaptive Cards with buttons and inputs. Typing. | Never sees other bots' messages. DMs sent while it was down are lost. Needs a work or school Microsoft 365 account with custom apps allowed. A crash during a send can send it twice. | You sign in with a code; it makes the app, and you add it in Teams. |
| **WhatsApp** (preview) | One DM per person with a business number, through Meta's Cloud API. Text, pictures, files, reactions, reply buttons. Typing, which also marks the person's message read. Gets what Meta sends again after a downtime. | No groups, edits or history. It writes only within 24 hours of the person's last message. Meta's terms bar general-purpose AI assistants there, except for users in the EEA, Brazil and Türkiye; a business's bot for its own customers is fine. Meta lets a new business send only once it is verified; sending is tested only up to Meta's API so far, receiving live. A crash during a send can send it twice. | You make a Meta app and give the bot its tokens; Meta posts each message to the bot's public address. |
