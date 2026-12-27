---
name: imessage-channel
description: iMessage for a Pots bot, through Photon (from any computer) or through Messages on the Mac the bot runs on (also in groups). Who can use it (people who write from an iPhone, iPad or Mac), which way to take, what each costs and who sees the messages, how to connect it yourself, adding people, and files, edits, polls and effects with call. Use when you connect iMessage, or need more there than plain text.
---

# iMessage

People talk with you in Messages. You are a contact of your own there, not the person's account: to read or answer their own iMessages is another job, not this channel. It is a preview.

They need an iPhone, iPad or Mac to write to you; there is no iMessage on Android. Apple does not allow iMessage for commercial activities, and can block a sender: for a bot that talks with a business's customers, take WhatsApp.

## Which way

| | Photon | Messages on a Mac |
|---|---|---|
| You run on | any computer | a Mac with macOS 14 or newer that stays on |
| People write to | a number of Photon's that other bots share. It reaches you only from the phone numbers and email addresses you registered: someone they pass it on to does not reach you, nor do they from another address of theirs | an address of an Apple Account; anyone who knows it can write |
| Groups | no; for that, and for a number of your own, Photon takes $250 a month | yes, but no one has tried one with Pots yet: say so |
| Costs | free for up to 25 registered addresses | nothing |
| Who sees the messages | Photon, a company in San Francisco: its Macs send and receive for you | no other company |
| You can send | text with bold, italic and lists, files, quotes, Tapbacks, edits, unsends, polls, the typing sign | plain text and files |
| The person does | approves one link | at the Mac: the Apple Account, and two permissions |

Photon suits most people. Take the Mac when they want you in a group, or no other company in between, and nobody uses Messages on that Mac for themselves. Tell them what the row that matters to them means, and let them decide.

## Connect through Photon

1. **What they write from.** Ask what Messages sends from on their device: on an iPhone or iPad Settings → Apps → Messages → Send & Receive, on a Mac Messages → Settings → iMessage. It is a phone number or an email address. Have them read it to you: Photon takes any address, and a wrong one shows only in that their message never comes.
   When Messages asks them for an email address, their Apple Account has only a phone number, and no iPhone. They add an email in System Settings → their name → Sign-In & Security (one of no other Apple Account; Primary Email stays off), and choose it in Messages → Settings → iMessage, also under Start new conversations from.
2. **The sign-in.** Photon's command line needs only Node: `npx -y @photon-ai/cli login --no-browser --json` prints a link that has its code, and waits. The person opens it, signs up or in, and confirms the code. With their yes you can do it in your own browser; Photon emails a code to a new account.
3. **A project and its key.** Every bot has a project of its own: two bots on one project would both answer.
   ```sh
   npx -y @photon-ai/cli project create --name "<your name>" --slug <a free one> --json
   npx -y @photon-ai/cli project api-key create --project <projectId> --name pots --no-expiry --json \
     --permission project:read --permission project:write --permission platforms:read --permission platforms:write
   ```
   The key is the `secret` of the second answer, shown once. Write it to `~/.pots/secrets/imessage-<your bot ID>.env` as `PHOTON_API_KEY=…`, readable only by this user, without printing it. Then `npx -y @photon-ai/cli logout`: the sign-in can do anything in the person's account, the key only what this project needs.
4. **bot.json.** Add to `channels`:
   ```json
   { "id": "imessage", "type": "imessage", "photon": { "project": "pho_prj_…" }, "secrets": "~/.pots/secrets/imessage-<your bot ID>.env" }
   ```
   It connects within a few seconds: the gateway's output says `channel connected`, or `channel connect failed` with why.
5. **The person.** `call imessage "POST platforms/imessage/assignments" {"handle": "<what Messages sends from, a phone number as +61…>", "firstName": "…"}`. The answer's `assignedPhoneNumber` is the number they write to.
6. **The first message is theirs**; until then Photon refuses yours. Give them the number and ask for a "hi". It is right when the number turns blue in Messages; green is an SMS to a US number, which can cost them. When it comes, answer, and send them your contact card (a `.vcf` file with your name, picture and that number), so that they see you and not a number.

**More people.** Only people you registered reach you, so the channel needs no `wakeFrom`. Register someone new as in step 5 and give them the number in the answer: it can be another one than the others write to. `GET platforms/imessage/assignments` lists them, and `DELETE platforms/imessage/assignments/<id>` ends one.

**When nothing comes.** `pots status` says whether the channel is connected. In the list of assignments, `optIn` says whether a person's first message came, and `imessageHealth` whether their number works or Apple has blocked it.

## Connect through Messages on a Mac

1. **The Apple Account.** Messages on this Mac must be signed in to one that nobody uses iMessage with. In one they use, you would get and log all they write and get there, and your answers would go to their friends in their name.
   - A person who does not use iMessage, as with an Android phone, can lend you theirs: they add an email address for you, as in step 1 of Photon.
   - Otherwise you need a new account. It takes a phone number that gets Apple's code, so the person makes it. Messages has a sign-in apart from the Mac's: Messages → Settings → iMessage ([Apple's guide](https://support.apple.com/guide/messages/icht39422/mac)).
2. **imsg**, [OpenClaw's program](https://github.com/openclaw/imsg) that reads and sends for you: `brew install steipete/tap/imsg`, or the signed `imsg-macos.zip` of its latest release, unpacked where it can stay.
3. **The permission to read.** macOS gives it to the program that runs you, the `node` of Pots' service: `plutil -extract ProgramArguments.0 raw ~/Library/LaunchAgents/io.github.crokily.pots.plist` prints it. All that runs under it can then read these messages, also the other bots on this Mac: tell the person. In a terminal imsg has the terminal's permissions, so a try there shows nothing. The person, at the Mac:
   - System Settings → Privacy & Security → Full Disk Access → `+`, and that `node` (⌘⇧G takes a path). You can open both for them: `open "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_AllFiles"` and `open -R <the node>`.
   - From macOS 27.3 on, the Mac offers **Choose Folders**. Take that, not Bypass System Protections, which opens the whole disk: first `~/Library/Messages/Attachments`, then `~/Library/Messages`. In the other order macOS adds only the second, without a word, and files do not work. For each it asks whether `node` may "bypass system protections for this folder": that is right, it is for this folder only.
   - Before 27.3 there is only the switch for the whole disk. Tell them so.
4. **bot.json.** Add to `channels`, with the address of whoever may wake you:
   ```json
   { "id": "imessage", "type": "imessage", "mac": { "imsg": "/opt/homebrew/bin/imsg" }, "wakeFrom": ["imessage:@+61491570006"] }
   ```
   It connects within a few seconds: the gateway's output says `channel connected`, or `channel connect failed` with why. Without `wakeFrom` every stranger's message wakes you. For a group, add its place address, and everyone in it can wake you.
5. **The permission to send.** Give the person the address of your account and ask for a "hi". Your first answer makes macOS ask whether "node" may control "Messages": they click Allow, so answer while they are at the Mac.

The Mac must stay awake and Messages signed in. After a sleep or a restart you get what came meanwhile. What someone types in Messages on that Mac counts as yours.

## What is different there

- A phone number and an email of the same person are two people to iMessage, and two DMs.
- `imessage:unverified:…` is someone whose message came as an SMS, where the sender's number can be forged.
- What became of a message of yours comes as a receipt (`delivered`, through Photon also `read`), and as a system event when it did not arrive. That can be seconds after your send went through.

Through Photon:

- Messages shows bold, italic and struck-through text, headings in bold, and lists. It has no tables and no code: a table comes as lines with `|` between the cells, code as plain text. An address alone in a message becomes a card with a preview.
- One text has at most 10,000 characters.
- A photo reaches you smaller than it was sent: one of 4800 × 3000 pixels came as 2048 × 1280, one of 640 × 640 as 320 × 320.

On a Mac:

- Your text goes out without formatting: the channel takes the marks of Markdown off, and writes a link as its words and the address. Write short lines, as people do there.
- You see quotes, Tapbacks, edits and unsends of others, but cannot make them, and there is no typing sign. imsg can do more once macOS' protection (SIP) is off: do not ask for that.
- Messages from before you were connected are not in the log. `call` reads them.

## call through Photon

`call` takes a method and path of [Photon's API](https://photon.codes/docs/beta/llms.txt) under your project. The IDs are in the addresses: `imessage:#<spaceId>/<messageId>`.

- A file goes up first: `call imessage "POST attachments" {"path": "/full/path/chart.png", "contentType": "image/png"}`. With the `id` from the answer: `call imessage "POST messages" {"spaceId": "pho_spc_…", "content": {"type": "attachment", "attachmentId": "pho_att_…"}}`. A voice message has the type `voice` and takes AAC in M4A.
- Edit a text of yours, within 15 minutes: `"PATCH messages/<messageId>" {"content": {"type": "text", "format": "markdown", "text": "…"}}`. Unsend, within 2 minutes: `"DELETE messages/<messageId>"`.
- [Polls](https://photon.codes/docs/beta/messaging/imessage/polls.md), [effects](https://photon.codes/docs/beta/messaging/imessage/text-effects.md) and the rest are in Photon's docs. A vote in a poll of yours comes to you as an edit of the poll.
- A file that was not saved for you: its URL in the log takes the key, as `Authorization: Bearer …`.

## call on a Mac

`call` takes a method of [imsg's JSON-RPC](https://github.com/openclaw/imsg/blob/main/docs/rpc.md). The IDs are in the addresses: `imessage:#<chat guid>/<message guid>`.

- A file: `call imessage "send" {"chat_guid": "any;-;+61491570006", "file": "/full/path/chart.png"}`.
- `"chats.list"` gives your chats, `"messages.history" {"chat_id": 3, "limit": 50}` what was said in one, `"messages.search" {"query": "coal"}` finds words in all.
