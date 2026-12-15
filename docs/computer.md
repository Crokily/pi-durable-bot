# Its own computer

It has a real machine with a shell, files, the internet, and a screen it uses like a person: the browser and the apps on it, with the mouse and keyboard. It does not wait for a plugin. It writes the script it needs, runs it, fixes it, and keeps the useful ones. That covers research, spreadsheets, reports, monitoring a web page, filling a form, or booking a flight, and also code.

This is **code mode**: the agent gets a few general tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `screen`) plus three channel actions (`send`, `react`, `call`), and builds the rest itself. One more tool, `task`, hands work to its [helpers](helpers.md). With `codemode`, pi's code mode, it writes a JavaScript script that calls these tools and the tools of [MCP servers](#mcp-servers) in a sandbox; only what the script returns comes back to it.

`grep` and `find` are pi's: they search file contents and file names with ripgrep and fd, skip what `.gitignore` lists, and cap their output (100 matches or 1000 files, 50 KB). When the computer has neither program, pi downloads it to `~/.pi/agent/bin` on first use, with no sudo. They run in the gateway's process, not in a systemd scope of their own.

`screen` is `bash` with the screen's environment, such as `DISPLAY`; `bash` does not have it. A screen runs one task at a time, as a person's desktop does: the first `screen` command of an agent takes the screen until its work ends, also across bots and the Pots processes of the same user on the machine. Another agent that tries then learns who has it, since when, and when it frees, and decides itself what to do. A person who takes over the screen from a desktop page link holds it the same way, until they hand it back. A bot that sets up its own desktop, such as an Xvfb display, writes its environment into `screen` in its `bot.json`.

**Known secrets are masked in tool output.** When a secret Pots knows shows up in a tool's output, such as a token in a file the bot reads or a command prints, the model and the log get `[secret]` in its place, also in the output of a command that is still running and in a `codemode` script's calls. Pots knows only its own secrets: the values in the secrets folder and in the files `bot.json` names, such as the channels' tokens and the VNC password; pi's logins and settings are not read. A routine's output and stored errors are masked too. Values shorter than 8 characters, and names in them such as `*_URL`, `*_ID` or `*_NAME`, are not masked, so ordinary text is not hidden; the files are looked at at most once a second, and a tool call costs one regular expression over its output.

**Windows.** `pots admin <command>` runs a command as administrator without Windows' prompt (UAC), through a scheduled task that runs with the highest privileges. Windows asks once, when Pots is installed, to make that task, and `pots admin --setup` asks later when nobody said Yes then. A gateway that already runs as administrator runs the command itself. When Windows has locked its screen, the screen tool's output says so. With the person's Windows PIN stored as a secret and `pots admin` set up, Pots unlocks the screen before a screen command, by typing the PIN on the sign-in screen of its own session through its own VNC service, and locks it again once no agent and no person on a desktop page uses the screen, also when the gateway restarted meanwhile. Pots types the PIN itself; it is in no command line or log of Pots.

One agent at a time per screen is enforced only on Linux, where plain `bash` has no `DISPLAY` or `WAYLAND_DISPLAY` and so cannot reach the screen. On macOS and Windows the screen does not depend on those variables, so `bash` can still use it; there the agents use the `screen` tool because the prompt tells them to.

On Linux with a systemd user manager (a desktop, or a server with lingering, which `pots service install` turns on), each command of `bash`, `screen` and a routine runs in a systemd scope of its own, in one slice per Pots home. When memory runs out, systemd-oomd or the kernel then stops the command that uses it, not the gateway with every bot in it. What a command leaves running when it returns, such as a browser, a dev server or a `nohup` job, keeps running when Pots restarts after an upgrade or a crash, and the bot's next wake lists it, so the bot decides when to stop it. A command Pots still waits on when it stops is stopped, with what it started. When you stop Pots' service on purpose (`systemctl --user stop pots`, `pots service uninstall`), everything its commands left stops too. A scope costs about 25 ms per command. Where there is no user manager (macOS, Windows, `--system` services, most containers), commands run as before.
## MCP servers

The bot uses [MCP](https://modelcontextprotocol.io) servers through pi's own MCP support. They are set in pi's files: `~/.pi/agent/mcp.json` for every bot on the computer and the [pi](https://github.com/earendil-works/pi) command line, and `.pi/mcp.json` in a bot's `workspace/` for that bot alone. The bot's `codemode` scripts call their tools, as with pi's default exposure, so the tools the model is told about never change and the provider's prompt cache keeps serving; a section of the prompt lists the servers. A server added, removed or changed applies from the bot's next wake, with no restart.

| Command | What it does |
|---|---|
| `pots mcp add <server> -- <command> [args...]` | Add a server that runs on this computer; `--url <url>` adds a remote one |
| `pots mcp list` | Each server, whether it connects, and its tools |
| `pots mcp login <server>` | Sign in to a server in your browser; `logout` signs out |
| `pots mcp remove <server>` | Remove a server |

`pots mcp` is pi's `pi mcp`, with the same options (`pots mcp --help`); npm links only `pots`, so `pi` may not be on your PATH. Sign-ins are stored in pi's `~/.pi/agent/mcp-auth.json`, and the bot uses a new one from its next request. When the browser is on another computer, as over SSH, paste the address the browser was sent to into the terminal.

A phone is reached the same way, with an open-source MCP server over adb or Apple's device tools: see [phone.md](phone.md) for setting it up with the person.

The bot also looks for a command line tool, an API or an MCP server before it uses the screen. When it finds a command line tool that has no skill yet, it offers to write one in `~/.agents/skills/`, so every bot and pi know when and how to use it.
