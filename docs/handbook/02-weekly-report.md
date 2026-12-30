# 2. Weekly report page

**Every Monday, get a report with last week’s numbers, the biggest changes, and links to the sources. Use it when someone spends Monday morning copying numbers into a report.**

## Do it once: copy this message

```
Make our weekly report for last week as a web page.
Numbers: sales from this sheet <link>, open support tickets from <tool>,
and what we shipped from this channel.
Compare with the week before. Show the 3 biggest changes first.
Link every number to where it came from. Send me the link here.
```

We ran the saved workflow by hand with a Monday test date. Its report used a sales sheet export, support snapshots, and Slack release notes. It started like this:

> **Dec 21–27 vs. Dec 14–20**
> - Releases shipped: 2 vs. 3 (−33.3%).
> - Sales: US$15,000 vs. US$12,400 (+21%).
> - Open support tickets: 6 vs. 5 (+20%).

Each figure linked to its source. The bot attached an HTML file in the private Slack channel. If Slack shows the HTML as text, download it and open it in your browser.

Tell the bot what to change ("put sales first", "show it per region") until the page is what you want.

## Make it fixed: copy this message

```
Make this a fixed workflow called weekly-report.
Save a script that gets the numbers, does the sums and builds the page,
so the layout and calculation rules stay the same each week. You write only the summary.
If a source is missing or a number looks wrong, say so on the page. Do not guess.
Every Monday at 8:00, post the report here. An HTML attachment is fine.
Use a cheaper model for the summary if we have one.
```

## What the bot sets up

- **A script** that reads the sources, checks and calculates the numbers, then builds the report. The model writes the summary; the script calculates the figures and adds their links.
- **A routine, `weekly-report`,** every Monday at 8:00 in the bot’s time zone.
- **A separate file for each reporting week**, so an older report stays available in the channel.

## What waits for your OK

The bot shared the test report in the private channel without asking for approval. If you plan to send a report outside the team, say "show it to me before you send it".

## How to see that it worked

- After the first run, open the report from the channel. Compare one figure with its source.
- If the bot reports a delivery error, check the channel for the attachment before asking it to run again. In the test the file arrived before the script could confirm it. A retry linked to the same file.
- Ask: "Show me the weekly-report workflow and its last run."

## Good to know

- Give the bot read access to each source before the first run. We tried a CSV export, a support tracker export, and dated release notes in Slack. If you change a source, check the next report against it.
- A missing source can leave part of a report blank. In the test, the page marked the ticket numbers unavailable and showed the other figures.
- An attachment in a private channel and a Pots page link have different access. Anyone who has a Pots page link can open it. Keep reports with private figures in the channel unless your team approves sharing them another way.
