# Your phone

Some apps exist only on a phone. The bot can use them through an MCP server that drives the phone. Pots needs no code of its own for this: the bot uses [MCP servers](computer.md#mcp-servers) through pi, and open-source servers drive an Android phone over adb, or an iPhone through Apple's device tools.

## Set it up

Ask the bot, for example "use my phone for the parking app". It finds a server for your phone, installs it on its computer, adds it with `pots mcp add`, and checks it with `pots mcp list`. What it cannot do is on the phone, and it tells you what to tap:

- **Android.** Turn on Developer options and USB debugging, then connect the phone to the bot's computer with a cable and allow debugging when the phone asks. Wireless debugging works without a cable when the phone and the computer are on the same network: you give the bot the pairing code the phone shows.
- **iPhone.** Connect it to the bot's computer with a cable and trust the computer when the phone asks. Some servers and iOS versions need more, such as Developer Mode on the phone, or a helper app installed on it once from a Mac with Xcode; the bot tells you what yours needs.

## Before you connect it

- While the phone is connected, the bot can see and use all of it: the screen, notifications, messages, files and every app. Turn debugging off, or unplug the phone, when the work is done.
- Keep wireless debugging on your own network. Do not open adb to the internet.
- Many apps detect automation: they refuse the input, sign you out or lock the account. When an app also has a website, an API or a command line tool, that works better; the phone is for the apps that have no other way.
