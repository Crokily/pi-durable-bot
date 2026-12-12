import { createHash } from "node:crypto";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ImageContent, Models, TextContent } from "@earendil-works/pi-ai";
import type { LoadedMcpConfig, McpExposure, McpServerConfig, McpServerEntry } from "@earendil-works/pi-coding-agent";
import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { piModule } from "./models.ts";

// MCP servers, through pi's own MCP support: pi's mcp.json (~/.pi/agent/mcp.json, and .pi/mcp.json in the bot's working
// directory), pi's connections and sign-ins (tokens in ~/.pi/agent/mcp-auth.json), and pi's adapters of server tools.
// pi's MCP extension is written for a pi session, so its parts are joined here for pi-durable: every server tool is a
// tool that only codemode scripts call and that the codemode section does not list, as with pi's default exposure. So
// the tools declared to the model and the system prompt stay the same while servers connect. Each server is an
// extension of its own whose namespace (mcp__<server>) groups its tools for scripts, as pi's namespaces do. One set of
// connections per bot serves its main agent and all its children.

/** Script globals that list or look up tools, so a script that uses one may call any tool (pi's codemode tool). */
const DISCOVERY = /\b(api\s*\(|(searchTools|describeNamespace|describeTool|ALL_TOOLS)\b)/;
/** The names of the servers' extensions: this prefix and the server's name. */
const MCP_EXTENSION = "mcp:";
/** The extension with pi's resource tools. It has the name of the one extension that had all MCP tools before pi 1.6. */
const RESOURCES = "mcp";
/** pi's resource tools, which reach every server with resources. */
const RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

// ---- pi's MCP parts, from modules pi-coding-agent does not export. Check them when pi is upgraded. ----

/** pi's McpServerConnection: one configured server, which reconnects when a call finds the connection gone. */
interface Connection {
  readonly name: string;
  readonly state: "connecting" | "connected" | "disconnected" | "needs-auth" | "failed" | "closed";
  readonly error: string | undefined;
  readonly tools: readonly { readonly name: string }[];
  readonly hasResources: boolean;
  readonly instructions: string | undefined;
  readonly timeoutMs: number;
  /** The server URL when it signs in with OAuth. */
  readonly oauthUrl: string | undefined;
  getClient(): Promise<unknown>;
  reconnect(): Promise<void>;
  close(): Promise<void>;
}

/** A tool as pi's MCP extension defines it for a pi session. */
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
    getClient: () => Promise<Connection>;
    readableResources?: () => boolean;
  }): PiTool;
  createMcpResourceToolDefinitions(options: { exposure: McpExposure; servers: () => readonly Connection[] }): PiTool[];
}

/** The part that talks to servers, loaded when the first server connects, as in pi. */
interface Runtime {
  McpServerConnection: new (options: {
    entry: McpServerEntry;
    cwd: string;
    createTransport: (entry: McpServerEntry, cwd: string, authProvider: unknown) => unknown;
    credentials: Credentials;
    providerToken: (provider: string) => Promise<string | undefined>;
    onTools: (connection: Connection) => void;
    onChange: (connection: Connection) => void;
    log: unknown;
  }) => Connection;
  createDefaultTransport(entry: McpServerEntry, cwd: string, authProvider: unknown): unknown;
  McpOAuthCredentialStore: new () => Credentials;
  McpServerLog: new (path: string) => unknown;
  /** pi-mcp's stdio transport. */
  StdioTransport: new (options: { env?: Record<string, string>; inheritEnv?: boolean }) => unknown;
}

async function loadPi(): Promise<Pi> {
  // pi-mcp has pi's tool names (createMcpToolName, mcpNamespace) since pi 1.5.1.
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

// ---- The servers of one bot ----

export interface McpOptions {
  /** The bot's working directory: its .pi/mcp.json is the project's, and stdio servers start in it. */
  cwd: string;
  /** Whether pi trusts the working directory, as for its skills; only then its .pi/mcp.json counts. */
  projectTrusted: () => boolean;
  /**
   * The environment of stdio servers: the bash tool's, without the screen's variables, so that on Linux a server, like
   * bash, reaches the screen only through the screen tool and its lease.
   */
  env: NodeJS.ProcessEnv;
  /** pi's model layer, for servers that send the token of a pi login (auth.provider). */
  models: Models;
  /**
   * What each server sent when it last connected, kept by the bot across restarts in its own storage. Until a server
   * connects again, the codemode section shows it as it did then, so a restart does not change the section twice.
   */
  seen?: SeenStore;
  /** The bot's masking of known secrets, for what servers send before it goes into the prompt or the store. */
  mask?: (text: string) => string;
  log: (message: string, data?: Record<string, unknown>) => void;
}

/** A server as it was when it last connected: its mcp.json entry (a hash, never the entry, which can hold a token) and its instructions. */
export interface Seen {
  entry: string;
  instructions?: string;
}

/** Where the bot keeps what its servers sent: all of them at once, by server name. */
interface SeenStore {
  load(): Promise<Readonly<Record<string, Seen>>>;
  save(seen: Readonly<Record<string, Seen>>): Promise<void>;
}

interface Server {
  entry: McpServerEntry;
  /** The entry as mcp.json gave it, to see a change. */
  key: string;
  connection?: Connection;
  /** Settles when the latest connection attempt connected or failed. */
  ready?: Promise<void>;
  /** The stored sign-in when the server came to need one; a sign-in by pots mcp login changes it. */
  signIn?: string;
  /** The state last logged, so each problem is logged once. */
  logged?: string;
  stopped?: boolean;
  /** Whether its connection connected in this process: then its instructions are the connection's, not the ones kept. */
  connected?: boolean;
}

const enabled = (entry: McpServerEntry) => entry.config.enabled !== false;
/** A name without case and punctuation, as code mode compares the names of tools and namespaces. */
const comparable = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
const keyOf = (entry: McpServerEntry) => JSON.stringify([entry.source, entry.scope, entry.override, entry.config]);
const digest = (key: string) => createHash("sha256").update(key).digest("hex");
/** Characters of a server's summary in the codemode section, as pi allows there. */
const MAX_SUMMARY_CHARS = 250;

function shorten(text: string, max: number): string {
  const characters = [...text];
  return characters.length <= max ? text : `${characters.slice(0, max - 1).join("").trimEnd()}…`;
}

/** Whether every tool of the server is hidden: its exposure and every per-tool exposure. */
function allHidden(config: McpServerConfig): boolean {
  return config.exposure === "hidden" && Object.values(config.toolExposure ?? {}).every((exposure) => exposure === "hidden");
}


/** A tool of pi's MCP extension as a pi-durable tool that only scripts call and that the codemode section leaves out. */
function scriptTool(tool: PiTool): ToolRegistration {
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    ...(tool.outputSchema ? { structuredOutputSchema: tool.outputSchema } : {}),
    callers: ["tools"],
    deferred: true,
    // A call cut off by a crash may have acted on the server already: the script gets an error instead of a second call.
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

/**
 * The MCP servers of one bot, from pi's mcp.json, read again before each request: a server added, removed or changed
 * there connects, goes or reconnects from the bot's next wake, and a server that needed a sign-in is used from the next
 * request after `pots mcp login`. `extensions()` holds the servers' tools; they change as servers come, go and connect.
 */
export class Mcp {
  readonly #options: McpOptions;
  readonly #pi: Pi;
  readonly #servers = new Map<string, Server>();
  /** The tools of each server, as their connection offers them. */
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
  /** What each server sent when it last connected, as kept across restarts. */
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

  /**
   * One extension per enabled server, with the server's namespace and tools (none before it connects), then the
   * extension with pi's resource tools. New ones after every change.
   */
  extensions(): readonly Extension[] {
    return this.#extensions;
  }

  /** Called after the servers' tools changed. */
  onChange(listener: () => void): void {
    this.#listeners.add(listener);
  }

  /**
   * Read mcp.json again: connect servers that are new, stop those that are gone, and reconnect those that changed.
   * Reconnect a server that needed a sign-in once its stored sign-in changed. Cheap when nothing changed.
   */
  reload(): void {
    if (this.#closed) return;
    const pi = this.#pi;
    let loaded: LoadedMcpConfig;
    try {
      loaded = pi.loadMcpConfig({ agentDir: pi.getAgentDir(), cwd: this.#options.cwd, projectTrusted: this.#options.projectTrusted() });
    } catch (error) {
      // The servers that run go on.
      this.#options.log("could not read mcp.json", { error: String(error) });
      return;
    }
    const errors = loaded.errors.join("\n");
    if (errors !== this.#errors && errors) this.#options.log("mcp.json has errors", { errors });
    this.#errors = errors;
    const next = new Map(loaded.servers.map((entry) => [entry.name, entry]));
    // A server taken out of mcp.json is forgotten.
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

  /**
   * Wait for the servers a script may call, as pi 1.9 did: those whose namespace (mcp__<server>) it names, or all of them
   * when it looks tools up or uses a resource tool. Returns whether it waited for any. As code mode resolves names, a
   * dotted chain is one name (`tools.mcp.docs.search` is `tools__mcp__docs__search`), and case and punctuation do not
   * count (`tools.MCP__Docs__search`). A resource tool counts by its whole name, so a variable such as
   * `readMcpResourceMetadata` does not make a script wait for every server.
   */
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

  /** Stop every server and wait until their processes and connections are closed, and what they sent is kept. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const server of this.#servers.values()) this.#stop(server);
    await Promise.allSettled([...this.#closing, this.#saving]);
  }

  /** Keep what the servers sent, after the writes before. */
  #save(): void {
    const store = this.#options.seen;
    if (!store) return;
    const seen = Object.fromEntries(this.#seen);
    this.#saving = this.#saving
      .then(() => store.save(seen))
      .catch((error: unknown) => this.#options.log("could not keep what the MCP servers sent", { error: String(error) }));
  }

  /**
   * The instructions of a server: its connection's once it connected in this process; before that, those it sent when
   * it last connected with the same mcp.json entry, as kept across restarts.
   */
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

  /** pi's transport, with a stdio server given the environment of the bot's bash instead of the gateway's. */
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

  /** The server's tools as its connection offers them now; as in pi, tools whose names clash get a hash. */
  #register(server: Server, connection: Connection): void {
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
    // Connected: what it sent now is kept for the next start.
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

  /** The connection for a call, found when the call runs: the server may have changed since the script started. */
  #client(server: string, tool: string): Connection {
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

  /** Enabled servers with resources whose exposure is not hidden: what the resource tools reach. */
  #resourceServers(): Connection[] {
    return [...this.#servers.values()].flatMap((server) =>
      server.connection?.hasResources && enabled(server.entry) && server.entry.config.exposure !== "hidden" ? [server.connection] : [],
    );
  }

  #stateChanged(server: Server, connection: Connection): void {
    // As in pi: a server that needs a sign-in is reconnected once its stored sign-in changes.
    if (connection.state !== "needs-auth") server.signIn = undefined;
    else server.signIn ??= this.#storedSignIn(connection);
    const problem = connection.state === "needs-auth" || connection.state === "failed" ? connection.state : undefined;
    if (problem && server.logged !== problem) {
      this.#options.log("MCP server not connected", { server: server.entry.name, state: problem, ...(connection.error ? { error: connection.error } : {}) });
    }
    server.logged = problem;
    // The resource tools come with the first server that has resources.
    if (connection.state === "connected" && connection.hasResources && this.#resourceTools.length === 0) this.#changed();
  }

  #storedSignIn(connection: Connection): string {
    const url = connection.oauthUrl;
    return url && this.#credentials ? JSON.stringify(this.#credentials.tokens(connection.name, url) ?? null) : "null";
  }

  /** Servers that needed a sign-in and whose stored sign-in changed since, for example by pots mcp login. */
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
    // A server whose every tool is hidden is not named to the model, as pi does not name it.
    const servers = [...this.#servers.values()].filter((server) => enabled(server.entry) && !allHidden(server.entry.config));
    this.#extensions = [
      ...servers.map((server) => {
        const name = server.entry.name;
        const description = server.entry.config.description?.trim();
        // Before the server connects, what it sent at its last connection, so a restart does not change the section.
        const sent = this.#instructions(server);
        // The codemode section lists each namespace with its description: pi's one-line summary of the server, as pi's
        // codemode section has it, so a long description does not go into every request. api() gives the rest.
        const summary = shorten(this.#pi.mcpServerSummary(description, sent).trim(), MAX_SUMMARY_CHARS);
        const instructions = [description && description !== summary ? description : undefined, sent].filter(Boolean).join("\n\n");
        // aliases: as in pi, describeNamespace("<server>") finds mcp__<server>. pi-durable passes them to code mode's
        // discovery as they are, though its type does not name them.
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
