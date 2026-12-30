# Meetings

Someone sends the bot the link of a Google Meet call in a chat. The bot goes in, as a guest or with a Google account of its own, hears who says what, sees the call, speaks, types, reacts, presents a page, a file, a video or its screen, stops when told, and leaves. The first time, it offers in the chat where it was asked what would make it hear and speak better on that computer. What was said is in its log; sound and picture are gone after a day.

**Surfaces.** Verifiable here: the channel in a call on a page that stands in for Meet (`fixtures/meet-page.ts`), with a model script and no account; a real Google Meet, with a real model, on a computer with Google Chrome and Xvfb. Not reachable: the bot's own voice on macOS and Windows, and a meeting of a Google Workspace with its own rules for guests. `test/meeting.test.ts` runs the channel in a real Chrome on a page that stands in for Meet, for what a real Meet does not do on demand: a missing button, no captions, folded tiles.

## Sub-features

- `meet-guest` the bot knocks, someone lets it in, and it is told.
- `meet-account` with `profile`, it comes in under the account's name and lets others in.
- `meet-hear` what each person says is a message with their name, soon after their last word, and whole, also a long sentence.
- `meet-see` it answers a question about what a person's picture or a shared screen shows.
- `meet-speak`, `meet-type`, `meet-react`, `meet-present` (a page, a file, a video with its sound, the screen).
- `meet-unheard` its voice makes no sound for a part of what it says, such as the Chinese in an English voice: it is told which words nobody heard.
- `meet-stop` it stops talking when told by voice, in the call's chat or in a DM.
- `meet-pause` someone speaks into what it says: it is quiet within about 0.7 s, and goes on by itself when that was not for it. A cough, typing or music does not stop it.
- `meet-whole` someone pauses to think and goes on: one wake, with the whole sentence.
- `meet-step-back` people talk with each other: it steps back when that is clear, its picture shows it, its name or a clear request wakes it. A wake that was not for it leaves it back; its name or its own answer brings it back, and then nobody needs its name.
- `meet-offer` the first time, the offer; what is then set up works in the same call.
- `meet-shows-work` its picture starts to move within about a second of the last word when it wakes, and stops when its work ends, a child's too. The bot can show something else there, or draw it.
- `meet-takes-back` "send it to them", a pause, "no, don't": the last words reach it, also when they are one word.
- `meet-own-judge` without a judge, someone who calls it is heard within seconds, also after a quarter of an hour of other people's talk.
- `meet-record-off` someone wants no recording: it still hears and sees the call, and no new file with sound or picture appears.
- `meet-forgotten` a call that everyone forgot: Meet's question whether someone is still there, and a long silence, go to the bot, and it leaves.
- `meet-picture` its picture in the call: Pots, or one that someone gives it, with or without pots.sh.
- `meet-restart` the gateway restarts in the middle of a call, and the bot is still in it with what was said meanwhile.
- `meet-retention` sound and picture older than a day are deleted, also at the start of Pots.

## How to get to it (user POV)

- Send the bot the link of a meeting, in a DM or a group.
- In the call: speak to it, type in the call's chat, or present something and ask about it.
- Ask it in a chat to hear or speak better in calls.

## Driving it with verify-pots

- **Stand-in call.** It needs only `verify.ts up <id>` with a model script or the default one. In a shell of the run, start `node .agents/skills/verify-pots/fixtures/meet-page.ts > <evidence>/meet-page.json &`: it prints a `url`, and the `DISPLAY` of a screen of its own. Run `verify.ts bot-add <id> mia --bot-json '{"judge": "main", "screen": {"DISPLAY": "<DISPLAY>"}, "channels": [{"id": "meet", "type": "meeting", "voice": "ffmpeg -v error -f lavfi -i sine=frequency=300:duration=1 -f wav -"}]}'` and copy `kit/meeting/meet.google.com.js` to `<home>/bots/mia/meeting/localhost.js`. `verify.ts pots <id> call meet join '{"url": "<url>"}' --bot mia` prints the call's `place`.
  - Make things happen in the bot's tab with `verify.ts pots <id> call meet Runtime.evaluate '{"expression": "<code>"}' --bot mia`: `fake.says(2, 'the pricing of the plan is twenty thousand')` wakes it with reason `relevant`, a picture of the call and the paths of its sound and picture; `fake.types('Ann Lee', '…')` is a message of the call's chat; `fake.asksToStay()` wakes it with what Meet's window asks.
  - `pots send` to the place is said aloud (`potsSeat.log` has `saying`, `said`) and to `<place>/chat` is typed (`fake.chat()`); `pots react` on a message shows in `fake.reactions`; `call meet present '{"file": "<path>"}'` and `'{"stop": true}'`, `look`, `record '{"on": false}'` and `leave` answer with what happened.
  - It proves what Pots does in a call, not Meet's own page, a person's voice or a real model's judgment. For those, a real call:

Preconditions of a real call:

- A Google account of yours that hosts the call. Invite nobody from outside.
- `verify.ts up <id> --bot-json '{"model": "<provider>/<model>", "judge": "main", "screen": {"DISPLAY": ":<N>"}}'` with a real model signed in, and an Xvfb of your own on `:<N>` (1280x900x24).
- The other people are Chrome tabs of yours on another Xvfb, with a microphone that plays recordings. verify.ts has no command for them.
- The computer has 2 GB of free memory. With less, words get lost and every time below doubles.

- **In.** Run `verify.ts say <id> dm-alice alice "we are in a call, come in: <link>"`. The bot adds the channel `meeting` to `<bot>/bot.json`, and the host sees a guest `<name> (AI)` who waits. Let it in. `gw_events` gets `You are in the call.` (`You came into the call.` when nobody had to let it in.)
- **Heard.** Play a sentence as one person. `verify.ts db <id> "SELECT at, kind, person, wake, text FROM gw_events WHERE place LIKE 'meet:%' ORDER BY id"` has it with that person, and `at` is 0.5 to 1.5 seconds after the last word.
- **Shows its work.** In the bot's own tab, `potsSeat.now().doing` goes from `listens` to `works` with each wake, and to `rests` when the work and a child's work for the call are over. Ask it to look something up and tell you later: the picture goes on meanwhile. Ask it to draw something in its picture.
- **Records.** `<bot>/files/tmp/calls/` gets files from when it is in, and nothing is typed in the chat by Pots itself. The picture of a wake is at most 1280 px wide; `look` gives the whole window.
- **Picture.** Look at the bot's tile in another person's tab in a wide, a square and an upright window. Send the bot a picture for it, then ask it to take pots.sh off: both change in the same call.
- **Forgotten.** In a stand-in call with a real model, run `fake.asksToStay()` in the bot's tab: the bot is woken and leaves.
- **Done in the call.** Ask for a page, then the screen, then a file and a video, and look each time at what the others see; ask for notes in the chat; ask for a thumbs up. Film another person's tab, not the bot's.
- **Stopped.** Ask for a long story, then say or type "stop" or write it in a DM. The log has `… (stopped here)`, and nothing is heard after it.
- **Restart.** Stop the gateway, play a sentence, start the gateway, ask what was said. The bot never left the list of people in between.
- **Offer.** After the first `In`, the DM has the offer. Take it. `<bot>/bot.json` gets `transcribe` or `voice`, and the bot speaks in the same call.
- **Kept for a day.** Set the time of a file in `<bot>/files/tmp/calls/` to 25 hours ago with `touch -d`, and restart the gateway. The file is gone; its messages are still in `gw_messages`.
- **Proof.** The film, `verify.ts db` rows of `gw_events` and `bot_wakes`, and `verify.ts platform <id> --save platform.txt`.

## Gotchas

- Chrome with `--remote-debugging-port=0` says it is driven by a program, and Meet then refuses guests. Choose a port.
- Two tabs of the same account need "Join here too"; "Switch here" puts the first one out.
- A bot that runs as you can read the files of your other bots. Tell it in its `AGENTS.md` to keep to the call and its chat.
- Meet's captions are in one language at a time. A wrong one gives nothing or nonsense.
- A call of a free account ends after 60 minutes with three or more people in it.
