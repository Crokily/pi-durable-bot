# Install Pots

**The install is the only thing you have to learn. Pots takes care of everything after that.**

Pots is the full personal agent, right inside the chat apps you already use, on the AI subscription you already pay for.

You paste one line, sign in to your AI and give your bot a name. Your bot then sets itself up in your chat app. It asks you only for what it cannot do, such as a code that comes to your phone.

## What you need

- **A computer that stays on.** Your bot lives and works there. When the computer sleeps, your bot sleeps too.
- **An AI you already pay for:** ChatGPT, Claude, Google AI Pro, GitHub Copilot, Grok, Kimi and more. An API key or a model on your own computer works too.
- **A chat app:** Slack, Discord, Telegram, Feishu/Lark or WeChat. For a team, take Slack, Discord or Feishu/Lark; WeChat is for a private chat only. Microsoft Teams and iMessage are previews: Teams needs a work or school account, and iMessage is for private chats.

Pots itself is free and open source.

> **Your bot gets full control of the computer it runs on, and it does not ask before each step.** Give it a computer of its own, and sign in there only to the accounts it may use. Before anything that costs money, it stops and asks you.

## Choose the computer

| Computer | Choose it when |
|---|---|
| [A Mac](#a-mac-such-as-a-new-mac-mini) or [a Windows PC](#a-windows-pc) | You have a spare one, or want to buy one. This is the least work: your bot uses its screen and browser as you do, with the accounts signed in there. An old laptop is fine. |
| [A rented server (VPS)](#a-rented-server-vps) | You have no computer that can stay on. |
| [Docker](#docker) | You already use Docker, and you want Pots kept apart from the rest of the computer. |

Not sure? Take the Mac or the PC. A Linux computer with a desktop works too, with the same line as the Mac.

## A Mac, such as a new Mac mini

**First**

1. Set up the Mac as usual (macOS 13.5 or newer).
2. In its browser, sign in to the accounts your bot may use, such as Slack. Your bot then does not have to ask you for them.
3. Keep it awake: in **System Settings → Energy** (**Energy Saver** on older versions), turn on **Prevent automatic sleeping when the display is off**. Let it start by itself after a power failure too ([Apple's guide](https://support.apple.com/guide/mac-help/mchlp1168/mac)). A MacBook has this under **Battery → Options**; keep it plugged in, with the lid open.

**Install**

1. Open **Terminal**: press ⌘ and the space bar, type `Terminal`, and press Return.
2. Paste this line and press Return:

   ```sh
   curl -fsSL https://pots.sh/install.sh | sh
   ```
3. Wait while it installs. Then the setup page opens in your browser. If it does not, copy the address from the window into your browser. Go on with [the setup page](#the-setup-page).

**Good to know**

- macOS asks for two permissions, so that your bot can see and use the screen. Your bot opens the right settings page and tells you what to turn on.
- After a restart, sign in to the same Mac account. Then Pots starts by itself.
- When the Mac is locked, your bot cannot use the screen, unless you let it unlock the Mac with your password. Ask it how.

## A Windows PC

**First**

1. In its browser, sign in to the accounts your bot may use, such as Slack.
2. Keep it awake: in **Settings → System → Power & battery** (on a desktop PC, **Power**) **→ Screen, sleep, & hibernate timeouts**, set **Make my device sleep after** to **Never** for when it is plugged in. Keep a laptop plugged in, with the lid open.

**Install**

1. Open **PowerShell**: press the Windows key, type `PowerShell`, and press Enter.
2. Paste this line and press Enter. If Windows asks whether to allow Git for Windows, choose **Yes**: Pots needs it.

   ```powershell
   irm https://pots.sh/install.ps1 | iex
   ```

   If you use `https_proxy` to get online, Windows PowerShell 5.1 needs the commands below instead. If the variable is not set yet, set it in this window with your proxy's address. For example: `$env:https_proxy = 'http://127.0.0.1:7890'`. Use an up-to-date Windows `curl.exe`, or use the usual line in PowerShell 7.

   ```powershell
   $installer = curl.exe -fsSL --ssl-revoke-best-effort https://pots.sh/install.ps1
   if ($LASTEXITCODE -eq 0) { iex ($installer -join "`n") }
   ```
3. Wait while it installs. Then the setup page opens in your browser. If it does not, copy the address from the window into your browser. Go on with [the setup page](#the-setup-page).

**Good to know**

- If Git for Windows is missing, `winget` downloads it from GitHub. `winget` does not use `https_proxy`. If it cannot download Git, get the [Git for Windows installer](https://git-scm.com/download/win). If this PC cannot reach GitHub, get the [same 64-bit installer from a mirror in China](https://registry.npmmirror.com/-/binary/git-for-windows/v2.56.1.windows.2/Git-2.56.1.2-64-bit.exe). Install it, then run the Pots install line again.
- To install programs by itself, your bot needs your **Yes** once, in a Windows prompt on the PC's screen. Do it while you sit at the PC: ask your bot, "Set up pots admin."
- With that Yes and your Windows PIN, your bot can also work while the PC is locked: it unlocks it, does the job and locks it again. You type the PIN on a one-time page, so it stays out of the chat.
- After a restart, such as after a Windows update, sign in to the same Windows account. Then Pots starts by itself.

## A rented server (VPS)

**First**

1. Rent a server with **Ubuntu 24.04** and use it only for Pots. 1 GB of memory is enough to run your bot. With 1 GB, a browser on the server works but is slow, so take 4 GB if your bot will use websites.
2. Choose a password for it if the company lets you: that is simpler than a key. Have the server's address and the password ready.

**Install**

1. Open Terminal on a Mac, or PowerShell on Windows. Type this line with your server's address in place of `203.0.113.7`, and press Enter. Some companies give you the user name `ubuntu` in place of `root`.

   ```sh
   ssh root@203.0.113.7
   ```

   The first time, it asks whether you want to continue: type `yes`. Then type the password. It does not show while you type.

   If you have a key, or this does not work, look on the company's website for a button that opens the server's terminal in your browser.
2. Paste this line and press Enter:

   ```sh
   curl -fsSL https://pots.sh/install.sh | sh
   ```
3. When it asks where you want to set up your bot, press Enter. It shows a link and a QR code.
4. Open the link on your phone and go on with [the setup page](#the-setup-page). If Pots says it will stop when you log out, run the command it shows you before you close the terminal.

**Good to know**

- A server has no screen, so your bot offers two ways to connect your chat app. It guides you through a few steps in your own browser. Or it sets up a screen of its own on the server and sends you a link: you sign in from your phone and tap **Done**, and your bot does the rest.
- Once Pots can stay on after you log out, it also starts by itself when the server restarts.
- Some websites block visitors from servers. For a lot of work on websites, a computer at home is better.
- The link goes through Cloudflare's free tunnel, so Cloudflare can technically see what you type on the page. If that matters to you, choose **Set up here in the terminal** in step 3.

## The setup page

It is the same for every computer, in English, Chinese or Brazilian Portuguese.

| Agree | Choose your AI and sign in | Name your bot |
|---|---|---|
| ![The first screen says what your bot can do on this computer](media/setup-1-control.webp) | ![The second screen lists the AI subscriptions you can sign in with](media/setup-2-ai.webp) | ![The third screen asks for your bot's name](media/setup-3-name.webp) |

- **Which model?** Take the recommended one. Pots tests it before you go on.
- **ChatGPT on a server or in Docker:** first turn on device code login in ChatGPT's settings, under Security. In a company workspace, an admin does this. Then the setup page shows you a code to type at OpenAI.

Press **Bring it to life**, and the page becomes your chat with your bot.

## What happens next

Your bot speaks first. This is from a real setup on a Mac, shortened and translated:

> **Bob:** Hi, I'm Bob. Two steps are left: the screen and your chat app. I can't see the screen yet, because macOS has not allowed it. I opened the right page in System Settings for you.
>
> **You:** Done. What's next?
>
> **Bob:** I can see the screen now, and use the mouse and keyboard. Where do you want to reach me?
>
> **You:** Slack.
>
> **Bob:** I'm making the Slack app in the browser now. If I need a sign-in or a code from you, I'll tell you.
>
> **Bob:** Slack is connected. I just sent you a DM there.

- On **Telegram**, you make the bot with @BotFather and give your bot the token on the page. On **WeChat**, you scan a QR code. On **iMessage**, your bot asks which way you want: through a company called Photon, or through Messages on a Mac that it runs on.
- In a group chat, your bot listens, and speaks up only when it should. For that, it offers to set up a small decision model that reads each message first.

Then it asks what you want it to do. Take one of the [four workflows](handbook/README.md), or tell it about your day.

## Later

Open a **new** terminal window on that computer (on a server, connect again):

| You want to | Type |
|---|---|
| Talk to your bot without the chat app | `pots chat --browser`, or `pots chat --link` for your phone |
| See whether it runs | `pots status` |
| Update Pots | `pots update` |
| Stop Pots | `pots service uninstall` |
| Start it again | `pots service install` |

Your bots and their memory stay in the hidden folder `.pots` in your home folder until you delete it. Your AI sign-in is in the hidden folder `.pi`.

## If something does not work

- **The AI sign-in cannot connect:** on macOS or Windows, run `pots init` in the terminal and accept the system proxy if Pots shows the right address. Or, before running `pots init`, set your proxy in the terminal: `export https_proxy=http://127.0.0.1:7890` (macOS/Linux), or `$env:https_proxy = 'http://127.0.0.1:7890'` (PowerShell). Use your own address. Pots saves it for its background service. If Pots says it could not save the address, fix the pi settings file named in the warning and run `pots login` again. To change the proxy later, set the new address in the terminal and run `pots login`. If Windows has an old proxy in your account's environment variables, change it there too.
- **The setup link cannot start a tunnel:** set up on this computer with `pots init --terminal`. Use this if Pots cannot download the tunnel program from GitHub or cannot reach Cloudflare. The program is not needed to install Pots. AI sign-in still needs access to its provider.
- **The link does not open on your phone:** wait a few seconds and try again. A setup link works for an hour. For a new one, type `pots init`.
- **`pots` is not found:** open a new terminal window.
- **On Windows, Pots says that its service could not start, or it does not start when you sign in:** a security program, such as 360 or Huorong, may have blocked the scheduled task that starts Pots. Some programs do not ask you first. Allow Pots in that program, then run `pots service install`.
- **Pots says that it stops when you log out:** Linux did not let it stay on. Run the one command it shows you, once.
- **An update stopped halfway:** run `pots update` again. On a server with 1 GB of memory, Pots 0.9.13 or older cannot update that way: paste the install line again instead.
- **Anything else:** ask in [our Discord](https://discord.gg/xuEDHaRts3). A Pots bot answers there too.

## With Claude Code, Codex or Cursor

Do you use one of them? Tell it: "Read https://pots.sh/agents first, then set up Pots for me."

## Docker

Pots has no image of its own, so this line runs it in the standard Node.js image. Put your own time zone in it:

```sh
docker run -d --name pots --init --restart unless-stopped -e TZ=Europe/London -v pots-home:/root node:24-bookworm sh -c "command -v pots || npm install -g pi-durable-bot; exec pots start"
```

When `docker logs pots` shows `page server started`, start the setup:

```sh
docker exec -it pots pots init
```

Press Enter, open the link it shows, and go on with [the setup page](#the-setup-page).

**Good to know**

- Your bot works inside the container. It does not see the screen, the browser or the files of your computer. To connect its chat app, it guides you through a few steps in your own browser.
- Its memory, settings and sign-ins are in the volume `pots-home`, so they stay when you replace the container. Programs it installed in the container do not.
- To update: `docker exec pots pots update`, then `docker restart pots`. To stop it: `docker stop pots`. To start it again: `docker start pots`.
- For the other commands under "Later", put `docker exec -it pots` in front, such as `docker exec -it pots pots status`.
