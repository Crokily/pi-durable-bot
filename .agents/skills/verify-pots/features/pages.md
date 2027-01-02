# Pages

For what does not fit in a chat message, the bot writes a web page in its `pages/` folder and sends a link from `pots page link`. It is a display page (a plan, a report, a dashboard) or an answer page, whose form sends the person's answers back and wakes the bot. Pots has three pages of its own for the person to do something on. A password page (`pots page secret`) writes a typed key into a file in the secrets folder, never into the chat. A login page (`pots page login`, or `pots login --link` on the computer) signs in to models from any device. A desktop page (`pots page desktop`) gives the person the bot's screen for a step only they can do, and `Done` hands it back with a note. `pots page list` shows the links and `pots page unlink` takes one back. Links go through `publicUrl`, else a Cloudflare Quick Tunnel. A link opened while the bot restarts says that the bot isn't running, and goes on by itself when it is back.

**Surfaces.** Verifiable here: all five pages in headless Chrome, Firefox and WebKit, at desktop and phone width, through a loopback `publicUrl` or the real Quick Tunnel; the desktop page on an Xvnc display of the run's own. Not reachable: a real phone (touch, its keyboard, a password manager), real subscription sign-ins on the login page (an API key against the fake model, and the OAuth providers of `fixtures/sign-ins.ts`, stand in), the shared desktop as the bot's screen, macOS Screen Sharing, Windows' UltraVNC.

## Sub-features

- `page-display` `pages/<name>/index.html`, linked with `pots page link <name> [--for <person>]`.
- `page-answer` a form marked `data-pots`, with `pots.js`, sends answers; each wakes the bot.
- `page-password` `pots page secret --file <file> --keys <K1,K2> [--text]` works once and puts the value only in the file.
- `page-login` `pots page login [--provider] [--text]` and `pots login --link` give a page to sign in on, then `Done`.
- `page-desktop` `pots page desktop --text [--input password|code|text] [--area x,y,w,h] [--minutes n]`, `--layout`.
- `page-waits` a page or password link opened while its bot does not run waits for it.
- `page-links` `pots page list`; `pots page unlink <ID or URL>` makes the link show Not found.
- `page-language` the password and desktop pages speak English, Portuguese or Chinese: the cookie `pots_lang`, else the browser's languages.

## How to get to it (user POV)

- Open a link the bot sent in the chat, on a computer or a phone.
- Run `pots login --link` on the bot's computer and open the link it prints.

## Driving it with verify-pots

Preconditions:

- `verify.ts up <id>`. Read `pages: port <N>` from `verify.ts pots <id> status` and add `"publicUrl": "http://localhost:<N>"` to `<home>/settings.json`, beside the keys it has, or leave it out to test the Quick Tunnel.
- A journey of your own that opens `process.env.LINK`; run it as `LINK=<url> verify.ts browser <id> <journey.ts>`, and again with `--width 390 --height 844`.

- **Display.** Write `<bot>/pages/plan/index.html`, then run `verify.ts pots <id> page link plan`. It prints JSON with `link` (the ID that `page unlink` takes), `url` and `via`. The journey opens `url`; its screenshots show the page at both widths, and `verify.ts db <id> "SELECT name, opened_at FROM bot_pages"` has `opened_at` set.
- **Answer.** Write a page with `<form data-pots>` and `<script src="../../__pots/kit/pots.js" defer></script>`. The journey fills it and submits. The journal has the POST with status 200, `gateway.log` a `page answer`, then a `timer fired` with source `pages`, and an `agent` line of `model.jsonl` the answers.
- **Password.** Run `verify.ts pots <id> page secret --file demo.env --keys DEMO_KEY --text "Paste the demo key"`. The journey fills the field `DEMO_KEY`, presses `Save (this link works once)` and sees `Saved`. `grep -c '^DEMO_KEY=' <home>/secrets/demo.env` prints 1; `grep -rlF '<the value>' <evidence> <bot>` finds nothing; the link opened again shows that it ended; `bot_secret_links` has its `used_at`.
- **Login.** Add a provider with no `apiKey` to `<run dir>/pi/models.json`, with `baseUrl` the fake model's URL from `up`'s output, as `test/login.test.ts` does. Run `verify.ts pots <id> page login --provider <it>`. The journey presses `Start`, chooses the API key way, types any key and sees `Signed in to <it>`, then presses `Done`. `bot_login_links` has the link `done`, `bot_logins` a row with way `api_key`, `verify.ts pots <id> login --list` lists its model, and the bot's next wake names the provider and never the key.
- **Sign in with OAuth.** Start with `verify.ts up <id> --extension .agents/skills/verify-pots/fixtures/sign-ins.ts`. Run `LINK=<url of page login> verify.ts browser <id> .agents/skills/verify-pots/journeys/sign-in-twice.ts --engines chrome`. It signs in to Outside, whose sign-in stays the same, and to Rotating, with new tokens each time, twice each. The journal has what the page says: the second time it asks before it replaces, and only Rotating's says `The new login replaced the previous one.` `verify.ts db <id> "SELECT provider, way, note FROM bot_logins"` has the four sign-ins, and the evidence no token.
- **A refused key.** With a model script that gives `{fail: {status: 401, message: "Incorrect API key"}}` when its second argument, the API key, has `wrong` in it, type such a key on the login page.
- **pots login --link.** It waits past 120 seconds, so use the run's shell (README). With a `publicUrl` that has the port of the pages, first stop the gateway (`verify.ts gateway <id> stop`), as the command serves the page itself. Run `login --link`, open its link with the same journey, and the command ends after `Done` with what pi can use.
- **Desktop.** Start a display of the run's own, with no password and on this computer only, with `Xvnc :<n> -geometry 1280x800 -localhost -rfbport <5900+n> -SecurityTypes None &`, and keep its PID. Add `"screen": {"DISPLAY": ":<n>"}, "vnc": {"port": <5900+n>}` to `<bot>/bot.json`. `verify.ts pots <id> page desktop --layout` shows 1280x800. Run `verify.ts pots <id> page desktop --text "Press Done when you see the desktop"`. The journey presses `Start`, sees the desktop, presses `Done`, then `Done, hand back`, and sees `Handed back to Coworker`. `bot_desktop_links` has the link ended, and the bot's next wake has the note. Kill the Xvnc PID at the end.
- **Another VNC server.** To see what Pots sends a VNC server that is not the computer's own: in a shell of the run, start `node .agents/skills/verify-pots/fixtures/vnc-server.ts 30,2 &` (the security types it offers: 30 is Apple's, 2 a VNC password; a made-up password after them lets Pots in). Put the port it prints and a `passwordFile` with a made-up login in the bot's `vnc`: a file with the lines `VNC_USER=<login>` and `VNC_PASSWORD=<password>`, then run `page desktop --layout`. It prints each sign-in it got, with the login; nothing when Pots sends none. `down` stops it.
- **Bot not running.** Make a page link and a password link, move `<bot>/bot.json` away and open both. Each answers 503 and says that the bot isn’t running. Move the file back: both pages go on by themselves, the password page empty.
- **In Portuguese.** In the journey, `context.addCookies([{name: "pots_lang", value: "pt", url}])` before it opens a password or desktop link. The password page's button is `Salvar (este link só funciona uma vez)`, then `Salvo`; the desktop page ends with `Devolvido para Coworker` and `A área de trabalho voltou ao tamanho original.`
- **Take back.** Run `verify.ts pots <id> page list`, then `verify.ts pots <id> page unlink <ID>`. The journey opens the old URL and gets Not found.
- **Proof.** Screenshots of each page before and after the action, journal POST lines, the `bot_*_links` rows with `--save`, and copies of `<bot>/pages/` before `down`.

## Gotchas

- Without `publicUrl`, the first link starts a Quick Tunnel. Pots downloads cloudflared into `<home>/bin`, the link is on `trycloudflare.com`, and what is typed goes through Cloudflare. Pots waits until public DNS has the address, up to 40 seconds after cloudflared gives it. When it has not by then, the link's JSON has `via` `quick-tunnel` and a `note` that starts with `This link may take a few minutes to open, so wait and try again if it does not open.`, and `gateway.log` has `quick tunnel connected; its address may not open yet`.
- Login, desktop and chat links bind to the first browser that presses `Start`. A password link has no `Start`: any browser can open it until one saves. Make one link per engine.
- A desktop link that someone started and did not hand back keeps the desktop until it ends, 15 minutes later: `Start` on the next link answers 409. `verify.ts pots <id> page unlink <ID>` frees it.
- Never print a secret value, also not in a journey's `note()`. Check files with `grep -c`.
- Never give the bot the shared desktop `:0` as its screen. Other agents and a person use it.
- `verify.ts pots` stops a command after 120 seconds. Commands that wait for a person need the run's shell.
- `down` deletes the bot's folder with its pages and the secrets folder. Copy what you need first.
