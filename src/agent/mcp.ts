import { createHash } from "node:crypto";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ImageContent, Models, TextContent } from "@earendil-works/pi-ai";
import type { LoadedMcpConfig, McpExposure, McpServerConfig, McpServerEntry } from "@earendil-works/pi-coding-agent";
import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { piModule } from "./models.ts";

const DISCOVERY = /\b(api\s*\(|(searchTools|describeNamespace|describeTool|ALL_TOOLS)\b)/;
const MCP_EXTENSION = "mcp:";
const RESOURCES = "mcp";
const RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

// pi-coding-agent does not export these MCP modules: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/package.json#L14-L22

interface PiMcpServerConnection {
  readonly name: string;
  readonly state: "connecting" | "connected" | "disconnected" | "needs-auth" | "failed" | "closed";
  readonly error: string | undefined;
  readonly tools: readonly { readonly name: string }[];
  readonly hasResources: boolean;
  readonly instructions: string | undefined;
  readonly timeoutMs: number;
  readonly oauthUrl: string | undefined;
  getClient(): Promise<unknown>;
  reconnect(): Promise<void>;
  close(): Promise<void>;
}

interface PiTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: object;
  readonly outputSchema?: object;
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
  ): Promise<{ content: (TextContent | ImageContent)[]; structuredContent?: unknown; isError?: boolean }>;
}

interface Credentials {
  tokens(name: string, serverUrl: string): unknown;
}

interface Pi {
  getAgentDir(): string;
  loadMcpConfig(options: { agentDir: string; cwd: string; projectTrusted: boolean }): LoadedMcpConfig;
  getMcpToolExposure(config: McpServerConfig, tool: string): McpExposure;
  mcpNamespace(server: string): string;
  mcpServerSummary(description: string | undefined, instructions: string | undefined): string;
  createMcpToolName(server: string, tool: string, isTaken?: (name: string) => boolean): string;
  createMcpToolDefinition(options: {
    server: string;
    tool: { readonly name: string };
    name: string;
    exposure: McpExposure;
    namespace: { name: string };
    timeoutMs: number;
    getClient: () => Promise<PiMcpServerConnection>;
    readableResources?: () => boolean;
  }): PiTool;
  createMcpResourceToolDefinitions(options: { exposure: McpExposure; servers: () => readonly PiMcpServerConnection[] }): PiTool[];
}

interface Runtime {
  McpServerConnection: new (options: {
    entry: McpServerEntry;
    cwd: string;
    createTransport: (entry: McpServerEntry, cwd: string, authProvider: unknown) => unknown;
    credentials: Credentials;
    providerToken: (provider: string) => Promise<string | undefined>;
    onTools: (connection: PiMcpServerConnection) => void;
    onChange: (connection: PiMcpServerConnection) => void;
    log: unknown;
  }) => PiMcpServerConnection;
  createDefaultTransport(entry: McpServerEntry, cwd: string, authProvider: unknown): unknown;
  McpOAuthCredentialStore: new () => Credentials;
  McpServerLog: new (path: string) => unknown;
  StdioTransport: new (options: { env?: Record<string, string>; inheritEnv?: boolean }) => unknown;
}

async function loadPi(): Promise<Pi> {
  const [{ getAgentDir }, { createMcpToolName, mcpNamespace, mcpServerSummary }, config, servers, tools, resources, extension] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
    import("@earendil-works/pi-mcp"),
    import(piModule("./extensions/mcp/config.js")),
    import(piModule("./core/mcp-servers.js")),
    import(piModule("./extensions/mcp/tools.js")),
    import(piModule("./extensions/mcp/resources.js")),
    import(piModule("./extensions/mcp/index.js")),
  ]);
  return { getAgentDir, createMcpToolName, mcpNamespace, mcpServerSummary, ...config, ...servers, ...tools, ...resources, ...extension } as Pi;
}

async function loadRuntime(): Promise<Runtime> {
  const [runtime, { StdioTransport }] = await Promise.all([import(piModule("./extensions/mcp/runtime.js")), import("@earendil-works/pi-mcp")]);
  return { ...runtime, StdioTransport } as Runtime;
}

export interface McpOptions {
  cwd: string;
  projectTrusted: () => boolean;
  env: NodeJS.ProcessEnv;
  models: Models;
  seen?: SeenStore;
  mask?: (text: string) => string;
  log: (message: string, data?: Record<string, unknown>) => void;
}

export interface Seen {
  entry: string;
  instructions?: string;
}

interface SeenStore {
  load(): Promise<Readonly<Record<string, Seen>>>;
  save(seen: Readonly<Record<string, Seen>>): Promise<void>;
}

interface Server {
  entry: McpServerEntry;
  key: string;
  connection?: PiMcpServerConnection;
  ready?: Promise<void>;
  signIn?: string;
  logged?: string;
  stopped?: boolean;
  connected?: boolean;
}

const enabled = (entry: McpServerEntry) => entry.config.enabled !== false;
const comparable = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
const keyOf = (entry: McpServerEntry) => JSON.stringify([entry.source, entry.scope, entry.override, entry.config]);
const digest = (key: string) => createHash("sha256").update(key).digest("hex");
const MAX_SUMMARY_CHARS = 250;

function shorten(text: string, max: number): string {
  const characters = [...text];
  return characters.length <= max ? text : `${characters.slice(0, max - 1).join("").trimEnd()}…`;
}

function allHidden(config: McpServerConfig): boolean {
  return config.exposure === "hidden" && Object.values(config.toolExposure ?? {}).every((exposure) => exposure === "hidden");
}


function scriptTool(tool: PiTool): ToolRegistration {
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    ...(tool.outputSchema ? { structuredOutputSchema: tool.outputSchema } : {}),
    callers: ["tools"],
    deferred: true,
    replay: "unsafe",
    execute: async (args, api, context) => {
      const result = await tool.execute(api.callId, args, context.abortSignal);
      return {
        output: result.content,
        ...(tool.outputSchema && result.structuredContent !== undefined ? { structuredOutput: result.structuredContent as JsonValue } : {}),
        ...(result.isError ? { isError: true } : {}),
      };
    },
  });
}

export class Mcp {
  readonly #options: McpOptions;
  readonly #pi: Pi;
  readonly #servers = new Map<string, Server>();
  readonly #tools = new Map<string, readonly ToolRegistration[]>();
  #resourceTools: readonly ToolRegistration[] = [];
  #extensions: readonly Extension[] = [defineExtension({ name: RESOURCES })];
  readonly #listeners = new Set<() => void>();
  #runtime: Promise<Runtime> | undefined;
  #credentials: Credentials | undefined;
  #serverLog: unknown;
  #errors = "";
  readonly #closing = new Set<Promise<unknown>>();
  #closed = false;
  readonly #seen: Map<string, Seen>;
  #saving: Promise<void> = Promise.resolve();

  private constructor(options: McpOptions, pi: Pi, seen: Readonly<Record<string, Seen>>) {
    this.#options = options;
    this.#pi = pi;
    this.#seen = new Map(Object.entries(seen));
  }

  static async open(options: McpOptions): Promise<Mcp> {
    const seen = options.seen
      ? await options.seen.load().catch((error: unknown) => {
          options.log("could not read what the MCP servers sent before", { error: String(error) });
          return {};
        })
      : {};
    const mcp = new Mcp(options, await loadPi(), seen);
    mcp.reload();
    return mcp;
  }

  extensions(): readonly Extension[] {
    return this.#extensions;
  }

  onChange(listener: () => void): void {
    this.#listeners.add(listener);
  }

  reload(): void {
    if (this.#closed) return;
    const pi = this.#pi;
    let loaded: LoadedMcpConfig;
    try {
      loaded = pi.loadMcpConfig({ agentDir: pi.getAgentDir(), cwd: this.#options.cwd, projectTrusted: this.#options.projectTrusted() });
    } catch (error) {
      this.#options.log("could not read mcp.json", { error: String(error) });
      return;
    }
    const errors = loaded.errors.join("\n");
    if (errors !== this.#errors && errors) this.#options.log("mcp.json has errors", { errors });
    this.#errors = errors;
    const next = new Map(loaded.servers.map((entry) => [entry.name, entry]));
    const gone = [...this.#seen.keys()].filter((name) => !next.has(name));
    for (const name of gone) this.#seen.delete(name);
    if (gone.length > 0) this.#save();
    let changed = false;
    for (const [name, server] of this.#servers) {
      const entry = next.get(name);
      if (entry && keyOf(entry) === server.key) continue;
      this.#stop(server);
      changed = true;
    }
    for (const entry of loaded.servers) {
      if (this.#servers.has(entry.name)) continue;
      const server: Server = { entry, key: keyOf(entry) };
      this.#servers.set(entry.name, server);
      if (enabled(entry)) this.#start(server);
      changed = true;
    }
    this.#reconnectSignedIn();
    if (changed) this.#changed();
  }

  async ready(code: string, signal: AbortSignal | undefined): Promise<boolean> {
    const words = DISCOVERY.test(code) ? undefined : (code.match(/\w+(?:\s*\.\s*\w+)*/g) ?? []).map((chain) => comparable(chain.replace(/\s*\.\s*/g, "__")));
    const resources = [...RESOURCE_TOOLS].flatMap((tool) => [comparable(tool), `tools${comparable(tool)}`]);
    const all = words === undefined || words.some((word) => resources.includes(word));
    const waiting = [...this.#servers.values()].filter((server) => {
      if (!server.ready || !enabled(server.entry)) return false;
      const namespace = comparable(this.#pi.mcpNamespace(server.entry.name));
      return all || words.some((word) => word.includes(namespace));
    });
    if (waiting.length === 0) return false;
    const connected = Promise.all(waiting.map((server) => server.ready));
    if (!signal) {
      await connected;
      return true;
    }
    let onAbort = () => {};
    const aborted = new Promise<void>((resolve) => (onAbort = resolve));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    try {
      await Promise.race([connected, aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    return true;
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const server of this.#servers.values()) this.#stop(server);
    await Promise.allSettled([...this.#closing, this.#saving]);
  }

  #save(): void {
    const store = this.#options.seen;
    if (!store) return;
    const seen = Object.fromEntries(this.#seen);
    this.#saving = this.#saving
      .then(() => store.save(seen))
      .catch((error: unknown) => this.#options.log("could not keep what the MCP servers sent", { error: String(error) }));
  }

  #instructions(server: Server): string | undefined {
    if (server.connected) {
      const sent = server.connection?.instructions?.trim();
      return sent ? (this.#options.mask?.(sent) ?? sent) : undefined;
    }
    const seen = this.#seen.get(server.entry.name);
    return seen?.entry === digest(server.key) ? seen.instructions : undefined;
  }

  #start(server: Server): void {
    server.ready = (async () => {
      const runtime = await (this.#runtime ??= loadRuntime());
      if (server.stopped) return;
      this.#credentials ??= new runtime.McpOAuthCredentialStore();
      this.#serverLog ??= new runtime.McpServerLog(join(this.#pi.getAgentDir(), "mcp.log"));
      const connection = new runtime.McpServerConnection({
        entry: server.entry,
        cwd: this.#options.cwd,
        createTransport: (entry, cwd, authProvider) => this.#transport(runtime, entry, cwd, authProvider),
        credentials: this.#credentials,
        providerToken: async (provider) => {
          try {
            return (await this.#options.models.getAuth(provider))?.auth.apiKey;
          } catch {
            return undefined;
          }
        },
        log: this.#serverLog,
        onTools: (current) => {
          if (!server.stopped) this.#register(server, current);
        },
        onChange: (current) => {
          if (!server.stopped) this.#stateChanged(server, current);
        },
      });
      server.connection = connection;
      await connection.getClient().catch(() => undefined);
    })().catch((error: unknown) => this.#options.log("could not start the MCP server", { server: server.entry.name, error: String(error) }));
  }

  #transport(runtime: Runtime, entry: McpServerEntry, cwd: string, authProvider: unknown): unknown {
    const transport = runtime.createDefaultTransport(entry, cwd, authProvider);
    if ("url" in entry.config) return transport;
    const options = (transport as { options: { env?: Record<string, string> } }).options;
    const base = Object.fromEntries(Object.entries(this.#options.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    return new runtime.StdioTransport({ ...options, env: { ...base, ...options.env }, inheritEnv: false });
  }

  #stop(server: Server): void {
    server.stopped = true;
    this.#servers.delete(server.entry.name);
    this.#tools.delete(server.entry.name);
    const closing = Promise.allSettled([server.ready, server.connection?.close()]);
    this.#closing.add(closing);
    void closing.finally(() => this.#closing.delete(closing));
  }

  #register(server: Server, connection: PiMcpServerConnection): void {
    const pi = this.#pi;
    const name = server.entry.name;
    const plain = [...new Set(connection.tools.map((tool) => tool.name))].map((tool) => pi.createMcpToolName(name, tool));
    const taken = new Set<string>();
    const tools = connection.tools.flatMap((tool) => {
      if (pi.getMcpToolExposure(server.entry.config, tool.name) === "hidden") return [];
      const toolName = pi.createMcpToolName(name, tool.name, (candidate) => taken.has(candidate) || plain.indexOf(candidate) !== plain.lastIndexOf(candidate));
      taken.add(toolName);
      const definition = pi.createMcpToolDefinition({
        server: name,
        tool,
        name: toolName,
        exposure: "codemode",
        namespace: { name: pi.mcpNamespace(name) },
        timeoutMs: connection.timeoutMs,
        getClient: async () => this.#client(name, tool.name),
        readableResources: () => this.#resourceServers().some((each) => each.name === name),
      });
      return [scriptTool(definition)];
    });
    this.#tools.set(name, tools);
    server.connected = true;
    const instructions = this.#instructions(server);
    const seen: Seen = { entry: digest(server.key), ...(instructions ? { instructions } : {}) };
    const before = this.#seen.get(name);
    if (before?.entry !== seen.entry || before.instructions !== seen.instructions) {
      this.#seen.set(name, seen);
      this.#save();
    }
    this.#changed();
  }

  #client(server: string, tool: string): PiMcpServerConnection {
    const current = this.#servers.get(server);
    if (!current || !enabled(current.entry)) throw new Error(`MCP server "${server}" is disabled.`);
    const connection = current.connection;
    if (!connection) throw new Error(`MCP server "${server}" is still starting.`);
    if (
      this.#pi.getMcpToolExposure(current.entry.config, tool) === "hidden" ||
      (connection.state === "connected" && !connection.tools.some((offered) => offered.name === tool))
    ) {
      throw new Error(`MCP tool "${server}/${tool}" is no longer available.`);
    }
    return connection;
  }

  #resourceServers(): PiMcpServerConnection[] {
    return [...this.#servers.values()].flatMap((server) =>
      server.connection?.hasResources && enabled(server.entry) && server.entry.config.exposure !== "hidden" ? [server.connection] : [],
    );
  }

  #stateChanged(server: Server, connection: PiMcpServerConnection): void {
    if (connection.state !== "needs-auth") server.signIn = undefined;
    else server.signIn ??= this.#storedSignIn(connection);
    const problem = connection.state === "needs-auth" || connection.state === "failed" ? connection.state : undefined;
    if (problem && server.logged !== problem) {
      this.#options.log("MCP server not connected", { server: server.entry.name, state: problem, ...(connection.error ? { error: connection.error } : {}) });
    }
    server.logged = problem;
    if (connection.state === "connected" && connection.hasResources && this.#resourceTools.length === 0) this.#changed();
  }

  #storedSignIn(connection: PiMcpServerConnection): string {
    const url = connection.oauthUrl;
    return url && this.#credentials ? JSON.stringify(this.#credentials.tokens(connection.name, url) ?? null) : "null";
  }

  #reconnectSignedIn(): void {
    for (const server of this.#servers.values()) {
      const connection = server.connection;
      if (!connection || server.signIn === undefined || this.#storedSignIn(connection) === server.signIn) continue;
      server.signIn = undefined;
      const previous = server.ready;
      server.ready = (async () => {
        await previous;
        await connection.reconnect().catch(() => undefined);
      })();
    }
  }

  #changed(): void {
    const withResources = this.#resourceServers().length > 0;
    if (withResources !== this.#resourceTools.length > 0) {
      this.#resourceTools = withResources
        ? this.#pi.createMcpResourceToolDefinitions({ exposure: "codemode", servers: () => this.#resourceServers() }).map(scriptTool)
        : [];
    }
    const servers = [...this.#servers.values()].filter((server) => enabled(server.entry) && !allHidden(server.entry.config));
    this.#extensions = [
      ...servers.map((server) => {
        const name = server.entry.name;
        const description = server.entry.config.description?.trim();
        const sent = this.#instructions(server);
        const summary = shorten(this.#pi.mcpServerSummary(description, sent).trim(), MAX_SUMMARY_CHARS);
        const instructions = [description && description !== summary ? description : undefined, sent].filter(Boolean).join("\n\n");
        // As in pi, describeNamespace("<server>") finds mcp__<server>: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/extensions/mcp/index.ts#L261-L263
        // pi-codemode's discovery reads namespace.aliases: https://github.com/earendil-works/pi/blob/v1.10.0/packages/codemode/src/discovery.ts#L159
        const namespace = {
          name: this.#pi.mcpNamespace(name),
          aliases: [name],
          description: summary || `The tools of the MCP server "${name}".`,
          ...(instructions ? { instructions } : {}),
        };
        return defineExtension({ name: `${MCP_EXTENSION}${name}`, namespace, tools: this.#tools.get(name) ?? [] });
      }),
      defineExtension({ name: RESOURCES, tools: this.#resourceTools }),
    ];
    for (const listener of this.#listeners) listener();
  }
}
