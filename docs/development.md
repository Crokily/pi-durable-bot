# Development

How pi-durable-bot is tested and checked, and how to see what a running bot did. For what the bot is and how the layers fit together, read the [README](../README.md) first.

```sh
npm run check                              # type check, unused code, comments and more
npx vitest run --changed origin/main       # the tests that import what you changed
node scripts/fails-on-base.ts origin/main  # how your new tests do on the old code
node scripts/spec.ts origin/main           # whether spec/ keeps in step with your change
node scripts/changes.ts origin/main        # which tests, systems and TLA+ models CI runs for your change, and why
npm test                                   # all tests: main runs them after each merge
npm run tla                                # all TLA+ models: CI runs the ones your change touches
```

When [knip](https://knip.dev), a step of `npm run check`, reports something that is used in a way it cannot see, say so in `knip.jsonc`, with a short comment.

A chat app's SDK makes requests of its own, not through `src/core/request.ts`: give it a time limit too.

`docs/install.md` and `docs/handbook/` are also the pages of [pots.sh/docs](https://pots.sh/docs): [pots-site](https://github.com/Crokily/pots-site) takes them from main within the hour. A new page, or a new heading for one of the computers in `docs/install.md`, needs a line in its `content/docs.json` too.

Before you push, run `npm run check`, the tests your change touches, and verify-pots on the feature you changed ([AGENTS.md](../AGENTS.md) rule 6). A full `npm test` takes about 9 minutes and `npm run tla` about 25, with all the memory they get: on a computer that others share, leave them to CI (`mode=full` below).

When a change can affect packaging, install, update or service startup, run the real installs before you merge. The branch must be on GitHub:

```sh
gh workflow run ci.yml --ref <branch> -f mode=install  # install, start, update and remove on the three systems
gh workflow run ci.yml --ref <branch> -f mode=full     # all checks, tests, real installs and TLA+ models
```

When a test fails in CI, try it on that system before you rerun CI:

```sh
gh workflow run repeat.yml -f file=test/nesting.test.ts -f os=windows-latest -f times=20
```

Use an exact repository path. Add `-f ref=<branch, tag or full SHA>` to test another revision and `-f name=<pattern>` for a name filter. The summary counts failures and says when no test ran.

To try the install on your computer, run `node scripts/install-test.ts --foreground`. It runs `pots start` instead of the service, with folders of its own.

`npm run build` compiles `src/` to `dist/`, then packs `dist/cli/` with what it imports into a few files, because Node.js loads each file as a module of its own, and the hundreds of files that a `pots` command came to took over a second on Linux and seconds on Windows. pi's packages and the gateway (`dist/main.js`) stay files of their own: pi finds parts of itself by path. So a `pots` command that does not need pi imports it with `import()` where it is used; `test/bundle.test.ts` counts the files that some commands read.

Dependencies are pinned to exact versions. Dependabot (`.github/dependabot.yml`) opens pull requests for new versions, and CI tests them.

UltraVNC, which Pots downloads on Windows for its own VNC server, is pinned in `src/windows/ultravnc.ts` by its address and SHA-256 values. To move to a new release, change them there, and try the service, a desktop page and the lock screen on a Windows computer.

noVNC, which the desktop page loads in the browser, is not a dependency, and Dependabot does not see it. `node scripts/vendor-novnc.ts` builds `kit/desktop/novnc.js` from a pinned version and SHA-512. To move to a new noVNC, change them there, run the script, and try the page in a browser.

## Tests

`npm test` runs [Vitest](https://vitest.dev) with [@effect/vitest](https://www.npmjs.com/package/@effect/vitest) on Node 24 or newer. The fakes they run against, such as the fake platforms and the fake model, are in `test/support/`.

The tests do not depend on who runs them, also from a bot's own shell. `test/support/environment.ts` gives them an environment of their own before they start. The tests' gateways use the fake model, `test/support/fake-model.ts`, through `PI_CODING_AGENT_DIR`, so your own `~/.pi/agent` is not used.

**Waiting for the bot.** A test waits for what it can see, with `waitFor` in `test/support/gateway.ts`, never for a fixed time; `pause` is for showing that something does not happen. A limit on a test, a hook or a wait only ends one that hangs, so it is for the slowest computer. Leave it out: `test/support/patience.ts` gives those of `test/support/limits.ts`. `scripts/time-limits.ts` fails on a shorter one. The fake model runs in the test's process, so a check that is polled while the bot works runs its pots command with `gateway.command` or `gateway.run`, which do not block. `gateway.pots` blocks the process while the command runs, a second or more, and the fake model cannot answer meanwhile.

**Optional tests.** CI installs and requires the Firefox and WebKit tests on Linux and macOS (`POTS_TEST_BROWSERS=1`). Locally each runs if its browser is installed (`npx playwright-core install firefox webkit`, add `--with-deps` for system libraries on Linux); both skip Windows. Two groups of tests use the network and run only when you ask for them:

```sh
POTS_TEST_NETWORK=1 npx vitest run test/pages.parts.test.ts          # the pinned cloudflared and a real Quick Tunnel
POTS_TEST_PLAYGROUND=1 npx vitest run test/teams.playground.test.ts  # Microsoft 365 Agents Playground
```

**Crash tests.** An empty file in a bot's folder, such as `crash-after-send`, makes the gateway kill itself at one point, once. A `hold-` file holds the gateway at one point while the file is there. These files work only in a gateway with `POTS_TEST_CRASH_FILES=1`, which `test/support/gateway.ts` sets for the gateways it starts. `src/bot/bot.ts` and `src/pages/store.ts` say where each file acts, and `test/support/gateway.ts` has helpers that write the common ones.

**Every stop and every write.** `test/stops.test.ts` runs the gateway and pi's agent with a stand-in for the app and one for the model. It keeps a copy of the database and of the app after each call that changed the database and after each step in the app, and starts Pots again from each copy. It also refuses each of those calls once, as a database does that another program holds. Each time every message must be answered and logged once, or the bot told that an answer may have gone out. What fails there names the moment or the write.

## TLA+ models

`spec/` has small [TLA+](https://lamport.azurewebsites.net/tla/tla.html) models of the parts where a crash at the wrong moment could lose or repeat something. TLC, the model checker, tries every order of steps and every crash point within the limits in the `.cfg` files. Each `.tla` file starts with a comment that says what it models.

To run TLC you need Java 11 or newer and `tla2tools.jar` from the [TLA+ releases](https://github.com/tlaplus/tlaplus/releases). Put the jar in `.tla/tla2tools.jar` (git ignores `.tla/`), or set `TLA2TOOLS` to its path:

```sh
TLA2TOOLS=~/opt/tla/tla2tools.jar npm run tla
npm run tla -- Inbox      # one model
```

Name each source file by its repository path in the `.tla` that models it. If you change the source, update each model that names it. If the models still hold, add a line of text to the pull request's description, not in code or an HTML comment, with the exact path and the reason, as the error of the `Spec` check shows. The reviewer judges the reason.

```text
Spec-unchanged: src/gateway/waker.ts: The log line does not change the deadline.
```

The check runs again when you edit the description. To run it before you open the pull request: `PR_BODY="$(cat description.md)" node scripts/spec.ts origin/main`.

## Traces

The gateway records what it does as spans, and so do [pi-durable](https://github.com/earendil-works/pi) (the agent's submissions, each model turn and each tool call) and pi's model layer (each model request, with its tokens and cost). Spans hold IDs, addresses, counts, times and error messages, never message text.

Every span goes to the `gw_spans` table in the bot's `bot.sqlite`, for 7 days. The agent can read it with SQL too.

```sh
pots trace                  # the last wakes: reason, place, events, sends, model tokens (with the children a wake's run started) and cache share, time; then the totals
pots trace <id>             # one wake as a tree; <id> is a trace ID (its first characters), a send ID or a wake ID
pots trace --bot <bot> -n 50
```

In a model request's line, `in` counts all input tokens, and `cached` is the share the provider read from its prompt cache. `pots context` shows the cache use of the current context. These numbers are for people; the wakes do not carry them.

A child's runs start traces of their own. `pots trace` counts them with the wake whose run started or messaged the child, and `pots trace <id>` shows them as "child run".

**OpenTelemetry.** Set the standard variable `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) for the gateway, and the same spans also go over OTLP (HTTP, JSON) to any tool that takes it: an OpenTelemetry Collector, Jaeger, Grafana Tempo, Honeycomb and others. The service is `pots`; the resource attribute `pots.bot` names the bot. `OTEL_EXPORTER_OTLP_HEADERS` sets headers, for example an API key; `OTEL_TRACES_EXPORTER=none` or `OTEL_SDK_DISABLED=true` turn the export off. A wrong value does not stop the bot: the gateway logs `trace export off` and runs without the export. The variables must be set for the gateway's process; for the background service, in its systemd unit, launchd plist or scheduled task.

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 pots start
```

## The system prompt and the prompt cache

The system prompt is made of sections (`src/bot/bot.ts`). pi-durable renders them before each request and sends only the ones that changed, at the end of the conversation; on a model that takes system text only at the start, a change rewrites the start of every request, and the cache misses. So a section holds only facts that stay the same; what changes from one wake to the next (the time, the context use) goes in the wake. A new section goes at the end, before the memory, and every section but the memory always has a text. A section's name stays once it ships: the context section is still named `memory`, since a new name would send it again in every conversation. `src/agent/retention.ts`, `src/agent/warming.ts` and `src/bot/idle-cache.ts` say how Pots keeps the cache between wakes.

To see the long cache entry work: in `bot.sqlite`, the main conversation's (ID 1) answers have `usage.cacheWrite1h` above 0 when they wrote the cache; a child's have 0.

## Known gaps

**Secret masking.** Masking is a guard the person does not notice, not a wall. A `codemode` script's result is masked by the result hook, but pi-durable keeps the script's own result in its run record (`CodemodeRunDoc`) in the same commit that ends the script, before the hook runs, and keeps a tool call's arguments as the model or the script wrote them. So a script that puts a secret together itself, or a call whose arguments hold one, can leave it in `bot.sqlite`. Masking it there needs a change in pi-durable.

**A `wait` in a `codemode` script.** The `task` tool's `wait` parks its task while it waits. In a `codemode` script it parks only the inner `task` call: the script awaits `tools.task()`, so it keeps its QuickJS worker while it waits. A top-level `wait` holds nothing.

## Releases

A stable version goes out from a commit of main whose experimental build, on npm's `next`, has run for a while without trouble. The version of an experimental build ends in its commit, such as `.gea7cc93`. Main keeps taking pull requests while the release goes out.

1. Check out that commit: `git switch --detach <commit>`.
2. Add the new version's section to [CHANGELOG.md](../CHANGELOG.md): `## 0.3.0 (2026-10-29)`, then what was added, changed and fixed, in words a user understands. Commit it.
3. `npm version 0.3.0` sets the version in `package.json` and `package-lock.json`, commits it and tags it `v0.3.0`.
4. Merge the tag into main as it is on GitHub, and push both together: `git fetch origin main && git switch --detach FETCH_HEAD && git merge --no-edit v0.3.0 && git push --atomic origin HEAD:main v0.3.0`. When main has not moved, the merge is a fast-forward. When main moved after the fetch, nothing is pushed: do this step again.

The tag starts the Release workflow, which checks the commit and publishes it, or says why it does not. After a failure, use Re-run failed jobs.
