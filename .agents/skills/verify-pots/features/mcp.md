# MCP servers

A person or the bot adds MCP servers with `pots mcp add`, sees them with `pots mcp list`, and signs in to an OAuth server with `pots mcp login`, as `pi mcp` does. Servers go into pi's `mcp.json` (`~/.pi/agent`, or `.pi/mcp.json` in a bot's workspace), which every bot of the computer shares. A bot uses a change from its next wake: the codemode section of its prompt lists the servers' tools, and its `codemode` scripts call them.

**Surfaces.** Verifiable here: `pots mcp add|list|remove` on the run's own pi folder, with a stdio server or a local URL; the bot's prompt and its `codemode` calls with a model script. Not reachable: `pots mcp login` with a person signing in to a real OAuth server, the servers of real services with the person's accounts, a real model choosing a tool.

## Sub-features

- `mcp-add` `pots mcp add <server> -- <command>` or `--url <url>` writes the server into `mcp.json`.
- `mcp-list` `pots mcp list` shows each server's state, tools and errors, and exits 1 on a failure.
- `mcp-remove` `pots mcp remove <server>`.
- `mcp-login` `pots mcp login|logout <server>` for OAuth servers.
- `mcp-use` the next wake's prompt lists the server's tools, and a `codemode` script calls them.

## How to get to it (user POV)

- Run `pots mcp add`, `list`, `remove` or `login` in a terminal.
- Ask the bot to add a server. It runs the same commands in its shell.

## Driving it with verify-pots

Preconditions:

- `verify.ts up <id>`. For `mcp-use`, `--script <file>` with a model script of yours.
- A stdio MCP server to point at. verify-pots ships none and has no MCP command: use a server you have, run with `node` or another program on this computer, and never one of the person's own setup.

- **Empty.** Run `verify.ts pots <id> mcp list`. It says `No MCP servers configured` and names `<run dir>/pi/mcp.json`.
- **Add and list.** Run `verify.ts pots <id> mcp add demo -- node <server.js>`, then `verify.ts pots <id> mcp list`. `<run dir>/pi/mcp.json` has `demo`, and the list shows its state and tools.
- **Remove.** Run `verify.ts pots <id> mcp remove demo`. `mcp list` no longer shows it.
- **Use.** Send a DM. The script appends `request.system` to `<evidence>/prompts.jsonl` (`model.jsonl` keeps only the last message): its codemode section lists `demo`'s tools. On `use demo`, the script answers `{call: {name: "codemode", arguments: {code: "<a script that calls the tool>"}}}`. The next request has the tool's result.
- **Proof.** The `mcp list` output, written into `<evidence>/` yourself (`verify.ts pots` has no `--save`), a copy of `<run dir>/pi/mcp.json`, `prompts.jsonl` and `model.jsonl`.

## Gotchas

- `verify.ts pots` runs in the checkout, so `-l` (`--local`) writes the checkout's own `.pi/mcp.json`. Do not pass it.
- `mcp list` starts each stdio server to ask for its tools.
- The run's `HOME` is its own: a server that reads `~/` sees `<run dir>/user/`.
