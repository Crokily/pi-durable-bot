# 4. Morning list of open items

**Every weekday morning, a short list in the channel: what waits for whom, what is due this week, and questions nobody answered. Use it when questions in the channel go unanswered and nobody knows what waits on whom.**

In our own use, the first morning lists were too long to read on a phone. Start with a short list. When you no longer need it, say "Stop the morning list."

## Do it once and make it fixed: copy this message

```
Every weekday at 8:30, post in this channel what is open:
- what waits for whom (one line each, with the person's name),
- what is due this week,
- questions nobody answered for 2 days.
Take it from the messages and threads of this channel.
At most 10 lines, the most urgent first. Link each line to its message.
If nothing is open, post nothing.
Save it as a fixed workflow called morning-list.
```

We ran the saved routine by hand at a simulated Wednesday 8:30. The bot posted this in a test channel, with each line linked to the original message:

> - Waiting on Anna: revised delivery quote — overdue (due Mon 28 Dec); blocks booking.
> - Waiting on Chloe: approve the parts order — due Wed 30 Dec; blocks Ben.
> - Unanswered: Which spare-parts supplier should we use for January?

A fourth task was left out because someone had replied “Done” in its thread.

## What the bot sets up

- **A script** that reads this channel and its threads, checks what is still open, and links to the messages it uses.
- **A routine, `morning-list`,** every weekday at 8:30, in the bot’s time zone. When there is nothing to list, it posts nothing.

## What waits for your OK

Nothing: it only reads the channel and posts the list there. It does not message people one by one unless you ask.

## How to see that it worked

- After the first weekday run, check that the list reached the channel and each line opens the message it is about.
- When something is done, say so in its thread. Check that the next list leaves it out.
- Ask: "Show me the morning-list workflow and its last run."

## Good to know

- Add the bot to the channel before you send the message. The list uses only the messages and threads in that channel.
- Write the owner and due date in the original message when you know them.
