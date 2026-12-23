---
name: whatsapp-channel
description: WhatsApp for a Pots bot, through Meta's WhatsApp Business Cloud API. What Meta's terms allow a bot to be there, how to connect it yourself (a Meta app, the phone number ID, the tokens, the callback address and its verify token, bot.json), what WhatsApp can and cannot do (one DM per person, no groups or history, a 24-hour window, 4096 characters), how people are known (business-scoped user IDs), and how to send files and reactions. Use when you connect WhatsApp, or need more from it than plain text.
---

# WhatsApp

WhatsApp is a preview in Pots: receiving is tested live on Meta's test number, sending only up to Meta's API (see step 8 below).

## First: what Meta allows

Since 15 January 2026, the WhatsApp Business Solution Terms ("AI Providers", https://www.whatsapp.com/legal/business-solution-terms/) bar general-purpose AI assistants from the WhatsApp Business Platform when the assistant is the main thing the number offers. The only exceptions are users in the European Economic Area, Brazil and Türkiye, where the law makes Meta allow it, and Meta charges for those messages in some of them (https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/ai-providers). Meta may suspend a number at once for a breach.

- Allowed: a business's bot that answers its own customers or its own team about that business.
- Not allowed elsewhere: a general personal assistant, which anyone can ask anything.

Tell the person this before they make the Meta app, and let them decide whether their use fits.

## Connect

WhatsApp pushes messages to a webhook, so the computer needs a public address. In Pots that is `settings.json`'s `publicUrl`: a name that stays the same, such as a domain or a named tunnel. A Quick Tunnel's address changes, and Meta's callback would stop reaching the bot.

1. The person registers as a Meta developer with a Facebook account, then makes a Meta app at [developers.facebook.com/apps](https://developers.facebook.com/apps): **Create App**, a name (Meta refuses one with "WhatsApp" in it), the use case **Connect with customers through WhatsApp**, and a business portfolio (an existing one, or a new one made there). Then **Start using the API**: in **API Setup**, connect a WhatsApp Business account; a new portfolio may have one already. Meta gives a free test number there at once, which is enough to try the bot. A real business number must not be in the WhatsApp app; a person's own WhatsApp number cannot be used while it stays in the app.
2. In **API Setup**, copy the **Phone Number ID** and make an **Access Token**. That token expires within hours; for a bot that stays, make a **System User** token in **Business settings → Users → System users**: give the system user the app and the WhatsApp account, and the token the `whatsapp_business_messaging` and `whatsapp_business_management` permissions. In **App settings → Basic**, copy the **App Secret**.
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
6. In the Meta app, **Use cases → Customize → Step 2 (production setup) → Configure webhook**: the **Callback URL** is that endpoint, and the **Verify token** is the same string as `WHATSAPP_VERIFY_TOKEN`. Press **Verify and save**; Meta asks the bot's address with a GET, and Pots answers with the challenge when the token matches. Then subscribe to the **messages** field. The app must also be subscribed to the WhatsApp account itself, or no message comes (the dashboard's **Test** button still works): `call whatsapp "GET /<WhatsApp account ID>/subscribed_apps" {}` lists the apps, and `call whatsapp /<WhatsApp account ID>/subscribed_apps {}` adds yours. The **Test** button sends a sample for the phone number ID 123456123, which is not yours: you get it as a message for another number, and an answer to it fails.
7. The test number sends only to the numbers added under **API Setup → To**, each confirmed with a code Meta sends to that WhatsApp; the code shows only on the person's phone, not in WhatsApp Web. A real number writes to anyone who wrote to it in the last 24 hours.
8. Meta lets a new business portfolio send only once the business is verified, also from the test number (seen in December 2026): WhatsApp Manager says "verify your business before you can send messages", and each send is taken and then fails with error 131031, "Business Account locked". Receiving works before that. The person verifies the business in Meta's Security Center with official documents; its company details (legal name, address, phone, website) come first. Tell the person before they start.

A Meta app can have several numbers, and its callback gets the messages of every one of them that has no callback of its own. This channel keeps them all and answers each person from the number they wrote to; the gateway's output says when another number's messages come. For another bot on another number of the same app, give that number a callback of its own, with that bot's endpoint and verify token, and Meta checks it with a GET first:
`call whatsapp /<that phone number ID> {"webhook_configuration": {"override_callback_uri": "https://…/channel/<bot>/whatsapp", "verify_token": "…"}}`
The same call with your own number's ID points it at a new address, for example after `publicUrl` changed; `call whatsapp "GET /<phone number ID>" {"fields": "webhook_configuration"}` shows where it points.

## What WhatsApp is here

Every conversation is one person's DM with the business number. There are no channels or groups: a "place" is that DM, and a `send` to a person apart goes to their DM. A reply quotes a message when it answers one; the reply reaches the person with the quoted message above it.

A person is known by their business-scoped user ID (BSUID), such as `US.13491208655302741918`: a country code, a dot and digits, the same for them with every number of the business. WhatsApp gives it for everyone, also for a person who shows a username instead of their phone number, and the place and person addresses hold it (the phone number only where WhatsApp gives no BSUID). Pots writes to a person's phone number in `"to"` once a webhook showed it with their BSUID, and to the BSUID in `"recipient"` otherwise; WhatsApp takes `"to"` first. In a `call`, do the same: a test number's list of recipients holds phone numbers, so a message to a BSUID alone fails there with error 131030. A person who changes their phone number gets a new BSUID, so a new DM; a notice in the old DM says where they write now.

WhatsApp has no history a bot can read. A message that comes while the page server is down is sent again by Meta, for up to 7 days, until the bot answers 200; each on its own schedule, so after a restart such messages come over minutes or hours, not all at once. Nothing is edited or deleted: WhatsApp does not let a business change or remove a sent message.

What became of a message of yours comes as `receipt` events in the log: `sent`, `delivered`, `read`, and `played` for a voice message. They do not wake you; your next wake in that DM shows them. A webhook field you subscribe to beyond **messages** comes as an `other` event: its text is the field's name, its raw data what WhatsApp sent.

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

To send a file, WhatsApp needs a public HTTPS address for it, or a media ID. With an address, such as a page's link (the pages skill): `call whatsapp messages {"messaging_product": "whatsapp", "recipient": "US.13491208655302741918", "type": "document", "document": {"link": "https://…/report.pdf", "filename": "report.pdf"}}`; an image is `{"type": "image", "image": {"link": "…", "caption": "…"}}`. A media ID comes from uploading the bytes with a multipart `POST /<phone number ID>/media`, which `call` does not do: it sends JSON only.

## Reactions and buttons

React with `react`, a message address and an emoji: WhatsApp keeps one reaction per person per message, and an empty emoji takes it away. Names such as `:eyes:` are not resolved here; use the emoji itself.

WhatsApp takes at most three reply buttons on a message, and they are sent with `call` as an interactive message:
`call whatsapp messages {"messaging_product": "whatsapp", "recipient": "US.13491208655302741918", "type": "interactive", "interactive": {"type": "button", "body": {"text": "Where should we deploy?"}, "action": {"buttons": [{"type": "reply", "reply": {"id": "deploy:test", "title": "Test"}}, {"type": "reply", "reply": {"id": "deploy:prod", "title": "Production"}}]}}}`
A press comes back as an `interaction` event on the message with the buttons, with the button's title and ID, and wakes you at once. Button titles are at most 20 characters. For more than a question or two, write a page (the pages skill); a WhatsApp Flow that a business built in WhatsApp Manager comes back as a `form` event with its answers.

## call

`call` reaches the Graph API with the token kept in the adapter. A method is a path under the number (`messages`, `media`), or a path from the API's version (`/123456789012345/message_templates?fields=name`), and its params are the JSON body. A `messages` body always carries `"messaging_product": "whatsapp"`, and the person as `"recipient"` (a BSUID) or `"to"` (a phone number), as their place's address has them. Write `GET <path>` as the method for an endpoint that needs a GET. The API reference is Meta's: https://developers.facebook.com/documentation/business-messaging/whatsapp/
