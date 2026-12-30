# How it works

## How it decides to act

```mermaid
flowchart LR
  E[New event] --> L[(Message log)]
  E --> F{On its channel's<br/>wakeFrom, if set?}
  F -- no --> X[Only logged:<br/>who, where, when]
  F -- yes --> M{Mention or DM?}
  M -- yes --> W[Wake the agent]
  M -- no --> J{Judge, if set:<br/>about me?<br/>need to respond or act?}
  J -- yes --> W
  J -- no --> Q[Stay quiet, remember it]
  T[Its own timers] --> W
  W --> A{Agent reads the wake<br/>and decides}
  A --> S[Speak, react or act]
  A --> N[Do nothing]
```

- Who may wake it: a channel in `bot.json` can have `wakeFrom`, the addresses of the people, places and threads whose events wake the bot there. In a listed place everyone does; a listed person does anywhere. Anyone else's event is only logged, as `unlisted`, with who, where, when and its kind (and, for a join or a leave, who did it; for an event Pots has no word for, the platform's name for it), but not its text, files or the platform's data: the bot reads its log, and that text comes from people it does not know. It reaches no judge and no wake, so a stranger who finds a public Telegram bot cannot make it act or see it react. An edit or another change to a message is judged by the list as it is when it comes, by who made it, or else whose message it is: someone taken off the list cannot bring new words through an old message. Where a listed person's message carries a copy of an unlisted person's message, as a reply on Telegram, Discord or Teams carries the message it answers, the log keeps of that copy only its ID, author and time; what a listed person forwards or shares, and the preview of a link they post, are their own message. Without `wakeFrom`, everyone's events go on as below. The bot adds people itself, such as the person who connects it, once they DM it and the log has their address.
- A mention or a DM wakes it at once, with the messages of that place that were waiting. Other messages that arrive close together are grouped: it waits 3 seconds after the last one (20 seconds at most) before it decides. In a [call](meetings.md) each thing said goes to the judge at once, also while the bot works there. Only a wake waits, 10 seconds at most, while the person whose words it is about speaks on. When the bot has stepped back there, its name wakes it without the judge. When its own model judges and wants to be asked again later, what is typed waits for that, too.
- Every event a platform sends is in the log, apart from native typing signs, what comes as a connection starts, and a second copy of the same event. That includes the ones that wake nobody: receipts (a message of the bot's was sent, delivered, read or played, where the platform tells), changes a platform sends unasked, such as a Discord server's roles, deletes, and the bot's own messages. A Feishu or Lark app's `Typing` reaction is logged as a working state. It wakes no bot, does not go to the judge, and does not count as the bot having seen the place. A person's `Typing` and every other reaction stay ordinary reactions. An event Pots has no word for, such as a Feishu approval, is an `other` event with the platform's name for it and its data, and goes to the judge or the bot as any other, also in a DM; the judge also gets the bot's own account there, as the data names people by their IDs.
- The judge sees the place as a person in it sees it in the chat app: the place's name, kind and description; its main view with the last 20 top messages (`judgeContextMessages` in `settings`; 100 in a call, where people say several things a minute), each with its replies (how many, by whom, when the last came) and its replies expanded below it, as a forum lists its posts by their last reply; and the thread the newest event is in, open beside it with all its replies. Each message has its time to the minute, its author and whether that is the bot, another bot or a person, the line the app draws above a reply, quoted lines apart from the author's own words, forwards, files, link previews, reactions, edits, and the lines the app shows where a message was deleted or someone joined. The new events are marked `new`, and the messages that came after the bot last saw the place (its last wake there, or its own last message, reaction or edit there) `unread`. The messages the new events are, or are about, and the threads they are in are always there, also when they are older than those 20. A judge whose model takes images gets the images of those messages as they are now too, up to 4, scaled to fit the limits its model states in pi: fewer if its model takes fewer, or if they would fill more than three quarters of the request size its model takes, so that the text keeps room; a classifier gets them as PNG or JPEG, and one that states no image limits gets them as TypeSafe takes them, 280 to 1568 pixels a side. The waker waits for their downloads at most 10 seconds, all together, and the wake gives what they came to. Before it sends the input, the judge estimates whether it fits its model: its context window, and the request size its model states, or TypeSafe's 32 MiB if it states none. If not, the oldest top messages and their threads are left out first, then the images, then the open thread's earlier replies, as a person who opens a long thread sees it first: its first message, how many replies are left out, and its newest replies, back to the oldest one a new event is or is about. When not even that fits, the bot gets the events without a judgment. The judge wakes the bot when both its answers, that the message is about the bot's work and that the bot needs to respond or act, are at least `judgeThreshold` (0.35 by default).
- If it is already working in a place, itself or with a child, new messages there are handed to it as it works, so it can change course. When it gave a child a thread to work for, each message in that thread reaches it; the rest of the place goes as above. A wake from another place, such as a DM, joins its work the same way, at its next step. A person's message never waits behind a long command of the bot's own or a `wait` for its children: see [helpers](helpers.md).
- If the bot cannot take a wake, the gateway tries again after 1, 2, 4, 8 and 16 seconds. If all five retries fail, the gateway keeps the wake on disk and lets later messages in the same place go ahead. At its next start it tries again with the same wake ID, so a bot that already took the wake gets no second copy.
- When its `bot.sqlite` cannot be written, as on a full disk, a bot cannot work: it stays connected, answers nothing, and `pots status` says why. Once the file can be written again and its disk has at least 8 MB of room, Pots starts that bot again by itself: within seconds, or later when it started less than a minute ago or its last new starts failed soon. It then goes on as after a crash, with its work and with what people wrote meanwhile, as far as the chat app still gives it (see [What stays missing](#when-a-channel-loses-its-connection)).
- While it works after a DM, a mention, a click on its button, a child of that place or a message the judge finds it very likely needs to respond to or act on (0.8 or more), people there see it typing, as they see a person type: on Slack its status line in the thread, on Discord, Telegram, Teams, WeChat and iMessage through Photon the platform's typing, on WhatsApp the typing sign that also marks the person's message read; on Feishu and Lark a `Typing` reaction on the chat message or document comment reply it works on; email and iMessage on a Mac have none. It stops when the bot sends there (also through `call`), when its work ends, or after 10 minutes. While a child works for a message or a thread, the same sign is on there, also after the bot has sent there, until the child has ended and the bot has taken up what it reported; before each time Pots shows it, Pots looks whether that child still works. On a document comment the sign needs the address of a reply, which a child has by default. A request for the sign that the chat app refuses or drops is made again, after a wait that doubles each time, and the log says it once. In a [call](meetings.md) its picture shows it each time it wakes there, until its work ends, a child's work for the call too, whatever it says meanwhile.
- The wake message says where, who, why and when, and gives each new message's text, the first message of its thread or the message it answers where the platform marks a reply, and its files; for an event Pots has no word for, the platform's data (the first 4,000 characters; the log has it all); and all the receipts of these messages of the bot's: the one it answers, the first of its thread, and those there with a new receipt since the bot's last wake there, at most the 5 with the latest. A receipt from more than 24 hours before that last wake does not count as new. The log has every receipt. The gateway downloads files as soon as a message comes, into the bot's `files/tmp/`, so the wake gives their paths on the machine; it deletes them 30 days later, and the log keeps each file's name, type, size and URL, so the bot can download it again. A file over 10 MB is not downloaded, and a download that passes 10 MB, when the channel gave no size, stops and is deleted; the wake waits for the other downloads at most 10 seconds past the moment it would go out without them; for a file that is not saved, it gives the URL, and the bot downloads it itself if it needs it. Earlier messages and other details are in the log.

## When a channel loses its connection

Slack, Discord, Feishu, Lark, Teams' socket, Telegram, WeChat, iMessage and email hold a connection or ask their platform all the time. When it breaks, it comes back by itself, and the bot knows that it was gone.

- **It connects again.** A channel tells the gateway when its connection dropped, when it is back, and when it gave up. The gateway starts a channel again when it gave up, when a start fails or takes more than 2 minutes, and when the channel has been connecting again for 5 minutes. The first new start is after 5 seconds, and each wait is twice the last one: at most 30 minutes, or 1 minute while the platform cannot be reached. Each start reads the tokens from their file again. Telegram, WeChat and email keep trying by themselves, so the gateway does not start them again after a loss.
- **It reads what came meanwhile.** On Slack, Discord, Feishu, Lark and Teams, the gateway has the channel read the history of each place. It reads from before the last event that came over the connection, not from when the loss was noticed: a connection can be dead for minutes before anyone knows. Where to read from is in `bot.sqlite`, so a loss, a stop or a crash in the middle does not lose a message, and each message reaches the bot once. A place that could not be read is tried again, after 5 seconds and then after longer waits of up to 30 minutes, as long as the channel is connected. When Slack says that the read asked too often, the read waits, and what the bot sends does not. The other platforms keep what came and give it when the channel is back. iMessage does both: Photon sends again what came in the last 7 days, and the channel reads the list of messages that are new or changed since the loss. On a Mac, it goes on after the last message it took from the database of Messages.
- **What stays missing.** Some messages of that time cannot be read: DMs on Teams; on Discord and Feishu, a DM from someone who never wrote to the bot before; on Feishu, replies in a topic that was quiet for a week before, or that is not one of the 20 most recent in its group; on Slack, the first reply to an older message when more than 999 newer messages are in that place. Telegram keeps messages for 24 hours.
- **The bot knows.** When a channel has been disconnected for 5 minutes, the gateway wakes the bot once, and the wake says which channel, since when and the platform's reason. It wakes the bot once more when the channel is connected again and has read what it missed. When a place still cannot be read after 6 tries, in about 3 minutes, the wake names it, also after a short loss, and Pots goes on trying without another wake. Meanwhile each other wake has a line that names the disconnected channels. Time the computer slept does not count. While the bot's model cannot answer either, the first of the two wakes is left out, and the second one tells of both.
- **Where it shows.** The message log has each change, as an event of the kind `connection`, and `pots status` shows a disconnected channel, since when and why.

## The layers and the bot's folder

```mermaid
flowchart LR
  subgraph Adapters[Channel adapters]
    S[Slack]
    D[Discord]
    TG[Telegram]
    MT[Teams]
    FS[Feishu / Lark]
    WX[WeChat]
    WA[WhatsApp]
    IM[iMessage]
    EM[Email]
    T[Terminal]
  end
  subgraph Gateway[Gateway core, one per bot]
    I[Inbox] --> G[(Message log)]
    G --> K[Waker]
    O[Outbox]
  end
  subgraph Bot[Bot]
    P[Persona, responsibilities, notes, timers]
    A[pi-durable agent<br/>read write edit bash grep find screen<br/>send react call task codemode]
    C[Children<br/>read write edit bash grep find screen<br/>task codemode]
    A --> C
  end
  S --> I
  D --> I
  TG --> I
  MT --> I
  FS --> I
  WX --> I
  WA --> I
  IM --> I
  EM --> I
  T --> I
  K --> A
  A --> O
  O --> S
  O --> D
  O --> TG
  O --> MT
  O --> FS
  O --> WX
  O --> WA
  O --> EM
  O --> T
```

| Layer | Job |
|---|---|
| Channel adapter | One per channel account. Translates events in and actions out, reports when its connection is lost and back, and reads what it missed. Platform concepts never leave this layer. |
| Gateway core | Inbox, message log, waker, outbox and the channels' connections. The same for every platform. |
| Bot | Identity, persona, responsibilities, notes, timers, workspace and one long conversation. |
| Agent | [pi-durable](https://github.com/earendil-works/pi): runs the model, journals every step, owns the tools. |

The outbox keeps the messages to one place in order. It queues them by the place address when the channel provides one. Otherwise it uses the address the bot sent to. A person and their existing chat can have separate queues even when both addresses lead to the same chat. Each send waits for the previous one in its queue to finish or fail, so a retry of a failed send can arrive later.

One gateway process runs every bot on the machine. Everything lives in `~/.pots/` (or `$POTS_HOME`): one folder per bot in `bots/`, channel tokens in `secrets/`, the memory the bots share about you in `memory/`, the gateway's output in `logs/` on macOS and Windows (on Linux, `pots service logs` reads the journal). Each bot folder holds:

| File | What it is |
|---|---|
| `bot.json` | Name, model, thinking, the models to go on with at a usage limit (`fallback`), judge, channel accounts (each with who may wake it there, `wakeFrom`), its screen and the VNC server that shows it, the lines Pots posts while its model cannot answer (`outage`), settings. Edits apply within seconds. |
| `AGENTS.md` | Personality and voice, read the way pi reads AGENTS.md. The bot maintains it. |
| `responsibilities.md` | What it is responsible for. The judge reads it. The bot maintains it. |
| `notes.md` | Its handoff to the next page: what it is doing and what it promised. |
| `workspace/` | Its working directory. |
| `files/` | Files people sent in messages, in `files/tmp/`: one folder per message, and in it one numbered folder per file. Pots deletes them 30 days after they were saved, and nothing else in the bot folder; the bot moves or copies out of `files/tmp/` what it keeps. |
| `terminal/` | Its terminal channel: what you and the bot say in `pots chat`. |
| `memory/` | Its memory: one markdown file per memory, and `MEMORY.md`, their index. The bot maintains it. |
| `bot.sqlite` | Message log, timers, routines and the agent's journal in one file. |

The same `pots` command gives the bot (and its scripts and cron jobs) its actions from a shell: `pots send`, `pots react`, `pots call`, `pots wake`, `pots routine`, `pots context`, `pots turn-page`, `pots children`. Tokens stay inside the running gateway; the agent never sees them.

The bot sends its whole conversation with each model request, so the provider's prompt cache matters: a request whose start the provider has cached costs a fraction. The system prompt holds only facts that stay the same, and the bot's own parts of it, its memory too, keep their text for the whole page; a change, such as a new `settings` value in `bot.json`, shows after the page turns, after pi compacts, or after an upgrade. What changes from one wake to the next, such as the time, the context use and the bot's own address in a channel, is in the wake. The main agent's requests ask for the provider's long cache entry (1 hour at Anthropic instead of 5 minutes) on models pi knows it for, as its wakes are often minutes to an hour apart; other models keep the provider's default. Children, memory passes and the judge, which rarely pause, keep the short one, also with pi's `PI_CACHE_RETENTION=long`. `pots trace` and `pots context` show how much of the input the cache served and what the requests that missed it cost.

A cache entry lasts about 5 minutes, and the bot often waits longer: for a person's answer, or for a child's work. So Pots warms the cache as the pi command line does: shortly before the entry of the main agent's or a child's last request expires, it sends that request again with a one-token answer, but only when pi's numbers say the warm costs less than the miss it saves. It warms during a run for up to an hour after the request, and after the run for up to 30 minutes. pi's setting `cacheWarming` in `~/.pi/agent/settings.json` is the switch for both: `idle` (the default), `streaming` (only during a run) or `off`. Memory passes, compaction and the judge are not warmed. A warm is in `pots trace`, beside the request it repeats.

After a run, an hour's entry is not warmed: the bot often stays quiet longer than that, and its next wake then writes its whole context to the cache again, $1.5 to $3 at API prices for a large one, or a share of a subscription's limits. So when the main conversation has an hour's entry (or another long one), its context is 200k tokens or more, and it has had no model request for 50 minutes (five sixths of the entry's lifetime), Pots wakes the bot once, as a timed wake from `prompt-cache`, with the facts: how long it has been idle, how large its context is, when the cache would have run out and until when this wake's own request keeps it, and what the next wake costs after it runs out, against this wake, by pi's prices for the model and, on a subscription, which limits they count toward. The bot decides whether to turn the page or keep its context; Pots neither turns the page nor compacts. One wake per idle stretch: a request of the main conversation starts a new one, except the bot's answer to this wake, while no other wake came since. Pots knows the entry from the requests it sent since the gateway started, so an idle stretch that a restart cut has no such wake; nor does one when the bot's model stays held, or a stopped run waits to go on, until the entry's last minute. Children keep the 5-minute entry and are not woken.
