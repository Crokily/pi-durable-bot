import { realpathSync } from "node:fs";
import { Command } from "effect/cli";
import { notOffered, piModule } from "../agent/models.ts";
import { botPaths } from "../bot/definition.ts";
import { botDir, listBots } from "./control.ts";

interface McpCli {
  runMcpCommand(args: string[], options: { cwd: string; agentDir: string; log: (line: string) => void; error: (line: string) => void }): Promise<number>;
}

function isBotWorkspace(dir: string): boolean {
  const real = (path: string) => {
    try {
      return realpathSync.native(path);
    } catch {
      return undefined;
    }
  };
  const here = real(dir);
  return here !== undefined && listBots().some((id) => real(botPaths(botDir(id)).workspace) === here);
}

export const mcpCommand = Command.make("mcp").pipe(
  Command.withDescription("Add, remove and list MCP servers, and sign in to them, as pi mcp does. pots mcp --help shows how."),
);

export async function runMcp(args: string[]): Promise<never> {
  const [{ getAgentDir, ProjectTrustStore }, { runMcpCommand }] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
    import(piModule("./extensions/mcp/cli.js")) as Promise<McpCli>,
  ]);
  const cwd = process.cwd();
  /*
   * pi mcp reads a project's .pi/mcp.json only when ProjectTrustStore trusts the folder:
   * https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/extensions/mcp/cli.ts#L240-L245
   */
  if (isBotWorkspace(cwd)) {
    const get = ProjectTrustStore.prototype.get;
    ProjectTrustStore.prototype.get = function (dir) {
      return dir === cwd ? true : get.call(this, dir);
    };
  }
  const hidden = (provider: string) => `the pi login "${provider}", which Pots does not offer`;
  const inPotsWords = (line: string) =>
    line
      .replaceAll(/\bpi mcp\b/g, "pots mcp")
      .replace(/ Run "pi auth login ([^"]+)"\.$/, (_, provider: string) => ` Sign in to it with ${notOffered(provider) ? hidden(provider) : `"pots login" (provider ${provider})`}.`)
      .replace(/ Run "pi auth logout [^"]+"\.$/, " pots mcp logout does not sign out of it.")
      .replace(/^(\s*sign in with: )\/login (\S+) in pi$/, (_, start: string, provider: string) => `${start}${notOffered(provider) ? hidden(provider) : `pots login (provider ${provider})`}`);
  const code = await runMcpCommand(args, {
    cwd,
    agentDir: getAgentDir(),
    log: (line) => console.log(inPotsWords(line)),
    error: (line) => console.error(inPotsWords(line)),
  });
  await Promise.all([process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => stream.write("", () => resolve()))));
  process.exit(code);
}
