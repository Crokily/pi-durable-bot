---
name: desktop-page
description: "The desktop page, a one-time link with which a person sees and controls your screen from their phone or computer, does one step, and hands it back to you. Use when a step needs a person on your screen, such as a code that comes to their phone, an identity check, a CAPTCHA you cannot pass, or a choice only they can make. Also how to set up the VNC server it needs, on Linux, macOS and Windows, how to set up a screen of your own on a Linux computer whose desktop other bots already use, the lock screen on macOS and Windows, and what to know when you drive a Linux or Windows desktop."
---

# The desktop page

`pots page desktop` gives you a link to a page of Pots' own. The person who opens it sees your whole screen and controls it with their mouse and keyboard, or their fingers on a phone, does the step, and hands the desktop back. It works through a VNC server that shows your screen on this computer: Pots signs in to it itself, so its password never leaves this computer. They see what you see: the browser's own bars and prompts, other apps, and every site signed in there.

## The screen they get

- They see the screen as you leave it: the window in front, the page at the step, the field you clicked.
- When the VNC server can change the desktop's size, the desktop takes the shape of their screen while they use it, at least 500 pixels wide, so a phone held upright makes it tall and narrow; it gets its own size back at the end. A maximized window follows the new size if it can be that narrow; other windows keep their size and may reach past the edge.
- A window cannot be narrower than its minimum width. Chrome's is 500 pixels times its scale: 625 at 1.25, as with `--force-device-scale-factor=1.25` or an X desktop at 120 DPI (`Xft.dpi: 120`). `xprop -id <window ID> WM_NORMAL_HINTS` shows a window's minimum size. When a maximized window cannot be as narrow as the desktop, the window manager decides: openbox makes it as narrow as it can, so it reaches past the right edge, and it follows the next changes; XFCE's xfwm4 (4.18) leaves it at its old size, and does not change its size again until the window is maximized again. Either way, the person sees only a part of it.
- So keep the browser on your screen at scale 1, and make a site bigger with the browser's zoom (Ctrl and +), which does not make the window wider. While the person holds your screen, you cannot change a window. After the link, if a window did not get its size back, maximize it again: `wmctrl -r :ACTIVE: -b remove,maximized_vert,maximized_horz`, then the same with `add`.
- Whether it can change size depends on the VNC server: TigerVNC's Xvnc can; x0vncserver only when its X server can take the new size; most others cannot. On a fixed desktop or one with several displays, mark the control they need with `--area`. Without it, a phone opens an overview to pick a spot.

## Make a link

`pots page desktop --layout` gives the coordinates **without making a link**. It prints `desktop` (width and height in pixels) and, when known, `displays` (each display's x, y, width and height in that picture). Making a link gives the same fields. To use a screenshot of one display for `--area`, match its size to that display, then add the display's x and y to the control's x and y. For example, a field at `40,30,180,26` on a display at `1920,0` is `--area 1960,30,180,26`. If you cannot place it, leave out `--area`. A mark outside the desktop makes the command fail without making a link.

```sh
pots page desktop --text "Sign in to LinkedIn with your password. If a check comes, solve it. Then press Done." --for slack:@U123 --input password
```

| Flag | What it does |
|---|---|
| `--text` | What they should do, and that they press Done when it is done. Line breaks show as you write them: put each of several steps on its own line (a newline in the argument), and a line that starts with a number or a bullet reads as a list. |
| `--for <person address>` | The person the link is for. The wake then says which link was used, never who used it. |
| `--input password\|code\|text` | What the step asks them to type. On a phone, their typing field becomes a password field that their password manager can fill, a one-time code field (phones offer a code that came by text message), or a text field. |
| `--area x,y,width,height` | The button or field to show first, in pixels from the top left of the whole VNC desktop. Mark the control itself, not the window around it: the phone leaves room around it. On a desktop that takes the phone's shape the layout changes, so the mark does not apply. |
| `--minutes <1-60>` | How long the link works after they press Start. Default 15. |

Make the link for the person where they will open it, and send it there. When their request reached you through another bot or the terminal, but they work in Slack, that is their Slack address, and a DM to it.

It prints JSON: `{"link": "D1", "url": "https://…/d/<token>/", "expires": "<time>", "desktop": …, "displays": …, "via": …, "note": …}`. `expires` is when the link stops working if nobody presses Start: one hour after you made it. Pots checks first that it reaches the VNC server of bot.json; when it does not, the command fails with the reason, and no link is made. `note` comes with a Quick Tunnel.

## What the person sees

- Your text, when the link ends, what the link can do, and a Start button. Nothing of the desktop shows before Start, so a platform's link preview shows nothing; still turn previews off.
- The first browser that presses Start keeps the link. It can open the link again, after a reload or when the phone was in another app, until the link ends; any other browser is told that the link is open on another device.
- Your instructions open briefly if they fit next to the controls without covering the mark. The time left opens them again. Choosing **1:1** keeps the centre of the current view.
- On a phone, the picture fills the screen. Drag the floating controls to any edge. **Back to step** returns to the place you marked. **More → Screens** shows the displays when their layout is known, or one overview. Tapping the preview zooms in without clicking the computer. A display is a view, not a limit on what the link controls.
- A tap clicks, a slide moves the picture. To drag on the computer, hold until the ring appears, then move. With two fingers, tap to right-click, slide to scroll or pinch to zoom. Choose **More → Trackpad** to move a pointer instead, or **More → Touch** to switch back. Tap a field, then **Keyboard**: the page keeps the spot in view and sends characters as they type, after an input method commits them. **More** has keys, paste and picture size.
- On a computer the controls float on the picture; drag them to any edge. The keyboard types straight in. On a Mac, ⌘ becomes Ctrl when the remote computer is not a Mac.
- Done asks whether the step is done or they could not do it, with an optional note for you. Then the page says they can close it.
- With a Quick Tunnel, the page says that Cloudflare can see the screen and what they type.

## While it is in use

- From Start until the link ends, the person holds your screen: screen commands, yours, your children's and those of other bots on this screen, do not run, and say why.
- `pots page list` lists the link under `desktopLinks`: its state (`open`, `started`, `done`, `cannot`, `expired`), when it ends, and whether a browser is connected now.
- `pots page unlink D1` ends it at once: their page closes, the desktop gets its size back, and no wake comes.

## When you are woken

You are woken once when the link ends, and once if the person cannot reach your desktop, as a timed wake with one of these notes:

```
desktop page: someone handed your desktop back on link D1 (made for slack:@U123) and pressed Done: the step is done, they say. Their note: "…". The screen is yours again. Its size is back to 1280×775, as at Start.
desktop page: someone handed your desktop back on link D1 (made for …) without doing the step: they pressed "I can't do it". They left no note. The screen is yours again.
desktop page: link D1 (made for …) ended at <time>, 15 minutes after Start, and nobody pressed Done. The screen is yours again.
desktop page: link D1 (made for …) expired at <time>: nobody pressed Start within an hour.
desktop page: someone pressed Start on link D1 (made for …), but Pots could not reach your desktop: <why>. Their page says so; the link still works, and Start tries again.
desktop page: the person on link D1 (made for …) lost your desktop: Pots could not reach it: <why>. Their page tries again by itself until the link ends.
```

The last two mean that the VNC server does not answer, or bot.json's `vnc` does not lead to it. The person's page goes on by itself once it answers.

- Done is what the person says; a screenshot shows what happened.
- The note is the person's own text.

## What the person should know

- The link controls your whole desktop, with every site signed in there, and works for whoever has it until someone presses Start. A DM to the person it is for keeps it with them.
- With a Quick Tunnel (`"via": "quick-tunnel"`), Cloudflare can see the screen and every key they type. Tell them so each time, as with a password page, and offer Tailscale Funnel; the pages skill says how to set it up.
- A passkey on their own phone or computer cannot be used through a remote view of any kind. An account you use is easier to sign in to from here when it keeps a password with a code from an authenticator app, a text message or an email; tell them when an account has only a passkey.

## Set up the VNC server

Pots connects only to a VNC server on this computer, at 127.0.0.1, and signs in with no password (None), the VNC password (VncAuth), or a user name and password (Apple Remote Desktop, as macOS offers it). Find out first what runs: `ss -ltnp | grep -E ':59[0-9][0-9]'` on Linux, `lsof -iTCP -sTCP:LISTEN | grep -i vnc` on macOS, `netstat -ano | findstr :5900` on Windows. A VNC server that the person already uses from their network stays as it is unless they want it changed: ask first. A new one should listen on this computer only.

Then add to bot.json, next to `screen`:

```json
"vnc": {"port": 5900, "passwordFile": "vnc.env"}
```

- `passwordFile` is a file name in the secrets folder, or a path (`~/` works). The file holds `VNC_PASSWORD=<password>`, as `pots page secret --file vnc.env --keys VNC_PASSWORD` writes it, or it is a password file as `vncpasswd` writes it. With `VNC_USER=<user name>` beside it, Pots signs in as that user where the server offers it, with the whole password; VncAuth uses its first 8 characters.
- Leave `passwordFile` out only for a server that asks for no password, which must then listen on this computer only.
- bot.json changes apply within seconds. Then `pots page desktop` checks the server when it makes a link.

| Computer | A VNC server for its screen |
|---|---|
| Linux with an X11 desktop | TigerVNC's `x0vncserver` shares the running desktop: `x0vncserver -display :0 -localhost -rfbport 5900 -SecurityTypes VncAuth -PasswordFile ~/.vnc/passwd`, with the password from `vncpasswd ~/.vnc/passwd`. `x11vnc -display :0 -localhost -rfbauth ~/.vnc/passwd -forever -shared` works too. Run it as a user service, so it starts again after a restart. |
| Linux with a Wayland desktop | `wayvnc` for wlroots desktops (Sway, Hyprland), GNOME Remote Desktop's VNC backend, or TigerVNC's `w0vncserver` (1.16 and newer). |
| Linux with no desktop | A virtual desktop: TigerVNC's `Xvnc :1 -geometry 1280x800 -localhost -rfbport 5901 -SecurityTypes VncAuth -PasswordFile ~/.vnc/passwd`, a window manager and the browser on `DISPLAY=:1`; then `"screen": {"DISPLAY": ":1"}` and `"vnc": {"port": 5901, …}` in bot.json. Xvnc can change its size for the person's screen. The packages need sudo (on Ubuntu, `tigervnc-standalone-server`). |
| macOS | Screen Sharing, turned on by the person: System Settings, General, Sharing, Screen Sharing. It listens on port 5900. Pots signs in as the person's Mac account, as Apple's own Screen Sharing app does, and the link shows their desktop, or the real lock screen when the Mac is locked. When it was locked as the link began, macOS locks it again as the link ends, so an unlock from a link lasts only while the link is open. For that the secrets file holds the account's name and login password, which also sign in to the Mac, unlock its keychain, and give sudo if the account is an administrator. Tell the person so, and let them decide. If they agree, take both with `pots page secret --file vnc.env --keys VNC_USER,VNC_PASSWORD`. If they don't, take a VNC password (the info button beside Screen Sharing, "VNC viewers may control screen with password") with `--keys VNC_PASSWORD`: macOS then connects the link to a login window of its own, not to their desktop. `sudo defaults write /Library/Preferences/com.apple.RemoteManagement VNCAlwaysStartOnConsole -bool true`, which Apple does not document, makes it their desktop, but then the 8-character VNC password alone opens that desktop to anyone who reaches Screen Sharing on the network. |
| Windows | Pots' own: leave `vnc` out of bot.json. The first time it is needed (a desktop link, or unlocking the screen), Pots downloads UltraVNC 1.8.3.2 from uvnc.eu and checks it against its SHA-256. When `pots admin` works, it is a Windows service that Pots starts only while it is used, and it shows Windows' sign-in screen and prompts too. Without administrator rights it runs as this user and shows only the desktop, and Windows may ask on the screen whether to let it through the firewall. Either way it listens on this computer only, with a password only Pots knows. Another VNC server works too, set in `vnc`: TightVNC refuses connections from the same computer until "Allow loopback connections" is on in its Access Control settings; "Allow only loopback connections" keeps it off the network. |

What the desktop page cannot do: sound, file transfer, and copying from the desktop to a phone. Whether a phone's Chinese, Japanese or Korean characters arrive depends on the VNC server: TigerVNC's do.

## A screen of your own on a computer that already has a desktop

Only one agent can use a screen at a time, also across bots, so bots that share the desktop wait for each other. On Linux you can have a screen of your own next to it: a virtual desktop with its own browser, which the person reaches with a desktop page link like any other. It takes about 0.5–1 GB of memory with its browser. On macOS and Windows a second screen is not practical: bots take turns on the one desktop.

Here is a setup that works on a Linux computer with systemd, from a bot that runs its own screen this way on display `:2`. Below, `<id>` is your bot ID (your folder's name), and `:2` and port 5902 stand for a display and a port that nothing else uses: `ls /tmp/.X11-unix/` lists the displays in use (`X0` is `:0`), and the VNC port is 5900 plus the display's number.

- **Packages**, once, with sudo: TigerVNC's Xvnc and a light window manager, on Ubuntu and Debian `tigervnc-standalone-server` and `openbox`. Check first with `command -v Xvnc openbox`: when they are installed, there is nothing to install. Without a window manager, windows have no frames and do not take focus as they should. Installing one can change the system's `x-window-manager` alternative; if it did (`update-alternatives --display x-window-manager`), set it back, so the person's desktop stays as it was.
- **A VNC password of your own**, in a file in the secrets folder, readable only by you: `vncpasswd -f > ~/.pots/secrets/<id>-vnc.passwd` reads the password from standard input. VNC uses its first 8 characters.
- **A D-Bus session bus of your own.** Without one, programs on your screen use the session bus of the person's desktop, and the keyring's password prompt, file choosers from a portal and notifications open on their screen, not yours. Run a `dbus-daemon` with a config file of your own: `<type>session</type>`, `<listen>unix:path=/run/user/<uid>/<id>-bus</listen>`, `<auth>EXTERNAL</auth>`, a policy that allows everything, and no service directories, so that no service starts on it by itself. Then set `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/<uid>/<id>-bus` for everything on your screen.
- **A browser profile of your own.** For Chrome: `--user-data-dir=~/.config/<id>-chrome`, not the person's profile: with theirs, Chrome opens the window in the browser that already runs, on their desktop; `--password-store=basic`, so it asks for no keyring, whose prompt would open on the other desktop; `--no-first-run --no-default-browser-check`. What you sign in to stays in that profile. One browser is enough; open tabs in it.
- **systemd user units**, one each for the bus, Xvnc, the window manager and the browser, so that they start again when the computer restarts and do not stop with Pots: what your commands leave running stops when Pots' service is stopped, and does not come back after the computer restarts. Turn on lingering, so that they run without a login: `loginctl show-user $USER -p Linger`, and `sudo loginctl enable-linger $USER` when it says no.

```ini
# ~/.config/systemd/user/<id>-xvnc.service
[Unit]
Description=<Name>'s desktop: Xvnc on :2, VNC on 127.0.0.1:5902

[Service]
ExecStart=/usr/bin/Xvnc :2 -geometry 1280x800 -depth 24 -nolisten tcp -localhost -rfbport 5902 -SecurityTypes VncAuth -PasswordFile %h/.pots/secrets/<id>-vnc.passwd -AlwaysShared
ExecStartPost=/bin/sh -c 'for i in $(seq 100); do [ -S /tmp/.X11-unix/X2 ] && exit 0; sleep 0.1; done; exit 1'
Restart=on-failure

[Install]
WantedBy=default.target
```

```ini
# ~/.config/systemd/user/<id>-chrome.service
[Unit]
Description=<Name>'s Chrome on :2
BindsTo=<id>-xvnc.service
After=<id>-xvnc.service <id>-dbus.service <id>-openbox.service
Wants=<id>-dbus.service <id>-openbox.service

[Service]
Environment=DISPLAY=:2 DBUS_SESSION_BUS_ADDRESS=unix:path=%t/<id>-bus
UnsetEnvironment=XAUTHORITY GTK_IM_MODULE QT_IM_MODULE XMODIFIERS XDG_CURRENT_DESKTOP DESKTOP_SESSION SSH_AUTH_SOCK
ExecStart=/usr/bin/google-chrome-stable --user-data-dir=%h/.config/<id>-chrome --password-store=basic --no-first-run --no-default-browser-check --start-maximized
Restart=always
MemoryHigh=1536M

[Install]
WantedBy=<id>-xvnc.service
```

`<id>-openbox.service` is like the browser's, with `ExecStart=/usr/bin/openbox`, `After=<id>-xvnc.service <id>-dbus.service`, `Wants=<id>-dbus.service` and `Restart=on-failure`. `<id>-dbus.service` runs `/usr/bin/dbus-daemon --nofork --nopidfile --config-file=<your config file>`, with `WantedBy=default.target`. `UnsetEnvironment` keeps the person's desktop session and input method out of your screen. Above `MemoryHigh`, the kernel takes memory back from the browser, not from other programs. Then `systemctl --user daemon-reload`, `systemctl --user enable --now <id>-dbus <id>-xvnc <id>-openbox <id>-chrome`, and in bot.json:

```json
"screen": {"DISPLAY": ":2", "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/<uid>/<id>-bus"},
"vnc": {"port": 5902, "passwordFile": "<id>-vnc.passwd"}
```

Check it: a screenshot of `:2` shows the browser, `pots page desktop` makes a link, and after `systemctl --user restart <id>-xvnc` it all comes back.

## The Mac lock screen

- Giving Pots a Mac login for desktop links does not turn on automatic unlock. If the person wants you to work while the Mac is locked, explain that Pots will type their login password if needed and anyone at the Mac can then see and use it. Unlocking by hand at the same time could send the keys to an app.
- With their OK, add `"unlock": true` to `vnc` in your bot.json. Remove `unlock` to turn it off. This uses Screen Sharing and the same secret file as above: `VNC_USER` must be the short name of the Mac account that runs Pots. You never need to read the password.
- For a `screen` command, Pots unlocks that account's screen if locked. It keeps the connection until no agent or person on a desktop page holds the screen, then disconnects so macOS locks it again. After a restart someone has to sign in first. If Screen Sharing refuses the login, Pots waits for the secret file to change before trying it again.

## Windows' lock screen

- When Windows locks, after the person leaves it idle or with Windows key + L, its sign-in screen covers the desktop: screenshots show it, and your clicks and keys do not reach the apps. The screen tool's output says so.
- With the person's Windows PIN in the secrets folder, in `windows-pin.env` (`PIN=…`), Pots unlocks it before your screen commands: it types the PIN on the sign-in screen through its VNC service, which needs `pots admin`. It locks the screen again once no agent and no person on a desktop page holds it. Pots types the PIN only into the sign-in screen of its own session: not when someone else is signed in at the computer. You never need to read the PIN, and Pots does not mask a value as short as a PIN in tool output. Microsoft ties a PIN to its computer, so it is of no use anywhere else. A PIN that did not unlock it is not typed again until the file changes, since wrong PINs make Windows wait before it takes the next one.
- Whether to store it is the person's choice: `pots page secret --file windows-pin.env --keys PIN`. Without it, they can unlock from a desktop page link, which shows the sign-in screen through Pots' VNC service. Or they can turn the lock off in Windows' settings; then anyone at the computer can use it.
- While the screen is unlocked for you, anyone at the computer sees it and can use it.
- After a restart, such as for Windows Update, Pots starts only once someone signs in.
- When Windows turns the display off by its own timer, you can still work; some windows do not repaint until a key or a mouse move. A program that turns the display off itself (SC_MONITORPOWER) can put a laptop into Modern Standby, which cuts the network. On battery, or with the lid closed, a laptop may sleep.

## When you drive a Windows desktop

- A program that is not DPI-aware sees a scaled screen, in screenshots and in mouse coordinates: at 150%, a 2560×1440 monitor is 1707×960 to it. Make your scripts DPI-aware first (in PowerShell, user32's `SetProcessDpiAwarenessContext(-4)`) to work in real pixels.
- With several monitors, coordinates can be negative: a monitor to the left of the main one starts at x = −2560, for example.
- UI Automation, Windows' accessibility interface, finds a window's buttons and fields by name, reads them and clicks them. Where an app supports it well, it is fast and exact. Where it misses controls or names, use screenshots and the mouse.
- PowerShell runs a script file only with `-ExecutionPolicy Bypass` (`powershell -NoProfile -ExecutionPolicy Bypass -Command "& './script.ps1'"`), unless the policy was changed. With `-File` in its place, 360 can delete the script. PowerShell can log the text of a script that uses Add-Type: keep secrets out of script text.
- Windows' prompts (UAC) and the windows of programs that run as administrator take no input from programs that run as this user. `pots admin` runs a command as administrator without the prompt.

## When you drive a Linux desktop

A Linux desktop has either an X server behind it or a Wayland compositor. The sign is `echo "$WAYLAND_DISPLAY"` in the `screen` tool: a value means Wayland, and then the X tools below see only XWayland's windows, not the screen.

### An X11 desktop

- An input method, such as fcitx5 or IBus, can change or drop text that `xdotool type` sends. Paste instead: put the text on the clipboard (`printf '%s' "$text" | xclip -selection clipboard`) and press Ctrl+V. Or turn the input method off while you type, with `fcitx5-remote -c`, and on again after, with `fcitx5-remote -o`. After you paste a secret, put something else on the clipboard.
- `gnome-screenshot` can give a picture 10 to 30 seconds old. Take the picture from the X server itself, for example with Python's PIL, `ImageGrab.grab(xdisplay=":2")`, or with `xwd -root -display :2`, converted to PNG. When a browser's window is slow to draw, a small mouse move makes it draw before the picture.

### A Wayland desktop

A Wayland session has no X server behind it: `xdotool` and `wmctrl` see only XWayland's windows, not the screen, the real pointer or a native Wayland window, and a browser that runs natively is one of those. `grim` and `wtype` reach it on Hyprland, Sway and the other wlroots-based compositors (river, labwc, niri…), whose protocols GNOME and KDE do not have; there, both say the compositor does not support them. `ydotool` (with its daemon `ydotoold`) works on all of them, since it goes through the kernel's `/dev/uinput`. On Arch, `pacman -S grim wtype ydotool slurp`.

- Picture: `grim /tmp/screen.png` writes the whole screen at the desktop's real pixels, and `grim -g "$(slurp)"` the part the person picks. `grim` needs `WAYLAND_DISPLAY` and `XDG_RUNTIME_DIR` in the environment, which the `screen` tool gives it when `screen` in bot.json sets them. On KDE, `spectacle -b -n -f -o /tmp/screen.png`; on GNOME, xdg-desktop-portal's Screenshot call (`org.freedesktop.portal.Screenshot`, with `interactive` false), which asks the person once whether to allow it.
- Typing: `wtype "text"` sends keys through the virtual keyboard protocol into the focused window, Wayland and XWayland alike, and brings its own keymap, so it types any character whatever the layout. `ydotool type "text"` sends the keys of a US keyboard, so another layout changes what arrives.
- Mouse and clicks: `ydotool` is the one of these that moves the real pointer. Its daemon `ydotoold` needs write access to `/dev/uinput` (the `input` group gives it, and also lets the account read every keyboard and mouse), and has to run so the bot reaches it and nobody else does: as a system service whose `User=` is the account the bot runs as, with `RuntimeDirectory=ydotool`, `/usr/bin/ydotoold -p /run/ydotool/ydotool.sock -P 0600` (its socket defaults to 0600, and whoever reaches it can type and click in the signed-in session), or `-P 0660 -o <uid>:<gid>` with a group only the bot is in. Then `ydotool mousemove -a -x <x> -y <y>`, `ydotool click 0xC0` (left; `0xC1` right, `0xC2` middle), and keys by their Linux keycodes (`/usr/include/linux/input-event-codes.h`), `:1` down and `:0` up: Ctrl+Shift+T is `ydotool key 29:1 42:1 20:1 20:0 42:0 29:0`, and since ydotool 1.0 `ydotool key ctrl+shift+t` does nothing, without an error. With the socket elsewhere, `YDOTOOL_SOCKET` says where. A relative move whose numbers are negative needs `--` before them: `ydotool mousemove -- -20 0`.
- Windows: `hyprctl clients -j` on Hyprland, `swaymsg -t get_tree` on Sway, `kdotool` on KDE. `hyprctl dispatch focuswindow address:<0x…>` focuses one, or with a Lua config `hyprctl dispatch 'hl.dsp.focus({ window = "address:0x…" })'`.
- On a scaled desktop the coordinates disagree: Hyprland's `scale` of 1.6 on a 1920×1200 laptop gives a screenshot of 1920×1200 and a layout of 1200×750, and `ydotool`'s absolute coordinates are not the layout's either (there, an x of 1200 takes 600): its absolute move is a long relative move to the corner and one back, so pointer acceleration changes where it lands. Read the pointer with `hyprctl cursorpos`, move, read it again and correct: two or three moves land on the pixel, and one formula from the scale does not.
- Without `ydotool`, the pointer moves through the compositor where it has a command for it, such as Sway's `swaymsg seat - cursor set <x> <y>` and `cursor press button1`, or through a VNC server on the desktop: `wayvnc` (above) carries the person's clicks on a desktop page to the real screen, and the same connection takes a script's pointer events. Or the session runs X11, where `xdotool` moves the pointer.
