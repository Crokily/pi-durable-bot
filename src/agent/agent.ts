import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal, withTelemetry } from "@earendil-works/chord/context";
import type { AssistantMessage, ImageContent, Message, Models, TextContent, Usage } from "@earendil-works/pi-ai";
import { calculateCost } from "@earendil-works/pi-ai/models";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  configure,
  type Conversation,
  ConversationBusy,
  type ConversationDocToken,
  type ConversationId,
  type Cursor,
  createRegistry,
  DEFAULT_COMPACTION_POLICY,
  defineExtension,
  defineTool,
  type Extension,
  GenerationTask,
  Harness,
  hook,
  InboxDoc,
  type JsonObject,
  LiveDoc,
  type LiveState,
  type ModelRef,
  type Observer,
  type PromptInput,
  ROOT_CONVERSATION_ID,
  type SubmissionId,
  type TaskId,
  type ToolHooks,
  SystemEntry,
  section,
  type ToolRegistration,
  ToolTask,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { type SqliteDatabase, SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type BashExecution, createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { bool, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type { TelemetryCarrier, TelemetryContext, TelemetrySpan } from "@earendil-works/pi-telemetry";
import {
  age,
  type CallTask,
  type ChildActivity,
  type ChildCall,
  type ChildFailure,
  type ChildInfo,
  type ChildRecord,
  type ChildrenState,
  type ChildrenTools,
  Children,
  DEFAULT_CHILD_THINKING,
  THINKING_LEVELS,
  childActivity,
  childInfo,
  childrenExtension,
  describeActivity,
  descendants,
  endWaits,
  failureRequestId,
  keepAnswer,
  lastStep,
  PERSON_CAME,
  personWaits,
  WaitInterrupted,
} from "./children.ts";
import { BackgroundCommands, BackgroundCommandsDoc, type CommandRecord, type RunningCommand } from "./background.ts";
import type { KnownSecrets } from "../core/secrets.ts";
import { TIME_SCALE } from "../core/time.ts";
import { Availability, FIRST_GAP_MS, type Failing, MAX_GAP_MS, MODEL_BACK_ENTRY, priced, readFailing, readTries } from "./availability.ts";
import type { Codemode } from "./codemode.ts";
import type { Mcp } from "./mcp.ts";
import { deleteLeftForks, lastAnswer, type MemoryHost, MemoryPasses, readPaths, withAgeNote } from "./memory.ts";
import { modelRef, notOffered, POTS_IDENTITY, requireModel, within } from "./models.ts";
import type { CommandScopes } from "./scopes.ts";
import { NO_SCREEN, renderBusy, type Screen, ScreenLeases } from "./screen.ts";
import { CacheRetentions } from "./retention.ts";
import { ToolEnvironments } from "./tool-environment.ts";
import { CacheWarming, type CacheWarmingMode } from "./warming.ts";

const context = BACKGROUND_CONTEXT;

/** A tool of the pi CLI, as its public entry gives it. */
interface PiCliTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: object;
  execute(toolCallId: string, params: never, signal: AbortSignal | undefined, onUpdate: undefined, context: never): Promise<{ content: (TextContent | ImageContent)[] }>;
}

/**
 * pi's grep or find as a pi-durable tool. They search with ripgrep and fd, which pi downloads to ~/.pi/agent/bin when
 * the computer has none, skip what .gitignore lists, and cap their output. They only read, so a call cut off by a crash
 * runs again. Unlike bash, they run in the gateway's process, not in a systemd scope of their own.
 */
function searchTool(tool: PiCliTool): ToolRegistration {
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    replay: "safe",
    // Without pi's extension context, they search from the folder they were made with.
    execute: async (args, api, call) => ({ output: (await tool.execute(String(api.callId), args as never, call.abortSignal, undefined, undefined as never)).content }),
  });
}

/** A stopped child, with what its stop must end. */
interface Stop {
  id: string;
  title: string;
  conversationId: ConversationId;
  /** Those that have not ended yet. */
  live: readonly string[];
}

/**
 * What the agent's channel tools do. The bot provides them; the agent knows no platform. trace: the tool call's span,
 * so the gateway's spans for the action are part of it.
 */
interface AgentActions {
  send(to: string, text: string, sendId: string, trace?: TelemetrySpan): Promise<{ message: string; recovered?: boolean; repeated?: boolean }>;
  react(message: string, emoji: string, remove: boolean, trace?: TelemetrySpan): Promise<void>;
  call(channel: string, method: string, params: Record<string, unknown>, trace?: TelemetrySpan): Promise<unknown>;
}

/** pi's levels. A level the model does not have becomes the nearest one it has, at each request (pi-ai). */
export type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** The model ("provider/modelId") and thinking level a routine chose for its child; null or absent: the defaults. */
export interface RoutineChildChoice {
  model?: string | null;
  thinking?: string | null;
}

export interface Compaction {
  reserveTokens?: number;
  keepRecentTokens?: number;
  backgroundTokens?: number;
}

/** The bot's SQLite connection, pi-durable's. The gateway and the bot use it as `Sql`. */
export type Database = SqliteDatabase;

/** Open the bot's SQLite file. The one connection is shared: the agent's tables start with pi_, the others use it too. */
export function openDatabase(path: string): Promise<Database> {
  return openNodeSqliteDatabase(path);
}

export interface AgentOptions {
  database: Database;
  /** The secrets known on this computer: in every tool's output, they become [secret] before the model and the log get it. */
  secrets?: KnownSecrets;
  /** pi's model layer, from openModels(). */
  models: Models;
  /**
   * Pots' watch on the model requests of every bot in the process: wait times providers name, and the limits of a run
   * that waits for its model. Without it, one of the agent's own.
   */
  availability?: Availability;
  /**
   * The main conversation's model failed and is about to be asked again: the note the agent reads with that request,
   * and keeps after it when the model answers; undefined for none. now: the time the note says. dropped: the note was
   * not kept, as the request failed or its run was aborted, so what it told is still untold.
   */
  modelBack?: (failing: Failing, now: number) => Promise<{ text: string; dropped: () => void } | undefined>;
  /** pi's setting cacheWarming, read at each use: the prompt cache warming of the main agent and its children. Without it, none. */
  cacheWarming?: () => CacheWarmingMode;
  /** "provider/modelId". */
  model: string;
  thinking: Thinking;
  compaction: () => Compaction;
  workspace: string;
  /** Environment of bash commands, without the screen's variables. */
  shellEnv: NodeJS.ProcessEnv;
  /** Where each command of bash and screen runs in a systemd scope of its own; unset, commands run as pi-durable runs them. */
  scopes?: CommandScopes;
  /** The bot's screen for the screen tool, read at each call, and the bot as other agents see it when it holds a lease. */
  screen: {
    current(): Screen;
    /** The bot's folder. */
    bot: string;
    name(): string;
    /** The leases; by default the one store of this process. */
    leases?: ScreenLeases;
    /**
     * Before each screen command, once the agent holds the screen: what the computer does first, such as unlocking
     * the screen. A desktop page can take it meanwhile. A note for the agent comes before the command's output.
     */
    before?(held: () => boolean): Promise<string | undefined>;
  };
  /**
   * System prompt parts, rendered before each request in this order. pi-durable sends only the parts that changed, at
   * the end of the conversation, also a part in the middle that comes or goes; the model sees a new part after the
   * others until the page turns or pi compacts. So a new part goes at the end.
   */
  sections: readonly AgentSection[];
  /**
   * The children the main agent starts with the task tool, and those routines start. The main agent chooses each one's
   * model and thinking level; a child without a model of its own has the main model, also after it changes.
   */
  children: {
    /** How many children may work at once. */
    max(): number;
    /**
     * A child's system prompt parts. Those before the last pinned one stay the same for every child, so children share
     * the start of their requests. A pinned part keeps the text of the child's first request for its whole conversation.
     */
    sections: readonly AgentSection[];
    /** The place the main agent works on now, when it works on one: a new child works for it unless told otherwise. */
    place(): string | undefined;
    /** Where in a place the main agent works now, the message or thread, when it knows one: kept with a child for that place. */
    at?(place: string): string | undefined;
    /** Hand a child's failure to the main agent as a wake; the same reporter is one wake. Returns its submission ID. */
    failed(failure: ChildFailure, context: Context): Promise<string>;
  };
  /**
   * Set after an upgrade: the main conversation's requests show the new text of pinned sections, as a new page does, so
   * what the new version tells the agent counts at once. Called once the first of them is about to go out, when its
   * sections are saved in the conversation; until then, after a crash too, the next request does it again.
   */
  refreshPinned?: () => Promise<void>;
  /** The memory's extraction after each run of the main conversation, its tidy and the age note; without it, there are none. */
  memory?: MemoryHost;
  /**
   * A host's policy, asked before every tool call of the main agent and its children, also of a codemode script's calls:
   * pi-durable's beforeTool. It lets the call run (undefined), changes its arguments, refuses it before it runs
   * ({ block: reason }, which the agent gets as the result), or parks it until a signal or a time ({ sleep }), such as an
   * approval. Without it, every call runs.
   */
  toolPolicy?: ToolHooks["beforeTool"];
  /** pi's code mode: the codemode tool of the main agent and of every child, also without an MCP server. */
  codemode: Codemode;
  /**
   * The bot's MCP servers, whose tools codemode scripts call: one set of connections for the main agent and its
   * children. Closed with the agent.
   */
  mcp?: Mcp;
  actions: AgentActions;
  /** The places the main agent's run works on now, which a command that moves to the background keeps. */
  places?: () => string[];
  /**
   * Tell the main agent that a command it moved to the background ended: submit it with `command`, which takes its record
   * out in the same commit. Throws when it could not; it is tried again. restarted: Pots restarted since the command
   * moved, so this process did not see its end.
   */
  commandEnded?: (record: CommandRecord, restarted: boolean) => Promise<void>;
  /** Where pi-durable's and pi-ai's spans go: submissions, task phases, tool calls, model requests. */
  telemetry?: TelemetryContext;
  log: (message: string, data?: Record<string, unknown>) => void;
}

interface AgentSection {
  name: string;
  /** input: the request's, with the tools of its agent; absent when the context use is estimated before an answer. */
  render: (input?: PromptInput, context?: Context) => Promise<string | undefined> | string | undefined;
  /**
   * Keep the text it had when the page began: a new text shows after the page turns or pi compacts. A change in the
   * middle of a page is sent again at the end of the conversation; on a model that takes system text only at the start,
   * it changes the start of every request, and the provider's prompt cache misses. In a child's sections: keep the text
   * of the child's first request for its whole conversation. A section whose render gives no text leaves at once.
   */
  pin?: boolean;
  /**
   * It lists the MCP servers: mcp.json is read again first, and when that changed the servers, it renders with the
   * conversation's agent resolved again, so the request names them, also a child's request that no wake came before.
   */
  servers?: boolean;
}

export interface ContextStatus {
  /** Tokens in the context now. */
  used: number;
  window: number;
  /** Where pi starts compacting on its own. */
  compactAt: number;
}

/** How the model requests of the current context used the provider's prompt cache. */
export interface CacheUse {
  requests: number;
  /** Input tokens of all requests, read from the cache or not. */
  input: number;
  /** Of them, read from the cache. */
  cacheRead: number;
  /** In USD, as pi prices the model. */
  cost: number;
  /** Requests that read less than half of their input from the cache, and what they cost. */
  missed: number;
  missedCost: number;
}

/**
 * The provider's prompt cache entry of the main conversation's context, as this process saw its last request that the
 * provider counted write it, where that request asked for the long entry on the main agent's model.
 */
export interface CacheEntry {
  /** When that request, or a later warm of it, went out (Unix ms): the entry lasts from then. */
  at: number;
  /** How long the entry lasts, by pi for that request and the retention it asked for. */
  lifetimeMs: number;
  /** "provider/modelId". */
  model: string;
  /** Tokens the next request sends again: that request's prompt and answer, as the provider counted them. */
  tokens: number;
  /**
   * In USD, as pi prices the model, when it does. wake: the next request now, which reads the prompt from the entry and
   * writes the answer after it. again: the next request after the entry ended, which writes all of it again. A write is
   * at the long cache write price where the model has a cache write price, else at the input price.
   */
  cost?: { wake: number; again: number; cacheWrite: boolean };
}

/** Call results longer than this go to a file in the workspace. */
const CALL_OUTPUT_CHARS = 30_000;
/** How long an interrupt waits for a child's tool calls to end. */
const INTERRUPT_WAIT_MS = 10_000;
/** The window assumed for a model whose catalog entry gives none. */
const DEFAULT_WINDOW = 200_000;
/** Room kept free for the answer and long tool results; pi's own default is 16K. */
const RESERVE_TOKENS = 32_768;

/**
 * read shrinks, turns upright and converts images as in the pi CLI, so a full-size screenshot reaches the model. One
 * per process, for all bots: it prepares images in a worker thread that exits when idle.
 */
let images: ReturnType<typeof createNodePhotonImages> | undefined;

/**
 * The bot's agent: one long-lived pi-durable conversation (the root). Tools: read, write, edit, bash, grep, find, screen
 * (bash with the screen's environment and a lease on the screen), the channel actions send, react and call, task, and
 * codemode (scripts that call the other tools and the MCP servers' tools). Its children have read, write, edit, bash,
 * grep, find, screen and codemode. Everything else the agents do with code.
 */
export class Agent {
  readonly #options: AgentOptions;
  readonly #harness: Harness;
  readonly #root: Conversation;
  readonly #models: Models;
  #model: ModelRef;
  #thinking: Thinking;
  #runInputs: readonly string[] | undefined;
  /** When this process saw the current run start; undefined for a run that already ran when it started, or while idle. */
  #runSince: number | undefined;
  /** Whether the live document was read once: a run seen at the first read started before this process. */
  #runSeen = false;
  readonly #runListeners = new Set<(inputs: readonly string[] | undefined) => void>();
  /** The main conversation's wait for its model to be asked again, as its live document has it. */
  #retry: { at: number; error: string } | undefined;
  readonly #retryListeners = new Set<(retry: { at: number; error: string } | undefined) => void>();
  #disposeView?: () => void;
  #children: readonly ChildInfo[] = [];
  #disposeChildren?: () => void;
  #memory: MemoryPasses | undefined;
  #warming: CacheWarming | undefined;
  #retentions!: CacheRetentions;
  #childExtensions: { add: readonly Extension[]; remove: readonly Extension[] } = { add: [], remove: [] };
  /** The task extension's start, for children that routines start. */
  #startChild?: ChildrenTools["start"];
  /** The task tool's check of a child's model, for routines: with a deadline. */
  #childModel?: (model: string) => Promise<{ model: ModelRef } | { refused: string }>;
  #closing = false;
  /** Stops the last process did not finish; resume() finishes them. */
  #unfinishedStops: Stop[] = [];
  /** The main agent's commands that move to the background while a person's message waits. */
  #background!: BackgroundCommands;
  #disposeInbox?: () => void;
  /** A message from a person waits in the main conversation's queue. */
  #personWaits = false;
  /** The tool calls of the main conversation's current round. */
  #tools: NonNullable<LiveState["tools"]> = [];
  /** The task calls told that a person's message came, so their waits end. */
  readonly #interrupted = new Set<string>();
  /** resume() ran: work may start. */
  #resumed = false;
  /** The ends of moved commands being told now. */
  readonly #telling = new Set<string>();
  /** The running tool calls that give output as they run, by tool task, with when their last output came. */
  readonly #outputs: Map<string, number | undefined>;
  /**
   * Crash tests: called right after a stop marked a child stopped, before its work ended; before a child's reporter
   * keeps how the child ended, which it may hold up until its reporter is aborted; just before and just after a child's
   * failure is handed to the main agent; right before a memory pass forks the main conversation; and right after the
   * note about the model's failures is kept, before the answer that came with it.
   */
  readonly crashTests: {
    afterStopMark?: (child: string) => void;
    holdAfterStopMark?: (child: string) => Promise<void>;
    holdChildStart?: (starter: string) => Promise<void>;
    beforeChildFailure?: (reporter: string) => void;
    afterChildFailure?: (reporter: string) => void;
    beforeChildKeep?: (child: string, signal: AbortSignal) => Promise<void>;
    beforeMemoryPass?: () => void;
    afterModelBack?: () => void;
    afterCommandMove?: (task: string) => void;
    afterCommandOutcome?: (task: string) => void;
    breakCommandLog?: () => boolean;
  } = {};

  private constructor(options: AgentOptions, harness: Harness, root: Conversation, outputs: Map<string, number | undefined>) {
    this.#options = options;
    this.#harness = harness;
    this.#root = root;
    this.#outputs = outputs;
    this.#models = options.models;
    this.#model = modelRef(options.model);
    this.#thinking = options.thinking;
  }

  static async open(options: AgentOptions): Promise<Agent> {
    const { actions, models } = options;
    // Before pi-durable opens its tables, which it may move to a schema that an earlier Pots cannot read.
    await requireChatModel(models, options.model);
    // The connection is the bot's and shared with the gateway, which still writes after the agent has stopped. Closing
    // the harness closes its storage, not the connection; the bot closes that last.
    const connection = new Proxy(options.database, {
      get: (target, property) =>
        property === "close" ? async () => {} : typeof Reflect.get(target, property) === "function" ? Reflect.get(target, property).bind(target) : Reflect.get(target, property),
    });
    const storage = await SqliteStorage.open(connection, { prefix: "pi_" });
    // A memory fork that a stop or a crash cut off is deleted before pi-durable opens, so it does not run on.
    if (options.memory) {
      const left = await deleteLeftForks(options.database);
      if (left > 0) options.log("deleted memory forks a stop left", { forks: left });
    }
    const text = (value: string) => [{ type: "text" as const, text: value }];
    // Opened at the first screen call, so a bot that never uses the screen leaves no file.
    const leases = () => options.screen.leases ?? ScreenLeases.shared();
    // The children, as the main conversation's document has them; kept up to date once the harness is open.
    let children: readonly ChildInfo[] = [];
    // Who holds a screen, as the other agents read it.
    const describeAgent = (conversation: string) => {
      if (conversation === String(ROOT_CONVERSATION_ID)) return "the main agent";
      const child = children.find((each) => each.conversationId === conversation);
      return child ? `the main agent's child ${child.id} ("${child.title}")` : `the agent of conversation ${conversation}`;
    };
    // Commands get exactly this environment, not the gateway's: the screen's variables only in the screen tool.
    const base = Object.fromEntries(Object.entries(options.shellEnv).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const environment =
      (extra: Record<string, string> = {}) =>
      (execution: BashExecution) => {
        execution.inheritEnv = false;
        execution.env = { ...base, ...extra, ...execution.env };
      };
    // A child's commands also have POTS_CHILD, its ID, which only Pots sets: pots wake in them comes from the child.
    // Read from the children document, so it holds from a child's first command.
    const childEnv = async (conversation: ConversationId, read: () => Promise<Readonly<ChildrenState> | undefined>): Promise<Record<string, string>> => {
      if (conversation === ROOT_CONVERSATION_ID) return {};
      const child = Object.values((await read())?.children ?? {}).find((each) => each.conversationId === conversation);
      return child ? { POTS_CHILD: child.id } : {};
    };
    // When each running call of bash, screen and codemode last gave output, so a child's description can say how old its
    // last output is. Only in memory: a call does not run on after a restart.
    const outputs = new Map<string, number | undefined>();
    const secrets = options.secrets;
    // The main agent's own commands, which move to the background when a person's message waits for it.
    const background = new BackgroundCommands({
      ...(secrets ? { secrets } : {}),
      ...(options.scopes ? { scopes: options.scopes } : {}),
      outputs,
      commit: (change) => self().#root.commit(change, context),
      places: () => options.places?.() ?? [],
      ended: (task) => void self().#tellEnd(task, false),
      screenFree: () => {
        if (agent && agent.#runInputs === undefined) agent.#releaseScreen(String(ROOT_CONVERSATION_ID));
      },
      log: options.log,
      afterMove: (task) => agent?.crashTests.afterCommandMove?.(task),
      afterOutcome: (task) => agent?.crashTests.afterCommandOutcome?.(task),
      breakLog: () => agent?.crashTests.breakCommandLog?.() ?? false,
    });
    // A call the main agent's model made: not a child's, a memory pass's, or a script's.
    const mainCall = async (api: { conversationId: ConversationId; taskId: TaskId; getTask: (id: TaskId, context: Context) => Promise<{ input: JsonValue } | undefined> }, call: Context) =>
      api.conversationId === ROOT_CONVERSATION_ID && ((await api.getTask(api.taskId, call))?.input as { kind?: unknown } | undefined)?.kind === "model";
    const timed = <T extends ToolRegistration>(tool: T, movable?: "bash" | "screen"): T =>
      defineTool({
        ...tool,
        execute: async (args, api, call) => {
          // The main agent's own bash or screen call, which moves to the background when a person's message waits:
          // the background commands mask its output and keep when it last came.
          if (movable && (await mainCall(api, call))) return background.run(movable, args as { command?: unknown; timeout?: unknown }, api, call, (inner) => tool.execute(args, inner, call));
          const key = String(api.taskId);
          outputs.set(key, undefined);
          // Masked as it streams, since what a call has given so far is kept in the log while it runs.
          const masked = secrets?.stream();
          const decoder = new TextDecoder();
          const output = (chunk: string | Uint8Array, skipped?: Parameters<typeof api.output>[1]) => {
            outputs.set(key, Date.now());
            if (!masked) return api.output(chunk, skipped);
            const text = masked.write(typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }));
            if (text !== "" || skipped !== undefined) api.output(text, skipped);
          };
          const flush = () => {
            const rest = masked?.flush();
            if (rest) api.output(rest);
          };
          const wrapped = new Proxy(api, {
            get: (target, property) =>
              property === "output"
                ? output
                : property === "retainedOutput"
                  ? () => {
                      flush();
                      return target.retainedOutput();
                    }
                  : Reflect.get(target, property, target),
          });
          try {
            return await tool.execute(args, wrapped, call);
          } finally {
            flush();
            outputs.delete(key);
          }
        },
      }) as T;
    /** The channel actions, for the main agent only: children have no send, react or call. */
    const channelTools = [
      defineTool({
        name: "send",
        description:
          "Say something in a channel. to: a place, thread, message or person address, copied from a wake message or the log. " +
          "A place gets a new message; a thread or message gets a reply in that thread; a person gets a DM. text: Markdown; " +
          "write <person address> to mention someone. Sent once, also across restarts; on some channels, a crash or a lost connection at the moment of the send can post it twice. Returns the new message's address.",
        parameters: obj({ to: str(), text: str() }, { open: true }),
        // A rerun after a crash keeps the task ID, so the outbox finds the first attempt instead of sending again.
        replay: "safe",
        execute: async (args, api, call) => {
          const sent = await actions.send(args.to, args.text, `tool:${api.taskId}`, call.telemetry);
          return { output: text(`sent: ${sent.message}${sent.recovered ? " (found after a restart, not sent again)" : ""}`) };
        },
      }),
      defineTool({
        name: "react",
        description: "Add an emoji reaction to a message (message address), for example eyes or white_check_mark. remove: true takes it away.",
        parameters: obj({ message: str(), emoji: str(), remove: opt(bool()) }, { open: true }),
        replay: "safe",
        execute: async (args, _api, call) => {
          await actions.react(args.message, args.emoji, args.remove ?? false, call.telemetry);
          return { output: text("ok") };
        },
      }),
      defineTool({
        name: "call",
        description:
          "Call a platform API method directly, for what send and react do not cover, for example editing your own message or uploading a file. " +
          "channel: the channel account (the part of an address before the first colon). method and params: as the platform's API documents them; " +
          "take platform IDs from the raw column of the log. Returns the platform's answer as JSON.",
        parameters: obj({ channel: str(), method: str(), params: opt(map(unknown())) }, { open: true }),
        execute: async (args, api, call) => {
          const result = JSON.stringify(await actions.call(args.channel, args.method, args.params ?? {}, call.telemetry), null, 1) ?? "null";
          if (result.length <= CALL_OUTPUT_CHARS) return { output: text(result) };
          const dir = join(options.workspace, "call-results");
          await mkdir(dir, { recursive: true });
          const file = join(dir, `${api.taskId}.json`);
          await writeFile(file, result);
          return { output: text(`The answer is ${result.length} characters; full JSON in ${file}. First part:\n${result.slice(0, 4_000)}`) };
        },
      }),
    ];
    const screenTool = timed(
      defineTool({
        ...createBashTool(),
        name: "screen",
        description:
          "Run a bash command on your screen: like bash, with the screen's environment (such as DISPLAY), which bash does not have. " +
          "Use it for anything on the screen: screenshots, mouse, keyboard, and the apps and the browser on it. Only one agent uses a screen at a time: " +
          "your first call takes the screen until your work ends, and while another agent has it, the command does not run and you learn who has it.",
        // A rerun after a crash could click twice: the model gets an interrupted result instead.
        replay: "unsafe",
        execute: async (args, api, call) => {
          const screen = options.screen.current();
          if (screen.key === undefined) return { output: text(NO_SCREEN), isError: true };
          const taken = leases().take(screen.key, {
            bot: options.screen.bot,
            name: options.screen.name(),
            agent: describeAgent(String(api.conversationId)),
            conversation: String(api.conversationId),
          });
          if (!taken.ok) return { output: text(renderBusy(screen, taken.lease, leases().idleMs, options.screen.bot)), isError: true };
          try {
            const note = await options.screen.before?.(() => !call.abortSignal?.aborted && taken.held()).catch((error: unknown) => `Pots could not prepare the screen: ${error instanceof Error ? error.message : String(error)}`);
            if (options.screen.before && !taken.held()) {
              const other = leases().holder(screen.key);
              return { output: text(other ? renderBusy(screen, other, leases().idleMs, options.screen.bot) : "Not run: you no longer hold the screen."), isError: true };
            }
            if (note) api.output(`${note}\n\n`);
            return await createBashTool({ prepare: environment({ ...screen.env, ...(await childEnv(api.conversationId, () => api.snapshot(Children, ROOT_CONVERSATION_ID, call))) }) }).execute(args, api, call);
          } finally {
            taken.done();
          }
        },
      }),
      "screen",
    );

    let harness: Harness | undefined;
    // After an upgrade, the main conversation's pinned sections show their new text until a request with it goes out.
    let refresh: "waiting" | "rendered" | "done" = options.refreshPinned ? "waiting" : "done";
    const recordRefresh = hook(GenerationTask, {
      // Here the request's sections are saved in the conversation. Not for a request whose sections an earlier process
      // wrote: those may be the old ones.
      beforeRequest: async (_request, api) => {
        if (api.conversationId !== ROOT_CONVERSATION_ID || refresh !== "rendered") return undefined;
        refresh = "done";
        await options.refreshPinned!().catch((error: unknown) => options.log("could not record the refresh", { error: String(error) }));
        return undefined;
      },
    });
    // All sections of one request preparation get the same input, so this answer is per preparation.
    // Whether the request starts a page: pi-durable then writes every section anew (planSystemEntries). Asked only when
    // a pinned section has a new text.
    const pageStarts = new WeakMap<PromptInput, Promise<boolean>>();
    const startsPage = (input: PromptInput, context: Context) => {
      let answer = pageStarts.get(input);
      if (!answer) {
        answer = (async () => {
          const view = await (await harness?.conversation(input.conversationId, context))?.context(context);
          const head = view?.head;
          return head !== undefined && !view!.entries.some((entry) => entry.id > head.id && SystemEntry.is(entry));
        })();
        pageStarts.set(input, answer);
      }
      return answer;
    };
    // A request resolves its agent before its sections render: a server that mcp.json gained since is in an agent
    // resolved again.
    const withServers = async (input: PromptInput, context: Context): Promise<PromptInput> => {
      const before = options.mcp?.extensions();
      options.mcp?.reload();
      if (options.mcp?.extensions() === before || !harness) return input;
      const conversation = await harness.conversation(input.conversationId, context);
      return conversation ? { ...input, agent: await conversation.agent(context) } : input;
    };
    const render = (part: AgentSection) => async (input: PromptInput, context: Context) => {
      const text = await part.render(part.servers ? await withServers(input, context) : input, context);
      // A section without a text leaves at once, also a pinned one, as the memory section when the memory is turned off.
      if (!part.pin || text === undefined) return text;
      const shown = input.shown[part.name];
      // A memory fork keeps what it took from the main conversation, so its request starts as the main agent's did.
      if (input.conversationId !== ROOT_CONVERSATION_ID) return shown;
      if (refresh !== "done") refresh = "rendered";
      if (refresh !== "done" || shown === undefined || shown === text) return text;
      return (await startsPage(input, context)) ? text : shown;
    };
    const bot = defineExtension({
      name: "bot",
      tools: [...channelTools, screenTool],
      sections: options.sections.map((part) => section(part.name, render(part), { tag: false })),
      hooks: [recordRefresh],
    });
    /** The text a pinned section had at a child's first request: its first system entry has every section. */
    const firstText = async (conversation: ConversationId, name: string, context: Context) => {
      const page = await (await harness?.conversation(conversation, context))?.entries({ order: "ascending" }, 10, undefined, context);
      const first = page?.items.find((entry) => SystemEntry.is(entry))?.model?.find((message) => message.role === "system");
      return first?.role === "system" ? (first.sections?.[name] ?? undefined) : undefined;
    };
    // A child is a conversation of its own, not a fork: a pinned section shows the text of its first request, also after
    // pi compacts the child, when the conversation no longer shows it.
    const childRender = (part: AgentSection) => async (input: PromptInput, context: Context) => {
      const text = await part.render(part.servers ? await withServers(input, context) : input, context);
      if (!part.pin || text === undefined) return text;
      return input.shown[part.name] ?? (await firstText(input.conversationId, part.name, context)) ?? text;
    };
    // A child has the main agent's coding tools, screen and task tool, with its own prompt: no channel actions.
    const child = defineExtension({
      name: "child",
      tools: [screenTool],
      sections: options.children.sections.map((part) => section(part.name, childRender(part), { tag: false })),
    });
    // pi's prompt cache warming, for the main conversation and the children that are not stopped; not for memory forks.
    const warmable = (conversation: string) =>
      !(agent && agent.#closing) && (conversation === String(ROOT_CONVERSATION_ID) || children.some((each) => each.conversationId === conversation && each.stoppedAt === undefined));
    const warming = options.cacheWarming ? await CacheWarming.open(models, options.cacheWarming, warmable, options.log) : undefined;
    // The long prompt cache entry for the main conversation only, where pi's model data has one: it is woken minutes to an
    // hour apart, children rarely pause.
    const retentions = new CacheRetentions((conversation) => conversation === String(ROOT_CONVERSATION_ID));
    if (warming)
      warming.onWarmed = (conversation, request, at) => (conversation === String(ROOT_CONVERSATION_ID) ? retentions.warmed(request, at) : undefined);
    // pi-durable hands a hook the task's runtime, whose abort signal is the request's: so the request is known as the
    // conversation's when it goes out.
    // Where each conversation's tools run, for a provider that runs tools itself: the bot's folder and command
    // environment, a child's with POTS_CHILD, the masking of known secrets and their files. A memory pass's fork, and
    // every conversation under a host's tool policy, keeps Pots' own tools, whose rules apply only to them.
    const environments = new ToolEnvironments();
    // A request knows from its conversation's journal how long its model has failed, so a run that waits keeps its
    // limits across tries, runs and restarts. When the main conversation's model failed long enough to tell, the agent
    // reads a note about it with the request, and the note is kept in the journal before the answer the model gives.
    const availability = options.availability ?? new Availability();
    if (!options.availability) availability.start();
    const notes = new WeakMap<AbortSignal, { text: string; at: number; dropped: () => void }>();
    /** A note that is not kept: what it told is untold again. */
    const drop = (signal: AbortSignal, note: { dropped: () => void }) => {
      if (notes.get(signal) !== note) return;
      notes.delete(signal);
      note.dropped();
    };
    const requestHooks = hook(GenerationTask, {
      beforeRequest: async (request, api, hookContext) => {
        const signal = (api as { signal?: AbortSignal }).signal;
        const conversation = String(api.conversationId);
        // The main conversation's newest entry: a page turn or a compaction after the request is newer.
        const after = api.conversationId === ROOT_CONVERSATION_ID ? (await api.entries({}, 1, undefined, hookContext)).items[0]?.id : undefined;
        retentions.request(conversation, signal, after);
        warming?.request(conversation, signal);
        const child = children.find((each) => each.conversationId === conversation);
        environments.request(signal, {
          conversation,
          cwd: options.workspace,
          env: { ...base, ...(child ? { POTS_CHILD: child.id } : {}) },
          ...(secrets ? { mask: (text: string) => secrets.mask(text), protect: secrets.paths() } : {}),
          native: (conversation === String(ROOT_CONVERSATION_ID) || child !== undefined) && !options.toolPolicy,
        });
        const { failing, cut } = await readTries((cursor) => api.entries({}, 20, cursor as Cursor | undefined, hookContext), pricedIn(models));
        availability.request(signal, failing, cut);
        if (!failing || !signal || api.conversationId !== ROOT_CONVERSATION_ID || !options.modelBack) return undefined;
        const now = Date.now();
        const back = await options.modelBack(failing, now).catch((error: unknown) => {
          options.log("could not write the note about the model's failures", { error: String(error) });
          return undefined;
        });
        if (back === undefined) return undefined;
        const note = { text: back.text, at: now, dropped: back.dropped };
        // A note before it, whose request got no response, was not kept.
        const earlier = notes.get(signal);
        if (earlier) drop(signal, earlier);
        notes.set(signal, note);
        // A run aborted before its response: no afterResponse comes.
        signal.addEventListener("abort", () => drop(signal, note), { once: true });
        if (signal.aborted) drop(signal, note);
        return { messages: [...request.messages, { role: "user", content: back.text, timestamp: now }] };
      },
      afterResponse: async (message, api) => {
        warming?.response(String(api.conversationId), message);
        const signal = (api as { signal?: AbortSignal }).signal;
        retentions.answered(signal, message);
        const note = signal ? notes.get(signal) : undefined;
        // A deferred response is not the answer yet: its poll gives it.
        if (!note || message.stopReason === "deferred") return;
        // A failed request keeps no note: the next try carries one of its own.
        if (message.stopReason === "error" || message.stopReason === "aborted") return drop(signal!, note);
        // Before pi-durable keeps the answer, so the journal has the note where the model read it. A crash before this
        // commit makes the next try with a note of its own; after it, the next try reads this one in its context.
        notes.delete(signal!);
        await self()
          .#root.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: MODEL_BACK_ENTRY, model: [{ role: "user", content: note.text, timestamp: note.at }] }), context)
          .catch((error: unknown) => {
            note.dropped();
            throw error;
          });
        self().crashTests.afterModelBack?.();
      },
    });
    const processor = await (images ??= createNodePhotonImages());
    const read = createReadTool({ images: processor });
    // pi's fitting of the images every other tool returns (MCP tools, code mode's image()) to the model's limits, as
    // the pi CLI does, so a large image does not make the provider refuse the request. First, so the hooks of the other
    // extensions see the fitted images.
    // read fits its images itself, to the same limits: its results are not decoded again.
    const fitAll = createFitImagesExtension(processor);
    const fitImages = defineExtension({
      ...fitAll,
      hooks: (fitAll.hooks ?? []).map((each) => {
        const afterTool = (each.handlers as Partial<ToolHooks>).afterTool;
        if (!afterTool) return each;
        const handlers: Partial<ToolHooks> = { ...each.handlers, afterTool: (call, result, api, context) => (call.name === read.name ? undefined : afterTool(call, result, api, context)) };
        return { ...each, handlers };
      }),
    });
    const { createGrepToolDefinition, createFindToolDefinition } = await import("@earendil-works/pi-coding-agent");
    const memoryFolders = () => (options.memory?.enabled() ? options.memory.folders : undefined);
    const memory = options.memory ? new MemoryPasses({ host: options.memory, sql: options.database, cwd: options.workspace, context, log: options.log }) : undefined;
    const coding = defineExtension({
      name: "coding-tools",
      tools: [
        // A memory file read 2 days or more after it changed says so, for every agent of the bot.
        defineTool({ ...read, execute: async (args, api, call) => withAgeNote(await read.execute(args, api, call), args.path, memoryFolders(), options.workspace) }),
        createWriteTool(),
        createEditTool(),
        timed(
          defineTool({ ...createBashTool(), execute: async (args, api, call) => createBashTool({ prepare: environment(await childEnv(api.conversationId, () => api.snapshot(Children, ROOT_CONVERSATION_ID, call))) }).execute(args, api, call) }),
          "bash",
        ),
        searchTool(createGrepToolDefinition(options.workspace)),
        searchTool(createFindToolDefinition(options.workspace)),
      ],
      // Every agent has these tools, so every tool call and result of every agent, also of a codemode script's calls,
      // passes here: the host's tool policy before the call, the secrets after it, and the count of memory changes.
      hooks: [
        requestHooks,
        ...(memory ? [memory.counter] : []),
        ...(options.toolPolicy ? [hook(ToolTask, { beforeTool: options.toolPolicy })] : []),
        ...(secrets ? [hook(ToolTask, { afterTool: (_call, result) => secrets.maskResult(result) })] : []),
      ],
    });
    // pi's code mode, for the main agent and its children. As in pi 1.9, a script waits for the MCP servers it names, or
    // for all of them when it looks tools up, so it sees their tools. A server that connected meanwhile came after this
    // call's phase resolved the agent: then the script gets the agent as it is now, with that server's tools. pi 1.10
    // starts the script at once and makes only a call to a connecting server wait, through a pending namespace; but the
    // codemode section names a pending namespace as connecting, so after each restart it would change again when the
    // server connects.
    const [script, ...scriptModels] = options.codemode.tools;
    const codemodeTool = timed(
      defineTool({
        ...script!,
        execute: async (args, api, call) => {
          const code = (args as { code?: unknown }).code;
          if (!(await options.mcp?.ready(typeof code === "string" ? code : "", call.abortSignal))) return script!.execute(args, api, call);
          const now = await (await harness!.conversation(api.conversationId, call))!.agent(call);
          const current = new Proxy(api, { get: (target, property) => (property === "agent" ? async () => now : Reflect.get(target, property, target)) });
          return script!.execute(args, current, call);
        },
      }),
    );
    const codemode = defineExtension({ name: "codemode", tools: [codemodeTool, ...scriptModels] });
    // The servers' tools, which only scripts call: an extension per server, with its namespace; new ones each time
    // servers connect or go.
    const mcp = () => options.mcp?.extensions() ?? [];
    let agent: Agent | undefined;
    const self = () => {
      if (!agent) throw new Error("the agent is still starting");
      return agent;
    };
    const childrenTools = childrenExtension({
      mainModel: () => self().#model,
      childModel: (model) => childModel(models, model),
      held: (model) => availability.refusesChild(model.provider, model.modelId),
      max: () => options.children.max(),
      place: () => options.children.place(),
      at: (place) => options.children.at?.(place),
      extensions: () => childExtensions,
      last: async (conversationId, context) => lastStep(await self().#harness.conversation(conversationId, context), context).catch(() => undefined),
      // With what the child did last, read from its conversation.
      failed: async (failure, context) => {
        const last = await lastStep(await self().#harness.conversation(Number(failure.child.conversationId) as ConversationId, context), context).catch(() => undefined);
        return options.children.failed(last === undefined ? failure : { ...failure, last }, context);
      },
      withdraw: async (submission, conversation = ROOT_CONVERSATION_ID) => {
        await self().#harness.abortSubmission(Number(submission) as SubmissionId, context, conversation);
      },
      stop: (id) => self().stopChild(id),
      activity: (conversation) => self().#activity(conversation),
      interrupt: (child) => self().interruptChild(child),
      settled: (conversation) => self().#releaseScreen(conversation),
      saveResult: async (child, result) => {
        const dir = join(options.workspace, "child-results");
        await mkdir(dir, { recursive: true });
        const file = join(dir, `${child}-${Date.now()}.md`);
        await writeFile(file, result);
        return file;
      },
      beforeKeep: async (child, signal) => agent?.crashTests.beforeChildKeep?.(child, signal),
      beforeStart: async (starter) => agent?.crashTests.holdChildStart?.(starter),
      beforeFailed: (reporter) => agent?.crashTests.beforeChildFailure?.(reporter),
      afterFailed: (reporter) => agent?.crashTests.afterChildFailure?.(reporter),
    });
    const tasks = childrenTools.extension;
    // A child has the main agent's extensions without its channel actions, and with its own prompt.
    const childExtensions = { add: [child], remove: [bot] };
    const registry = createRegistry();
    registry.install(fitImages);
    registry.install(coding);
    registry.install(bot);
    registry.install(tasks);
    registry.install(child);
    registry.install(codemode);
    let servers = mcp();
    for (const extension of servers) registry.install(extension);
    options.mcp?.onChange(() => {
      const next = mcp();
      const names = new Set(next.map((extension) => extension.name));
      for (const gone of servers) if (!names.has(gone.name)) registry.uninstall(gone);
      for (const extension of next) registry.install(extension);
      servers = next;
    });
    if (memory) registry.install(memory.extension);

    harness = await Harness.open(
      storage,
      {
        // The retention first, so a warm repeats the request with it, and pi times the warm by that entry's lifetime.
        models: environments.wrap(retentions.wrap(warming ? warming.wrap(availability.wrap(models)) : availability.wrap(models))),
        // pi-durable names pi to providers unless told otherwise.
        identity: POTS_IDENTITY,
        registry,
        settings: {
          // The main agent's, with the servers there are now; a child selects its own.
          get extensions() {
            return [fitImages, coding, bot, tasks, codemode, ...mcp()];
          },
          // Several queued wakes go into one run.
          steeringMode: "all",
          followUpMode: "all",
          afterFailedRun: "continue",
          // A model that fails is asked again: 2, 4, 8 … 256 seconds apart, and 1 second after a near wait time a
          // provider named, when that comes sooner. The availability stops the run where it must, at the latest at the
          // 9th failed try. Read at each failure.
          get retry() {
            const now = Date.now();
            const next = availability.nextEnd(now);
            const gap = next === undefined ? MAX_GAP_MS : Math.min(MAX_GAP_MS, Math.max(1_000 * TIME_SCALE, next - now + 1_000));
            return { enabled: true, maxRetries: Number.MAX_SAFE_INTEGER, baseDelayMs: FIRST_GAP_MS, maxAgentDelayMs: Math.round(gap) };
          },
          // The fallback when the agent does not turn the page itself.
          get compaction() {
            const main = agent ? agent.#model : modelRef(options.model);
            const set = options.compaction();
            const policy = compactionFor(models, main, set);
            // Children may have other models, with other windows: each model a child has gets its own.
            const others = new Set(children.flatMap((child) => (child.model !== undefined && child.model !== `${main.provider}/${main.modelId}` ? [child.model] : [])));
            if (others.size === 0) return policy;
            return { ...policy, modelOverrides: Object.fromEntries([...others].map((model) => [model, compactionFor(models, modelRef(model), set)])) };
          },
        },
        // The scopes' environment runs each shell command in a systemd scope of its own; its files are the same.
        env: () => (options.scopes ? options.scopes.env({ cwd: options.workspace, shellEnv: options.shellEnv }) : new NodeExecutionEnv({ cwd: options.workspace, shellEnv: options.shellEnv })),
        ...(options.telemetry ? { telemetry: options.telemetry } : {}),
        onReport: (report) => options.log("pi report", { type: report.kind, error: String(report.error) }),
      },
      context,
    );
    const model = modelRef(options.model);
    const root = await harness.root(context, { agent: { model, thinkingLevel: options.thinking } });
    await root.configure({ model, thinkingLevel: options.thinking, cwd: options.workspace }, context);
    agent = new Agent(options, harness, root, outputs);
    agent.#background = background;
    agent.#warming = warming;
    agent.#retentions = retentions;
    agent.#childExtensions = childExtensions;
    agent.#startChild = childrenTools.start;
    agent.#childModel = (model) => routineChildModel(models, model);
    if (memory) {
      memory.attach(harness, root);
      memory.beforePass = () => agent?.crashTests.beforeMemoryPass?.();
      agent.#memory = memory;
    }
    await agent.#watchRun();
    await agent.#watchInbox();
    await agent.#watchChildren((list) => (children = list));
    await agent.#holdUnfinishedStops();
    // bot.json may have changed the model while the bot was stopped: the children without a model of their own get it.
    // A child that an earlier version started has its extensions as a list of names, from before each MCP server was an
    // extension of its own: it gets the change to the main agent's extensions.
    await agent.#configureChildren();
    return agent;
  }

  /** Continue the work the last process left unfinished. Call once the channels are up, so its tools can act. */
  async resume(): Promise<void> {
    this.#harness.resume();
    this.#resumed = true;
    this.#interruptWaits();
    // Every moved command whose end the main agent was not told: its end, or what Pots knows of it.
    const left = await this.#harness.snapshot(BackgroundCommandsDoc, ROOT_CONVERSATION_ID, context);
    for (const task of Object.keys(left?.commands ?? {})) void this.#tellEnd(task, true);
    for (const stop of this.#unfinishedStops.splice(0)) await this.#finishStop(stop);
    await this.#memory?.recover();
    // What extraction did not cover before the last process stopped: a run that ended, but whose pass did not end.
    if (this.#memory && this.#runInputs === undefined) {
      const at = await lastAnswer(this.#root, context);
      if (at !== undefined) this.#memory.queue(at);
    }
  }

  /**
   * A stop that the last process did not finish: before any work runs, mark the child's work and its reporters to end
   * and withdraw what waits for the child or comes from it, so the child does not go on for a moment after the start.
   * None of this runs work. resume() then finishes these stops.
   */
  async #holdUnfinishedStops(): Promise<void> {
    const state = await this.#harness.snapshot(Children, ROOT_CONVERSATION_ID, context);
    const stops = Object.values(state?.children ?? {}).flatMap((record) => (record.stoppedAt !== undefined && !record.stopFinished ? [stopOf(state!, record)] : []));
    if (stops.length === 0) return;
    const conversations = new Set(stops.map((stop) => stop.conversationId));
    const { tasks, submissions } = await this.#harness.inspect(context);
    for (const { record } of tasks) {
      if (conversations.has(record.conversationId) && record.owner === undefined && !record.background) await this.#harness.abortTask(record.id, context);
    }
    for (const submission of submissions) {
      if (conversations.has(submission.conversationId) && submission.status === "queued") await this.#harness.abortSubmission(submission.id, context);
    }
    for (const stop of stops) {
      for (const reporter of stop.live) await this.#harness.abortTask(Number(reporter) as TaskId, context);
      await this.#withdrawFailures(stop);
    }
    this.#unfinishedStops = stops;
  }

  async #watchRun(): Promise<void> {
    const update = (live: Readonly<LiveState>) => {
      const retry = live.generation?.retry;
      if (retry?.at !== this.#retry?.at || retry?.error !== this.#retry?.error) {
        this.#retry = retry ? { at: retry.at, error: retry.error } : undefined;
        const now = this.#retry;
        queueMicrotask(() => {
          for (const listener of this.#retryListeners) {
            try {
              listener(now);
            } catch (error) {
              this.#options.log("a retry change failed", { error: String(error) });
            }
          }
        });
      }
      const inputs = live.run?.inputs.map(String);
      const changed = (inputs === undefined) !== (this.#runInputs === undefined) || inputs?.join() !== this.#runInputs?.join();
      // A run ended (pi-durable can end one and start the next in one commit): the main agent's screen lease ends with
      // it, and a memory pass looks at it.
      const ended = this.#runInputs !== undefined && inputs?.[0] !== this.#runInputs[0] ? this.#runInputs : undefined;
      if (inputs === undefined) this.#runSince = undefined;
      else if (this.#runSeen && (this.#runInputs === undefined || ended)) this.#runSince = Date.now();
      this.#runSeen = true;
      this.#runInputs = inputs;
      this.#tools = live.tools ?? [];
      queueMicrotask(() => this.#interruptWaits());
      if (!ended && !changed) return;
      // pi-durable calls an observer inside its commit, where it may not call pi-durable: the rest comes after it.
      queueMicrotask(() => {
        try {
          if (ended) {
            // A moved screen command keeps it until it ends.
            if (!this.#background.screenRuns()) this.#releaseScreen(String(ROOT_CONVERSATION_ID));
            void this.#remember(ended);
          }
          if (changed) for (const listener of this.#runListeners) listener(inputs);
        } catch (error) {
          this.#options.log("a run change failed", { error: String(error) });
        }
      });
    };
    this.#disposeView = await this.#observe(LiveDoc, update);
  }

  /** Follow the main conversation's queue: whether a person's message waits there. */
  async #watchInbox(): Promise<void> {
    this.#disposeInbox = await this.#observe(InboxDoc, (inbox) => {
      this.#personWaits = personWaits(inbox);
      // The moves only start the commands' timers; pi-durable's calls come after the commit.
      const waits = this.#personWaits;
      queueMicrotask(() => {
        this.#background.setWaiting(waits);
        this.#interruptWaits();
      });
    });
  }

  /**
   * While a person's message waits, the main agent's task calls are told, once each, so a wait ends and the message
   * reaches it. Not before resume(): no work starts before the bot exists.
   */
  #interruptWaits(): void {
    const running = new Set(this.#tools.flatMap((slot) => (slot.name === "task" && slot.taskId !== undefined && slot.status !== "done" ? [String(slot.taskId)] : [])));
    for (const task of this.#interrupted) if (!running.has(task)) this.#interrupted.delete(task);
    if (!this.#resumed || this.#closing || !this.#personWaits) return;
    for (const task of running) {
      if (this.#interrupted.has(task)) continue;
      this.#interrupted.add(task);
      this.#root
        .commit((tx) => tx.signal(Number(task) as TaskId, WaitInterrupted, PERSON_CAME, {}), context)
        .catch((error: unknown) => {
          if (!this.#closing) this.#options.log("could not end a wait for a person", { task, error: String(error) });
        });
    }
  }

  /**
   * Tell the main agent that a moved command ended, as its record says: once, and again after a failure, a few seconds
   * later, then later still, while the bot runs. The next start tells what is left.
   */
  async #tellEnd(task: string, restarted: boolean): Promise<void> {
    const tell = this.#options.commandEnded;
    if (!tell || this.#telling.has(task)) return;
    this.#telling.add(task);
    try {
      let gap = 2_000 * TIME_SCALE;
      while (!this.#closing) {
        try {
          const record = (await this.#harness.snapshot(BackgroundCommandsDoc, ROOT_CONVERSATION_ID, context))?.commands[task];
          if (!record) return;
          await tell(record, restarted);
          return;
        } catch (error) {
          if (this.#closing) return;
          this.#options.log("could not tell the end of a background command", { task, error: String(error) });
        }
        await new Promise((resolve) => setTimeout(resolve, gap));
        gap = Math.min(gap * 2, 60_000 * TIME_SCALE);
      }
    } finally {
      this.#telling.delete(task);
    }
  }

  /** The main agent's commands that run in the background now, oldest first. */
  backgroundCommands(): RunningCommand[] {
    return this.#background.running();
  }

  /**
   * Follow a document of the main conversation: `update` gets its value now, then the value of every commit that changes
   * it, one call each, not folded. It runs inside pi-durable's commit, so it only records. Returns how to stop.
   */
  async #observe<T extends JsonObject>(token: ConversationDocToken<T>, update: (value: Readonly<T>) => void): Promise<() => void> {
    let changed = false;
    const observer: Observer<Readonly<T>> = {
      advance: (call) => {
        if (call.kind !== "value") return;
        changed = true;
        update(call.value);
      },
      end: () => {},
    };
    const observation = await this.#harness.observeDoc(token, ROOT_CONVERSATION_ID, observer, context);
    if (!observation) throw new Error("the main conversation has no such document");
    // A change can come before the attachment resolves, and is newer than the attachment's value.
    if (!changed) update(observation.value);
    return () => observation.detach();
  }

  /** A memory pass for a run that ended with an answer. */
  async #remember(inputs: readonly string[]): Promise<void> {
    if (!this.#memory || this.#closing) return;
    try {
      let at: number | undefined;
      for (const id of inputs) {
        const record = await (await this.#harness.submission(Number(id) as SubmissionId, context))?.status(context);
        if (record?.type === "input" && record.status === "done" && (at === undefined || record.answer > at)) at = record.answer;
      }
      if (at !== undefined && !this.#closing) this.#memory.queue(at);
    } catch (error) {
      if (!this.#closing) this.#options.log("could not start the memory pass", { error: String(error) });
    }
  }

  /** The files the main agent read in its current context, for the note after a memory pass. */
  async readFiles(): Promise<Set<string>> {
    return readPaths((await this.#root.context(context)).messages, this.#options.workspace);
  }

  /** Keep the children list up to date from the main conversation's children document. */
  async #watchChildren(changed: (children: readonly ChildInfo[]) => void): Promise<void> {
    // Created empty at the first start, so there is always one to watch.
    await this.#root.commit(async (tx) => {
      await tx.doc(Children, ROOT_CONVERSATION_ID);
    }, context);
    this.#disposeChildren = await this.#observe(Children, (value) => {
      const list = Object.values(value.children)
        .map(childInfo)
        .sort((a, b) => a.startedAt - b.startedAt);
      this.#children = list;
      changed(list);
    });
  }

  /** The main agent's children, oldest first. */
  get children(): readonly ChildInfo[] {
    return this.#children;
  }

  /** Children with what each one that works does now, read from its conversation. */
  async childrenNow(children: readonly ChildInfo[] = this.#children): Promise<ChildInfo[]> {
    return Promise.all(
      children.map(async (child) => {
        if (child.since === undefined || child.stoppedAt !== undefined) return child;
        const activity = await this.#activity(Number(child.conversationId) as ConversationId);
        return activity === undefined ? child : { ...child, activity };
      }),
    );
  }

  /** What a working child does now: its current tool calls or model answer, and the messages that wait for it. */
  async #activity(conversation: ConversationId): Promise<ChildActivity | undefined> {
    try {
      const [live, inbox] = await Promise.all([this.#harness.snapshot(LiveDoc, conversation, context), this.#harness.snapshot(InboxDoc, conversation, context)]);
      const running = [...(live?.tools ?? []), ...(live?.nestedTools ?? [])].flatMap((slot) => (slot.taskId !== undefined && slot.status !== "done" ? [slot.taskId] : []));
      const tasks = new Map<string, CallTask>();
      for (const id of running) {
        const record = await this.#harness.getTask(id, context);
        if (!record) continue;
        const checkpoint = record.state.checkpoint as { phase?: unknown; arguments?: JsonObject } | undefined;
        tasks.set(String(id), {
          ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
          ...(checkpoint?.phase === "execute" && checkpoint.arguments ? { arguments: checkpoint.arguments } : {}),
        });
      }
      return childActivity(live, inbox, tasks, this.#outputs);
    } catch (error) {
      this.#options.log("could not read what a child does", { conversation: String(conversation), error: String(error) });
      return undefined;
    }
  }

  /**
   * End the tool calls a working child is in, such as a command that hangs. The child goes on: each call's result says
   * it was aborted, and the child takes the messages that wait for it. Returns what happened, in words for the model.
   */
  async interruptChild(child: ChildInfo): Promise<string> {
    const before = await this.#activity(Number(child.conversationId) as ConversationId);
    if (before === undefined) return `Could not read what ${child.id} does now, so nothing was interrupted.`;
    if (before.calls.length === 0) {
      const now = describeActivity({ ...before, waiting: 0 }, Date.now());
      return `${child.id} is in no tool call now, so nothing was interrupted.${now.length > 0 ? ` ${now.join(" ")}` : ""}`;
    }
    // A tool that does not end on its abort signal would hold the main agent: wait for a while, not for ever.
    const wait = withAbortSignal(AbortSignal.timeout(INTERRUPT_WAIT_MS), context);
    const ended = await Promise.all(
      before.calls.map(async (call): Promise<"aborted" | "ended before" | "running"> => {
        const task = Number(call.task) as TaskId;
        try {
          if ((await this.#harness.abortTask(task, wait)) === "terminal") return "ended before";
          await this.#harness.waitForTask(task, wait);
          return "aborted";
        } catch (error) {
          if (wait.abortSignal?.aborted) return "running";
          throw error;
        }
      }),
    );
    const now = Date.now();
    const named = (call: ChildCall) => `${call.tool}${call.since === undefined ? "" : `, which ran ${age(now - call.since)}`}${call.command === undefined ? "" : ` (${call.command})`}`;
    const done = before.calls.filter((_, index) => ended[index] === "aborted");
    const early = before.calls.filter((_, index) => ended[index] === "ended before");
    const left = before.calls.filter((_, index) => ended[index] === "running");
    const lines: string[] = [];
    if (early.length > 0) lines.push(`${child.id}'s ${early.map((call) => call.tool).join(" and ")} ended by itself just before.`);
    if (done.length > 0) {
      const { waiting } = before;
      const takes = waiting === 0 ? "" : `, and takes the ${waiting === 1 ? "message" : `${waiting} messages`} from you that ${waiting === 1 ? "waits" : "wait"}`;
      lines.push(`Interrupted ${child.id}: ended its ${done.map(named).join("; its ")}. It goes on: it sees that ${done.length === 1 ? "the call was" : "the calls were"} aborted${takes}.`);
    }
    if (left.length > 0) {
      lines.push(`${child.id}'s ${left.map((call) => call.tool).join(" and ")} did not end within ${INTERRUPT_WAIT_MS / 1_000} s of the interrupt; it ends when the tool gives up.`);
    }
    return lines.join("\n");
  }

  /**
   * Give the main model to every child that is not stopped and has no model of its own, and every such child its
   * extensions as a change to the main agent's. A child with its own model keeps it, and every child keeps its thinking
   * level.
   */
  async #configureChildren(): Promise<void> {
    const children = this.#children.filter((child) => child.stoppedAt === undefined);
    if (children.length === 0) return;
    const model = this.#model;
    // Writing what a child has already changes nothing.
    await this.#root.commit(async (tx) => {
      for (const child of children) {
        await configure(tx, Number(child.conversationId) as ConversationId, { extensions: this.#childExtensions, ...(child.model === undefined ? { model } : {}) });
      }
    }, context);
  }

  /**
   * Stop a child: its work and what it runs end, the messages it has not taken are withdrawn, and nothing comes back
   * from it, also a report that waits in the main agent's queue. Returns what happened, in words for the model.
   */
  async stopChild(id: string, by?: string): Promise<string> {
    const found = await this.#root.commit(async (tx) => {
      const state = await tx.doc(Children, ROOT_CONVERSATION_ID);
      const record = Object.hasOwn(state.children, id) ? state.children[id] : undefined;
      if (!record || (by !== undefined && record.parent !== by)) return undefined;
      // With the children it started, and theirs, in the same commit, so none of them goes on without the others.
      const records = [record, ...descendants(state, id).map((below) => state.children[below]!)].filter((each) => !each.stopFinished);
      // An answer a child gave before the stop, which its reporter has not kept yet, is kept before its waits wake.
      for (const each of records) {
        for (const reporter of stopOf(state, each).live) {
          const submission = await tx.submissionByRequest(each.conversationId, `child:${reporter}`);
          if (submission?.type === "input" && submission.status === "done") keepAnswer(each, submission.answer, Date.now());
        }
      }
      const stops = records.map((each) => {
        // A stop that a crash cut off is done again from here.
        const marked = each.stoppedAt === undefined;
        each.stoppedAt ??= Date.now();
        delete each.since;
        return { marked, ...stopOf(state, each) };
      });
      await endWaits(tx, records);
      return { title: record.title, stops };
    }, context);
    if (!found) return `No child ${id}${by === undefined ? "" : " of yours"}.`;
    for (const stop of found.stops) if (stop.marked) this.crashTests.afterStopMark?.(stop.id);
    await this.crashTests.holdAfterStopMark?.(id);
    for (const stop of found.stops) await this.#finishStop(stop);
    if (found.stops[0]?.id !== id) return `${id} ("${found.title}") was stopped before.`;
    const below = found.stops.slice(1).map((stop) => stop.id);
    return `Stopped ${id} ("${found.title}")${below.length > 0 ? ` and the children it started: ${below.join(", ")}` : ""}. Nothing comes back from ${below.length > 0 ? "them" : "it"}.`;
  }

  /** End a stopped child's work, then record that, so a stop cut off by a crash is finished at the next start. */
  async #finishStop(stop: Stop): Promise<void> {
    // Its reporters first, and wait until they ended: then none of them gives the child a message or reports anew.
    for (const reporter of stop.live) {
      const task = Number(reporter) as TaskId;
      await this.#harness.abortTask(task, context);
      await this.#harness.waitForTask(task, context);
    }
    this.#warming?.cancel(String(stop.conversationId));
    await (await this.#harness.conversation(stop.conversationId, context))?.abort(context);
    await this.#withdrawFailures(stop);
    this.#releaseScreen(String(stop.conversationId));
    await this.#root.commit(async (tx) => {
      const record = (await tx.doc(Children, ROOT_CONVERSATION_ID)).children[stop.id];
      if (record) record.stopFinished = true;
    }, context);
  }

  /**
   * Withdraw the messages of a stopped child's failures that wait in a queue: the main agent's wakes, and the messages to
   * the child that started it.
   */
  async #withdrawFailures(stop: Stop): Promise<void> {
    const queued = await this.#root.commit(async (tx) => {
      const state = await tx.doc(Children, ROOT_CONVERSATION_ID);
      const record = state.children[stop.id];
      const parent = record?.parent === undefined ? undefined : state.children[record.parent];
      const found: { submission: SubmissionId; conversation: ConversationId }[] = [];
      const look = async (conversation: ConversationId, request: string) => {
        const submission = await tx.submissionByRequest(conversation, request);
        if (submission?.status === "queued") found.push({ submission: submission.id, conversation });
      };
      for (const reporter of record?.reporters ?? []) await look(ROOT_CONVERSATION_ID, failureRequestId(reporter));
      if (parent) for (const reporter of record?.told ?? []) await look(parent.conversationId, `child:${reporter}`);
      return found;
    }, context);
    for (const { submission, conversation } of queued) await this.#harness.abortSubmission(submission, context, conversation);
  }

  /**
   * Why a routine's child cannot have this model ("provider/modelId") or thinking level, with the task tool's check and
   * words, or undefined.
   */
  async childChoiceProblem(choice: RoutineChildChoice): Promise<string | undefined> {
    if (choice.thinking != null && !(THINKING_LEVELS as readonly string[]).includes(choice.thinking))
      return `unknown thinking level "${choice.thinking}"; use one of ${THINKING_LEVELS.join(", ")}.`;
    if (choice.model == null) return undefined;
    const check = this.#childModel;
    if (!check) throw new Error("the agent is still starting");
    const found = await check(choice.model);
    return "refused" in found ? found.refused : undefined;
  }

  /**
   * Start a child for a routine, for no place, with the model and thinking level the routine chose; without them, the
   * main agent's model, also after it changes, and the default thinking level. The model is checked again, as it may be
   * signed out since, with a deadline; while the routine's earlier child works, that comes first. The child keeps the routine's name, in the same commit, so the routine knows while it works.
   * Returns its ID; why it did not start; or the routine's earlier child, which works again.
   */
  async startChild(routine: string, brief: string, choice: RoutineChildChoice = {}): Promise<{ id: string } | { refused: string } | { working: string }> {
    const start = this.#startChild;
    const check = this.#childModel;
    if (!start || !check) throw new Error("the agent is still starting");
    const chosen = choice.model ?? undefined;
    // A model it cannot use is said in the commit, after the look for the routine's earlier child, which may work again.
    const model = chosen === undefined ? this.#model : await check(chosen).then((found) => ("refused" in found ? found : found.model));
    const thinking = (choice.thinking ?? DEFAULT_CHILD_THINKING) as Thinking;
    const started = await this.#root.commit(
      (tx) => start(tx, { title: routine, brief, from: `routine ${routine}`, routine, ...(chosen === undefined ? {} : { chosen }), model, thinking }, Date.now()),
      context,
    );
    if ("stopped" in started) throw new Error("a routine's child has no parent");
    if ("held" in started) return { refused: started.held };
    if (!("full" in started)) return started;
    return { refused: `${started.full.length} children work now, as many as the cap (settings.maxChildren in bot.json)` };
  }

  /** Stop every child that is not stopped yet, or, by a child, every child it started. Returns what happened to each. */
  async stopChildren(by?: string): Promise<string[]> {
    const results: string[] = [];
    // A child stops with the one that started it.
    const live = new Set(this.#children.flatMap((child) => (child.stoppedAt === undefined ? [child.id] : [])));
    for (const child of this.#children) {
      if (!live.has(child.id)) continue;
      if (by === undefined ? child.parent && live.has(child.parent) : child.parent !== by) continue;
      results.push(await this.stopChild(child.id, by));
    }
    return results;
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#warming?.cancel();
    this.#disposeView?.();
    this.#disposeChildren?.();
    this.#disposeInbox?.();
    // The pass that runs ends when pi-durable closes; its fork is deleted at the next start.
    const passes = this.#memory?.close();
    try {
      // Before pi-durable closes: the moved commands are marked stopped by Pots, in its document.
      await this.#background.close();
      await this.#harness.close(context);
      await passes;
    } finally {
      this.#releaseScreen();
      // After the harness, so no script calls a server that stops.
      await this.#options.mcp?.close();
    }
  }

  /** Give up the screen lease of one conversation of the bot, or of all of them. */
  #releaseScreen(conversation?: string): void {
    try {
      (this.#options.screen.leases ?? ScreenLeases.opened)?.release(this.#options.screen.bot, conversation);
    } catch (error) {
      this.#options.log("could not give up the screen", { error: String(error) });
    }
  }

  /**
   * Hand text to the agent. Busy: steer joins the running work after the current tool round; otherwise it waits for
   * the run to end. Idle: starts a run. The same id is one submission. caller: the span of what woke the agent;
   * pi-durable links the submission to it. Returns the submission ID and its stored trace context, which is the first
   * one for a submission made before.
   */
  async submit(input: { id: string; text: string; steer: boolean; data?: JsonValue; caller?: TelemetrySpan | undefined; command?: string }): Promise<{
    id: string;
    trace?: TelemetryCarrier;
  }> {
    // mcp.json is read again before the wake, so the request it starts names the servers there are now: the agent of a
    // request, with an extension for each server, is resolved before its sections render.
    this.#options.mcp?.reload();
    const draft = {
      type: "input" as const,
      content: input.text,
      requestId: input.id,
      whenBusy: input.steer ? ("steer" as const) : ("followUp" as const),
      entry: { kind: "bot.wake", ...(input.data === undefined ? {} : { data: input.data }) },
    };
    const caller = input.caller ? withTelemetry(input.caller, context) : context;
    const { command } = input;
    // The end of a moved command: its record goes in the same commit, so the agent is told once, also across a crash.
    const submission =
      command === undefined
        ? await this.#root.submit(draft, caller)
        : await this.#harness.submission(
            await this.#root.commit(async (tx) => {
              const id = await this.#root.admit(tx, draft);
              delete (await tx.doc(BackgroundCommandsDoc, ROOT_CONVERSATION_ID)).commands[command];
              return id;
            }, caller),
            context,
          );
    if (!submission) throw new Error("the submission is gone");
    const { trace } = await submission.status(context);
    return { id: String(submission.id), ...(trace ? { trace } : {}) };
  }

  /** Whether text with this ID was handed to the agent before: then submit gives that submission, and the new text is not used. */
  async submitted(id: string): Promise<boolean> {
    return this.#root.commit(async (tx) => (await tx.submissionByRequest(ROOT_CONVERSATION_ID, id)) !== undefined, context);
  }

  /** Why a run with these submissions got no answer, such as a missing login; undefined when they were answered. */
  async runError(inputs: readonly string[]): Promise<string | undefined> {
    for (const id of inputs) {
      const submission = await this.#harness.submission(Number(id) as SubmissionId, context);
      const record = (submission ? await submission.status(context) : undefined) as { status: string; reason?: string; detail?: unknown } | undefined;
      if (record?.status === "unanswered" && record.reason === "model_error") return String(record.detail ?? "the model request failed");
    }
    return undefined;
  }

  /** Of these submissions, those that still wait in the queue or that a run works on now. */
  async pending(ids: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (const id of ids) {
      const submission = await this.#harness.submission(Number(id) as SubmissionId, context);
      const record = submission ? await submission.status(context) : undefined;
      if (record?.status === "queued" || record?.status === "placed") found.add(id);
    }
    return found;
  }

  /** The submissions the current run works on, or undefined while idle. */
  get runInputs(): readonly string[] | undefined {
    return this.#runInputs;
  }

  /** When the current run started, in Unix ms, when this process saw it start. */
  get runSince(): number | undefined {
    return this.#runSince;
  }

  /** When the main conversation asks its failed model again, and its last error; undefined while it does not wait. */
  get retry(): { at: number; error: string } | undefined {
    return this.#retry;
  }

  /** The main conversation's model failed and waits to be asked again, or no longer waits. */
  onRetryChange(listener: (retry: { at: number; error: string } | undefined) => void): void {
    this.#retryListeners.add(listener);
  }

  /** Whether the main conversation's context ends in what the model has not answered: a wake, or tool results. */
  async owesAnswer(): Promise<boolean> {
    const last = (await this.#root.context(context)).messages.at(-1);
    return last !== undefined && last.role !== "assistant";
  }

  /** The submissions the main conversation's run works on and those queued behind it, which wait for its model too. */
  async waitingInputs(): Promise<string[]> {
    const inbox = await this.#harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, context);
    return [...(this.#runInputs ?? []), ...(inbox?.items ?? []).flatMap((item) => (item.mode === "write" ? [] : [String(item.id)]))];
  }

  /** The main conversation's failed model requests since its model last answered; undefined when its last request worked. */
  failing(): Promise<Failing | undefined> {
    return readFailing((cursor) => this.#root.entries({}, 20, cursor as Cursor | undefined, context), pricedIn(this.#models));
  }

  /**
   * Why the main conversation's last run ended without an answer, until a run starts again. endedAt: when the task that
   * ended the run ended, in Unix ms, when pi-durable still has it.
   */
  async runFailure(): Promise<{ task: string; reason: string; detail?: string; inputs: string[]; endedAt?: number } | undefined> {
    const failure = (await this.#harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, context))?.runFailure;
    if (!failure) return undefined;
    const endedAt = (await this.#harness.getTask(failure.taskId, context).catch(() => undefined))?.endedAt;
    return {
      task: String(failure.taskId),
      reason: failure.reason,
      ...(failure.detail === undefined ? {} : { detail: failure.detail }),
      inputs: failure.inputs.map(String),
      ...(endedAt === undefined ? {} : { endedAt }),
    };
  }

  /**
   * Go on where a run that ended without an answer stopped: a run on the context as it is, so the model answers the
   * wakes that got none. The same request ID goes on once. False while the main conversation works.
   */
  async carryOn(requestId: string): Promise<boolean> {
    this.#options.mcp?.reload();
    try {
      await this.#root.submit({ type: "continue", requestId }, context);
      return true;
    } catch (error) {
      if (error instanceof ConversationBusy) return false;
      throw error;
    }
  }

  onRunChange(listener: (inputs: readonly string[] | undefined) => void): void {
    this.#runListeners.add(listener);
  }

  /** Start a new context whose first message is the handoff. While busy, the current run ends at the next boundary. */
  async turnPage(handoff: string): Promise<void> {
    this.#warming?.cancel(String(ROOT_CONVERSATION_ID));
    await this.#root.reset(handoff, context);
  }

  /** The prompt cache use of the model requests in the current context, from the usage pi recorded for each answer. */
  async cacheUse(): Promise<CacheUse> {
    const use: CacheUse = { requests: 0, input: 0, cacheRead: 0, cost: 0, missed: 0, missedCost: 0 };
    for (const message of (await this.#root.context(context)).messages) {
      if (message.role !== "assistant") continue;
      const { input, cacheRead, cacheWrite, cost } = message.usage;
      const all = input + cacheRead + cacheWrite;
      if (all === 0) continue;
      use.requests++;
      use.input += all;
      use.cacheRead += cacheRead;
      use.cost += cost.total;
      if (cacheRead * 2 < all) {
        use.missed++;
        use.missedCost += cost.total;
      }
    }
    return use;
  }

  /**
   * The main conversation's prompt cache entry as this process saw its last counted request (or a warm of it) write it,
   * where that request asked for the long entry and went to the main agent's model and thinking level now; undefined when
   * this process saw none, as after a restart, or when the page turned or pi compacted since, so the next request does
   * not start with it.
   */
  async cacheEntry(): Promise<CacheEntry | undefined> {
    const written = this.#retentions.written;
    if (!written || written.retention !== "long" || written.lifetimeMs === undefined) return undefined;
    const { model } = written;
    // Another model or thinking level does not read this entry.
    if (model.provider !== this.#model.provider || model.id !== this.#model.modelId || written.thinking !== this.#thinking) return undefined;
    const head = (await this.#root.context(context)).head;
    if (head && (written.after === undefined || head.id > written.after)) return undefined;
    const price = (counts: Partial<Usage>) =>
      calculateCost(model, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, ...counts }).total;
    const cacheWrite = model.cost.cacheWrite > 0;
    // pi prices a long cache write as Anthropic does, at twice the input price.
    const write = (tokens: number) => (cacheWrite ? { cacheWrite: tokens, cacheWrite1h: tokens } : { input: tokens });
    const tokens = written.prompt + written.output;
    // The next request reads the prompt from the entry and writes the answer after it; once the entry ended, it writes
    // all of it again. The new wake's own few tokens are left out of both.
    const wake = price({ cacheRead: written.prompt, ...write(written.output) });
    const again = price(write(tokens));
    return {
      at: written.at,
      lifetimeMs: written.lifetimeMs,
      model: `${model.provider}/${model.id}`,
      tokens,
      ...(wake > 0 || again > 0 ? { cost: { wake, again, cacheWrite } } : {}),
    };
  }

  /**
   * Change the model ("provider/modelId") or the thinking level. The children without a model of their own get the new
   * model too. Throws for an unknown model.
   */
  async configure(model: string, thinking: Thinking): Promise<void> {
    await requireChatModel(this.#models, model);
    this.#model = modelRef(model);
    this.#thinking = thinking;
    // The next requests have another model or thinking level: the last ones are not repeated.
    this.#warming?.cancel();
    await this.#root.configure({ model: this.#model, thinkingLevel: thinking }, context);
    await this.#configureChildren();
  }

  /**
   * Tokens in the context: the provider's count for the last request, plus an estimate of what came after.
   * pi estimates from characters, which counts Chinese at about half, so the estimate is doubled.
   */
  async contextStatus(): Promise<ContextStatus> {
    const window = this.#models.getModel(this.#model.provider, this.#model.modelId)?.contextWindow ?? DEFAULT_WINDOW;
    const messages: readonly Message[] = (await this.#root.context(context)).messages;
    let index = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]!;
      if (message.role === "assistant" && calculateContextTokens(message.usage) > 0) {
        index = i;
        break;
      }
    }
    let used = index >= 0 ? calculateContextTokens((messages[index] as Extract<Message, { role: "assistant" }>).usage) : 0;
    for (const message of messages.slice(index + 1)) used += 2 * estimateMessageTokens(message);
    // Before the first answer in this context, the provider has not counted the system prompt yet.
    if (index < 0) {
      const parts = await Promise.all(this.#options.sections.map(async (part) => (await part.render()) ?? ""));
      used += 2 * estimateMessageTokens({ role: "user", content: parts.join("\n\n"), timestamp: 0 });
    }
    // pi compacts in the background from (window - reserve - background), and blocks at (window - reserve).
    const policy = compactionFor(this.#models, this.#model, this.#options.compaction());
    const compactAt = window - policy.reserveTokens - (policy.backgroundTokens > 0 ? policy.backgroundTokens : 0);
    return { used, window, compactAt };
  }
}

/** A stopped child as its stop sees it: its reporters, and those still live. */
function stopOf(state: Readonly<ChildrenState>, record: Readonly<ChildRecord>): Stop {
  return {
    id: record.id,
    title: record.title,
    conversationId: record.conversationId,
    live: Object.entries(state.live).flatMap(([reporter, child]) => (child === record.id ? [reporter] : [])),
  };
}

/** Whether pi's model data gives the model of a request a price, for the failures that may have cost money. */
function pricedIn(models: Models): (message: AssistantMessage) => boolean {
  return (message) => priced(models.getModel(message.provider, message.model));
}

/**
 * Compaction for the model's context window: what bot.json sets, else the defaults, each at most 15% of the window,
 * so a small local model still has room to work.
 */
function compactionFor(models: Models, ref: ModelRef, set: Compaction): Required<Compaction> {
  const window = models.getModel(ref.provider, ref.modelId)?.contextWindow ?? DEFAULT_WINDOW;
  const fit = (tokens: number) => Math.min(tokens, Math.floor(window * 0.15));
  return {
    reserveTokens: set.reserveTokens ?? fit(RESERVE_TOKENS),
    keepRecentTokens: set.keepRecentTokens ?? fit(DEFAULT_COMPACTION_POLICY.keepRecentTokens),
    backgroundTokens: set.backgroundTokens ?? fit(DEFAULT_COMPACTION_POLICY.backgroundTokens),
  };
}

async function requireChatModel(models: Models, model: string, signal?: AbortSignal): Promise<void> {
  await requireModel(models, model, (provider, id) => models.getModel(provider, id), signal);
}

/**
 * A child's model ("provider/modelId"), or why it cannot be used: an unknown model, or one that is not signed in on this
 * computer, said now rather than as the child's first failed request.
 */
async function childModel(models: Models, model: string, signal?: AbortSignal): Promise<{ model: ModelRef } | { refused: string }> {
  const ref = modelRef(model);
  if (!ref.provider || !ref.modelId) return { refused: `the model must be "provider/modelId", not "${model}".` };
  const list = 'a codemode script lists the models you can use with models.getAvailableOfType("chat").';
  try {
    await requireChatModel(models, model, signal);
  } catch {
    if (signal?.aborted) throw signal.reason;
    return { refused: `unknown model ${model}; ${list}` };
  }
  const available = await models.getAvailable(ref.provider, signal ? { signal } : undefined);
  if (available.some((each) => each.id === ref.modelId)) return { model: ref };
  if (available.length === 0) {
    if (notOffered(ref.provider)) return { refused: `${model} is not signed in on this computer, and Pots does not offer the "${ref.provider}" login; ${list}` };
    return { refused: `${model} is not signed in on this computer: pi has no login or key for "${ref.provider}". A person signs in with pots login in their terminal; ${list}` };
  }
  return { refused: `the login for "${ref.provider}" on this computer cannot use ${model}; ${list}` };
}

/** How long a routine's check of its child's model may take, when it is added and at each run. */
const ROUTINE_MODEL_CHECK_MS = 20_000;

/**
 * childModel for a routine, which no one waits on: a provider that does not answer in time, or a check that fails,
 * refuses the model, so a run never stays running.
 */
async function routineChildModel(models: Models, model: string): Promise<{ model: ModelRef } | { refused: string }> {
  const wait = ROUTINE_MODEL_CHECK_MS * TIME_SCALE;
  // The time limit also ends pi's own work on a check that does not answer.
  const signal = AbortSignal.timeout(wait);
  const late = { refused: `the check of ${model} did not end in ${wait / 1_000} s: its provider did not answer.` };
  const found = await within(childModel(models, model, signal), wait).catch((cause: unknown) =>
    signal.aborted ? late : { refused: `the check of ${model} failed: ${cause instanceof Error ? cause.message : String(cause)}` },
  );
  return found ?? late;
}
