# Meetings

A bot takes part in a Google Meet call as in a channel: it hears who says what, sees the call, speaks, types, reacts, presents a page, a file, a video or its screen, and leaves. Send it the link. The first time, it goes in at once and then offers what would make it hear and speak better on that computer. How the bot does this is in its skill, [`skills/meetings`](../skills/meetings/SKILL.md).

- It needs Google Chrome or Chromium on its computer, and a screen. On a server, a virtual one (Xvfb) is enough.
- By default it comes in as a guest, named after the bot with "(AI)" behind it, and someone in the call lets it in. With a Google account of its own it also gets into meetings that refuse guests.
- By default it hears through Meet's captions, and speaks with the computer's own voice on macOS and Windows. On a Mac it takes the voice of the language it speaks, whatever language the Mac is set to. Linux has none, so there it types until it has one. When its voice makes no sound for the words of a language, the bot is told which words nobody heard, and can type them. To learn that, Pots has the voice say a few words of an alphabet alone, which nobody in the call hears, until it has read some of them. A model on that computer or a paid service can do both better; the bot asks you before it sets one up. With such a model the bot has two ears, and gets for each stretch of speech what the captions wrote and what the model heard.
- What was said and typed stays in the bot's log, as in any chat.
- It records the sound and picture while it is there; both are deleted after a day, also when Pots was stopped at that time. Telling the others is for the person who brings it. Tell it to stop the recording and it does: from then on it hears and sees the call, and keeps only the text.
- Whether it stays is its own to judge: Meet's question whether someone is still there goes to the bot, and it is told when everyone else has left or nobody has said anything for 20 minutes.
- Its picture in the call is Pots, with a small pots.sh. It leans in when someone speaks and gets busy when the bot works; the bot can move it itself, or draw something of its own. Ask it to use a picture of yours, or to take pots.sh off.
- When Pots restarts, the bot stays in the call and gets what was said meanwhile. When Pots stays away for 5 minutes, the bot leaves the call. When you take the channel out of `bot.json`, it leaves at once.
- It can show a page, a file or a video by itself. For the whole screen, Chrome may ask someone at the computer to choose it, on a Mac always, and macOS asks to allow Screen Recording. The bot tells you what to press, and takes the question away when you change your mind.
- On a Mac, open your own Chrome before the call. Otherwise a link you click can open in the bot's Chrome.
- It is in one call at a time.

## When it is woken

Meet's captions grow while a person speaks. A message goes to the bot half a second after the call is quiet, when the text has stood still for 0.3 s; while it is not quiet, when the text has stood still for 2 s. When the words change later, they go out again, changed. The judge decides at once. In a call it is asked for everything, also while the bot works, because people there talk to each other most of the time. With `"judge": "off"`, and while the judge fails, the bot's own model judges in calls. It also says after how many seconds it wants to be asked again, and at which words at once; when the bot has spoken, it is asked at the next thing said.

Whether someone speaks is what Meet writes, not what makes a sound: a noise wakes nobody. When there is sound and no words come, the bot is told once in a call, because then the captions can be off or in the wrong language: after 8 seconds when none have come yet, else after 5 minutes.

What wakes nobody is in the next wake, under "Since you last looked", in one line of time with what the bot itself said, who came and went, what Meet announced, and what came new on screen. The page looks once a second at what someone presents and at each camera of someone else. When one changed and then stood still, that goes in the log: a page flip, a new window, a scroll. A cursor or one changed word is too small for it, and a person who talks moves too little. A wake brings the newest picture of each that changed since the bot last got one of it, at most 848 pixels wide, once; when nothing there changed, it brings none. It names the recordings and the time up to which each is written, so the bot can look back itself. `look` gives a picture of the page, at most 1280 pixels wide, and one of each thing the others show, as large as it comes, also when the call is not recorded. When the model takes several wakes in one step, only the newest picture of each thing shows. Pictures leave the bot's context after a while, the oldest first, together with those it read itself. The files of the call's pictures stay for a day.

Meet sends what someone presents at the size it has on the page. So the page of the call is laid out twice as large as its window, and shown in it at half the size.

## The script for a site

What knows Google Meet's page is one plain script, [`kit/meeting/meet.google.com.js`](../kit/meeting/meet.google.com.js). When Meet changes, the bot can mend a copy of it in `meeting/` of its own folder. A script for another site goes there too, named after the site's host, such as `meeting/meet.example.com.js`. `join` reads it.

It runs in the page before the page's own scripts, after [`seat.js`](../kit/meeting/seat.js), which gives the page the bot's microphone and picture. Pots runs it again when it comes back to a call it is in, such as after an update. Then `window.potsSite` is already there: the script gives it only what reads the page, such as a newer `parts()`, and sets up nothing a second time. It must set `window.potsSite` to an object with these functions. Those that press something return `{done: true}`, or `{done: false, why, buttons}`.

| Function | Does |
|---|---|
| `state()` | `"in"`, `"waiting"` (someone must let the bot in), `"refused"` or `"out"` |
| `says()` | optional: what the page says about why the bot is not in the call |
| `people()` | everyone in the call, as `{id, name, me}`; not what they present |
| `parts()` | optional: what the others show, as `{id, kind, name, video}`: `kind` is `"presentation"` or `"camera"`, `name` whose it is, `video` the element that shows it. Not the bot's own camera |
| `title()` | the name of the meeting |
| `join()`, `leave()` | go in, and out. `join` returns `{state}` |
| `microphone(on)`, `camera(on)`, `hand(up)`, `muted()` | |
| `share()` | presses what makes the page ask the browser for something to present |
| `captions(language)` | turns the captions on, in that language when there is one |
| `react(emoji)`, `admit(name)` | |
| `chatBox()`, `sendChat()` | puts the cursor in the box to type in, and sends what Pots typed there. `chatBox` fails when nobody can type there now, and returns the most characters it takes as `most`. `sendChat` returns the message's `id` too |
| `buttons()`, `press(name)` | the names of the buttons there are, and one of them |

It tells what happens with these:

| Call | When |
|---|---|
| `potsSeat.caption({id, who, text})` | a caption is new or has changed. `text` is all of it so far. For a shown video, `name` says what speaks, and `mine: true` that the bot shows it |
| `potsSeat.unread(why)` | a caption came that the script cannot read |
| `potsSeat.voice(who)` | the page marks this person as speaking |
| `potsSeat.typed({id, name, text})` | someone else typed in the chat |
| `potsSeat.asks(text)` | a window that only the bot sees and can answer, such as the question whether it is still there. Every window that the script does not know goes here, with its words and buttons |
| `potsSeat.notice(text)` | the page announces something, such as that someone wants to join or started presenting |
