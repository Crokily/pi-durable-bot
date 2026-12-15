# Your phone

Some apps exist only on a phone, so the bot cannot do that work from its computer. Pots needs no new code for this: pi takes [MCP servers](computer.md#mcp-servers), and open-source MCP servers drive an Android phone over adb, or an iPhone through Apple's device tools, once debugging is turned on on the phone. Added as any other MCP server, its tools are there for the bot's `codemode` scripts.

An app's own anti-automation checks are the real limit. Some apps refuse unusual input, sign the person out or lock the account, and some detect automation at once. Use a server's own API, CLI or MCP server when one exists; the phone is for the apps that have no other way.

## Set it up with the person

The person has the phone and can do the steps on it. You set it up on the computer and ask them only for what needs their hand.

1. **Find a server.** Look for an open-source MCP server for the phone's platform (Android or iPhone) and the app you need. Check its repository for what it supports, how it is installed and how it signs in. Prefer one maintained and built on adb or Apple's device tools.
2. **Turn on debugging on the phone.** On Android, settings has Developer options: About phone, tap Build number seven times, then Developer options and USB debugging, or Wireless debugging to work without a cable. On an iPhone, the phone connects through a Mac with Xcode and Apple's device tools: the person trusts the Mac on the phone, and signs in with their Apple ID where the tools ask. The menus differ by system version; ask what they see.
3. **Connect the phone to the computer.** For Android over USB, the person plugs it in and approves the debugging prompt on the phone. For wireless debugging, pair it with the code Android shows (`adb pair`) and connect (`adb connect`). Keep the connection on the computer's own network or USB; do not expose it to the internet.
4. **Add the server.** `pots mcp add <server> -- <command> [args...]`, or `--url <url>` for a remote one. A server for one bot alone can go in `.pi/mcp.json` in its `workspace/`.
5. **Check it.** `pots mcp list` says whether it connects and what tools it has. If it needs a sign-in, `pots mcp login <server>` opens it in the browser on your screen and the person finishes it.
6. **Use it.** A server added or changed applies from the bot's next wake. In a `codemode` script, call its tools; to see what the phone shows now, take a screenshot and read the image.

## With the person

- While the connection is open, the bot can see and control the phone: its screen, notifications, files and other apps. Say so, and tell the person to turn debugging off or disconnect the phone when the work is done.
- Before anything that spends money, messages someone or changes an account, ask the person, as with any other action.
- When an app refuses input, locks the account or asks for a check that needs a person, stop and hand the phone back. Do not retry around it or look for a way past the app's checks.
