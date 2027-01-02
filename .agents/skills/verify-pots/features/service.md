# The service and upgrades

`pots init` runs the gateway as a background service that starts again by itself, with launchd on macOS, a systemd user service with lingering on Linux (`--system` for a system one), or Task Scheduler on Windows. `pots service install|uninstall|restart|logs` manages it; `install` and `restart` wait until the new gateway runs, then say its version and which bots run. `pots start` runs the gateway in a terminal instead. `pots status` shows the gateway, the service, the page server and each bot, with any channel that is down. On a Linux computer without lingering, `pots status`, `pots init` and `pots service install` say that Pots stops at logout and give the command that keeps it on. To upgrade, a person runs `pots update [<version>]`, or the install line again when `pots` does not run or is too old to have that command. Once a day the gateway asks npm for the newest version. `pots status` shows an available update. The first bot you DM can offer it once in conversation. With your OK, it runs the update itself. The bots, their conversations, timers and routines carry over, and work in flight goes on after a restart or a crash.

**Surfaces.** Verifiable here: `pots start` (the run's gateway), `pots status`, stopping, killing and starting the gateway on one home, an upgrade from an older commit on one home, the release notice with a registry of your own, and `pots admin` refusing on Linux. Not reachable: `pots service install|uninstall|restart|logs` on this computer, launchd, Task Scheduler, `--system`, lingering after logout, `pots admin` on Windows (its task and the one prompt a person answers). GitHub CI runs `scripts/install-test.ts` after a merge or on request ([README](README.md#proof-and-skip-reporting)) (the service, `--system`, `--foreground`, `pots update` by a person and by the bot, and the bot's own update with npm and `pots service install`) on Linux, macOS and Windows; `test/service.test.ts` checks the unit files on every system.

## Sub-features

- `service-install`, `service-restart`, `service-uninstall`, `service-logs` the four service commands.
- `start` `pots start` runs the gateway in the terminal.
- `status` `pots status` lines for the gateway, the service, the pages, an available update and each bot.
- `logout-line` where Linux stops Pots at logout, Pots says so, with `loginctl enable-linger`.
- `restart-durable` a stop or a crash loses no message, timer or answer, and sends nothing twice.
- `missed` what people wrote while the gateway was down is read when it starts again.
- `upgrade` a newer Pots on the same home keeps every bot and its state.
- `release-notice` one update note per installation, in the wake of the first DM. Another note requires both an upgrade and a week since the last note. Each bot learns when its running version changes.
- `self-update` the bot's own command updates Pots and restarts the service, which comes back on the new version.
- `admin` `pots admin <command>` runs a command as administrator on Windows, without Windows' prompt each time; `pots admin --setup` makes its task once.

## How to get to it (user POV)

- `pots init` installs the service. `pots service restart`, `pots service logs`, `pots status`.
- `pots update [<version>|next|stable]` (`next` is the experimental build npm gets after each green main, `stable` goes back), or the install line again when `pots` does not run or is too old to have that command.
- The computer restarts, or the gateway crashes.
- On Windows, `pots admin --setup` once, then the bot runs `pots admin <command>`.
- A new version is published on npm; the person tells the bot to update.

## Driving it with verify-pots

Preconditions:

- `verify.ts up <id>` and `verify.ts doctor <id>`.

- **Status.** Run `verify.ts pots <id> status`. It prints `home: <home>`, `gateway: running (process <pid>)`, `service: not installed`, a `pages:` line, and `coworker: Coworker, fake/coworker, idle, channels test`.
- **Logout.** Run `mkdir -p <run dir>/user/.config/systemd/user && touch <run dir>/user/.config/systemd/user/pots.service`, an empty unit in the run's own home. `verify.ts pots <id> status` then says `service: installed (systemd --user)`, and `Pots stops when you log out of this computer, …` with `sudo loginctl enable-linger <user>`, as the run's `loginctl` refuses. Delete the file again.
- **Stop and start.** Run `verify.ts gateway <id> stop`. `pots status` says `gateway: not running` and `coworker: not running`, and `gateway.log` has `shutdown` and `bot stopped`. Run `verify.ts gateway <id> start`. The log has `started` and `bot started`.
- **Missed messages.** Stop the gateway, run `verify.ts say <id> dm-alice alice "while you were down"`, start it. The bot answers that DM once.
- **Crash.** With a model script that waits 20 seconds before it answers, send a DM, run `verify.ts gateway <id> kill` during the wait, then `verify.ts gateway <id> start`. The bot answers once, and `gw_outbox` has one row for that answer.
- **Upgrade.** Run `verify.ts checkout <older commit> --deps-from .`, then `verify.ts up <id> --repo <the path it printed>`. Make state with a DM, `verify.ts pots <id> wake --in 30m --note later`, `verify.ts pots <id> routine add daily --every 1d --note daily`. Run `verify.ts gateway <id> stop`, then `verify.ts gateway <id> start --repo .`. The gateway's `started` line has the new version, and `run.json` both commits. `pots status` shows the bot running on the new code; `bot_timers` and `bot_routines` still have their rows; a new DM is answered.
- **Release notice.** Serve `{"version":"<a newer version>"}` at `/pi-durable-bot/latest` (`/pi-durable-bot/next` when the checkout's version is an experimental build, such as `0.9.18-next.…`) on a local port (a few lines of `node:http`), then `verify.ts up <id> --env npm_config_registry=http://127.0.0.1:<port>/ --env POTS_TEST_TIME_SCALE=0.001` (the first check comes 10 minutes after the start, scaled). After `wait <id> --log "newest release on npm"`, `pots <id> status` shows the running and available versions. `say <id> group-work alice "@bot hi"`, then `say <id> dm-alice alice hello`. In `model.jsonl` only the DM's wake has the note, with the version, what changed and the restart risk. A second DM gets no note, even after `gateway <id> stop` and `start` with a newer registry version. Status shows the newer version. With a real model, a bot whose first DM is from a colleague does not mention the update there. After an upgrade, the version change is for context. Only the bot that handled it should report back.
- **Self-update.** Not reachable here: the run's `systemctl` refuses. CI's `install` job has the bot run `pots update <version>` against a registry of its own, then `npm install -g <newer tarball> && pots service install`, from its own command, and checks that a gateway of the new version starts, the bot is told its command was cut by the restart, and it answers again. The job also kills an update while npm unpacks, and checks that the old version still runs.
- **CLI update.** `verify.ts pots <id> update`, and `update next`, from a source checkout say to update it with what installed it, then run `pots service install`, and exit 1 without changing the run. `update banana` exits 1 with `"banana" is not a version such as 0.9.17, next or stable`. The update itself is CI's: its `install` job runs `pots update <version>` as a person.
- **Admin.** Run `verify.ts pots <id> admin --check`. On Linux it exits 1 with `pots admin is for Windows; on Linux and macOS, use sudo.` Windows itself is CI's and OMEN's.
- **Proof.** `pots status` output before and after each step, `gateway.log`, `verify.ts platform <id> --save platform.txt`, the `bot_timers`, `bot_routines` and `gw_outbox` rows with `--save`.

## Gotchas

- `verify.ts pots <id> service ...` is refused in every form, as the person's live `pots.service` is the only one it would reach. In a shell of the run, or in the bot's commands, `pots service` reaches only the run's `systemctl`, `journalctl` and `sudo`, which refuse: `install` and `restart` fail, `uninstall` finds no unit in the run's home and changes nothing, and `logs` prints the refusal (Pots exits 0 there). Read `<evidence>/gateway.log` for the logs.
- `service: not installed` is right for a run.
- A gateway you start by hand in the run's shell carries the run's environment, so `verify.ts down` stops it too.
- `gateway <id> kill` is a crash of the process, not a power cut: what the disk keeps through one is not proved here, nor which process Linux stops when memory runs out (`test/scopes.test.ts`, `test/service.test.ts`).
- Lingering, launchd and Task Scheduler need a computer of their own, such as a VM or CI.
- The service has one name per user (launchd `io.github.crokily.pots`, Task Scheduler's `\Pots` for the whole computer, systemd's `pots.service`), so a test Pots under the same user replaces the person's service. On Linux, a user of its own with lingering has a user manager of its own.
