---
name: whatsapp-channel
description: WhatsApp for a Pots bot, through Meta's WhatsApp Business Cloud API. How to connect it yourself (a Meta app, the phone number ID, the tokens, the callback address and its verify token, bot.json), what WhatsApp can and cannot do (one DM per person, no groups or history, a 24-hour window, 4096 characters), and how to send files and reactions. Use when you connect WhatsApp, or need more from it than plain text.
---

# WhatsApp

## Connect

WhatsApp pushes messages to a webhook, so the computer needs a public address. In Pots that is `settings.json`'s `publicUrl`: a name that stays the same, such as a domain or a named tunnel. A Quick Tunnel's address changes, and Meta's callback would stop reaching the bot.

1. The person makes a Meta app at [developers.facebook.com/apps](https://developers.facebook.com/apps): **Create App** → **Business**, then **Add product** → **WhatsApp**. A business phone number that is not registered in the WhatsApp app is needed; a person's own WhatsApp number cannot be used while it stays in the app.
2. In **WhatsApp → API Setup**, copy the **Phone Number ID** and the **Access Token**. That token lasts 24 hours; for a bot that stays, make a **System User** token in **Business settings → Users → System users**, with the `whatsapp_business_messaging` permission, and use that. In **App settings → Basic**, copy the **App Secret**.
3. Choose a verify token yourself: a random string, such as the output of `openssl rand -hex 16`. Meta sends it back when it checks the callback, and Pots compares it.
4. Ask for the four values with ask-secret, in one file of your own in the secrets folder, so they never pass through a message or a log. For the bot `ada` the file is `whatsapp-ada.env`:
   ```sh
   WHATSAPP_ACCESS_TOKEN=EAAG...
   WHATSAPP_APP_SECRET=...
   WHATSAPP_PHONE_NUMBER_ID=123456789012345
   WHATSAPP_VERIFY_TOKEN=...
   ```
5. Add the channel to `channels` in your `bot.json`:
   ```json
   { "id": "whatsapp", "type": "whatsapp", "secrets": "~/.pots/secrets/whatsapp-<your bot ID>.env" }
   ```
   It connects within a few seconds, and the gateway's output prints the webhook's path, `endpoint` when `publicUrl` is set, and a `problem` when it is not. `pots status` lists the channel.
6. In the Meta app, **WhatsApp → Configuration → Webhook**: the **Callback URL** is that endpoint, and the **Verify token** is the same string as `WHATSAPP_VERIFY_TOKEN`. Press **Verify and save**; Meta asks the bot's address with a GET, and Pots answers with the challenge when the token matches. Then subscribe to the **messages** field.
7. While the app is in development, only the numbers added under **API Setup → To** can write to the bot, and each must join with the code Meta gives. For everyone, the app goes through Meta's review and the business verification.

## What WhatsApp is here

Every conversation is one person's DM with the business number. There are no channels or groups: a "place" is that DM, and a `send` to a person apart goes to their DM. A reply quotes a message when it answers one; the reply reaches the person with the quoted message above it.

WhatsApp has no history a bot can read: `backfill` does nothing. A message that comes while the page server is down is sent again by Meta, for up to 7 days, until the bot answers 200. Nothing is edited or deleted: WhatsApp does not let a business change or remove a sent message.

## Limits

- **4096 characters** in one text, and Pots refuses a longer one before it sends, never cutting it; put the rest in a page (the pages skill) and send its link.
- **The 24-hour window.** A business may write to a person only within 24 hours of that person's last message. After that, only a pre-approved template goes out, and Pots does not send one by itself: a send fails with WhatsApp's error 131047 and says what to do. WhatsApp often takes the send first and reports the failure a moment later; that comes as a system event in the person's DM, on the message that did not go. A person's new message opens the window again.
- **No typing before the person writes.** The typing sign marks the person's newest message read, so the first answer has one; a message the bot starts has none.
- **No mentions.** A text has no mention syntax; write the person's name.
- **Markdown** is WhatsApp's own: `*bold*`, `_italic_`, `~strike~`, ``` ```mono``` ```. Pots turns its Markdown into that: headings become bold lines, `**bold**` becomes `*bold*`, and a link becomes its text and address. WhatsApp shows no tables; put a table on a page.

## Policy and cost

- **Opt-in.** A business may write to someone only if they gave the number and agreed to receive messages; keep that proof, and stop when they ask. A conversation the business starts needs an approved template; a reply inside the 24-hour window does not.
- **Escalation.** WhatsApp allows automation inside the window, but the business must offer a prompt way to reach a person: a phone number, an email, web support, a store, or a form. Say in the business profile how to reach one.
- **Service replies are charged.** Since 1 October 2026, a reply inside the window is a service message: the first 1,000 each month for a business phone number are free, they do not roll over, and each one after that is charged at the market's rate. Templates are charged by category; marketing costs the most and needs approval. Meta changes rates only on the first day of a quarter, with a month's notice, so read the current card at https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing.
- **Limits grow with quality.** A new business portfolio may start 250 conversations a day outside the window with unique people; business verification and good-quality templates raise it to 2,000, then 10,000, 100,000 and unlimited.
- **Some businesses are barred**: alcohol, tobacco, drugs, gambling, adult products, dating, payday loans, multi-level marketing and other regulated verticals. A violation can suspend the number.

## Files

The files of a message are saved for you, and the wake gives their paths. The log keeps each file as `whatsapp-file:<media ID>`, without the token. Pots downloads them from WhatsApp's own hosts only, over HTTPS, with the token.

To send a file, WhatsApp needs a public HTTPS address for it, or a media ID. With an address, such as a page's link (the pages skill): `call whatsapp messages {"messaging_product": "whatsapp", "to": "5511999999999", "type": "document", "document": {"link": "https://…/report.pdf", "filename": "report.pdf"}}`; an image is `{"type": "image", "image": {"link": "…", "caption": "…"}}`. A media ID comes from uploading the bytes with a multipart `POST /<phone number ID>/media`, which `call` does not do: it sends JSON only.

## Reactions and buttons

React with `react`, a message address and an emoji: WhatsApp keeps one reaction per person per message, and an empty emoji takes it away. Names such as `:eyes:` are not resolved here; use the emoji itself.

WhatsApp takes at most three reply buttons on a message, and they are sent with `call` as an interactive message:
`call whatsapp messages {"messaging_product": "whatsapp", "to": "5511999999999", "type": "interactive", "interactive": {"type": "button", "body": {"text": "Where should we deploy?"}, "action": {"buttons": [{"type": "reply", "reply": {"id": "deploy:test", "title": "Test"}}, {"type": "reply", "reply": {"id": "deploy:prod", "title": "Production"}}]}}}`
A press comes back as an `interaction` event with the button's title, and wakes you at once. Button titles are at most 20 characters. WhatsApp shows no forms: ask one question, or write a page (the pages skill).

## call

`call` reaches the Graph API with the token kept in the adapter. A method is a path under the number (`messages`, `media`), or a path from the API's version (`/123456789012345/message_templates?fields=name`), and its params are the JSON body. A `messages` body always carries `"messaging_product": "whatsapp"`. Write `GET <path>` as the method for an endpoint that needs a GET. The API reference is Meta's: https://developers.facebook.com/documentation/business-messaging/whatsapp/
