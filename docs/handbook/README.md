# Pots team handbook: four workflows for your first day

You added Pots to your team's chat. It can do a lot, and that makes it hard to know where to start. This handbook gives you four workflows you can copy today. Each one has the message to send, what the bot sets up so the work runs the same way every time, what waits for your OK, and how to check that it works.

No bot yet? Start with [Install Pots](../install.md).

| # | Workflow | Use it when | Runs |
|---|---|---|---|
| 1 | [Meeting brief, notes and tasks](01-meeting-notes.md) | Your team meets often and tasks get lost after the meeting | Before and after each meeting |
| 2 | [Weekly report page](02-weekly-report.md) | Someone spends Monday morning copying numbers into a report | Every Monday |
| 3 | [Watch a web page](03-watch-a-page.md) | You check a competitor's prices, a tender list or a supplier's stock by hand | Twice a day; it speaks only when something changes |
| 4 | [Morning list of open items](04-morning-list.md) | Questions in the channel go unanswered and nobody knows what waits on whom | Every weekday morning |

Workflows 3 and 4 come from our own use of Pots.

In each message, change the names, times, links and the parts in `<angle brackets>` to your own before you send it.

## How every workflow works

For meeting notes and the weekly report, try the job once before you put it on a schedule. For the page watch and the morning list, one message is enough.

1. **Do it once, together.** Send the first message. The bot does the job one time. Correct it in the chat until the result is what you want.
2. **Make it fixed.** Tell the bot what to repeat. It saves the steps and checks in workflow notes or a **skill**, a short file of instructions. It can also write a script for the parts that are the same every time, such as sums and page layout.
3. **Put it on a schedule.** The bot adds a **routine**: a fixed time, or a check every few minutes. The page watch runs a small script and uses no AI when nothing changes.
4. **Run it on a cheaper model.** For the summary of a weekly report, for example, the bot can use a smaller, cheaper model than the one you talk to. You choose from the AI subscriptions and keys you signed in.

You do not have to write any of this yourself. The bot sets up the workflow and tells you what it made.

## What waits for your OK

Before anything that costs money, your bot always stops and asks you, with the amount. What else waits is up to you. Send this once, before your first workflow:

```
Save this as a rule for yourself: ask me before you send anything outside
the team, before you give tasks to people, and before you delete or change
records.
```

After that:

- **Alone:** read, count, draft, make pages, post in your team channel.
- **After your OK:** send anything outside the team, give tasks to people, delete or change records.

The bot asks with buttons in the chat (Slack, Discord, Telegram, Feishu and Lark, and cards on Microsoft Teams, which is a preview) or with a link to a page where you approve or reject. One tap is enough.

## See, change or stop a workflow

Write to the bot in plain words:

- "Show me your fixed workflows and when each one last ran."
- "Change the weekly report to Tuesday 9:00."
- "Stop the morning list." / "Start it again."
- "Show me the steps of the meeting-notes workflow." (It shows you the skill. You can change any step by saying so.)

When a run fails, the bot is told at once, with the error, so it can fix it or tell you.

## Before you start

- In a team channel the bot reads every message, but it answers only the ones about its work, or when you name it. You can talk in the channel as usual.
- Times in a workflow are in the time zone of the computer Pots runs on.
- The bot works on the computer where you installed Pots. Its skills, scripts and records stay in its folder there. The AI requests go to the AI provider you signed in.
- It needs access to the things a workflow uses: the shared sheet, the calendar or the channel. When you send the first message, it tells you what it needs and sets up as much as it can by itself. It asks you only for what it cannot do, such as a sign-in code that comes to your phone. Passwords and keys go into a one-time page, never into the chat.
- Start with one workflow. Use it for a week. Then add the next.
