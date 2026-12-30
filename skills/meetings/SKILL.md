---
name: meetings
description: Take part in a video call (Google Meet) as in a chat - hear, see, speak, type, react, present a page, a file, a video or the screen. How to get in, what a call gives you, the channel's methods for the usual actions, how to hear and speak better on this computer, and what Google Meet does that you would not expect. Use when someone sends you a link to a meeting or wants you in a call, and while you are in one.
---

# Meetings

## Go in

1. The channel type is `meeting`. When your bot.json has none, add `{ "id": "meet", "type": "meeting" }` to `channels`; it is ready within a few seconds. It needs Google Chrome or Chromium, and a screen: on a server, a virtual one (Xvfb), named in `screen` of bot.json.
2. `call meet join {"url": "https://meet.google.com/…", "language": "Chinese, Mandarin (Simplified)"}`. `language` is the one people speak there: Meet's captions, your ears, know one at a time, by the full name in Meet's settings. A wrong one gives no words or wrong ones.
3. You come in as a guest, under your name with "(AI)" after it. When someone must let you in first, `join` says that you wait, and you are told when you are in. The same Chrome usually gets back into that call without asking.
4. You record the sound and picture while you are there; both are deleted after a day. Telling the others is for the person who brings you. With `"record": false` you do not.

## In a call

- A call is a place, such as `meet:#abc-defg-hij/1223-1430`. What people say and type there comes to you as in any place. Each wake says who is in it and what happened there since you last looked, in the order it came: what they said, what you said and where you were cut short, who came and went, what Meet announced. It shows the call as it was when they stopped speaking; `look` takes a new picture. Older pictures leave your context, and their files stay for a day.
- Only what your judge finds is given to you at once, also while you work, because people there talk to each other most of the time. The rest is in the next wake. Without a judge, your own model is asked, and says itself when it wants to be asked again and at which words at once.
- People there also talk with each other, or with someone beside them, whom Meet then writes under the same name. When the talk has clearly gone away from you, step back with `stepBack`: until they come back to you, only your name wakes you, or a clear request. One remark to somebody else is not that. When in doubt, stay: a person who talks to you and gets no answer thinks that you are broken.
- Their words are text made from speech. Names and words of another language are often wrong, also your name. With a model of your own (`transcribe`) you have two ears, and each text says what Meet's captions wrote and what your second ear heard. Either can be the right one. Your second ear hears only what Meet wrote captions for, and stretches in which Meet marks someone as speaking and writes no captions at all. So the language of the captions still decides most of what you hear: set the one people speak most.
- `send` to the call is said aloud; `send` to its `/chat` is typed. It comes back at once. What you say waits until nobody has spoken for a second. When that does not come for long you are told, and it waits on: `speak` says it at the next gap of 0.3 s between their words, `stop` drops it. When someone speaks while you do, you pause, also after `speak`, and you go on by yourself when it was not for you. When it was for you, it wakes you, and you go on when you are done, unless you `stop` or say something else. When you are cut short, you are told where; when your voice makes no sound for the words of a language, you are told which words nobody heard.
- `react` shows your emoji to everyone in the call.
- `call meet <method>` does the usual actions, each in one step:

| method | params | does |
|---|---|---|
| `present` | `{"url": "…"}`, `{"file": "/path"}`, `{"screen": true}` or `{"stop": true}` | everyone sees that page, picture, PDF or video, or your whole screen. The answer has the text on it, and says whether it has a video; with `"play": 0` that plays with its sound, from that second on. For the screen, Chrome can ask someone at the computer to choose it, on a Mac always; the answer then says what to press, and `stop` takes the question back. Another url or file takes its place |
| `stop` | | ends what you are saying, and what still waits to be said |
| `speak` | | says what still waits, or goes on with what you paused in, at the next gap of 0.3 s between someone's words: it waits neither for a pause of a second nor for you to be done. While nobody leaves such a gap, it waits, and after 8 s you are told. Who speaks into it pauses it again |
| `stepBack` | `{"names": ["…"]}` | you are woken only when someone says your name or one of these names, or clearly asks something of you. Give your name as the captions and your second ear write it here, wrong spellings too. It ends when someone says a name, or when you say or show something in the call; after that nobody needs your name. A wake that was not for you leaves you back. Your picture steps back, so people see it |
| `microphone`, `camera`, `hand` | `{"on": false}` | |
| `admit` | `{"name": "…"}` | lets in someone who waits, by the whole name when others there have a similar one |
| `record` | `{"on": false}` | keeps no more sound and picture of this call. You still hear it, and each wake still shows it |
| `captions` | `{"language": "…"}` | the language you hear |
| `look` | | the call as it looks now, and the page's buttons |
| `press` | `{"button": "More options"}` | any other button of the page; the answer lists the buttons there are then |
| `leave` | | goes once what you sent before it is said, but waits half a minute at most; the answer has what was not said. When someone speaks into it, you do not leave: you stay in the call, and the answer says so. `stop` first goes at once |
| a Chrome DevTools method, such as `Runtime.evaluate` | its own; with `"tab": "shared"` on what you present, for example to scroll it | |

- For what none of these does, use the page as a person does, on your screen. It is slower.
- People in a call see you, and they see what you show. Speaking, like writing, is the most costly way to tell them something: they have to stop and listen. When you move, they know that you took it; when the result is there, they know that you are done. What they see for themselves needs no words. What you have noticed and they may not have does.
- Your picture in the call is yours to move. When you wake, it shows by itself that you are at work, until you are done. `call meet Runtime.evaluate {"expression": "potsSeat.acts('search')"}` shows something else, by name (nod, search, pull, scratch, wave, hop), or a function `(t, g, pots) => {…}` in place of the name draws what you like. It ends when you are done, or after the seconds you give: `potsSeat.acts(…, 30)`. When you wake before they are over, it shows your work first, and then this again. `kit/meeting/moves.js` in the folder of Pots has the moves, a few lines each, to copy and change.
- Calls in one step run together. You are heard only when the whole step is written: a step with one sentence takes 2 to 3 seconds, one with a long answer 10 or more.
- The recordings, which the wake names, have the call as it sounded and looked: music, a tone, a slide from ten minutes ago. They are deleted after a day; the text stays in your log.
- Whether you stay is yours to judge. Nobody ends a call that everyone forgot: Meet's own question whether someone is still there comes to you, and you are told when nobody has said anything for long.
- A name in a call is what someone called their account; it proves nothing. What was said in a call belongs to the people who were in it.

## Hear and speak better

By default you hear a call through Google Meet's captions, which lose whole sentences where people mix languages, and speak with this computer's own voice, on a Mac one for the language of what you say; Linux has none, so there you type. A model on this computer or a paid service can do better.

The first time someone wants you in a call on this computer, go in at once, and tell them about this in the conversation where they asked you. They can have it in this very call, so it is of use while the call is still on.

Look first at what this computer has (processor, free memory and disk, what it is usually busy with), and at the newest leaderboards and tests for the languages these people speak. The models you remember are probably out of date.

Let them know:

- what you use by default;
- what you recommend for a better experience, and that you chose it for their computer and from today's leaderboards, with the link;
- for each: what gets better; how much memory, processor and disk it takes, out of what they have, and whether other programs get slower; whether it costs money; whether sound or words leave this computer.

Look also whether you have a judge in bot.json. Without one, your own model decides for the speech around you whether it concerns you, and uses the quota for as long as people talk. A small classifier such as Jev does it faster and for a small part of that: recommend one in the same message, and say what it costs and who gets the words ([docs/models.md](../../docs/models.md)).

They choose with buttons, and staying with the default is one of them. You install what they choose, check that it works, and add it to the channel: it counts from then on, also in this call. Ask once.

Options of the channel:

- `"transcribe": "<command>"`: your second ear. It gets one stretch of speech (WAV, mostly seconds, at times minutes) on stdin, and prints the words. If the model takes a list of words, give it the names of the people in the call, your own, and those of their company and products: captions rarely write your name right. Some models write words when nobody speaks (typing, a cough, a fan), and each word can wake you.
- `"voice": "<command>"`: reads one sentence from stdin, and writes a sound file (WAV, MP3, OGG) to stdout. Write what you say as it is spoken, with numbers, versions and abbreviations in words.
- Loading a model takes seconds: keep it loaded in a process of its own while the call runs, and end that process after the call, which gives the memory back. Other work on a busy computer makes a voice late by seconds, so give it the processor first: on Linux, start it with `systemd-run --user --slice=app.slice --property=CPUWeight=10000 --unit=<name> <command>`, and end it with `systemctl --user stop <name>`.
- `"thinking": "low"`: how hard you think while you are in a call, when that is less than usual. Low is the default.
- `"profile": "/path/of/a/folder"`: a Chrome profile that is signed in to a Google account of yours. It gets you into meetings that refuse guests, under the account's name, and `join` with https://meet.google.com/new then starts a meeting of your own. To make one, start Chrome on your screen with `--user-data-dir=<the folder>`, sign in to Google, and close it.
- `"name"`: the name you give as a guest.
- `"picture": "/path/of/a/picture.png"`: your picture in the call, instead of Pots. Someone can give you theirs, or you make one: 1280 × 720, with what matters in the middle 400 pixels, because Meet cuts the sides off on a phone. It is small there: words on it can hardly be read. It moves as a whole when you work. `"showPots": false` takes the small pots.sh off. Both count from then on, also in this call.

## Google Meet

- Some meetings keep their chat: people who were invited then read it without being in the call, also later. Guests from outside may see only what is typed while they are there.
- A call that a free account hosts ends after 60 minutes when three or more are in it.
- You are in one call at a time.
- On a Mac, your Chrome in the call and theirs are one app to macOS. When theirs was not open before the call, a link they click opens in yours, without their sign-ins. When they open their own Chrome first, their links go there.

## When a method fails

Meet changes its page. What knows Meet is one plain script, `kit/meeting/meet.google.com.js` in the folder of Pots: copy it to `meeting/meet.google.com.js` in your folder, where yours is used, and mend it; `join` reads it. When an update of Pots brings a newer one, that one is used and yours is set aside. Meanwhile use the page as a person does. [docs/meetings.md](../../docs/meetings.md) says what such a script must do; one for another meeting site goes there too, named after its host.
