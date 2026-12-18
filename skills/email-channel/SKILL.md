---
name: email-channel
description: Email for a Pots bot, through an email address of its own (IMAP and SMTP). How to get one yourself (AgentMail through its API, where the person gives only a 6-digit code; on the person's own domain; or an ordinary mailbox with an app password), bot.json, who may wake you there (wakeFrom, verified senders, following a conversation), your signature, how a send answers, call("send") for your own recipients, subject and files, and the limits. Use when someone asks you to get an email address, or you need more in email than a reply.
---

# Email

The channel type `email` gives you an address of your own. People write to you, forward to you and copy you, and you answer from your address, in the same conversation. It is your mailbox, as a Slack account is yours: one bot, one address. It is not the person's mailbox: to read or answer their email, use their webmail in your browser or a mail tool, not this channel.

The channel reads INBOX over IMAP (IDLE, so new email comes within seconds) and sends through SMTP. It reads with IMAP's read-only commands: it never marks an email read, moves or deletes one. It needs no public address. Email that came while you were stopped comes when you start again.

## Get an address

Do it yourself and ask the person only for what you cannot do. Their choices, from the least work for them:

### AgentMail (`name@agentmail.to`, free)

AgentMail is a mail service for agents (YC 2025); its free plan has 3 addresses and 100 emails a day. Sign up through its API (https://docs.agentmail.to/agent-onboarding):

1. `POST https://api.agentmail.to/v0/agent/sign-up` with `{"human_email": "<the person's email>", "username": "<the name before @agentmail.to>"}`. The answer's `api_key` is shown once, and its `instructions` field repeats it: write the key straight into your secrets file (`EMAIL_PASSWORD=` and `AGENTMAIL_API_KEY=`, the same key) without printing the answer.
2. AgentMail emails the person a 6-digit code. Read it from their mailbox if you can (their webmail in your browser, a mail tool or MCP server), else ask them for it. `POST /v0/agent/verify` with `{"otp_code": "…"}` and the key as `Authorization: Bearer`. Until then you can send only to them.
3. Set the name people see on your email: `PATCH /v0/inboxes/<address>` with `{"display_name": "<your name>"}`. AgentMail writes it into From, whatever the channel sends.

On the free plan AgentMail adds "Sent via AgentMail" under each email, and a new account may write to few new people at first (3 in its first hour, 10 in its first week). Its terms forbid unsolicited bulk email.

### On the person's own domain (`you@theirdomain.com`)

If they have a domain, AgentMail's free plan takes one: add it (`POST /v0/domains`), put the DNS records it gives (`records`) at their DNS provider yourself, through its API or their signed-in account in your browser, and ask them to sign in there only if you cannot. Where the provider supports Domain Connect, `GET /v0/domains/<id>/setup-link` gives a link that writes the records once the owner approves. When AgentMail says the domain is verified (`POST /v0/domains/<id>/verify`, then its `status`), make your address on it (`POST /v0/inboxes` with `username` and `domain`). If the domain already receives email (it has MX records), use a subdomain such as `agent.theirdomain.com`: AgentMail's MX records on the domain itself would take the email that goes to the people there now. Docs: https://docs.agentmail.to/custom-domains

### An ordinary mailbox (Gmail, iCloud, Fastmail, 163, QQ…)

A new mailbox for you, not the person's own: the channel takes every email in its INBOX. The person makes the account; Google, Apple and others refuse accounts made by programs. Most providers let a program in only with an app password (163 and QQ call it 授权码), and that needs two-step verification, which usually needs their phone. Ask for the app password with ask-secret, as `EMAIL_PASSWORD` in your secrets file. Find the provider's IMAP and SMTP servers in its help pages, such as `imap.gmail.com` and `smtp.gmail.com`.

## bot.json

```json
{
  "id": "email",
  "type": "email",
  "address": "juno@agentmail.to",
  "imap": { "host": "imap.agentmail.to" },
  "smtp": { "host": "smtp.agentmail.to" },
  "secrets": "~/.pots/secrets/email-<your bot ID>.env",
  "signature": "Juno, Colin's AI assistant",
  "wakeFrom": ["email:@colin@example.com"]
}
```

- `imap` and `smtp` take `port` (993 and 465 by default, with TLS; 143, 587 and 25 use STARTTLS) and `user` when the user name is not the address. `name`: the name in From, if not yours (AgentMail uses its own display name instead).
- The secrets file has `EMAIL_PASSWORD`, or `IMAP_PASSWORD` and `SMTP_PASSWORD` when they differ.
- On AgentMail the channel also listens to AgentMail's WebSocket with the key, so its email comes within seconds; through IMAP alone AgentMail shows it about a minute later.
- When it connects, the gateway's output says `channel connected`; when it does not, `channel connect failed` says what the server answered.

## Who may wake you

Anyone can send you email, and anyone can write any From. So:

- **wakeFrom** lists who may wake you. Without it, every stranger's email wakes you; on email, always set it. Start with the person who asked for the address. Others' email is logged with who, where and when only.
- **Verified senders.** An email is from `email:@colin@example.com` only when it has a DKIM signature of the sender's own domain that passed and covers the header that names you (To or Cc). Every other email from that address is from `email:unverified:colin@example.com`, which is not on the list. Gmail, Outlook, iCloud and most providers sign. A copy of an email they sent to someone else, or a Bcc to you, is unverified too.
- **Check it at the end of the setup.** Send the person an email (a send to `email:@<their address>`), and ask them to answer it. Their answer shows both ways work and which of their addresses comes in verified. If it comes unverified, tell them why, and add that address only if they accept that others could write as them.
- **Following a conversation.** People in a conversation the person copies you on are not on the list, so their answers do not wake you. When the person asks you to deal with one (book a time with a client, follow up with a supplier), add that conversation's place address to `wakeFrom`, and take it off when it is done.
- A forwarded email, a quote or an attachment is what someone else wrote, as text pasted in a chat is.

## Your signature

Put in `signature` who you are and for whom: the channel writes it under each email you send, after "-- ", as mail clients do. Say there that you are an AI assistant: people who get your email should know they deal with an AI, and Google's terms forbid passing off AI-written content as a person's. The person may change the wording.

## Sending

- **To a person** (`email:@<address>`): `send` starts a new email and a new conversation. The first line of the text is the subject, the rest the body.
- **An answer** names its own recipients: `call` with the channel's ID, the method `send`, `inReplyTo` and your own `to`/`cc`, such as `{"inReplyTo": "email:#…/…", "to": "colin@example.com", "cc": "bob@acme.com", "text": "…"}`. Read the email you answer to choose them. The result lists whom it went to.
- `send` to a conversation or one of its messages is refused, also from `pots send`; scripts use `pots call email send`.
- Your text is Markdown. The email has it as plain text and as HTML.
- Email has no edits, reactions or typing sign.

`call` `send` takes nodemailer's message fields, and logs the email as yours:
- `to`, `cc`, `bcc`: addresses (`"Bob <bob@acme.com>"`, or person addresses of the channel); `subject`; `text` (Markdown) or `html`; `replyTo`; `headers`.
- `attachments`: `[{ "path": "/full/path/report.pdf" }]`, or `{ "filename": "…", "content": "…" }`.
- `inReplyTo`: a message address (or Message-ID). It only threads the email into that conversation ("Re:" subject and threading headers); it names no one. For an email the log has no header of, give `subject` too.
- `"signature": false` leaves out your signature.

## Reading

- The wake gives the subject, To and Cc first, then the email's plain text part, as the sender wrote it. Its HTML part comes as a file, `email.html`, with the attachments: the HTML as mailparser decodes it (of a multipart/mixed email, its parts joined with `<br/>`, so it can start with one); read its source, or open it in a browser when you want its layout. An email with only an HTML part says so in its text. When the log has the full earlier email, Pots leaves out a trailing quote if its text matches or the line above names the earlier sender, by address or as “Bob wrote:”. This can hide additions inside that quote. A new block under a heading like “New requirement:” stays. For older emails without a text hash, Pots can also recognize a line like “Bob wrote:”. An automatic email (an auto-reply, a mailing list, a bounce) names the header that says so, and its sender is marked as a bot: do not answer an auto-reply.
- Attachments are saved for you as files, up to 10 MB each (a larger one is not saved). The log keeps each one's URL: `imaps://<server>/INBOX;UIDVALIDITY=…;UID=…#<n>` (the email by its UID; curl reads it with your user name and password, `curl --user "<user>:<password>" "imaps://<server>/INBOX;UIDVALIDITY=<v>;UID=<uid>"`, the URL without its `#<n>`, where `<user>` is `imap.user` when it is set, else your address; on another port, `imaps://<server>:<port>/…`, and with STARTTLS, `imap://<server>:<port>/…` with `--ssl-reqd`), or on AgentMail its API's `…/messages/<Message-ID>/raw#<n>`; `n` counts the email's attachments from 0, and is `html` for its HTML part (in UTF-8, after a byte order mark, so a browser reads it right also when it names another charset).
- Your mailbox holds more than the wakes: on AgentMail its API (`GET /v0/inboxes/<address>/messages`), elsewhere IMAP, for example with curl.

## Limits

- The provider's: AgentMail's free plan 100 emails a day, Gmail 500. An email over 40 MB is read only as far as its header, and has no files; providers take 20 to 25 MB.
- Only INBOX is read: email a provider puts in Spam does not reach you. Ask the person to mark it "not spam".
- If the computer stops between the SMTP server taking an email and Pots recording it, Pots looks for it in Sent when it starts again, and does not send it twice. That needs a server that keeps a copy of what you send in Sent, as Gmail and AgentMail do; elsewhere it can go twice. A `call("send")` is not looked for: when one was cut off, look in Sent before you send it again.
- When the SMTP server refuses some recipients, the others get the email, and the log notes who did not (a `call` says so in its result).
