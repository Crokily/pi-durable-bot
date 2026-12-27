# Make a plugin for Pots

A plugin is something that people add to Pots, made and kept by its author in a repository of their own. The bot works without it. [pots.sh/plugins](https://pots.sh/plugins) lists the plugins, and people send one line from there to their bot, which reads the code and installs it.

## What you can make

| Kind | What it does | How the bot installs it |
|---|---|---|
| An app or a web page | Shows what bots do, or talks to them ([below](#read-what-a-bot-does)) | As your README says |
| A skill | Teaches a bot one kind of work: a folder with a `SKILL.md`, as in [Agent Skills](https://agentskills.io) | Puts the folder in `~/.agents/skills/`, for every bot on the computer |
| An MCP server | Gives bots new tools | `pots mcp add` ([MCP servers](computer.md#mcp-servers)) |
| A model | Lets bots use another model: a [pi](https://github.com/earendil-works/pi) extension that brings a provider, such as [pi-agy](https://github.com/Crokily/pi-agy) | Adds it to `"extensions"` in `~/.pots/settings.json` ([models](models.md)). Pots takes only its providers |

A new chat app cannot come from outside yet: its adapter is part of Pots, in `src/channels/`. [Open an issue](https://github.com/Crokily/pi-durable-bot/issues/new) first.

## Read what a bot does

Each bot on the computer has a folder, `~/.pots/bots/<id>/` (or in `$POTS_HOME/bots/`), and answers HTTP requests on a local socket in it while it runs. For a bot whose ID is `ada`:

```sh
curl --unix-socket ~/.pots/bots/ada/control.sock http://pots/status
curl --unix-socket ~/.pots/bots/ada/control.sock http://pots/children
```

The answer is JSON: `{"ok": true, "result": …}`, or `{"ok": false, "error": "…"}`. When no program answers on the socket, the bot is not running. Times are Unix milliseconds. A field that has nothing to say is left out.

**`GET /status`**: the bot itself.

| Field | What it says |
|---|---|
| `id`, `name`, `version`, `model` | The bot, its version of Pots and its model |
| `busy`, `busySince` | Whether the bot itself works now, and since when. Its children can work while it does not |
| `waiting` | It cannot reach its model: `since`, `cause`, and when it tries again (`next`) or can go on (`until`) |
| `children` | How many of its children work now |
| `channels` | Its chat apps (`id`), each with `down` while it is not connected |

**`GET /children`**: `children`, a list of all [children](helpers.md) the bot has started, the oldest first.

| Field | What it says |
|---|---|
| `id`, `title`, `model`, `thinking` | The child, what it is for, and its model. Without `model`, it uses the bot's |
| `parent` | The child that started it, when it was not the bot |
| `startedAt`, `since`, `endedAt` | When it first started, when its work now began (only while it works), and when it last ended |
| `failed`, `stoppedAt` | Why its last work failed, or when it was stopped |
| `activity.calls` | Only while it works: the tools it runs now, each with `tool`, `since`, its `command` on one line, and `output.line`, the last line it printed. Each is cut at 150 characters |

On Windows the address is a named pipe, and on macOS and Linux it moves to the temporary folder when the path of the socket has 100 bytes or more. This finds it on all three:

```js
import { createHash } from "node:crypto";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const windows = process.platform === "win32";

function controlSocket(botFolder) {
  const socket = join(botFolder, "control.sock");
  const name = `pots-${createHash("sha256").update(windows ? botFolder.toLowerCase() : botFolder).digest("hex").slice(0, 16)}`;
  if (windows) return `\\\\.\\pipe\\${name}`;
  return Buffer.byteLength(socket) < 100 ? socket : join(tmpdir(), `${name}.sock`);
}

const ask = (botFolder, path) =>
  new Promise((resolve, reject) => {
    const call = request({ socketPath: controlSocket(botFolder), path }, async (response) => {
      let text = "";
      for await (const part of response) text += part;
      const { ok, result, error } = JSON.parse(text);
      if (ok) resolve(result);
      else reject(new Error(error));
    });
    call.on("error", reject).end();
  });

const bots = join(process.env.POTS_HOME ?? join(homedir(), ".pots"), "bots");
console.log(JSON.stringify(await ask(join(bots, "ada"), "/children"), null, 2));
```

- **It is private.** Commands and their output can hold passwords, names and chats. Show them only to the person whose bot it is. A page listens on `127.0.0.1`, or asks for a login.
- **It is not read-only.** The same socket can send messages as the bot and stop its children, so never pass it on to a browser or a network. On macOS and Linux, only the account that runs Pots can open it.
- **It can change.** When a release changes what is on this page, its release notes say so. The bot's database, `bot.sqlite` in the same folder, holds more, such as its message log and what its children did before, but its tables change without notice. Open it read-only.

To talk to a bot from a program, run `pots chat --bot <id> -m "<text>"`: it prints the bot's answer.

## Write a README for the bot that installs it

People send your repository to their bot with "Read its code first. If you find a risk, tell me before you install it." So say in the README:

- what it does, and on which systems it runs;
- how to install it, and how to remove it;
- what it reads, what it can change, and which addresses it contacts.

Make the safe way the default: no page that others can open without a login, and no step that needs more rights than the plugin does. Bots stop for that and ask.

## Show it on pots.sh/plugins

1. Push it to a public GitHub repository.
2. On the repository's page, click the gear next to **About**, and add the topic `pots-plugin`. Write in the description what the plugin does for people.
3. It is on the page usually within the hour. The first screenshot in your `README.md` becomes its picture: a PNG, JPEG or WebP file of the repository, up to 2.5 MB, shown with `![…](…)` or `<img>`, whose name does not say logo, icon, badge or avatar.

We list plugins before we check them. When we have read the code, its label says on which day, and when the code changed since. A plugin that harms people comes off the page. We tell its author what to change, and it can come back.

To take yours off, remove the topic or archive the repository.
