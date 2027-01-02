# Web installer (the setup page)

`pots init` with no flags gives a one-time setup page. It opens in the computer's browser, or, on a server, the person gets a link with a QR code for their phone. The page asks the person to accept that the bot controls the computer (`OK, continue`), then to connect an AI (`Step 1 of 2 · Connect an AI`) and to name the bot (`Step 2 of 2 · Name your bot`). `Bring it to life` makes and starts the bot, and the page becomes the chat with it. The link binds to the first browser that presses `OK, continue`, and ends when the bot is made, at `Cancel`, or an hour after its last use.

**Surfaces.** Verifiable here: the page in headless Chrome, Firefox and WebKit, at desktop and phone width (390x844), at a local link, with the run's fake model as the AI. Not reachable: a real phone, the page opening in the computer's own browser (the run has no desktop), subscription sign-ins on the page, macOS and Windows browsers.

## Sub-features

- `setup-consent` `OK, continue` binds the link to this browser; `Cancel` ends it and makes nothing.
- `setup-ai` lists the AIs (`Ready` first, then subscriptions, `API key`, `Local model`) and tries the chosen model; a refused try shows the provider's words and `Try again`.
- `setup-name` takes the name; `Bring it to life` makes and starts the bot.
- `setup-chat` the page becomes `Chat with <name>`, where the bot says hello.
- `setup-bind` another browser gets `This link is open in another browser`.
- `setup-ended` a used or cancelled link shows `This link has ended` or `Setup cancelled`.
- `setup-remote` `pots init --link` prints a link with a QR code for another device.

## How to get to it (user POV)

- Run `pots init` on a computer with a desktop, and the page opens in its browser.
- Run `pots init` over SSH and choose a link for the phone, or run `pots init --link`.
- Run the install line, which starts `pots init`.

## Driving it with verify-pots

Preconditions:

- Start a run with no bot and its gateway up with `verify.ts up <id> --no-bot`, then `verify.ts doctor <id>`.
- A journey of your own for the steps after consent. `journeys/setup-first-step.ts` covers consent only. Its `setupLink()` makes a fresh local link each time.

- **Consent.** Open a fresh link and press `OK, continue`. Run `verify.ts browser <id> journeys/setup-first-step.ts`. Each engine's `journal.jsonl` has `POST /i/[link]/start` with status 200, and `2-after-continue.png` shows `Step 1 of 2 · Connect an AI`.
- **Phone width.** Run `verify.ts browser <id> journeys/setup-first-step.ts --width 390 --height 844`. The screenshots in `browser/<engine>-390/` show the consent and step 1 at phone width.
- **Choose the AI.** In your journey, after consent, choose the run's fake model under `Ready`, then its model under `Which model?`. The page shows `Trying …`, then `… answered`, and `model.jsonl` gets a request at that time.
- **Refused try.** Start the run with a `--script` that fails one model, such as `{fail: {status: 400, message: "quota gone for slowtry"}}` for `request.model === "slowtry"` (and `--model slowtry`). Choose it: the page shows `400: quota gone for slowtry` and `Try again` under it, `gateway.log` has `setup page: the model did not answer` with the model, and `setup_links` has `model_ok` 0 and `model_reason` `400: quota gone for slowtry`.
- **Name and start.** Fill `What’s your bot’s name?` with `Coworker` and press `Bring it to life`. The page shows `Waking up Coworker…`, then `Chat with Coworker`, with the bot's first message if the model script answers a wake that says `This is your first start`. The default script does not: type a message there, and the bot answers it. `verify.ts pots <id> status` then has a line `coworker: Coworker, fake/coworker, ...`.
- **Second browser.** In the journey, open the same link in a second `context.browser().newContext()`. That page says `This link is open in another browser`.
- **Cancel.** With a new link, press `Cancel`. The page says `Setup cancelled`, and `verify.ts pots <id> bot list` lists no bot.
- **Proof.** The `shot()` of each step, the journal's POST lines and `pots status`. The link's row is in `<home>/setup/setup.sqlite`, table `setup_links` (`state`, `started_at`, `browser`, `ended_at`), not in bot.sqlite. verify.ts lacks a reader for it, so before `down` run `node -e 'const {DatabaseSync}=require("node:sqlite"); console.log(new DatabaseSync(process.argv[1],{readOnly:true}).prepare("SELECT state, started_at, ended_at, local FROM setup_links").all())' <home>/setup/setup.sqlite`.

## Gotchas

- `verify.ts setup-link` and the journey's `setupLink()` make links for this computer only. They work at 127.0.0.1 and nowhere else. A link for another device goes through a Quick Tunnel (Cloudflare, the network) or `publicUrl`.
- Use one link per browser. Make a fresh link for each engine and each journey.
- Name the bot `Coworker` so its ID is `coworker`. `verify.ts say`, `db`, `wait` and `slack` read only that bot.
- `pots init` itself, run through `verify.ts pots`, has no terminal. It takes the page path only with `--link`, and verify.ts stops it after 120 seconds while it waits for the page. Use the run's shell (README) for that.
- Run `pots init` with the run's gateway up. With it down, init first tries to install the service, which the run's `systemctl` refuses. Outside a run's environment it would install and start the person's real `pots.service`.
- The page speaks the language picked in its language menu, else the browser's (English, Chinese, Brazilian Portuguese). The journey's context is `en-US`. To check the others, pick them in the menu or make a context with another `locale`.
