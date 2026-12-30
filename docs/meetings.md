# Meetings

A bot takes part in a Google Meet call as in a channel: it hears who says what, sees the call, speaks, types, reacts, presents a page, a file, a video or its screen, and leaves. Send it the link. The first time, it goes in at once and then offers what would make it hear and speak better on that computer. How the bot does this is in its skill, [`skills/meetings`](../skills/meetings/SKILL.md).

- It needs Google Chrome or Chromium on its computer, and a screen. On a server, a virtual one (Xvfb) is enough.
- By default it comes in as a guest, named after the bot with "(AI)" behind it, and someone in the call lets it in. With a Google account of its own it also gets into meetings that refuse guests.
- By default it hears through Meet's captions, and speaks with the computer's own voice on macOS and Windows. On a Mac it takes the voice of the language it speaks, whatever language the Mac is set to. Linux has none, so there it types until it has one. When its voice makes no sound for the words of a language, the bot is told which words nobody heard, and can type them. To learn that, Pots has the voice say a few words of an alphabet alone, which nobody in the call hears, until it has read some of them. A model on that computer or a paid service can do both better; the bot asks you before it sets one up. With such a model the bot has two ears, and gets for each stretch of speech what the captions wrote and what the model heard. The model hears only what the captions wrote, and stretches in which Meet marks someone as speaking and writes no captions at all.
- It speaks when nobody has spoken for a second. Its voice gets a whole sentence at a time, and a short one together with the one next to it, so that the tune of a sentence does not begin again in its middle. It stops when someone speaks for half a second while it does, also in short words with gaps of up to 0.3 seconds, or when new words of theirs come. When the words were not for it, or none came, it goes on by itself, from the beginning of the sentence it was in: at the next pause of a second, and 2 seconds after it stopped at the earliest. When no such pause comes for 8 seconds, the bot is told. With `speak` it begins at the next gap of 0.3 s between someone's words, without the pause of a second, and does not wait for the bot to be done; while nobody leaves such a gap for 8 seconds, the bot is told, and someone who speaks into it stops it all the same. When a wake tells the bot that it paused, whatever woke it, it goes on when it is done, unless it stops that message or says something else. When Pots does not answer, it goes on after half a minute. A sentence that is stopped again goes on from where it was. After a stop without words, which can be its own voice out of someone's loudspeaker, only new captions stop that message again, not a voice, and not words that only the second ear heard; when the bot goes on with `speak`, a voice stops it again.
- When people talk with each other for a while, it can step back. Then its name wakes it, and other words only when the judge is sure that they are for it. When someone has said its name, or people have heard or seen it answer, it is there as before, and nobody has to say its name.
- What was said and typed stays in the bot's log, as in any chat.
- It records the sound and picture while it is there; both are deleted after a day, also when Pots was stopped at that time. Telling the others is for the person who brings it. Tell it to stop the recording and it does: from then on it hears and sees the call, and keeps only the text.
- Whether it stays is its own to judge: Meet's question whether someone is still there goes to the bot, and it is told when everyone else has left or nobody has said anything for 20 minutes.
- Its picture in the call is Pots, with a small pots.sh. It leans in when someone speaks, gets busy when the bot works, and stands further behind with its eyes half shut while the bot has stepped back; a picture of yours gets smaller then, on a dark ground; the bot can move it itself, or draw something of its own. Ask it to use a picture of yours, or to take pots.sh off.
- When Pots restarts, the bot stays in the call and gets what was said meanwhile. When Pots stays away for 5 minutes, the bot leaves the call. When you take the channel out of `bot.json`, it leaves at once. When the bot leaves by itself, what it still says is said first, for half a minute at most, and the bot is told what was not said by then; when someone speaks into it, the bot does not leave, and is told.
- It can show a page, a file or a video by itself. For the whole screen, Chrome may ask someone at the computer to choose it, on a Mac always, and macOS asks to allow Screen Recording. The bot tells you what to press, and takes the question away when you change your mind.
- On a Mac, open your own Chrome before the call. Otherwise a link you click can open in the bot's Chrome.
- It is in one call at a time.

## When it is woken

Meet's captions grow while a person speaks. A message goes to the bot half a second after nobody speaks any more, when the text has stood still for 0.3 s; while someone speaks, when the text has stood still for 2 s. When the words change later, they go out again, changed. The judge decides at once. In a call it is asked for everything, also while the bot works, because people there talk to each other most of the time. With `"judge": "off"`, and while the judge fails, the bot's own model judges in calls. It also says after how many seconds it wants to be asked again, and at which words at once; until then the rest waits, also what is typed. When the bot has spoken, it is asked at the next thing said.

Someone who pauses to think has not finished. When the judge finds that the bot is needed, Pots looks whether that person speaks on. If so, it waits, and the judge gets the new words together with those before, so the bot is woken once, with all of it. It waits until they have been silent for 2 seconds, and 10 seconds at most after the first of these words went out. A wake for what is typed does not wait for anybody.

When the bot has stepped back (`stepBack`), a message with one of the names it gave wakes it without the judge, once that person has finished. The newest text of the message counts: a name that the captions have since corrected away wakes nobody. Other messages go to the judge as always, which is told that the bot has stepped back, and wake it only when both answers are 0.5 or more, or `judgeThreshold` when that is higher. Meet's captions go on in one text when somebody turns from another person to the bot, and the judge could not tell which words are new. So while the bot stands back, words that begin 1.5 seconds or more after the last ones went out are a message of their own. When there is neither a judge nor a model to ask, or both fail, only its name wakes it. It ends when someone says one of the names, when what the bot says there begins to be heard, or when the bot types or presents something there or reacts. Any other wake leaves it back. The channel keeps it with the call, so it is still there after a restart of Pots, and when the bot joins the same call again.

Pots tells a voice from other sounds with [Silero VAD](https://github.com/snakers4/silero-vad), which runs in the page of the call: typing, a cough or music without singing is nobody who speaks, wakes nobody and holds nothing up. A child or a television that speaks in the room is a voice, too. When someone speaks and no words come, the bot is told once in a call, because then the captions can be off or in the wrong language: after 8 seconds of speech when none of the others have come yet, else after 5 minutes. Its own captions do not count.

What wakes nobody is in the next wake, under "Since you last looked", in one line of time with what the bot itself said, who came and went, and what Meet announced. A wake brings a picture of the call, at most 1280 pixels wide, or says why it has none, for example that a busy computer took longer than 1.2 s. `look` gives a picture as large as the window, only while the call is recorded: after `record {"on": false}` it gives none, and the wakes still bring theirs. When the model takes several wakes in one step, only the newest has a picture. The older pictures leave the bot's context, and stay as files for a day.

## The script for a site

What knows Google Meet's page is one plain script, [`kit/meeting/meet.google.com.js`](../kit/meeting/meet.google.com.js). When Meet changes, the bot can mend a copy of it in `meeting/` of its own folder. A script for another site goes there too, named after the site's host, such as `meeting/meet.example.com.js`. `join` reads it.

It runs in the page before the page's own scripts, after [`seat.js`](../kit/meeting/seat.js), which gives the page the bot's microphone and picture. It must set `window.potsSite` to an object with these functions. Those that press something return `{done: true}`, or `{done: false, why, buttons}`.

| Function | Does |
|---|---|
| `state()` | `"in"`, `"waiting"` (someone must let the bot in), `"refused"` or `"out"` |
| `says()` | optional: what the page says about why the bot is not in the call |
| `people()` | everyone in the call, as `{id, name, me}`; not what they present |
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
