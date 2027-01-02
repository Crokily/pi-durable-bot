# Timers and routines

The bot keeps its promises. `pots wake --in 30m --note "..."` (or `--at "2026-10-28 09:00"`) wakes it once. `pots routine add` repeats on `--every` or a `--cron` schedule in the computer's time zone, and at each time wakes the bot with a note, runs a command in its shell, or starts a child. Both live in the bot's database and survive restarts. A time missed while the gateway was stopped is made up once, and the run says how late it is. A failed routine run wakes the bot once. Each bot gets the routines `look` and `look-whole` at its first start and never again once they are removed.

**Surfaces.** Verifiable here: Linux, the real clock, any channel, with the fake model. Not reachable: a computer that sleeps or is off (a stopped gateway stands in), macOS and Windows.

## Sub-features

- `wake-once` `pots wake --in`, `--at`, `--note`; `--list` and `--cancel <id>`. `--at` with a day alone means its local midnight; a day the calendar does not have is refused.
- `wake-id` a second `--id` with the same ID sets nothing new.
- `wake-from` `--from <name>` or `POTS_FROM` marks a wake as from a command, not a person.
- `routine-note`, `routine-run`, `routine-child` the three kinds of routine.
- `routine-list`, `routine-remove`.
- `routine-late` one make-up run after a stop, with how late and how many times.
- `routine-fail` a failed run wakes the bot once until a run succeeds.
- `routine-timeout` a command stops at 10 minutes or its `--timeout`.
- `look` the routines `look` and `look-whole` each bot gets at its first start.
- `look-upgrade` a bot from an older Pots whose `look` is as Pots made it gets the new `look` and `look-whole`; one that removed or changed `look` gets neither.

## How to get to it (user POV)

- Ask the bot to "follow up at 5 pm" or "check the pricing page every Monday". It sets the wake or the routine itself.
- Ask the bot to change or remove `look` or `look-whole`.
- Run `pots routine list` to see what the bot repeats.

## Driving it with verify-pots

Preconditions:

- `verify.ts up <id>`. For `look`, `verify.ts up <id> --look`.

- **Timed wake.** Run `verify.ts pots <id> wake --in 90s --note "check the build"`. `verify.ts pots <id> wake --list` lists it, and `verify.ts db <id> "SELECT id, state, note FROM bot_timers"` shows `pending`. After `verify.ts wait <id> --log "timer fired" --timeout 150`, the row is `fired` and an `agent` line of `model.jsonl` has `check the build`.
- **Through a restart.** Set a wake `--in 2m`, run `verify.ts gateway <id> kill`, then `verify.ts gateway <id> start`. It fires once, on time.
- **Day alone, or no such day.** Run `verify.ts pots <id> wake --at 2099-01-02 --note x`: its `due_at` in `bot_timers` is that day's local midnight. `wake --at 2099-02-30` and `wake --at "2099-02-30 09:00"` exit 1 with `bad time "…"; use for example "2026-10-28 09:00" (local time) or Unix ms`, and no row comes.
- **Same ID.** Run `verify.ts pots <id> wake --in 10m --note x --id w1` twice. `bot_timers` has one row for it.
- **Cancel.** Run `verify.ts pots <id> wake --cancel <timer ID>`. The row is `cancelled` and nothing fires.
- **Note routine.** Run `verify.ts pots <id> routine add standup --every 90s --note "standup time"`. `verify.ts pots <id> routine list` shows its next time. After `verify.ts wait <id> --log "timer fired" --where source=standup --timeout 150` (`routine started` comes only for a command or a child), `verify.ts db <id> "SELECT routine, result, due_at FROM bot_routine_runs"` has a row with result `woke`.
- **Command routine.** Run `verify.ts pots <id> routine add inbox --every 90s --run 'echo checked; pots wake --note "mail came"'`. Its run has result `exit`, `exit_code` 0 and output `checked` with what `pots wake` prints, and a wake with `mail came` comes from `inbox`.
- **Failing run.** Run `verify.ts pots <id> routine add broken --every 90s --run 'exit 3'`. The first run has `exit_code` 3 and wakes the bot. The next failed run wakes nothing.
- **Child routine.** Run `verify.ts pots <id> routine add news --every 90s --child "look for news"`. Its run has result `child`, and `model.jsonl` gets a `child` line.
- **Late.** Add a routine `--every 90s`, run `verify.ts gateway <id> stop`, wait 4 minutes, then `verify.ts gateway <id> start`. One run comes with `due_times` 2 or more, and its wake has a `Late:` line.
- **Late, with a wake left pending.** Run `journeys/routine-crash.sh <id>`. It crashes the gateway 1, 2, 3 ... ms after a `--every 10s` routine's time until its wake stays `pending` in `bot_timers`, keeps the gateway down 25 s, starts it 1 s after a routine time and counts the routine wakes of the next 8 s, in `bot_wakes` and in `model.jsonl`. One is right (#183).
- **look.** With `--look`, `verify.ts db <id> "SELECT name, cron, child FROM bot_routines"` has `look` with `0 11-20/3 * * *` and `look-whole` with `0 8 * * *`. Run `verify.ts pots <id> routine remove look` and `routine remove look-whole`, then stop and start the gateway. No row comes back.
- **look from an older Pots.** `verify.ts checkout <a commit before #452, such as v0.9.16>`, `up <id> --repo <that checkout> --look`, `bot-add <id> lu --look` and `pots <id> routine remove look --bot lu`. Stop the gateway and `gateway <id> start --repo .`. `coworker` has `look` with `0 11-20/3 * * *` and `look-whole` with `0 8 * * *`; `lu` has no routine.
- **Proof.** `bot_timers`, `bot_routines` and `bot_routine_runs` with `--save`, `routine list` output, `model.jsonl`, `verify.ts pots <id> trace`.

## Gotchas

- The clock is real. Use short times (`90s`) and `verify.ts wait --timeout` a little longer than the time.
- The first run of `--every` is one interval from now, not at once.
- `up` without `--look` starts the bot as one that has had `look` already, so no `look` row is there.
- A `--run` command runs in the bot's shell as this user. A run has no user manager, so there is no systemd scope; the command carries the run's environment, and `down` stops what it left running.
- A routine `--child` needs a model script that answers child requests, else the child gets the default script's answers.
