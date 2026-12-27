---
name: imessage-channel
description: iMessage for a Pots bot, through Photon. Who can use it (people who write from an iPhone, iPad or Mac), what Photon costs and sees, how to connect it yourself (the person approves one link), adding people, and files, edits, polls and effects with call. Use when you connect iMessage, or need more there than plain text.
---

# iMessage

People talk with you in Messages, in a DM each. Photon, a company in San Francisco, sends and receives for you on its Macs, and gives each person a number to write to. You are a contact of your own there, not the person's account: to read or answer their own iMessages is another job, not this channel. It is a preview: Photon marks its API as one too.

## Before you connect

Tell the person these, and let them decide:

- They need an iPhone, iPad or Mac to write to you. There is no iMessage on Android.
- What you write to each other passes through Photon.
- The number is Photon's, and other bots share it. It reaches you only from the phone number or email address you registered. Someone they pass it on to does not reach you, nor do they from another address of theirs.
- Photon is free for up to 25 such addresses. You cannot be added to a group; for that, and for a number of your own that anyone can write to, Photon takes $250 a month.
- Apple does not allow iMessage for commercial activities, and can block a number. For a bot that talks with a business's customers, take WhatsApp.

## Connect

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

## More people

Only people you registered reach you, so the channel needs no `wakeFrom`. Register someone new as in step 5 and give them the number in the answer: it can be another one than the others write to. `GET platforms/imessage/assignments` lists them, and `DELETE platforms/imessage/assignments/<id>` ends one.

## What is different there

- A phone number and an email of the same person are two people to iMessage, and two DMs.
- `imessage:unverified:…` is someone whose message came as an SMS, where the sender's number can be forged.
- Messages shows bold, italic and struck-through text, headings in bold, and lists. It has no tables and no code: a table comes as lines with `|` between the cells, code as plain text. An address alone in a message becomes a card with a preview.
- One text has at most 10,000 characters.
- A photo reaches you smaller than it was sent: one of 4800 × 3000 pixels came as 2048 × 1280, one of 640 × 640 as 320 × 320.
- What became of a message of yours comes as a receipt (`delivered`, `read`), and as a system event when it did not arrive. That can be seconds after your send went through.

## call

`call` takes a method and path of [Photon's API](https://photon.codes/docs/beta/llms.txt) under your project. The IDs are in the addresses: `imessage:#<spaceId>/<messageId>`.

- A file goes up first: `call imessage "POST attachments" {"path": "/full/path/chart.png", "contentType": "image/png"}`. With the `id` from the answer: `call imessage "POST messages" {"spaceId": "pho_spc_…", "content": {"type": "attachment", "attachmentId": "pho_att_…"}}`. A voice message has the type `voice` and takes AAC in M4A.
- Edit a text of yours, within 15 minutes: `"PATCH messages/<messageId>" {"content": {"type": "text", "format": "markdown", "text": "…"}}`. Unsend, within 2 minutes: `"DELETE messages/<messageId>"`.
- [Polls](https://photon.codes/docs/beta/messaging/imessage/polls.md), [effects](https://photon.codes/docs/beta/messaging/imessage/text-effects.md) and the rest are in Photon's docs. A vote in a poll of yours comes to you as an edit of the poll.
- A file that was not saved for you: its URL in the log takes the key, as `Authorization: Bearer …`.

## When nothing comes

`pots status` says whether the channel is connected. In the list of assignments, `optIn` says whether a person's first message came, and `imessageHealth` whether their number works or Apple has blocked it.
