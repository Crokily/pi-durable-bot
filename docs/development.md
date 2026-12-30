# Development

How pi-durable-bot is tested and checked, and how to see what a running bot did. For what the bot is and how the layers fit together, read the [README](../README.md) first.

```sh
npm run check                              # type check, unused code and comments
npx vitest run --changed origin/main       # the tests that import what you changed
node scripts/fails-on-base.ts origin/main  # how your new tests do on the old code
node scripts/spec.ts origin/main           # whether spec/ keeps in step with your change
node scripts/changes.ts origin/main        # which jobs and TLA+ models CI runs for your change
npm test                                   # all tests: main runs them after each merge
npm run tla                                # all TLA+ models: CI runs the ones your change touches
```

`npm run check` runs `tsc --noEmit` and [knip](https://knip.dev). When knip reports something that is used in a way it cannot see, say so in `knip.jsonc`, with a short comment.

`scripts/docs.ts`, a step of `npm run check`, compares the READMEs and CHANGELOG.md with the commit your change starts from. README.zh-CN.md and README.pt-BR.md have the lines of README.md in the same order, so a line that changes there changes in each of them.

`scripts/time-limits.ts`, a step of `npm run check`, reads the code of the channels and `src/core/`, where a request goes through `src/core/request.ts` with a time limit. It does not see the requests that a chat app's SDK makes: give the SDK a limit of its own.

`docs/install.md` and `docs/handbook/` are also the pages of [pots.sh/docs](https://pots.sh/docs): [pots-site](https://github.com/Crokily/pots-site) takes them from main within the hour. A new page, or a new heading for one of the computers in `docs/install.md`, needs a line in its `content/docs.json` too.

The code in `src/`, `scripts/` and `test/` has a comment only where it links what code cannot say: an issue, an RFC, a vendor's doc. What a comment would say about our own code goes into a name, a type or a test. `scripts/comments.ts`, a step of `npm run check`, fails on any other comment, and on a file it cannot parse. A link is an `http` or `https` address on a host name: not an IP address, localhost or an example name such as example.com. A license header at the top of a file passes, and so does a directive that TypeScript or a source map reads (`// @ts-expect-error`, `/// <reference types="node" />`, `//# sourceMappingURL=…`). An exception goes on the comment's first line, with a real expiry date and who approved it: `// exception until 2027-03-31, approved by Colin: <reason>`; it fails once that date has passed, even when it holds a link.

Before you push, run `npm run check`, the tests your change touches, and verify-pots on the feature you changed ([AGENTS.md](../AGENTS.md) rule 6). A full `npm test` takes about 9 minutes and `npm run tla` about 25, with all the memory they get: on a computer that others share, leave them to CI (`mode=full` below).

A pull request waits for `npm run check` and the tests related to it, on Linux and Windows (`.github/workflows/ci.yml`), and for TLC on the models it touches. It also waits for them on macOS when it changes a file that `scripts/changes.ts` takes for Mac code. A file other than Markdown counts when its path has `mac`, `macos` or `imsg` as a word, as `src/macos/lock.ts`, `src/channels/imessage/mac.ts` and `test/imessage-mac.test.ts` do. `imsg` is the program that iMessage on a Mac runs. A file other than Markdown also counts when it names `darwin` before or after the change, even if the changed lines do not, as for a systemd line of `src/cli/service.ts`. In `package-lock.json`, only a changed line that names `darwin` counts. Related are the test files that changed and those that import what changed, as `--changed` finds them, and for a change in `skills/` or `pi-package/` also the two tests that read the skills. When there are none, as for `src/bot/bot.ts` alone, all tests run. Documentation and media that no code reads run no tests.

Vitest does not see that a test starts `pots` or reads a file, so the related tests can miss a fault that another test finds. A pull request that does not wait for macOS misses a fault that only macOS shows. After each merge, main runs all tests on the three systems and the real installs. Nobody waits for that run. While one goes on, only the newest merge waits for the next, so a fault usually shows there within two hours.

A pull request does not run the real installs. When a change can affect packaging, install, update or service startup, run them before you merge. The branch must be on GitHub:

```sh
gh workflow run ci.yml --ref <branch> -f mode=install  # install, start, update and remove on the three systems
gh workflow run ci.yml --ref <branch> -f mode=full     # all checks, tests, real installs and TLA+ models
```

On Linux, `fails-on-base` compares the cases Vitest collects at the merge base and at `HEAD`. It runs each new case, and each case that was skipped there and runs now, on the old code with its own dependencies and this change's tests and test helpers. A case that skips itself while it runs (`skip()`) counts as skipped there when its test file changes. The job summary and the artifact `fails-on-base` give each result; the job does not fail for them. A test of a fix should fail on the old code. When a new case passes, is skipped or has no result there, say why in the pull request: the reviewer checks each one. A test whose file does not load because the module it tests is new is expected. Cases with the same title in one suite, such as the rows of an `it.each`, run together, and the report cannot tell their results apart: give each a distinct title.

When a test fails in CI, try it on that system before you rerun CI:

```sh
gh workflow run repeat.yml -f file=test/nesting.test.ts -f os=windows-latest -f times=20
```

Use an exact repository path. Add `-f ref=<branch, tag or full SHA>` to test another revision and `-f name=<pattern>` for a name filter. The summary counts failures and says when no test ran.

To try the install on your computer, run `node scripts/install-test.ts --foreground`. It runs `pots start` instead of the service, with folders of its own.

`npm run build` compiles `src/` to `dist/`, then `scripts/bundle.ts` packs `dist/cli/` with what it imports into a few files, because Node.js loads each file as a module of its own, and the hundreds of files that a `pots` command came to took over a second on Linux and seconds on Windows. pi's packages and the gateway (`dist/main.js`) stay files of their own: pi finds parts of itself by path. So a `pots` command that does not need pi imports it with `import()` where it is used; `test/bundle.test.ts` counts the files that some commands read. The licenses of the packages in the bundle go into `dist/cli/LICENSES.txt`; the build fails when `scripts/licenses.ts` does not know a package's license, or when no license or notice file in the package's folder has the word "copyright" and the phrases that `scripts/licenses.ts` expects for that license.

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

Name each source file by its repository path in the `.tla` that models it. If you change the source, update each model that names it. A `.cfg` change runs TLC but does not change the model. If the models still hold, add a line of text to the pull request's description, not in code or an HTML comment, with the exact path and the reason, as the error of the `Spec` check shows. The reviewer judges the reason.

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

A stable version goes out from a commit of main whose experimental build (below) has run for a while without trouble. The version of an experimental build ends in its commit, such as `.gea7cc93`. Main keeps taking pull requests while the release goes out.

1. Check out that commit: `git switch --detach <commit>`. Its CI run after the merge passed all tests and the real installs on the three systems, and `release.yml` checks that run again. A merge whose run a newer merge took the place of has neither that run nor an experimental build, so it does not go out. `mode=full` (above) on a branch at it tests it, but makes no experimental build. Only 0.9.17 may go out from such a commit, `30db2860`: it was chosen before the experimental builds began.
2. Add the new version's section to [CHANGELOG.md](../CHANGELOG.md): `## 0.3.0 (2026-10-29)`, then what was added, changed and fixed, in words a user understands. Commit it.
3. `npm version 0.3.0` sets the version in `package.json` and `package-lock.json`, commits it and tags it `v0.3.0`.
4. Merge the tag into main as it is on GitHub, and push both together: `git fetch origin main && git switch --detach FETCH_HEAD && git merge --no-edit v0.3.0 && git push --atomic origin HEAD:main v0.3.0`. When main has not moved, the merge is a fast-forward. When main moved after the fetch, nothing is pushed: do this step again.

The tag starts `.github/workflows/release.yml`. It checks that the tagged commit changes only CHANGELOG.md and the version since a commit of main whose run passed all tests and real installs. Then it packs that commit, installs the package as a user gets it, and publishes it, without the tests again. A version with a hyphen, such as `0.4.0-beta.1`, goes to the `next` dist-tag. After a failure, use Re-run failed jobs: it finishes a draft release left behind and leaves a published release alone.

After each run of `ci.yml` on main that passes, `release.yml` publishes the same commit to npm's `next` as an experimental build, without a version commit, a tag or a GitHub release. Its version is the next patch version, the number of commits up to it and the commit, such as `0.9.17-next.628.gea7cc93` (`scripts/next-version.ts`). A run of a commit older than the build on `next`, such as one run again, publishes nothing, and neither does a run by hand. One run waits in the group `release-next`, and a newer one takes its place. A Pots on an experimental build follows `next`: `pots update next` moves to it, `pots update stable` back.
