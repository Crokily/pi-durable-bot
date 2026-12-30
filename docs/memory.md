# Its own memory

Each bot has one long conversation, across every channel. Its **memory is the message log**: the messages in its places, and everything it and its children said, did and saw, since its first start, in `bot.sqlite` in its folder. (Of someone who is not on a channel's `wakeFrom` list, it has only who, where and when: see [how it works](how-it-works.md#how-it-decides-to-act).) Before it goes on with something that began earlier, or says what someone wants, agreed to or was promised, it reads there what was said.

What it keeps in files is an index to the log and does not stand in for it. They are plain files in its folder:

| File | What is in it | Who changes it |
|---|---|---|
| `AGENTS.md` | Who it is, how it talks, and the few things it would get wrong if it had to look them up, in the words of the person who said them, with the date and the message's address. It sees them with every request. | The bot, when that person agrees |
| `notes.md` | The list of what is open: one line for each thing it took on, promised, waits for or left for later, with its name and where it was talked about. How far a thing is, is not in the line: the bot reads that in the log. | The bot: a line goes in when the thing begins, and out when it is done or dropped |
| `memory/` | How things are done here, where things are and who people are: one markdown file each, and `MEMORY.md`, their index. | The bot and its children, and the tidy |

**`memory/`.** The bot sees the index at the start of every page; it opens a file when it needs it. A line of the index has a name that says when to open the file. A thing that was settled has a line without a file: what it was about, and where it is in the log. A file names its source and, for what stops being true, an `expires` date; after that date the index does not list it, and the file stays. What a person wants every time in one kind of work is in the file for that work, in their own words. The bots of one computer share one more such folder, `~/.pots/memory/`, for what every bot needs. A file read two days or more after it changed says how old it is. Each index starts with a status line, such as `MEMORY.md: 69/200 lines, 10/25 KB; 4 lines link to expired memories.`, and names lines whose file is missing and files with no line.

**"Remember this" and "forget that"** work by talking to it. To forget is to take it out of the files. The message itself stays in the log on your computer, as it stays in the chat app; the log is yours, in `bot.sqlite`.

## Turning the page

When the context gets full, the bot decides when to **turn the page** (`pots turn-page`): it adds the lines that `notes.md` lacks, takes out those whose thing is done, and starts a fresh context. The new page begins with that list, what still runs, and where the page before it is in the log. The bot writes no summary: it reads in the log what it takes up. The list has at most 12,000 characters: with more, the page does not turn, and `pots turn-page` tells the bot why.

## The tidy

After the bot's files changed in 5 pieces of its work, and at most once a day, Pots starts a **tidy**: a child with the model and thinking level the bot works with, also on a fallback model, which holds what was written since the last one against the log. In `memory/` it takes out what the log tells already and corrects what is wrong; what only the file has stays, in its own words. It changes no other file, and not the shared folder: of `AGENTS.md`, `notes.md` and `responsibilities.md` it says what it found, such as a line that says more than the person said, a thing that is open and has no line, or a line whose thing is done. The bot reads that with its next wake, also after a restart, and settles it. A tidy that fails wakes nobody; the next one starts a day later. All it did is in the log, so what it took out can be found there.

In `bot.json`, `"settings": {"memoryTidy": false}` turns the tidy off, and `"settings": {"autoMemory": false}` leaves `memory/` out of the prompt and turns the tidy off too.

## After an update from an older Pots

The update changes none of the bot's files. The bot is told once that `notes.md` is now this list, and makes its own notes into it. What was in `memory/` before stays as it is until it changes again; ask the bot when you want it cleaned, and it can show you a list first. The extraction pass (`settings.memoryExtraction`), which wrote memories after each piece of work and was off by default, is gone; a `bot.json` that still has the setting is fine.
