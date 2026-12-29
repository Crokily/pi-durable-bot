# 1. Meeting brief, notes and tasks

**Before a meeting, a one-page brief. After it, notes and a task list with one owner per task. Use it when your team meets often and tasks get lost after the meeting.**

## Do it once: copy this message

Send these messages in your team channel, so the tasks go where the team sees them.

Before a meeting:

```
We meet on Thursday at 10:00 about the new price list, with Anna, Ben and Chloe.
Get us ready: read what we said about it in this channel and the files I attach.
Make a one-page brief: what we must decide, the open questions, and who should
bring what. Send me the link here.
```

After the meeting, send the transcript file (from Teams, Zoom or Google Meet) or the recording, with this message:

```
Here is the transcript of today's meeting. Write the notes: decisions, open
questions, and a task list with one owner and a due date for each task.
If the transcript does not say who or when, put it under open questions.
Show me the task list first. When I say OK, post each task to its owner
in this channel.
```

What you get back looks like this (from a test with a 5-minute transcript):

> **Task list, for your review**
> - **Ben, Jan 1:** Send churn figures by small-team size for the March review. (That is the agreed "Friday next week", and it is a public holiday.)
> - **Chloe, Jan 8:** Send the updated catalogue to the printer before Jan 9.
>
> **Open questions:** Chloe's website deadline, who writes the email to Starter customers, and when the new price applies to annual plans. No tasks have been posted.

Correct it in the chat until the notes look right.

## Make it fixed: copy this message

```
Make this a fixed workflow called meeting-notes.
Save the steps and the checks as a skill, so it is the same every time:
- The brief has the same sections. The notes have the same sections.
- Every task has one owner and a date. If the transcript does not say who or
  when, put it under "Open questions". Do not guess.
For each meeting that your email address is invited to, send the brief here
at 16:00 the day before.
Always show me the task list before you send tasks to people, and ask me
before you send anything to people outside the team.
Run the fixed steps on a cheaper model if we have one, and tell me which.
```

Then invite the bot's email address to the meetings you want it to prepare, the same way you invite a person. (If your bot has no email address yet, ask it: "Get yourself an email address." It acts only on email from the people you allow, so tell it who sends the invites.)

## What the bot sets up

- **A skill, `meeting-notes`:** the sections of the brief and the notes, where to look for context (this channel, attached files, earlier notes), and the checks (one owner per task, a date per task, nothing guessed).
- **A plan for each invite:** when an invite comes to its email address, the bot sets itself a time for 16:00 the day before and makes the brief then. Until the bot has an email address, it saves the skill, tells you the briefs are waiting for one, and asks which address to use.
- **A notes file per meeting** in its folder, so the next brief on the same topic starts from the last decisions.
- With a recording instead of a transcript, it sets up speech-to-text on its computer the first time.

## What waits for your OK

- The task list, before any task goes to a person.
- Anything sent to people outside the team.

## How to see that it worked

- The brief is in the channel the day before the meeting.
- After you send a transcript, you get the task list to approve, and after your OK each owner sees a message with their task.
- Ask: "Show me the meeting-notes workflow and when it last ran."

## Good to know

- The notes are as good as the transcript. If people talk over each other, the owner of a task can be wrong: that is why the task list waits for your OK.
- You can also ask the bot to join a [Google Meet call](../meetings.md) (preview). **Tell everyone first:** the bot records sound and video as soon as it joins. Anyone in the call can ask it to do things. A long call can use a lot of your AI plan. For notes alone, sending the transcript is enough.
