# Install line

A person pastes one line, `curl -fsSL https://pots.sh/install.sh | sh` on macOS or Linux or `irm https://pots.sh/install.ps1 | iex` in PowerShell. When the computer has no Node.js 24 that npm can install into without sudo, the script puts one in `~/.pots/node`, only for Pots (and on Windows also Git for Windows). It installs Pots, puts `pots` in `~/.pots/bin` on PATH for new shells, then starts `pots init`. Run again on a computer with bots, it updates Pots and restarts the service, and makes no second bot. `--no-init` (or `POTS_NO_INIT=1`) only installs.

**Surfaces.** Verifiable here: `scripts/install.sh --no-init` on Linux arm64 in a throwaway HOME. Not reachable: the line that goes on to `pots init` and the service, the update run, macOS, Windows and `install.ps1`. GitHub CI runs those after a merge or on request ([README](README.md#proof-and-skip-reporting)), in `scripts/install-script-test.ts` on Linux, macOS and Windows.

## Sub-features

- `install-node` gets Node.js 24 into `~/.pots/node` when PATH has no usable one.
- `install-package` installs `pi-durable-bot` (or `POTS_PACKAGE`) and the `pots` command in `~/.pots/bin`.
- `install-path` adds `~/.pots/bin` to the shell's startup files once.
- `install-init` starts `pots init` when the line runs in a terminal.
- `install-update` on a computer with bots, updates Pots and restarts the service.
- `install-no-init` installs only.
- `install-windows` the same with `install.ps1`, plus Git for Windows, the user's PATH and PowerShell's policy.

## How to get to it (user POV)

- Paste `curl -fsSL https://pots.sh/install.sh | sh` in a macOS or Linux terminal.
- Paste `curl -fsSL https://pots.sh/install.sh | sh -s -- --no-init`, as an AI agent does.
- Paste `irm https://pots.sh/install.ps1 | iex` in PowerShell, or `$env:POTS_NO_INIT = 1` first.
- Run the same line again to update.

## Driving it with verify-pots

Preconditions:

- verify.ts has no command for the install line. Make a folder of your own with `T=$(mktemp -d); mkdir -p "$T/user"` and do these steps by hand.
- Pack the checkout with `npm pack --pack-destination "$T"`. It builds, so run it under `flock "$POTS_HEAVY_LOCK"`.
- Use a PATH with no Node.js on it, `/usr/bin:/bin`, so the script takes its own path. The Node.js on this computer comes from mise in the person's home.

- **Install only.** Run the checkout's script as the line does. Run `env -i HOME="$T/user" POTS_HOME="$T/user/.pots" PATH=/usr/bin:/bin POTS_PACKAGE="$T/pi-durable-bot-<version>.tgz" sh scripts/install.sh --no-init 2>&1 | tee "$T/install.txt"`. Exit code 0. The output says which Node.js it installed and where, then `✔ Pots v<version>` and `To make your bot, run pots init.`
- **Own Node.js.** Run `"$T/user/.pots/node/bin/node" --version`. It prints `v24.` and more.
- **The command.** Run `"$T/user/.pots/bin/pots" --version`. It prints the version of the packed package.
- **New shells find it.** Run `env -i HOME="$T/user" PATH=/usr/bin:/bin sh -lc 'command -v pots'`. It prints `$T/user/.pots/bin/pots`.
- **Run again.** Run the install command a second time. Exit code 0, and `grep -c 'pots/bin' "$T/user/.profile"` is still 1.
- **Proof.** Copy `$T/install.txt` and the outputs above into `<evidence>/install/`, then `rm -rf "$T"`.

## Gotchas

- Never run the line, the checkout's script or `https://pots.sh/install.sh` with the real HOME or POTS_HOME. With bots in `~/.pots` it updates the person's Pots and restarts their live `pots.service`. Without `--no-init` it starts `pots init`, which installs the service.
- With a Node.js 24 on PATH whose npm installs without sudo, as mise's does, the script installs into that Node.js's global folder, over the person's own `pots`. Keep PATH at `/usr/bin:/bin`.
- `install-init`, `install-update` and `install-windows` write `~/.pots`, startup files and a service, so `scripts/install-script-test.ts` runs only where `CI` is set. Report them as not reached here and point at a run of the `install-script` job of `.github/workflows/ci.yml`, which starts after a merge or on request.
- `https://pots.sh/install.sh` is the released script, not the checkout's. Verify a change with `scripts/install.sh`.
- The script downloads Node.js and npm packages. It needs the network and takes minutes.
