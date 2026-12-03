import { ADMIN_TASK, adminTaskInstalled, isElevated, NOT_SET_UP, runAsAdmin, runThroughTask, serveRequests, setupAdmin } from "../windows/admin.ts";

// pots admin: a command as administrator on Windows, without Windows' prompt each time, as sudo without a password
// does on Linux. Its words go to the command as they are, so it does not go through the parser of the other commands.

export const ADMIN_HELP = `pots admin <command> [args...]   run a command as administrator, without Windows' prompt (Windows only)
pots admin --check                 whether pots admin works on this computer now; exit code 0 when it does
pots admin --setup                 make Windows' task that runs them; Windows asks once, on this computer's screen, and a person answers Yes

The command runs in the shell your bash runs (Git Bash), in this folder, with this environment, and without input.
Its output and exit code are the command's. A process that runs as administrator already runs the command itself.`;

export async function runAdmin(args: readonly string[]): Promise<void> {
  const [first] = args;
  if (first === undefined || first === "--help" || first === "-h") {
    console.log(ADMIN_HELP);
    return;
  }
  // The task's own process: run the requests waiting for it, only as administrator, as the task starts it.
  if (first === "--serve") {
    if (process.platform !== "win32" || !isElevated()) return fail("pots admin --serve runs only in Windows' task, as administrator.");
    await serveRequests();
    return;
  }
  if (process.platform !== "win32") return fail("pots admin is for Windows; on Linux and macOS, use sudo.");
  if (first === "--setup") {
    const result = await setupAdmin((line) => console.log(line));
    if (!result.ok) return fail(`pots admin is not set up: ${result.reason}.`);
    console.log(result.already ? `pots admin works already: Windows' task "${ADMIN_TASK}" runs commands as administrator.` : `Set up: Windows' task "${ADMIN_TASK}" runs pots admin's commands as administrator, without a prompt.`);
    return;
  }
  if (first === "--check") {
    if (isElevated()) {
      console.log("pots admin works: this process runs as administrator already, so it runs commands itself.");
      return;
    }
    if (!adminTaskInstalled()) return fail(NOT_SET_UP);
    let code: number;
    try {
      code = await runThroughTask(null, { out: () => {}, err: () => {} });
    } catch (error) {
      return fail(`pots admin does not work now: ${error instanceof Error ? error.message : String(error)}.`);
    }
    if (code !== 0) return fail(`pots admin does not work: Windows' task "${ADMIN_TASK}" runs, but not as administrator. pots admin --setup makes it again.`);
    console.log(`pots admin works: Windows' task "${ADMIN_TASK}" runs commands as administrator, without a prompt.`);
    return;
  }
  const command = first === "--" ? args.slice(1) : args;
  if (command.length === 0) return fail("pots admin: give a command to run");
  try {
    process.exitCode = await runAsAdmin(command);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}
