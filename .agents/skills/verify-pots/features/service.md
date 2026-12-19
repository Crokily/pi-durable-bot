# The service and upgrades

`pots init` runs the gateway as a background service that starts again by itself, with launchd on macOS, a systemd user service with lingering on Linux (`--system` for a system one), or Task Scheduler on Windows. `pots service install|uninstall|restart|logs` manages it; `install` and `restart` wait until the new gateway runs, then say its version and which bots run. `pots start` runs the gateway in a terminal instead. `pots status` shows the gateway, the service, the page server and each bot. To upgrade, a person runs the install line again, or `npm install -g pi-durable-bot@latest` and `pots service restart`. The bots, their conversations, timers and routines carry over, and work in flight goes on after a restart or a crash.

**Surfaces.** Verifiable here: `pots start` (the run's gateway), `pots status`, stopping, killing and starting the gateway on one home, an upgrade from an older commit on one home, and `pots admin` refusing on Linux. Not reachable: `pots service install|uninstall|restart|logs` on this computer, launchd, Task Scheduler, `--system`, lingering after logout, `pots admin` on Windows (its task and the one prompt a person answers). GitHub CI runs `scripts/install-test.ts` (the service, `--system`, `--foreground`) on Linux, macOS and Windows; `test/service.test.ts` checks the unit files on every system.

## Sub-features

- `service-install`, `service-restart`, `service-uninstall`, `service-logs` the four service commands.
- `start` `pots start` runs the gateway in the terminal.
- `status` `pots status` lines for the gateway, the service, the pages and each bot.
- `restart-durable` a stop or a crash loses no message, timer or answer, and sends nothing twice.
- `missed` what people wrote while the gateway was down is read when it starts again.
- `upgrade` a newer Pots on the same home keeps every bot and its state.
- `admin` `pots admin <command>` runs a command as administrator on Windows, without Windows' prompt each time; `pots admin --setup` makes its task once.

## How to get to it (user POV)

- `pots init` installs the service. `pots service restart`, `pots service logs`, `pots status`.
- Run the install line again, or `npm install -g pi-durable-bot@latest` and `pots service restart`.
- The computer restarts, or the gateway crashes.
- On Windows, `pots admin --setup` once, then the bot runs `pots admin <command>`.

## Driving it with verify-pots

Preconditions:

- `verify.ts up <id>` and `verify.ts doctor <id>`.

- **Status.** Run `verify.ts pots <id> status`. It prints `home: <home>`, `gateway: running (process <pid>)`, `service: not installed`, a `pages:` line, and `coworker: Coworker, fake/coworker, idle, channels test`.
- **Stop and start.** Run `verify.ts gateway <id> stop`. `pots status` says `gateway: not running` and `coworker: not running`, and `gateway.log` has `shutdown` and `bot stopped`. Run `verify.ts gateway <id> start`. The log has `started` and `bot started`.
- **Missed messages.** Stop the gateway, run `verify.ts say <id> dm-alice alice "while you were down"`, start it. The bot answers that DM once.
- **Crash.** With a model script that waits 20 seconds before it answers, send a DM, run `verify.ts gateway <id> kill` during the wait, then `verify.ts gateway <id> start`. The bot answers once, and `gw_outbox` has one row for that answer.
- **Upgrade.** Run `verify.ts checkout <older commit> --deps-from .`, then `verify.ts up <id> --repo <the path it printed>`. Make state with a DM, `verify.ts pots <id> wake --in 30m --note later`, `verify.ts pots <id> routine add daily --every 1d --note daily`. verify.ts has no command to restart a run on another checkout, so run `verify.ts gateway <id> stop`, then start this checkout's gateway in the run's shell (README) as `node src/cli/pots.ts start >> <evidence>/gateway.log 2>&1 &` and keep its PID. `pots status` shows the bot running on the new code; `bot_timers` and `bot_routines` still have their rows; a new DM is answered. Kill that PID before `verify.ts down <id>`.
- **Admin.** Run `verify.ts pots <id> admin --check`. On Linux it exits 1 with `pots admin is for Windows; on Linux and macOS, use sudo.` Windows itself is CI's and OMEN's.
- **Proof.** `pots status` output before and after each step, `gateway.log`, `verify.ts platform <id> --save platform.txt`, the `bot_timers`, `bot_routines` and `gw_outbox` rows with `--save`.

## Gotchas

- `verify.ts pots <id> service ...` is refused in every form, as the person's live `pots.service` is the only one it would reach. In a shell of the run, or in the bot's commands, `pots service` reaches only the run's `systemctl`, `journalctl` and `sudo`, which refuse: `install` and `restart` fail, `uninstall` finds no unit in the run's home and changes nothing, and `logs` prints the refusal (Pots exits 0 there). Read `<evidence>/gateway.log` for the logs.
- `service: not installed` is right for a run.
- A gateway you start by hand in the run's shell carries the run's environment, so `verify.ts down` stops it too.
- Lingering, launchd and Task Scheduler need a computer of their own, such as a VM or CI.
