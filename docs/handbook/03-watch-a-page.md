# 3. Watch a web page

**The bot checks a page on a schedule and tells you only when something on it changes. Use it for a competitor's prices, a tender or grant list, a supplier's stock, or a booking page.**

From our own use: our bots have watched a shop's prices every day since November, a free-games page twice a day, and new releases of the tools we use. Most days, they found nothing and said nothing.

## Do it once and make it fixed: copy this message

This workflow needs only one message.

```
Watch this page: <link> (our main competitor's pricing).
Check it at 9:00 and 15:00 every day.
Tell us here only when the prices or the plans change: what changed,
before and after, and a link.
If you cannot read the page, tell me once, not at every check.
Keep a history of every value you saw.
Save it as a fixed workflow called competitor-prices.
Then show me what you read from the page today.
```

When a price changes, the message in your channel looks like this (from a test):

> Acme's public pricing or plans changed ([Acme pricing](https://acme.example/pricing)):
> - Starter: monthly billing USD 12 → USD 14; annual billing USD 10 → USD 12

Check the values it shows you on the first day against the page. If a number is wrong, say so, and it fixes how it reads the page before the first check.

## What the bot sets up

- **A small script** that reads the page and keeps the last values in a file. If the prices only show up in a browser, the script opens the page in a browser on the bot's computer.
- **A routine** that runs the script at the times you gave. When nothing changed, the script ends and no AI is used. When something changed, it posts what changed, before and after.
- **A history file** with every value it saw, so you can ask: "How did their price change since March?"

## What waits for your OK

Nothing: it only reads and tells you.

## How to see that it worked

- The day you send the message, the bot shows the values it read.
- Ask at any time: "What does the competitor-prices watch show now?"
- Ask: "Show me the competitor-prices workflow and its last run."

## Good to know

- Some sites block automatic visits or change their layout. Then the check fails, and the bot tells you once and suggests another way, such as the site's own feed or opening the page in its browser.
- Watch only public pages, or pages you have the right to use.
