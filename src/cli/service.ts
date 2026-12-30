import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Console, Context, Effect, Layer, Option, Result, Schedule } from "effect";
import { Prompt } from "effect/cli";
import { gatewayPipe, LOGS_DIR, PID_FILE, POTS_HOME, processRunning, runningGateway } from "../core/home.ts";
import { lingerCommand, USER_UNIT } from "../core/linger.ts";
import { pastProxy, proxyOf, setProxyCommand, usable, withoutLogin } from "../core/proxy.ts";
import { readSettings, type TaskPriority } from "../pages/settings.ts";
import { writeVbs } from "../windows/admin.ts";
import { hasVbscript, jscriptString, launcherFiles, taskIsOff, wscriptArguments } from "../windows/launcher.ts";
import { powershellArguments, psLiteral } from "../windows/powershell.ts";
import { botError, control, listBots, userError } from "./control.ts";
import { systemProxy } from "./system-proxy.ts";
import { words } from "./words.ts";

export interface ServiceManager {
  readonly kind: string;
  readonly installed: () => boolean;
  readonly install: (options: { system: boolean; admin?: boolean }) => Effect.Effect<void, ReturnType<typeof userError>>;
  readonly uninstall: () => Effect.Effect<void, ReturnType<typeof userError>>;
  readonly restart: () => Effect.Effect<void, ReturnType<typeof userError>>;
  readonly logs: (options: { lines: number; follow: boolean }) => Effect.Effect<void, ReturnType<typeof userError>>;
  readonly whyNothingRuns?: (seconds: number) => string | undefined;
  readonly runsOnlyNow?: () => string | undefined;
  readonly startsAtSignIn?: Effect.Effect<boolean>;
}

export class Service extends Context.Service<Service, ServiceManager>()("pots/Service") {}

const gateway = {
  node: process.execPath,
  entry: fileURLToPath(new URL(`./pots${import.meta.url.slice(import.meta.url.lastIndexOf("."))}`, import.meta.url)),
  path: [dirname(process.execPath), ...(process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")]
    .filter((item, index, all) => item && all.indexOf(item) === index)
    .join(process.platform === "win32" ? ";" : ":"),
  home: process.env.POTS_HOME,
};
const LOG_FILE = join(LOGS_DIR, "gateway.log");

export const run = (command: string, args: readonly string[], options: { input?: string; quiet?: boolean; onlyWhy?: boolean } = {}) =>
  Effect.try({
    try: () =>
      execFileSync(command, args, {
        encoding: "utf8",
        input: options.input,
        stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", options.quiet ? "ignore" : "pipe"],
      }).trim(),
    catch: (error) => {
      const { stderr: said, code, status } = error as { stderr?: string; code?: string; status?: number };
      const stderr = said?.trim();
      if (options.onlyWhy) return userError(stderr || code || `exit code ${status}`);
      return userError(`${command} ${args.join(" ")} failed${stderr ? `: ${stderr}` : ""}`);
    },
  });

const writeFiles = (write: () => void) =>
  Effect.try({
    try: write,
    catch: (error) => {
      const { code, path, message } = error as NodeJS.ErrnoException;
      const owner = path && (code === "EACCES" || code === "EPERM") ? notYours(path) : undefined;
      return userError(owner ? `${message}. ${owner}` : message);
    },
  });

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
      continue;
    }
    if (owner === uid || !real.startsWith(`${home}/`)) return undefined;
    return `${real} belongs to ${userName(owner)}. To make it yours: sudo chown "$(whoami)" '${real.replaceAll("'", "'\\''")}'`;
  }
  return undefined;
}

function userName(uid: number): string {
  try {
    return execFileSync("id", ["-nu", String(uid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || `user ${uid}`;
  } catch {
    return `user ${uid}`;
  }
}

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

const passthrough = (command: string, args: readonly string[]) =>
  Effect.callback<void, ReturnType<typeof userError>>((resume) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.on("exit", () => resume(Effect.void));
    child.on("error", (error) => resume(Effect.fail(userError(`${command}: ${error.message}`))));
    return Effect.sync(() => child.kill());
  });

const STOP_TIMEOUT_MS = 30_000;

const LABEL = "io.github.crokily.pots";
const plistPath = join(homedir(), "Library/LaunchAgents", `${LABEL}.plist`);
const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export const launchdManager = (plist = plistPath, exec: typeof run = run): ServiceManager => ({
  kind: "launchd",
  installed: () => existsSync(plist),
  install: () =>
    Effect.gen(function* () {
      const domain = `gui/${userInfo().uid}`;
      const env = { PATH: gateway.path, ...(gateway.home ? { POTS_HOME: gateway.home } : {}) };
      const text = `<?xml version="1.0" encoding="UTF-8"?>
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
  <key>ExitTimeOut</key><integer>${STOP_TIMEOUT_MS / 1000}</integer>
  <key>StandardOutPath</key><string>${xml(LOG_FILE)}</string>
  <key>StandardErrorPath</key><string>${xml(LOG_FILE)}</string>
</dict>
</plist>
`;
      const fresh = !existsSync(plist);
      yield* writeFiles(() => {
        mkdirSync(LOGS_DIR, { recursive: true });
        mkdirSync(dirname(plist), { recursive: true });
        writeFileSync(plist, text);
      });
      yield* exec("launchctl", ["bootout", `${domain}/${LABEL}`], { quiet: true }).pipe(Effect.ignore);
      yield* exec("launchctl", ["bootstrap", domain, plist]).pipe(
        Effect.retry({ times: 64, schedule: Schedule.spaced("500 millis") }),
        Effect.tapError(() => (fresh ? Effect.sync(() => rmSync(plist, { force: true })) : Effect.void)),
      );
    }),
  uninstall: () =>
    Effect.gen(function* () {
      yield* exec("launchctl", ["bootout", `gui/${userInfo().uid}/${LABEL}`], { quiet: true }).pipe(Effect.ignore);
      rmSync(plist, { force: true });
    }),
  restart: () => exec("launchctl", ["kickstart", "-k", `gui/${userInfo().uid}/${LABEL}`]).pipe(Effect.asVoid),
  logs: (options) => tailFile(LOG_FILE, options),
});

const systemUnit = "/etc/systemd/system/pots.service";

const OOM_LINES = ["ManagedOOMPreference=avoid", "OOMPolicy=continue"];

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
TimeoutStopSec=${STOP_TIMEOUT_MS / 1000}
${OOM_LINES.join("\n")}

[Install]
WantedBy=${system ? "multi-user.target" : "default.target"}
`;
}

/**
 * With OOMPolicy=continue the unit keeps running when the OOM killer kills one of its processes; the default, stop,
 * terminates the unit. With ManagedOOMPreference=avoid systemd-oomd kills the unit only when there is nothing else to kill.
 * https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html#OOMPolicy=
 * https://github.com/systemd/systemd/blob/v257/src/core/system.conf.in#L81
 * https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html#ManagedOOMPreference=none%7Cavoid%7Comit
 */
function upgradeUnit(text: string): string | undefined {
  if (!text.startsWith("# Written by pots service install.")) return undefined;
  const missing = OOM_LINES.filter((line) => !new RegExp(`^${line.split("=")[0]}=`, "m").test(text));
  const upgraded = text.replace(/^TimeoutStopSec=.*$/m, (line) => [line, ...missing].join("\n"));
  return upgraded === text ? undefined : upgraded;
}

function unitUser(file: string): string | undefined {
  try {
    return /^User=(.*)$/m.exec(readFileSync(file, "utf8"))?.[1]?.trim() ?? "root";
  } catch {
    return undefined;
  }
}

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

export function systemdManager(files = { user: USER_UNIT, system: systemUnit }, exec: typeof run = run): ServiceManager {
  const ownSystem = () => {
    const user = unitUser(files.system);
    return user !== undefined && isMe(user);
  };
  const otherUser = () => {
    const user = unitUser(files.system);
    return user !== undefined && !isMe(user) ? user : undefined;
  };
  /*
   * As root, systemctl talks to the system manager directly, not through the system bus.
   * https://github.com/systemd/systemd/blob/v257/src/shared/bus-util.c#L532-L535
   */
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
          let wrote = false;
          yield* Effect.gen(function* () {
            yield* exec("sudo", ["tee", files.system], { input: unitText(true) });
            wrote = true;
            yield* exec("sudo", ["systemctl", "daemon-reload"]);
            yield* exec("sudo", ["systemctl", "enable", "pots.service"]);
            yield* exec("sudo", ["systemctl", "restart", "pots.service"]);
          }).pipe(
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
        /*
         * polkit decides who may turn on lingering.
         * https://www.freedesktop.org/software/systemd/man/latest/org.freedesktop.login1.html#Security
         */
        const user = userInfo().username;
        yield* exec("loginctl", ["enable-linger", user]).pipe(
          Effect.catch(() => exec("sudo", ["-n", "loginctl", "enable-linger", user])),
          Effect.ignore,
        );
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

const TASK = "Pots";
const launcher = launcherFiles(join(POTS_HOME, "bin"), "gateway");
const TASK_LOOKUP = `(& { try { Get-ScheduledTask -TaskName ${psLiteral(TASK)} -ErrorAction Stop } catch { if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { throw } } })`;
const TASK_STATE = `$task = ${TASK_LOOKUP}; if ($task) { $task.State } else { 'Absent' }`;
const LAUNCHERS = `Get-Process wscript -ErrorAction SilentlyContinue | Select-Object -First 1 | ForEach-Object { Get-CimInstance Win32_Process -Filter 'Name="wscript.exe"' -ErrorAction SilentlyContinue } | Where-Object { $_.CommandLine -and $_.CommandLine.Contains(${psLiteral(join(POTS_HOME, "bin", "gateway."))}) }`;
const STOP_LAUNCHER = `${LAUNCHERS} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;

/**
 * A task gets 7, for background tasks, when nobody names a priority, and what it starts gets the same:
 * https://learn.microsoft.com/en-us/windows/win32/taskschd/taskschedulerschema-priority-settingstype-element#remarks
 */
const PRIORITIES = { 4: { cpu: "Normal", io: 2, memory: 5 }, 7: { cpu: "BelowNormal", io: 1, memory: 2 } } satisfies Record<TaskPriority, object>;
const taskPriority = Effect.try({
  try: (): TaskPriority => readSettings().taskPriority ?? 4,
  catch: (error) => userError(error instanceof Error ? error.message : String(error)),
});
const givePriority = (priority: TaskPriority) =>
  `try { $task = ${TASK_LOOKUP}; if ($task -and $task.State -ne 'Disabled' -and $task.Settings.Priority -ne ${priority}) { $task.Settings.Priority = ${priority}; Set-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null } } catch { 'refused' }`;

/**
 * What a process starts gets its CPU priority when that is below normal, and its I/O and memory priority:
 * https://learn.microsoft.com/en-us/windows/win32/procthread/scheduling-priorities#priority-class
 * https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-setprocessinformation
 */
function takePriority(priority: TaskPriority): string {
  const { cpu, io, memory } = PRIORITIES[priority];
  const set = (library: string, call: string) => `[DllImport("${library}")] public static extern int ${call}(IntPtr process, int what, ref int value, int size);`;
  const change = [
    `$me.PriorityClass = '${cpu}'`,
    `$windows = Add-Type -PassThru -Namespace Pots -Name Priority -MemberDefinition ${psLiteral(set("ntdll.dll", "NtSetInformationProcess") + set("kernel32.dll", "SetProcessInformation"))}`,
    `$io = ${io}; $memory = ${memory}`,
    "$null = $windows::NtSetInformationProcess($me.Handle, 33, [ref]$io, 4)",
    "$null = $windows::SetProcessInformation($me.Handle, 0, [ref]$memory, 4)",
  ].join("; ");
  return `$me = [Diagnostics.Process]::GetCurrentProcess(); if ($me.PriorityClass -ne '${cpu}') { try { ${change} } catch { } }`;
}

const startLauncherUnlessOneRuns = (file: string, priority: TaskPriority | undefined) =>
  [
    "Get-ChildItem Env:POTS_* | Remove-Item",
    ...(priority === undefined ? [] : [takePriority(priority)]),
    "$turn = [Threading.Mutex]::new($false, 'Local\\Pots launcher')",
    "$mine = try { $turn.WaitOne(30000) } catch { $true }",
    `if (-not (${LAUNCHERS})) { Start-Process -FilePath wscript.exe -ArgumentList ${psLiteral(wscriptArguments(file))} }`,
    "if ($mine) { $turn.ReleaseMutex() }",
    "[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(544)",
  ].join("; ");

/**
 * A task in Ready or Disabled runs nothing; Queued and Running do, and Unknown does not say.
 * https://learn.microsoft.com/en-us/windows/win32/taskschd/registeredtask-state
 */
const STOPPED = ["Ready", "Disabled", "Absent"];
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

const stillOurs = (gateway: number | undefined) => (gateway !== undefined && processRunning(gateway) ? gateway : runningGateway());

const ended = (pid: number, ms: number) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms;
    while (processRunning(pid) && Date.now() < deadline) yield* Effect.sleep("200 millis");
  });

export interface WindowsSystem {
  readonly exec: typeof run;
  readonly ask: (pid: number) => Promise<boolean>;
  readonly hasVbscript: () => boolean;
  readonly removeVncService: () => Promise<boolean>;
  readonly removeAdmin: () => Promise<boolean>;
}

const windows: WindowsSystem = {
  exec: run,
  ask: askGatewayToStop,
  hasVbscript,
  removeVncService: async () => (await import("../windows/ultravnc.ts")).removeVncService(),
  removeAdmin: async () => (await import("../windows/admin.ts")).removeAdmin(),
};

export function windowsManager({ exec, ask, hasVbscript, removeVncService, removeAdmin }: WindowsSystem = windows): ServiceManager {
  const powershell = (script: string) => exec("powershell.exe", powershellArguments(script), { onlyWhy: true });
  const logSize = () => statSync(LOG_FILE, { throwIfNoEntry: false })?.size ?? 0;
  let loggedBeforeStart: number | undefined;
  let withoutTask: { readonly refused: string; readonly elevated: boolean } | undefined;
  const refusesPriority = (priority: TaskPriority) =>
    Effect.gen(function* () {
      if (!(yield* powershell(givePriority(priority)))) return false;
      return (yield* exec(gateway.node, [gateway.entry, "admin", "powershell.exe", ...powershellArguments(givePriority(priority))])) !== "";
    }).pipe(Effect.orElseSucceed(() => true));
  const startWith = (file: string, task: string, priority: TaskPriority | undefined) =>
    Effect.gen(function* () {
      loggedBeforeStart = logSize();
      withoutTask = undefined;
      const byTask = yield* Effect.result(powershell(task));
      if (Result.isSuccess(byTask)) return true;
      const refused = byTask.failure.message;
      const failed = userError(words().taskRefused(refused));
      if (!existsSync(file)) return yield* Effect.fail(failed);
      const elevated = yield* powershell(startLauncherUnlessOneRuns(file, priority)).pipe(Effect.mapError(() => failed));
      withoutTask = { refused, elevated: elevated === "True" };
      return false;
    });
  const stopGateway = Effect.gen(function* () {
    const pid = runningGateway();
    if (pid !== undefined && (yield* Effect.promise(() => ask(pid)))) yield* ended(pid, STOP_TIMEOUT_MS);
    let task = yield* Effect.result(powershell(`Stop-ScheduledTask -TaskName ${psLiteral(TASK)} -ErrorAction SilentlyContinue; ${STOP_LAUNCHER}; ${TASK_STATE}`));
    const left = stillOurs(pid);
    const killed = left === undefined ? undefined : yield* Effect.result(exec("taskkill", ["/PID", String(left), "/T", "/F"]));
    if (left !== undefined) yield* ended(left, 5_000);
    if (Result.isFailure(task) || !STOPPED.includes(task.success)) task = yield* Effect.result(powershell(TASK_STATE));
    const live = stillOurs(left);
    if (live !== undefined) {
      const refused = live === left && killed !== undefined && Result.isFailure(killed) ? ` (${killed.failure.message})` : "";
      return yield* Effect.fail(userError(`the gateway still runs as process ${live}${refused}`));
    }
    if (Result.isFailure(task)) return yield* Effect.fail(userError(`could not tell whether Windows' task "${TASK}" stopped, so it may start the gateway again: ${task.failure.message}`));
    if (task.success === "Running") return yield* Effect.fail(userError(`Windows' task "${TASK}" still runs, so it can start the gateway again`));
    if (!STOPPED.includes(task.success)) return yield* Effect.fail(userError(`could not tell whether Windows' task "${TASK}" stopped, so it may start the gateway again: Windows gives its state as "${task.success}"`));
    rmSync(PID_FILE, { force: true });
  });
  const startAgain = (file: string, task: string, priority: TaskPriority | undefined) =>
    Effect.gen(function* () {
      const refused = priority !== undefined && (yield* refusesPriority(priority));
      yield* stopGateway;
      const byTask = yield* startWith(file, task, priority);
      if (byTask && refused) yield* Console.log(words().priorityRefused(priority));
      return byTask;
    });

  const manager: ServiceManager = {
    kind: "Task Scheduler",
    installed: () => existsSync(launcher.vbs) || existsSync(launcher.js),
    install: (options) =>
      Effect.gen(function* () {
        const priority = yield* taskPriority;
        const fresh = !manager.installed();
        const [file, replaced] = hasVbscript() ? [launcher.vbs, launcher.js] : [launcher.js, launcher.vbs];
        mkdirSync(dirname(file), { recursive: true });
        mkdirSync(LOGS_DIR, { recursive: true });
        const vbscriptString = (text: string) => `"${text.replaceAll('"', '""')}"`;
        const command = `cmd /s /c ""${gateway.node}" "${gateway.entry}" start >> "${LOG_FILE}" 2>&1"`;
        if (file === launcher.vbs)
          writeVbs(
            file,
            [
              "' Written by pots service install. Task Scheduler runs it at logon.",
              'Set shell = CreateObject("WScript.Shell")',
              `shell.Environment("Process")("PATH") = ${vbscriptString(gateway.path)}`,
              ...(gateway.home ? [`shell.Environment("Process")("POTS_HOME") = ${vbscriptString(gateway.home)}`] : []),
              "Do",
              `  code = shell.Run(${vbscriptString(command)}, 0, True)`,
              "  If code = 0 Then Exit Do",
              "  WScript.Sleep 5000",
              "Loop",
              "",
            ].join("\r\n"),
          );
        else
          writeFileSync(
            file,
            [
              "// Written by pots service install. Task Scheduler runs it at logon.",
              'var shell = new ActiveXObject("WScript.Shell");',
              `shell.Environment("Process").Item("PATH") = ${jscriptString(gateway.path)};`,
              ...(gateway.home ? [`shell.Environment("Process").Item("POTS_HOME") = ${jscriptString(gateway.home)};`] : []),
              `while (shell.Run(${jscriptString(command)}, 0, true) !== 0) WScript.Sleep(5000);`,
              "",
            ].join("\r\n"),
          );
        const byTask = yield* startAgain(
          file,
          [
            `$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ${psLiteral(wscriptArguments(file))}`,
            "$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME",
            `$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -Priority ${priority}`,
            `$level = if (${TASK_LOOKUP}.Principal.RunLevel -eq 'Highest') { 'Highest' } else { 'Limited' }`,
            "$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel $level",
            `Register-ScheduledTask -TaskName ${psLiteral(TASK)} -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Pots gateway (pi-durable-bot)' -Force -ErrorAction SilentlyContinue -ErrorVariable refused | Out-Null`,
            ...(existsSync(replaced) ? ["if ($refused) { throw $refused[0] }"] : []),
            `Start-ScheduledTask -TaskName ${psLiteral(TASK)} -ErrorAction SilentlyContinue -ErrorVariable +refused`,
            "if (-not $? -and $refused) { throw $refused[0] }",
          ].join("; "),
          priority,
        ).pipe(
          Effect.tapError(() => (fresh ? Effect.sync(() => rmSync(file, { force: true })) : Effect.void)),
        );
        if (byTask) rmSync(replaced, { force: true });
        if (!fresh || options.admin === false) return;
        const { ADMIN_TASK, setupAdmin } = yield* Effect.promise(() => import("../windows/admin.ts"));
        const admin = yield* Effect.promise(() => setupAdmin((line) => console.log(line)));
        if (!admin.ok) yield* Console.log(`pots admin is not set up (${admin.reason}), so the bot asks a person for administrator commands. pots admin --setup asks Windows again.`);
        else if (!admin.already) yield* Console.log(`pots admin is set up: Windows' task "${ADMIN_TASK}" runs the bot's administrator commands without a prompt.`);
      }),
    uninstall: () =>
      Effect.gen(function* () {
        yield* stopGateway;
        const { ADMIN_TASK, adminLauncher } = yield* Effect.promise(() => import("../windows/admin.ts"));
        const { VNC_SERVICE } = yield* Effect.promise(() => import("../windows/ultravnc.ts"));
        if (!(yield* Effect.promise(() => removeVncService()))) yield* Console.log(`Pots' VNC service (${VNC_SERVICE}) is still there: removing it needs administrator rights.`);
        if (!(yield* Effect.promise(() => removeAdmin()))) yield* Console.log(`Windows' task "${ADMIN_TASK}" is still there: removing it needs administrator rights.`);
        yield* powershell(`if ${TASK_LOOKUP} { Unregister-ScheduledTask -TaskName ${psLiteral(TASK)} -Confirm:$false -ErrorAction Stop }`).pipe(
          Effect.mapError((error) => userError(`could not remove Windows' task "${TASK}": ${error.message}`)),
        );
        for (const file of [launcher, adminLauncher()].flatMap(({ vbs, js }) => [vbs, js])) rmSync(file, { force: true });
      }),
    restart: () =>
      existsSync(launcher.vbs) && !hasVbscript()
        ? manager.install({ system: false, admin: false })
        : Effect.gen(function* () {
            const priority = yield* taskPriority.pipe(
              Effect.tapError(({ userMessage }) => Console.log(`${userMessage}. Windows' task "${TASK}" keeps the priority it has.`)),
              Effect.option,
            );
            yield* startAgain(existsSync(launcher.js) ? launcher.js : launcher.vbs, `Start-ScheduledTask -TaskName ${psLiteral(TASK)}`, Option.getOrUndefined(priority));
          }),
    logs: (options) => tailFile(LOG_FILE, options),
    whyNothingRuns: (seconds) => {
      if (logSize() !== loggedBeforeStart) return undefined;
      return withoutTask ? words().taskRefused(withoutTask.refused) : words().nothingRan(seconds);
    },
    runsOnlyNow: () => withoutTask && [words().runsOnlyNow(withoutTask.refused), ...(withoutTask.elevated ? [words().runsElevated] : [])].join("\n"),
    startsAtSignIn: Effect.suspend(() => exec("schtasks", ["/query", "/tn", TASK, "/xml"])).pipe(
      Effect.map((xml) => !taskIsOff(xml)),
      Effect.orElseSucceed(() => false),
    ),
  };
  return manager;
}

export const GATEWAY_START_WAIT_MS = 90_000;

const SERVICE_LOG = join(LOGS_DIR, "service.log");
const RUNNER = `const [entry, log, code, ...args] = process.argv.slice(1);
const fs = require("node:fs");
const out = fs.openSync(log, "a");
const run = require("node:child_process").spawnSync(process.execPath, [entry, ...args], { stdio: ["ignore", out, out], windowsHide: true });
fs.writeFileSync(code, String(run.status ?? 1));`;
const STARTER = `const runner = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(RUNNER)}, ...process.argv.slice(1)], { detached: true, stdio: "ignore", windowsHide: true });
runner.unref();
process.stdout.write(String(runner.pid));`;

export const outsideTheGateway = (args: readonly string[]) =>
  Effect.gen(function* () {
    if (process.platform === "linux" || process.env.POTS_BOT === undefined || process.env.POTS_SERVICE_RUNNER !== undefined || runningGateway() === undefined) return false;
    yield* writeFiles(() => mkdirSync(LOGS_DIR, { recursive: true }));
    const code = join(LOGS_DIR, `service-${process.pid}-${Date.now()}.exit`);
    let shown = existsSync(SERVICE_LOG) ? statSync(SERVICE_LOG).size : 0;
    const started = spawnSync(process.execPath, ["-e", STARTER, gateway.entry, SERVICE_LOG, code, ...args], {
      encoding: "utf8",
      env: { ...process.env, POTS_SERVICE_RUNNER: "1" },
      windowsHide: true,
    });
    const runner = Number(started.stdout);
    if (started.status !== 0 || !Number.isInteger(runner) || runner <= 0) return yield* Effect.fail(userError(`could not start pots ${args.join(" ")} outside the gateway: ${started.stderr || started.error?.message || "no process"}`));
    yield* Console.log(`This command runs under the gateway it stops, so process ${runner} runs pots ${args.join(" ")} outside it. Its output goes to ${SERVICE_LOG}:`);
    const show = () => {
      if (!existsSync(SERVICE_LOG)) return;
      const size = statSync(SERVICE_LOG).size;
      if (size <= shown) return;
      const buffer = Buffer.alloc(size - shown);
      const file = openSync(SERVICE_LOG, "r");
      try {
        readSync(file, buffer, 0, buffer.length, shown);
      } finally {
        closeSync(file);
      }
      shown = size;
      process.stdout.write(buffer);
    };
    while (!existsSync(code)) {
      if (!processRunning(runner)) {
        yield* Effect.sleep("200 millis");
        if (existsSync(code)) break;
        show();
        return yield* Effect.fail(userError(`process ${runner} ended without saying how pots ${args.join(" ")} went; see ${SERVICE_LOG}`));
      }
      show();
      yield* Effect.sleep("500 millis");
    }
    show();
    const status = Number(readFileSync(code, "utf8"));
    rmSync(code, { force: true });
    if (status !== 0) return yield* Effect.fail(userError(`pots ${args.join(" ")} failed (exit code ${status})`));
    return true;
  });

export interface BeforeRestart {
  readonly pid: number | undefined;
  readonly service: ServiceManager;
  readonly errors: ReadonlyMap<string, string>;
}

export function beforeRestart(service: ServiceManager): BeforeRestart {
  const errors = new Map<string, string>();
  for (const id of listBots()) {
    const { mark } = botError(id);
    if (mark !== undefined) errors.set(id, mark);
  }
  return { pid: runningGateway(), service, errors };
}

export const restarted = (before: BeforeRestart, done = "Restarted", wait = GATEWAY_START_WAIT_MS) =>
  Effect.gen(function* () {
    const deadline = Date.now() + wait;
    const logs = "pots service logs";
    const checked = new Map<number, boolean>();
    const live = Effect.gen(function* () {
      let found = runningGateway(checked);
      while (found === undefined || found === before.pid) {
        if (Date.now() > deadline) return yield* Effect.fail(userError(before.service.whyNothingRuns?.(wait / 1000) ?? `the gateway of ${POTS_HOME} did not start again within ${wait / 1000} seconds; see ${logs}`));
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
        const status = Option.flatten(yield* Effect.option(control(id, "GET", "/status")).pipe(Effect.timeoutOption(Math.min(2_000, left))));
        if (Option.isSome(status)) running.set(id, (status.value as { version?: string }).version);
        else {
          const error = botError(id);
          if (error.mark !== undefined && error.mark !== before.errors.get(id)) failed.set(id, error.reason);
        }
      }
      if ((running.size + failed.size === bots.length || Date.now() > deadline) && runningGateway(checked) === pid) break;
      yield* Effect.sleep("500 millis");
    }
    const version = [...running.values()].find(Boolean);
    const runs = `${done}: ${version ? `Pots ${version}` : "the gateway"} runs as process ${pid}`;
    const onlyNow = before.service.runsOnlyNow?.();
    if (bots.length === 0) return [`${runs}, with no bots yet. pots init makes one.`, ...(onlyNow ? [onlyNow] : [])].join("\n");
    const named = [...running.keys()];
    const lines = [`${runs} with ${named.length === bots.length ? "" : `${named.length} of `}${bots.length} bot${bots.length === 1 ? "" : "s"}${named.length > 0 ? `: ${named.join(", ")}` : ""}.`];
    for (const id of bots) {
      if (running.has(id)) continue;
      lines.push(`${id} is not running: ${failed.get(id) ?? `it did not answer within ${wait / 1000} seconds`}.`);
    }
    if (named.length < bots.length) lines.push(`See ${logs}.`);
    if (onlyNow) lines.push(onlyNow);
    return lines.join("\n");
  });

export const sayIfOnlyNow = (service: ServiceManager) =>
  Effect.suspend(() => {
    const onlyNow = service.runsOnlyNow?.();
    return onlyNow ? Console.log(onlyNow) : Effect.void;
  });

const askForSystemProxy = (asks: boolean) =>
  Effect.gen(function* () {
    const found = systemProxy();
    if (found === undefined) return undefined;
    const settings = yield* Effect.promise(async () => (await import("../agent/models.ts")).piSettings());
    if (proxyOf({ https_proxy: settings().getGlobalSettings().httpProxy }) === found) return undefined;
    const w = words();
    if (asks) return (yield* Prompt.run(Prompt.Confirm({ message: w.useSystemProxy(found), initial: true, label: { confirm: w.yes, deny: w.no } }))) ? found : undefined;
    yield* Console.log(w.systemProxyNotUsed(found, setProxyCommand(found)));
    return undefined;
  });

export const takeProxy = (asks: boolean) =>
  Effect.gen(function* () {
    if (process.env.POTS_BOT !== undefined) return;
    const past = pastProxy(process.env);
    if (past.includes("*")) return;
    const proxy = proxyOf(process.env) ?? (yield* askForSystemProxy(asks));
    if (!proxy) return;
    if (!usable(proxy)) return yield* Console.log(words().proxyNotUsable(withoutLogin(proxy)));
    const saved = yield* Effect.tryPromise({
      try: async () => (await import("../agent/models.ts")).keepPiProxy(proxy),
      catch: (error) => userError(error instanceof Error ? error.message : String(error)),
    });
    if (saved === undefined) return;
    const w = words();
    if (saved.outcome === "invalid-json") return yield* Console.error(w.proxyNotKept(saved.file, w.proxySettingsInvalid));
    if (saved.outcome === "access-denied") return yield* Console.error(w.proxyNotKept(saved.file, w.proxySettingsDenied));
    if (saved.outcome === "unavailable") return yield* Console.error(w.proxyNotKept(saved.file, w.proxySettingsUnavailable(saved.code)));
    yield* Console.log(w.proxyKept(withoutLogin(proxy), saved.file));
    if (past.length > 0) yield* Console.log(words().noProxyNotKept(past.join(", ")));
    if (runningGateway() === undefined) return;
    const service = yield* Service;
    if (!service.installed()) return yield* Console.log(words().proxyNeedsRestart);
    const before = beforeRestart(service);
    yield* service.restart();
    yield* Console.log(words().serviceStarting);
    yield* restarted(before);
    yield* sayIfOnlyNow(service);
  });

export const sayIfItStopsAtLogout = Effect.suspend(() => {
  const command = lingerCommand();
  return command === undefined ? Effect.void : Console.log(words().stopsAtLogout(command));
});

export const layer = Layer.succeed(Service, process.platform === "darwin" ? launchdManager() : process.platform === "win32" ? windowsManager() : systemdManager());
