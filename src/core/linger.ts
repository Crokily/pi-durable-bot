import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, join } from "node:path";

export const USER_UNIT = join(homedir(), ".config/systemd/user/pots.service");

/**
 * Without lingering, systemd starts a user's services at the first login and stops them after the last logout.
 * https://www.freedesktop.org/software/systemd/man/latest/loginctl.html#enable-linger%20USER%E2%80%A6
 */
export function lingerCommand(): string | undefined {
  if (process.platform !== "linux" || !existsSync(USER_UNIT)) return undefined;
  const user = userInfo().username;
  if (lingers(user)) return undefined;
  const command = `loginctl enable-linger ${user}`;
  return hasSudo() ? `sudo ${command}` : `su -c "${command}"`;
}

function lingers(user: string): boolean {
  try {
    return execFileSync("loginctl", ["show-user", user, "--property=Linger", "--value"], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim() === "yes";
  } catch {
    return false;
  }
}

const hasSudo = () => (process.env.PATH ?? "").split(delimiter).some((dir) => dir && existsSync(join(dir, "sudo")));
