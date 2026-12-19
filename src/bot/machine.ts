import { execFile } from "node:child_process";
import { arch, hostname, release, userInfo } from "node:os";
import { promisify } from "node:util";

export interface Machine {
  os: string;
  hostname: string;
  user: string;
  shell: string;
}

export async function describeMachine(): Promise<Machine> {
  const platform = process.platform;
  const macOS = platform === "darwin" ? await run("sw_vers", ["-productVersion"]) : undefined;
  const os =
    platform === "darwin"
      ? `macOS ${macOS ?? release()}`
      : platform === "win32"
        ? `Windows ${release()}`
        : `${platform === "linux" ? "Linux" : platform} ${release()}`;
  return {
    os: `${os} (${arch()})`,
    hostname: hostname(),
    user: userInfo().username,
    shell: platform === "win32" ? "Git Bash (Windows paths also work, for example C:/Users)" : "bash",
  };
}

const execFileAsync = promisify(execFile);

async function run(command: string, args: string[]): Promise<string | undefined> {
  try {
    return (await execFileAsync(command, args, { encoding: "utf8", timeout: 5_000 })).stdout.trim();
  } catch {
    return undefined;
  }
}
