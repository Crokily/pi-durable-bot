import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Console, Context, Effect, Layer, Option, Schedule } from "effect";
import { gatewayPipe, LOGS_DIR, PID_FILE, POTS_HOME, processRunning, runningGateway } from "../core/home.ts";
import { writeVbs } from "../windows/admin.ts";
import { botError, control, listBots, userError } from "./control.ts";

// The gateway as a background service of the user who runs it, so it starts at login and the bots can use the desktop
// and its browser. macOS: a LaunchAgent. Linux: a systemd user unit with lingering, or a system unit with --system for
// servers. Windows: a Task Scheduler task at logon that starts the gateway without a window.

export interface ServiceManager {
  /** "launchd", "systemd --user", "systemd" or "Task Scheduler". */
  readonly kind: string;
  readonly installed: () => boolean;
  /**
   * Write the service and (re)start it. admin: on Windows, set up pots admin, for which Windows asks once; false when
   * the person has not agreed yet that the bot gets full control (pots init's setup page): the bot sets it up later.
   */
  readonly install: (options: { system: boolean; admin?: boolean }) => Effect.Effect<void, ReturnType<typeof userError>>;
  readonly uninstall: () => Effect.Effect<void, ReturnType<typeof userError>>;
  readonly restart: () => Effect.Effect<void, ReturnType<typeof userError>>;
  /** Show the gateway's output: the last lines, then new ones with follow. */
  readonly logs: (options: { lines: number; follow: boolean }) => Effect.Effect<void, ReturnType<typeof userError>>;
}

export class Service extends Context.Service<Service, ServiceManager>()("pots/Service") {}

/** What the service runs: this node, this package's `pots start`, and the PATH of the person who installs it. */
const gateway = {
  node: process.execPath,
  entry: fileURLToPath(new URL(`./pots${import.meta.url.slice(import.meta.url.lastIndexOf("."))}`, import.meta.url)),
  path: [dirname(process.execPath), ...(process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")]
    .filter((item, index, all) => item && all.indexOf(item) === index)
    .join(process.platform === "win32" ? ";" : ":"),
  /** Only when it is not the default, so the service keeps finding the same bots. */
  home: process.env.POTS_HOME,
};
const LOG_FILE = join(LOGS_DIR, "gateway.log");

const run = (command: string, args: readonly string[], options: { input?: string; quiet?: boolean } = {}) =>
  Effect.try({
    try: () =>
      execFileSync(command, args, {
        encoding: "utf8",
        input: options.input,
        stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", options.quiet ? "ignore" : "pipe"],
      }).trim(),
    catch: (error) => {
      const stderr = (error as { stderr?: string }).stderr?.trim();
      return userError(`${command} ${args.join(" ")} failed${stderr ? `: ${stderr}` : ""}`);
    },
  });

/**
 * Write the service's files. A folder that this user may not write in, such as a ~/Library/LaunchAgents that an installer
 * gave to root, is named with its owner and the command that gives it back.
 */
const writeFiles = (write: () => void) =>
  Effect.try({
    try: write,
    catch: (error) => {
      const { code, path, message } = error as NodeJS.ErrnoException;
      const owner = path && (code === "EACCES" || code === "EPERM") ? notYours(path) : undefined;
      return userError(owner ? `${message}. ${owner}` : message);
    },
  });

/**
 * Why this user may not write a path in their home folder when another user owns it: the path, or the nearest folder
 * above it that is there, with its owner and the command that makes it yours. Nothing when that is this user's own, as
 * a read-only file is, or lies outside the home folder, also through a link: a folder there of another user is no
 * mistake to undo.
 */
export function notYours(path: string, uid = process.getuid?.()): string | undefined {
  if (uid === undefined) return undefined;
  let home: string;
  try {
    home = realpathSync(homedir());
  } catch {
    return undefined;
  }
  for (let folder = path; dirname(folder) !== folder; folder = dirname(folder)) {
    let owner: number;
    let real: string;
    try {
      owner = statSync(folder).uid;
      real = realpathSync(folder);
    } catch {
      continue; // not there yet: the folder above counts
    }
    if (owner === uid || !real.startsWith(`${home}/`)) return undefined;
    return `${real} belongs to ${userName(owner)}. To make it yours: sudo chown "$(whoami)" '${real.replaceAll("'", "'\\''")}'`;
  }
  return undefined;
}

/** A user's name, or their number when it cannot be had. */
function userName(uid: number): string {
  try {
    return execFileSync("id", ["-nu", String(uid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || `user ${uid}`;
  } catch {
    return `user ${uid}`;
  }
}

/** Show a file's last lines, then follow it, the way `tail -f` does. */
const tailFile = (file: string, { lines, follow }: { lines: number; follow: boolean }) =>
  Effect.gen(function* () {
    if (!existsSync(file)) return yield* Effect.fail(userError(`no log yet at ${file}`));
    const text = readFileSync(file, "utf8");
    process.stdout.write(`${text.split("\n").slice(-lines - 1).join("\n")}`);
    if (!follow) return;
    let offset = Buffer.byteLength(text);
    yield* Effect.callback<never>(() => {
      const timer = setInterval(() => {
        const buffer = readFileSync(file);
        if (buffer.length < offset) offset = 0;
        if (buffer.length > offset) process.stdout.write(buffer.subarray(offset).toString("utf8"));
        offset = buffer.length;
      }, 500);
      return Effect.sync(() => clearInterval(timer));
    });
  });

/** Wait for an external command that shows output, such as `journalctl -f`. */
const passthrough = (command: string, args: readonly string[]) =>
  Effect.callback<void, ReturnType<typeof userError>>((resume) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.on("exit", () => resume(Effect.void));
    child.on("error", (error) => resume(Effect.fail(userError(`${command}: ${error.message}`))));
    return Effect.sync(() => child.kill());
  });

// ---- macOS ----

const LABEL = "io.github.crokily.pots";
const plistPath = join(homedir(), "Library/LaunchAgents", `${LABEL}.plist`);
const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const launchd: ServiceManager = {
  kind: "launchd",
  installed: () => existsSync(plistPath),
  install: () =>
    Effect.gen(function* () {
      const domain = `gui/${userInfo().uid}`;
      const env = { PATH: gateway.path, ...(gateway.home ? { POTS_HOME: gateway.home } : {}) };
      const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(gateway.node)}</string><string>${xml(gateway.entry)}</string><string>start</string></array>
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(env)
    .map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`)
    .join("")}</dict>
  <key>WorkingDirectory</key><string>${xml(POTS_HOME)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ExitTimeOut</key><integer>30</integer>
  <key>StandardOutPath</key><string>${xml(LOG_FILE)}</string>
  <key>StandardErrorPath</key><string>${xml(LOG_FILE)}</string>
</dict>
</plist>
`;
      yield* writeFiles(() => {
        mkdirSync(LOGS_DIR, { recursive: true });
        mkdirSync(dirname(plistPath), { recursive: true });
        writeFileSync(plistPath, plist);
      });
      yield* run("launchctl", ["bootout", `${domain}/${LABEL}`], { quiet: true }).pipe(Effect.ignore);
      // bootout returns before launchd has let go of a running gateway; until then, bootstrap fails with "5:
      // Input/output error". So an install over an installed service, such as an update's, tries again for a while, as
      // long as launchd gives a gateway to stop (ExitTimeOut).
      yield* run("launchctl", ["bootstrap", domain, plistPath]).pipe(Effect.retry({ times: 64, schedule: Schedule.spaced("500 millis") }));
    }),
  uninstall: () =>
    Effect.gen(function* () {
      yield* run("launchctl", ["bootout", `gui/${userInfo().uid}/${LABEL}`], { quiet: true }).pipe(Effect.ignore);
      rmSync(plistPath, { force: true });
    }),
  restart: () => run("launchctl", ["kickstart", "-k", `gui/${userInfo().uid}/${LABEL}`]).pipe(Effect.asVoid),
  logs: (options) => tailFile(LOG_FILE, options),
};

// ---- Linux ----

const userUnit = join(homedir(), ".config/systemd/user/pots.service");
const systemUnit = "/etc/systemd/system/pots.service";

function unitText(system: boolean): string {
  const quote = (text: string) => `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  return `# Written by pots service install.
[Unit]
Description=Pots gateway (pi-durable-bot)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
${system ? `User=${userInfo().username}\n` : ""}WorkingDirectory=${POTS_HOME}
ExecStart=${quote(gateway.node)} ${quote(gateway.entry)} start
Environment=${quote(`PATH=${gateway.path}`)}
${gateway.home ? `Environment=${quote(`POTS_HOME=${gateway.home}`)}\n` : ""}Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=30
OOMPolicy=continue

[Install]
WantedBy=${system ? "multi-user.target" : "default.target"}
`;
}

/**
 * A unit that an older pots service install wrote, brought up to date; undefined when it needs nothing or Pots did not
 * write it. OOMPolicy=continue: when the kernel kills a process of the service for memory, such as an MCP server, the
 * gateway goes on; with systemd's default, the whole service stops and starts again.
 */
function upgradeUnit(text: string): string | undefined {
  if (!text.startsWith("# Written by pots service install.") || /^OOMPolicy=/m.test(text)) return undefined;
  const upgraded = text.replace(/^TimeoutStopSec=.*$/m, (line) => `${line}\nOOMPolicy=continue`);
  return upgraded === text ? undefined : upgraded;
}

/** The user a system unit runs the gateway as: its User=, or root without one. Undefined when it cannot be read. */
function unitUser(file: string): string | undefined {
  try {
    return /^User=(.*)$/m.exec(readFileSync(file, "utf8"))?.[1]?.trim() ?? "root";
  } catch {
    return undefined;
  }
}

/** Write a file whole: to a part file next to it, then renamed, so that a failed write leaves no half unit. */
function writeWhole(file: string, text: string): void {
  const part = `${file}.${process.pid}.part`;
  try {
    writeFileSync(part, text);
    renameSync(part, file);
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  }
}

const isMe = (user: string) => user === userInfo().username || user === String(userInfo().uid);

/**
 * systemd: a user unit, or a system unit with --system. One Pots per Linux user: a system unit that runs as another
 * user is that user's, so it counts as not there, and this user gets a user unit of their own. Paths and commands can be
 * given for tests.
 */
export function systemdManager(files = { user: userUnit, system: systemUnit }, exec: typeof run = run): ServiceManager {
  const ownSystem = () => {
    const user = unitUser(files.system);
    return user !== undefined && isMe(user);
  };
  const otherUser = () => {
    const user = unitUser(files.system);
    return user !== undefined && !isMe(user) ? user : undefined;
  };
  // Containers, WSL without systemd and some servers have no systemd manager, or none for this user: checked before a
  // unit is written, so that no unit stays behind that counts as an installed service.
  // The system manager is asked through sudo, as the steps after it, which root reaches also without the system bus.
  const answers = (system: boolean) =>
    (system ? exec("sudo", ["systemctl", "show-environment"]) : exec("systemctl", ["--user", "show-environment"])).pipe(
      Effect.mapError((error) =>
        userError(`${error.userMessage}. Without systemd${system ? "" : "'s user manager"}, Pots cannot be a service here; run the gateway without one: pots start`),
      ),
    );
  const manager: ServiceManager = {
    get kind() {
      return ownSystem() ? "systemd" : "systemd --user";
    },
    installed: () => existsSync(files.user) || ownSystem(),
    install: ({ system }) =>
      Effect.gen(function* () {
        yield* writeFiles(() => mkdirSync(POTS_HOME, { recursive: true }));
        if (system) {
          const other = otherUser();
          if (other) return yield* Effect.fail(userError(`a system service of user ${other} is installed (${files.system}); use a user service: pots service install`));
          yield* answers(true);
          if (existsSync(files.user)) yield* manager.uninstall();
          const fresh = !existsSync(files.system);
          // Only a unit this install wrote is taken back, never one that another install wrote meanwhile.
          let wrote = false;
          yield* Effect.gen(function* () {
            yield* exec("sudo", ["tee", files.system], { input: unitText(true) });
            wrote = true;
            yield* exec("sudo", ["systemctl", "daemon-reload"]);
            yield* exec("sudo", ["systemctl", "enable", "pots.service"]);
            yield* exec("sudo", ["systemctl", "restart", "pots.service"]);
          }).pipe(
            // A new unit that did not start goes again, so that the service does not count as installed.
            Effect.tapError(() =>
              fresh && wrote
                ? Effect.gen(function* () {
                    yield* exec("sudo", ["systemctl", "disable", "pots.service"], { quiet: true }).pipe(Effect.ignore);
                    yield* exec("sudo", ["rm", "-f", files.system]).pipe(Effect.ignore);
                    yield* exec("sudo", ["systemctl", "daemon-reload"], { quiet: true }).pipe(Effect.ignore);
                  })
                : Effect.void,
            ),
          );
          return;
        }
        if (ownSystem()) return yield* Effect.fail(userError(`a system service is installed (${files.system}); use pots service install --system, or uninstall it first`));
        yield* answers(false);
        const fresh = !existsSync(files.user);
        yield* writeFiles(() => {
          mkdirSync(dirname(files.user), { recursive: true });
          writeWhole(files.user, unitText(false));
        });
        yield* Effect.gen(function* () {
          yield* exec("systemctl", ["--user", "daemon-reload"]);
          yield* exec("systemctl", ["--user", "enable", "pots.service"]);
          yield* exec("systemctl", ["--user", "restart", "pots.service"]);
        }).pipe(
          Effect.tapError(() =>
            fresh
              ? Effect.gen(function* () {
                  yield* exec("systemctl", ["--user", "disable", "pots.service"], { quiet: true }).pipe(Effect.ignore);
                  rmSync(files.user, { force: true });
                  yield* exec("systemctl", ["--user", "daemon-reload"], { quiet: true }).pipe(Effect.ignore);
                })
              : Effect.void,
          ),
        );
        // Keep the user's services running without a login session, and start them at boot. Where polkit does not let a
        // user do that for themselves, sudo without a password often can, as on many cloud servers.
        const user = userInfo().username;
        yield* exec("loginctl", ["enable-linger", user]).pipe(
          Effect.catch(() => exec("sudo", ["-n", "loginctl", "enable-linger", user])),
          Effect.catch(() => Effect.logWarning(`could not enable lingering, so the bots stop when you log out. Run: sudo loginctl enable-linger ${user}`)),
        );
      }),
    uninstall: () =>
      Effect.gen(function* () {
        if (ownSystem()) {
          yield* exec("sudo", ["systemctl", "disable", "--now", "pots.service"]);
          yield* exec("sudo", ["rm", "-f", files.system]);
          yield* exec("sudo", ["systemctl", "daemon-reload"]);
        }
        if (existsSync(files.user)) {
          yield* exec("systemctl", ["--user", "disable", "--now", "pots.service"]);
          rmSync(files.user, { force: true });
          yield* exec("systemctl", ["--user", "daemon-reload"]);
        }
      }),
    // After an upgrade people run pots service restart, so it also brings a unit that an older version wrote up to date.
    restart: () =>
      Effect.gen(function* () {
        if (ownSystem()) {
          const upgraded = upgradeUnit(readFileSync(files.system, "utf8"));
          if (upgraded) {
            yield* exec("sudo", ["tee", files.system], { input: upgraded });
            yield* exec("sudo", ["systemctl", "daemon-reload"]);
          }
          yield* exec("sudo", ["systemctl", "restart", "pots.service"]);
          return;
        }
        const upgraded = existsSync(files.user) ? upgradeUnit(readFileSync(files.user, "utf8")) : undefined;
        if (upgraded) {
          yield* writeFiles(() => writeWhole(files.user, upgraded));
          yield* exec("systemctl", ["--user", "daemon-reload"]);
        }
        yield* exec("systemctl", ["--user", "restart", "pots.service"]);
      }),
    logs: ({ lines, follow }) =>
      passthrough("journalctl", [...(ownSystem() ? [] : ["--user"]), "-u", "pots.service", "-n", String(lines), "-o", "cat", ...(follow ? ["-f"] : [])]),
  };
  return manager;
}

// ---- Windows ----

const TASK = "Pots";
const launcher = join(POTS_HOME, "bin", "gateway.vbs");
/** A PowerShell string literal. */
const ps = (text: string) => `'${text.replaceAll("'", "''")}'`;
const powershell = (script: string, exec = run) => exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);

/** As long as systemd (TimeoutStopSec) and launchd (ExitTimeOut) let the gateway stop before they kill it. */
const STOP_TIMEOUT_MS = 30_000;

/**
 * Ask the gateway with this process ID to stop, as SIGTERM does elsewhere (gatewayPipe). False when nothing listens, as
 * with a gateway older than this request; true when it answered, or took the request and ended before it could.
 */
export function askGatewayToStop(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    let connected = false;
    const req = request({ socketPath: gatewayPipe(pid), method: "POST", path: "/stop" }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on("socket", (socket) => socket.once("connect", () => (connected = true)));
    req.on("error", () => resolve(connected));
    req.setTimeout(10_000, () => req.destroy());
    req.end();
  });
}

/**
 * Stop the gateway the task started, as systemd and launchd do: ask it to stop, and end its processes only when it has
 * not ended within their time. Then stop the task, whose launcher starts the gateway again after an exit with an error.
 */
export const stopWindowsGateway = (exec = run, current = runningGateway, ask = askGatewayToStop) => Effect.gen(function* () {
  const pid = current();
  if (pid !== undefined && (yield* Effect.promise(() => ask(pid)))) {
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    while (processRunning(pid) && Date.now() < deadline) yield* Effect.sleep("200 millis");
  }
  const state = `(Get-ScheduledTask -TaskName ${ps(TASK)} -ErrorAction SilentlyContinue).State`;
  const task = yield* powershell(`Stop-ScheduledTask -TaskName ${ps(TASK)} -ErrorAction SilentlyContinue; ${state}`, exec).pipe(Effect.orElseSucceed(() => ""));
  const left = current();
  if (left !== undefined) yield* exec("taskkill", ["/PID", String(left), "/T", "/F"], { quiet: true }).pipe(Effect.ignore);
  // taskkill can fail because the gateway already exited. Conversely the launcher can have started a new one.
  // A task still stopping when Stop-ScheduledTask returned may by now have stopped too.
  const launcherRunning = task === "Running" && (yield* powershell(state, exec)) === "Running";
  const live = current();
  if (live !== undefined) return yield* Effect.fail(userError(`The gateway is still running as process ${live}.`));
  if (launcherRunning) return yield* Effect.fail(userError(`The ${TASK} task is still running and can start the gateway again.`));
  rmSync(PID_FILE, { force: true });
});

const windows: ServiceManager = {
  kind: "Task Scheduler",
  installed: () => existsSync(launcher),
  install: (options) =>
    Effect.gen(function* () {
      const fresh = !existsSync(launcher);
      mkdirSync(dirname(launcher), { recursive: true });
      mkdirSync(LOGS_DIR, { recursive: true });
      // Starts the gateway without a window and starts it again if it stops with an error. A VBScript string doubles its quotes.
      const vbs = (text: string) => `"${text.replaceAll('"', '""')}"`;
      const command = `cmd /s /c ""${gateway.node}" "${gateway.entry}" start >> "${LOG_FILE}" 2>&1"`;
      writeVbs(
        launcher,
        [
          "' Written by pots service install. Task Scheduler runs it at logon.",
          'Set shell = CreateObject("WScript.Shell")',
          `shell.Environment("Process")("PATH") = ${vbs(gateway.path)}`,
          ...(gateway.home ? [`shell.Environment("Process")("POTS_HOME") = ${vbs(gateway.home)}`] : []),
          "Do",
          `  code = shell.Run(${vbs(command)}, 0, True)`,
          "  If code = 0 Then Exit Do",
          "  WScript.Sleep 5000",
          "Loop",
          "",
        ].join("\r\n"),
      );
      const register = powershell(
        [
          `$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ${ps(`"${launcher}"`)}`,
          "$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME",
          "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew",
          // A gateway that someone set to run with the highest privileges keeps them.
          `$level = if ((Get-ScheduledTask -TaskName ${ps(TASK)} -ErrorAction SilentlyContinue).Principal.RunLevel -eq 'Highest') { 'Highest' } else { 'Limited' }`,
          "$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel $level",
          `Register-ScheduledTask -TaskName ${ps(TASK)} -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Pots gateway (pi-durable-bot)' -Force | Out-Null`,
          `Start-ScheduledTask -TaskName ${ps(TASK)}`,
        ].join("; "),
      );
      yield* stopWindowsGateway().pipe(
        Effect.andThen(register),
        // A first install whose task did not register leaves no launcher, so that the next one is first too and asks
        // about pots admin.
        Effect.tapError(() => (fresh ? Effect.sync(() => rmSync(launcher, { force: true })) : Effect.void)),
      );
      // pots admin: Windows asks once, at the first install, so that the bot runs administrator commands without a prompt
      // each time. An update does not ask again someone who said No; pots admin --setup does. Not before the person
      // agreed that the bot gets full control: then the bot asks for it with pots admin --setup.
      if (!fresh || options.admin === false) return;
      const { ADMIN_TASK, setupAdmin } = yield* Effect.promise(() => import("../windows/admin.ts"));
      const admin = yield* Effect.promise(() => setupAdmin((line) => console.log(line)));
      if (!admin.ok) yield* Console.log(`pots admin is not set up (${admin.reason}), so the bot asks a person for administrator commands. pots admin --setup asks Windows again.`);
      else if (!admin.already) yield* Console.log(`pots admin is set up: Windows' task "${ADMIN_TASK}" runs the bot's administrator commands without a prompt.`);
    }),
  uninstall: () =>
    Effect.gen(function* () {
      yield* stopWindowsGateway();
      // Pots' VNC service and pots admin's task, with pots admin's own rights, before the task goes.
      const { ADMIN_TASK, adminLauncher, removeAdmin } = yield* Effect.promise(() => import("../windows/admin.ts"));
      const { removeVncService, VNC_SERVICE } = yield* Effect.promise(() => import("../windows/ultravnc.ts"));
      if (!(yield* Effect.promise(() => removeVncService()))) yield* Console.log(`Pots' VNC service (${VNC_SERVICE}) is still there: removing it needs administrator rights.`);
      if (!(yield* Effect.promise(() => removeAdmin()))) yield* Console.log(`Windows' task "${ADMIN_TASK}" is still there: removing it needs administrator rights.`);
      yield* powershell(`Unregister-ScheduledTask -TaskName ${ps(TASK)} -Confirm:$false -ErrorAction SilentlyContinue`).pipe(Effect.ignore);
      rmSync(launcher, { force: true });
      rmSync(adminLauncher(), { force: true });
    }),
  restart: () =>
    Effect.gen(function* () {
      yield* stopWindowsGateway();
      yield* powershell(`Start-ScheduledTask -TaskName ${ps(TASK)}`);
    }),
  logs: (options) => tailFile(LOG_FILE, options),
};

/**
 * How long a gateway that the service starts may take to come up with its bots, for every command that waits for it:
 * pots service install and restart, and pots init. Some computers take half a minute to load the gateway.
 */
export const GATEWAY_START_WAIT_MS = 90_000;

/** The gateway before a restart, to tell the new one from it: its process ID, and each bot's bot.json.error as it was. */
export interface BeforeRestart {
  readonly pid: number | undefined;
  readonly errors: ReadonlyMap<string, string>;
}

export function beforeRestart(): BeforeRestart {
  const errors = new Map<string, string>();
  for (const id of listBots()) {
    const { mark } = botError(id);
    if (mark !== undefined) errors.set(id, mark);
  }
  return { pid: runningGateway(), errors };
}

/**
 * After a restart or an install: wait until a gateway other than the one before runs and each bot answers or fails to
 * start, at most GATEWAY_START_WAIT_MS, and say what runs. A gateway that does not come up fails, with where to look.
 */
export const restarted = (before: BeforeRestart, done = "Restarted", wait = GATEWAY_START_WAIT_MS) =>
  Effect.gen(function* () {
    const deadline = Date.now() + wait;
    const logs = "pots service logs";
    // Each process ID's command line is read once while this waits.
    const checked = new Map<number, boolean>();
    // A gateway that runs and is not the one before.
    const live = Effect.gen(function* () {
      let found = runningGateway(checked);
      while (found === undefined || found === before.pid) {
        if (Date.now() > deadline) return yield* Effect.fail(userError(`the gateway of ${POTS_HOME} did not start again within ${wait / 1000} seconds; see ${logs}`));
        yield* Effect.sleep("500 millis");
        found = runningGateway(checked);
      }
      return found;
    });
    let pid = yield* live;
    const bots = listBots();
    let running = new Map<string, string | undefined>();
    let failed = new Map<string, string>();
    for (;;) {
      // A gateway that ended while it started, and the one the service started again, if it does: what the first one
      // said is gone.
      const now = runningGateway(checked);
      if (now !== pid) {
        pid = now ?? (yield* live);
        running = new Map();
        failed = new Map();
      }
      for (const id of bots) {
        if (running.has(id) || failed.has(id)) continue;
        const left = deadline - Date.now();
        if (left <= 0) break;
        // A bot that took the request and does not answer is asked again, until the time is up.
        const status = Option.flatten(yield* Effect.option(control(id, "GET", "/status")).pipe(Effect.timeoutOption(Math.min(2_000, left))));
        if (Option.isSome(status)) running.set(id, (status.value as { version?: string }).version);
        else {
          // The new gateway writes the bot.json.error of a bot it cannot start anew, even with the same reason.
          const error = botError(id);
          if (error.mark !== undefined && error.mark !== before.errors.get(id)) failed.set(id, error.reason);
        }
      }
      // Said only of a gateway that still runs.
      if ((running.size + failed.size === bots.length || Date.now() > deadline) && runningGateway(checked) === pid) break;
      yield* Effect.sleep("500 millis");
    }
    const version = [...running.values()].find(Boolean);
    const runs = `${done}: ${version ? `Pots ${version}` : "the gateway"} runs as process ${pid}`;
    if (bots.length === 0) return `${runs}, with no bots yet. pots init makes one.`;
    const named = [...running.keys()];
    const lines = [`${runs} with ${named.length === bots.length ? "" : `${named.length} of `}${bots.length} bot${bots.length === 1 ? "" : "s"}${named.length > 0 ? `: ${named.join(", ")}` : ""}.`];
    for (const id of bots) {
      if (running.has(id)) continue;
      lines.push(`${id} is not running: ${failed.get(id) ?? `it did not answer within ${wait / 1000} seconds`}.`);
    }
    if (named.length < bots.length) lines.push(`See ${logs}.`);
    return lines.join("\n");
  });

/** The service manager of this platform. */
export const layer = Layer.succeed(Service, process.platform === "darwin" ? launchd : process.platform === "win32" ? windows : systemdManager());
