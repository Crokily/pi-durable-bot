import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal, withTelemetry } from "@earendil-works/chord/context";
import { type AssistantMessage, type ImageContent, isRetryableAssistantError, type Message, type Models, type TextContent, type Usage } from "@earendil-works/pi-ai";
import { calculateCost } from "@earendil-works/pi-ai/models";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  AgentDoc,
  AssistantEntry,
  configure,
  type Conversation,
  ConversationBusy,
  type ConversationDocToken,
  type ConversationId,
  type Cursor,
  createRegistry,
  DEFAULT_COMPACTION_POLICY,
  defineDoc,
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
import { type SqliteDatabase, SqliteStorage, type SqliteValue } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type BashExecution, createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { arr, bool, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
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
  lastTidied,
  leftRunning,
  PERSON_CAME,
  personWaits,
  readerOf,
  type Tidied,
  WaitInterrupted,
} from "./children.ts";
import { AN_APP, AppCalls, type AppTool, appTool, calledByApp, notMade, toldOfApp } from "./app-calls.ts";
import { type CallPictures, withCallPictures } from "./call-pictures.ts";
import { BackgroundCommands, BackgroundCommandsDoc, type CommandRecord, type RunningCommand } from "./background.ts";
import type { Choices, ChoicesSent } from "../core/choices.ts";
import type { KnownSecrets } from "../core/secrets.ts";
import { carriesOn, endedBy } from "../core/outage.ts";
import { SQLITE, sqliteErrorIn } from "../core/sql.ts";
import { TIME_SCALE } from "../core/time.ts";
import { Availability, FIRST_GAP_MS, type Failing, type HoldInfo, MAX_GAP_MS, MODEL_BACK_ENTRY, MODEL_SWITCH_ENTRY, priced, readFailing, readTries } from "./availability.ts";
import type { Codemode } from "./codemode.ts";
import type { Mcp } from "./mcp.ts";
import { deleteLeftForks, withAgeNote } from "./memory.ts";
import { modelRef, notOffered, POTS_IDENTITY, requireModel, within } from "./models.ts";
import { photonImages } from "./photon.ts";
import type { CommandScopes } from "./scopes.ts";
import { NO_SCREEN, renderBusy, type Screen, ScreenLeases } from "./screen.ts";
import { CacheRetentions } from "./retention.ts";
import { ToolEnvironments } from "./tool-environment.ts";
import { CacheWarming, type CacheWarmingMode } from "./warming.ts";

const context = BACKGROUND_CONTEXT;

interface PiCliTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: object;
  execute(toolCallId: string, params: never, signal: AbortSignal | undefined, onUpdate: undefined, context: never): Promise<{ content: (TextContent | ImageContent)[] }>;
}

function searchTool(tool: PiCliTool): ToolRegistration {
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    replay: "safe",
    // Without an extension context, pi's grep and find search from the folder they were made with: https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/tools/grep.ts#L137
    execute: async (args, api, call) => ({ output: (await tool.execute(String(api.callId), args as never, call.abortSignal, undefined, undefined as never)).content }),
  });
}

interface Stop {
  id: string;
  title: string;
  conversationId: ConversationId;
  live: readonly string[];
}

interface AgentActions {
  send(to: string, text: string, sendId: string, trace?: TelemetrySpan, choices?: Choices): Promise<{ message: string; recovered?: boolean; repeated?: boolean; choices?: ChoicesSent }>;
  react(message: string, emoji: string, remove: boolean, trace?: TelemetrySpan): Promise<void>;
  call(channel: string, method: string, params: Record<string, unknown>, trace?: TelemetrySpan): Promise<unknown>;
}

const TOLD = ["release", "ran", "list", "tidy"] as const;

export type Told = { [Fact in (typeof TOLD)[number]]?: string };

const WAKE_ENTRY = "bot.wake";

const ToldDoc = defineDoc<{ [Fact in keyof Told]?: { value: string; by: string } }>({
  checkpointWhen: () => false,
  kind: "bot.told",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
});

export type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface RoutineChildChoice {
  model?: string | null;
  thinking?: string | null;
}

export interface Compaction {
  reserveTokens?: number;
  keepRecentTokens?: number;
  backgroundTokens?: number;
}

export interface Database extends SqliteDatabase {
  readonly storageError: Error | undefined;
}

export async function openDatabase(path: string, options: { busyTimeoutMs?: number } = {}): Promise<Database> {
  const database = await openNodeSqliteDatabase(path, options);
  // pi's setting, NORMAL, can lose the newest commits when the power goes: https://www.sqlite.org/pragma.html#pragma_synchronous
  // On macOS, fsync leaves them in the drive's cache: https://www.sqlite.org/pragma.html#pragma_fullfsync
  await database.exec("PRAGMA synchronous = FULL; PRAGMA fullfsync = ON");
  let storageError: Error | undefined;
  const watched = <T>(work: Promise<T>): Promise<T> =>
    work.catch((error: unknown) => {
      storageError ??= sqliteErrorIn(error, [SQLITE.IOERR, SQLITE.FULL]);
      throw error;
    });
  return {
    get storageError() {
      return storageError;
    },
    exec: (sql) => watched(database.exec(sql)),
    run: (sql, ...params) => watched(database.run(sql, ...params)),
    runCounted: (sql, ...params) => watched(database.runCounted(sql, ...params)),
    // Node's get() does not look at how the statement ends, which is where a write is committed: https://github.com/nodejs/node/blob/v24.22.1/src/node_sqlite.cc#L3276
    get: async <T extends object>(sql: string, ...params: SqliteValue[]) => (await watched(database.all<T>(sql, ...params)))[0],
    all: (sql, ...params) => watched(database.all(sql, ...params)),
    transaction: (callback) => watched(database.transaction(callback)),
    close: () => database.close(),
  };
}

const callPictures = (from: CallPictures) =>
  hook(GenerationTask, {
    beforeRequest: async (request, api) => {
      if (api.conversationId !== ROOT_CONVERSATION_ID) return undefined;
      const messages = await withCallPictures(request.messages, from);
      return messages && { messages };
    },
  });

export type StandIn = {
  model: string;
  own: string;
  why: string;
  since: number;
  limits: { [model: string]: Pick<HoldInfo, "since" | "until" | "checksEnd"> };
};

const StandInDoc = defineDoc<{ now?: StandIn }>({
  checkpointWhen: () => false,
  kind: "bot.stand-in",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
});

export interface AgentOptions {
  callPictures?: CallPictures;
  database: Database;
  secrets?: KnownSecrets;
  models: Models;
  availability?: Availability;
  modelBack?: (failing: Failing, now: number, switched: boolean) => Promise<{ text: string; dropped: () => void } | undefined>;
  cacheWarming?: () => CacheWarmingMode;
  model: string;
  thinking: Thinking;
  ownModel?: () => string;
  standIn?: (kept: StandIn) => { model: string; thinking: Thinking } | undefined;
  compaction: () => Compaction;
  workspace: string;
  shellEnv: NodeJS.ProcessEnv;
  scopes?: CommandScopes;
  screen: {
    current(): Screen;
    bot: string;
    name(): string;
    leases?: ScreenLeases;
    before?(held: () => boolean): Promise<string | undefined>;
  };
  /**
   * pi-durable keeps a changed section in its place and appends a new one until the next baseline:
   * https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/harness/prompt.ts#L65-L67
   */
  sections: readonly AgentSection[];
  children: {
    max(): number;
    sections: readonly AgentSection[];
    place(): string | undefined;
    at?(place: string): string | undefined;
    failed(failure: ChildFailure, context: Context): Promise<string>;
  };
  refreshPinned?: () => Promise<void>;
  memoryFolders?: () => readonly string[];
  toolPolicy?: ToolHooks["beforeTool"];
  codemode: Codemode;
  mcp?: Mcp;
  actions: AgentActions;
  places?: () => string[];
  commandEnded?: (record: CommandRecord, restarted: boolean) => Promise<void>;
  telemetry?: TelemetryContext;
  log: (message: string, data?: Record<string, unknown>) => void;
}

interface AgentSection {
  name: string;
  render: (input?: PromptInput, context?: Context) => Promise<string | undefined> | string | undefined;
  pin?: boolean;
  servers?: boolean;
}

export interface ContextStatus {
  used: number;
  window: number;
  compactAt: number;
}

export interface CacheUse {
  requests: number;
  input: number;
  cacheRead: number;
  cost: number;
  missed: number;
  missedCost: number;
}

export interface CacheEntry {
  at: number;
  lifetimeMs: number;
  model: string;
  tokens: number;
  cost?: { wake: number; again: number; cacheWrite: boolean };
}

const CALL_OUTPUT_CHARS = 30_000;
const INTERRUPT_WAIT_MS = 10_000;
const DEFAULT_WINDOW = 200_000;
const RESERVE_TOKENS = 32_768;
const PI_ESTIMATE_UNDERCOUNT = 2;
const MAX_WINDOW_SHARE = 0.15;

export class Agent {
  readonly #options: AgentOptions;
  readonly #harness: Harness;
  readonly #root: Conversation;
  readonly #models: Models;
  #model: ModelRef;
  #thinking: Thinking;
  #runInputs: readonly string[] | undefined;
  #runSince: number | undefined;
  #runSeen = false;
  readonly #runListeners = new Set<(inputs: readonly string[] | undefined) => void>();
  readonly #childrenListeners = new Set<() => void>();
  #retry: { at: number; error: string } | undefined;
  readonly #retryListeners = new Set<(retry: { at: number; error: string } | undefined) => void>();
  #disposeView?: () => void;
  #children: readonly ChildInfo[] = [];
  #disposeChildren?: () => void;
  #warming: CacheWarming | undefined;
  #retentions!: CacheRetentions;
  #childExtensions: { add: readonly Extension[]; remove: readonly Extension[] } = { add: [], remove: [] };
  #startChild?: ChildrenTools["start"];
  #appCalls!: AppCalls;
  #childModel?: (model: string) => Promise<{ model: ModelRef } | { refused: string }>;
  #closing = false;
  #failure: Error | undefined;
  #unfinishedStops: Stop[] = [];
  #background!: BackgroundCommands;
  #disposeInbox?: () => void;
  #personWaits = false;
  #tools: NonNullable<LiveState["tools"]> = [];
  readonly #interrupted = new Set<string>();
  #resumed = false;
  readonly #telling = new Set<string>();
  readonly #outputs: Map<string, number | undefined>;
  readonly crashTests: {
    afterStopMark?: (child: string) => void;
    holdAfterStopMark?: (child: string) => Promise<void>;
    holdChildStart?: (starter: string) => Promise<void>;
    beforeChildFailure?: (reporter: string) => void;
    afterChildFailure?: (reporter: string) => void;
    beforeChildKeep?: (child: string, signal: AbortSignal) => Promise<void>;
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
    // Before pi-durable opens its tables, which it migrates on open: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/storage/sqlite/storage.ts#L136
    await requireChatModel(models, options.model);
    const connection = new Proxy(options.database, {
      get: (target, property) =>
        property === "close" ? async () => {} : typeof Reflect.get(target, property) === "function" ? Reflect.get(target, property).bind(target) : Reflect.get(target, property),
    });
    const storage = await SqliteStorage.open(connection, { prefix: "pi_" });
    const left = await deleteLeftForks(options.database);
    if (left > 0) options.log("deleted memory forks a stop left", { forks: left });
    const text = (value: string) => [{ type: "text" as const, text: value }];
    const leases = () => options.screen.leases ?? ScreenLeases.shared();
    let children: readonly ChildInfo[] = [];
    const describeAgent = (conversation: string) => {
      if (conversation === String(ROOT_CONVERSATION_ID)) return "the main agent";
      const child = children.find((each) => each.conversationId === conversation);
      return child ? `the main agent's child ${child.id} ("${child.title}")` : `the agent of conversation ${conversation}`;
    };
    const base = Object.fromEntries(Object.entries(options.shellEnv).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const environment =
      (extra: Record<string, string> = {}) =>
      (execution: BashExecution) => {
        execution.inheritEnv = false;
        execution.env = { ...base, ...extra, ...execution.env };
      };
    const childEnv = async (conversation: ConversationId, read: () => Promise<Readonly<ChildrenState> | undefined>): Promise<Record<string, string>> => {
      if (conversation === ROOT_CONVERSATION_ID) return {};
      const child = Object.values((await read())?.children ?? {}).find((each) => each.conversationId === conversation);
      return child ? { POTS_CHILD: child.id } : {};
    };
    const outputs = new Map<string, number | undefined>();
    const secrets = options.secrets;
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
    const mainCall = async (api: { conversationId: ConversationId; taskId: TaskId; getTask: (id: TaskId, context: Context) => Promise<{ input: JsonValue } | undefined> }, call: Context) =>
      api.conversationId === ROOT_CONVERSATION_ID && ((await api.getTask(api.taskId, call))?.input as { kind?: unknown } | undefined)?.kind === "model";
    const timed = <T extends ToolRegistration>(tool: T, movable?: "bash" | "screen"): T =>
      defineTool({
        ...tool,
        execute: async (args, api, call) => {
          if (movable && (await mainCall(api, call))) return background.run(movable, args as { command?: unknown; timeout?: unknown }, api, call, (inner) => tool.execute(args, inner, call));
          const key = String(api.taskId);
          outputs.set(key, undefined);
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
            const result = await tool.execute(args, wrapped, call);
            const forScripts = result.structuredOutput as { truncated?: boolean } | undefined;
            // pi gives a script the start and the end of a long output from its file, not masked, and the cut can be inside a secret: https://github.com/earendil-works/pi/blob/v1.12.0/packages/durable/src/tools/bash.ts#L207-L245
            if (!movable || !masked || !forScripts?.truncated) return result;
            return { ...result, structuredOutput: { ...forScripts, output: wrapped.retainedOutput().text } };
          } finally {
            flush();
            outputs.delete(key);
          }
        },
      }) as T;
    const channelTools = [
      defineTool({
        name: "send",
        description:
          "Say something in a channel. to: a place, thread, message or person address, copied from a wake message or the log. " +
          "A place gets a new message; a thread or message gets a reply in that thread; a person gets a DM. text: Markdown; " +
          "write <person address> to mention someone. choices: short answers shown as buttons under the message, one press each; the first press wakes you with the choice " +
          "and who chose it, and Pots marks the message with it. Where the chat app shows no buttons for them, they go at the end of the text as a numbered list. " +
          "Sent once, also across restarts; when the outcome is not known, the error says so. Returns the new message's address, and how the choices went.",
        parameters: obj({ to: str(), text: str(), choices: opt(arr(str())) }, { open: true }),
        replay: "safe",
        execute: async (args, api, call) => {
          const sent = await actions.send(args.to, args.text, `tool:${api.taskId}`, call.telemetry, args.choices);
          const shown = !sent.choices ? "" : sent.choices.as === "buttons" ? " (choices as buttons)" : ` (choices as a numbered list at the end of the text: ${sent.choices.why})`;
          return { output: text(`sent: ${sent.message}${shown}${sent.recovered ? " (found after a restart, not sent again)" : ""}`) };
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
        replay: "unsafe",
        execute: async (args, api, call) => {
          const screen = options.screen.current();
          if (screen.key === undefined) return { output: text(NO_SCREEN), isError: true };
          const app = await calledByApp(api, call);
          const conversation = app ? `app-call:${api.taskId}` : String(api.conversationId);
          const taken = leases().take(screen.key, { bot: options.screen.bot, name: options.screen.name(), agent: app ? AN_APP : describeAgent(conversation), conversation });
          if (!taken.ok) {
            const busy = renderBusy(screen, taken.lease, leases().idleMs, options.screen.bot);
            return { output: text(busy), isError: true, ...(app ? notMade(busy) : {}) };
          }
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
            if (app) self().#releaseScreen(conversation);
          }
        },
      }),
      "screen",
    );

    let harness: Harness | undefined;
    let refresh: "waiting" | "rendered" | "done" = options.refreshPinned ? "waiting" : "done";
    const recordRefresh = hook(GenerationTask, {
      beforeRequest: async (_request, api) => {
        if (api.conversationId !== ROOT_CONVERSATION_ID || refresh !== "rendered") return undefined;
        refresh = "done";
        await options.refreshPinned!().catch((error: unknown) => options.log("could not record the refresh", { error: String(error) }));
        return undefined;
      },
    });
    // At a page start, pi-durable writes every section anew: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/harness/prompt.ts#L61-L62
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
    const withServers = async (input: PromptInput, context: Context): Promise<PromptInput> => {
      const before = options.mcp?.extensions();
      options.mcp?.reload();
      if (options.mcp?.extensions() === before || !harness) return input;
      const conversation = await harness.conversation(input.conversationId, context);
      return conversation ? { ...input, agent: await conversation.agent(context) } : input;
    };
    const render = (part: AgentSection) => async (input: PromptInput, context: Context) => {
      const text = await part.render(part.servers ? await withServers(input, context) : input, context);
      if (!part.pin || text === undefined) return text;
      const shown = input.shown[part.name];
      if (input.conversationId !== ROOT_CONVERSATION_ID) return shown;
      if (refresh !== "done") refresh = "rendered";
      if (refresh !== "done" || shown === undefined || shown === text) return text;
      return (await startsPage(input, context)) ? text : shown;
    };
    const bot = defineExtension({
      name: "bot",
      tools: [...channelTools, screenTool],
      sections: options.sections.map((part) => section(part.name, render(part), { tag: false })),
      hooks: [recordRefresh, ...(options.callPictures ? [callPictures(options.callPictures)] : [])],
    });
    const firstText = async (conversation: ConversationId, name: string, context: Context) => {
      const page = await (await harness?.conversation(conversation, context))?.entries({ order: "ascending" }, 10, undefined, context);
      const first = page?.items.find((entry) => SystemEntry.is(entry))?.model?.find((message) => message.role === "system");
      return first?.role === "system" ? (first.sections?.[name] ?? undefined) : undefined;
    };
    const childRender = (part: AgentSection) => async (input: PromptInput, context: Context) => {
      const text = await part.render(part.servers ? await withServers(input, context) : input, context);
      if (!part.pin || text === undefined) return text;
      return input.shown[part.name] ?? (await firstText(input.conversationId, part.name, context)) ?? text;
    };
    const child = defineExtension({
      name: "child",
      tools: [screenTool],
      sections: options.children.sections.map((part) => section(part.name, childRender(part), { tag: false })),
    });
    const warmable = (conversation: string) =>
      !(agent && agent.#closing) && (conversation === String(ROOT_CONVERSATION_ID) || children.some((each) => each.conversationId === conversation && each.stoppedAt === undefined));
    const warming = options.cacheWarming ? await CacheWarming.open(models, options.cacheWarming, warmable, options.log) : undefined;
    const retentions = new CacheRetentions((conversation) => conversation === String(ROOT_CONVERSATION_ID));
    if (warming)
      warming.onWarmed = (conversation, request, at) => (conversation === String(ROOT_CONVERSATION_ID) ? retentions.warmed(request, at) : undefined);
    const environments = new ToolEnvironments();
    const availability = options.availability ?? new Availability();
    if (!options.availability) availability.start();
    const watched = availability.wrap(models);
    const notes = new WeakMap<AbortSignal, { text: string; at: number; dropped: () => void }>();
    const drop = (signal: AbortSignal, note: { dropped: () => void }) => {
      if (notes.get(signal) !== note) return;
      notes.delete(signal);
      note.dropped();
    };
    const requestHooks = hook(GenerationTask, {
      beforeRequest: async (request, api, hookContext) => {
        const signal = requestSignal(api);
        const conversation = String(api.conversationId);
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
        const pages = (cursor: unknown) => api.entries({}, 20, cursor as Cursor | undefined, hookContext);
        const tries = await readTries(pages, pricedIn(models));
        availability.request(signal, tries.failing, tries.cut);
        if (!signal || api.conversationId !== ROOT_CONVERSATION_ID || !options.modelBack) return undefined;
        const { failing } = await readTries(pages, pricedIn(models), undefined, false);
        if (!failing) return undefined;
        const now = Date.now();
        const back = await options.modelBack(failing, now, failing.since !== tries.failing?.since).catch((error: unknown) => {
          options.log("could not write the note about the model's failures", { error: String(error) });
          return undefined;
        });
        if (back === undefined) return undefined;
        const note = { text: back.text, at: now, dropped: back.dropped };
        const earlier = notes.get(signal);
        if (earlier) drop(signal, earlier);
        notes.set(signal, note);
        signal.addEventListener("abort", () => drop(signal, note), { once: true });
        if (signal.aborted) drop(signal, note);
        return { messages: [...request.messages, { role: "user", content: back.text, timestamp: now }] };
      },
      afterResponse: async (message, api) => {
        warming?.response(String(api.conversationId), message);
        const signal = requestSignal(api);
        retentions.answered(signal, message);
        const note = signal ? notes.get(signal) : undefined;
        if (!note || message.stopReason === "deferred") return;
        if (message.stopReason === "error" || message.stopReason === "aborted") return drop(signal!, note);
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
    const processor = await photonImages();
    const read = createReadTool({ images: processor });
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
    const coding = defineExtension({
      name: "coding-tools",
      tools: [
        defineTool({ ...read, execute: async (args, api, call) => withAgeNote(await read.execute(args, api, call), args.path, options.memoryFolders?.() ?? [], options.workspace) }),
        createWriteTool(),
        createEditTool(),
        timed(
          defineTool({ ...createBashTool(), execute: async (args, api, call) => createBashTool({ prepare: environment(await childEnv(api.conversationId, () => api.snapshot(Children, ROOT_CONVERSATION_ID, call))) }).execute(args, api, call) }),
          "bash",
        ),
        searchTool(createGrepToolDefinition(options.workspace)),
        searchTool(createFindToolDefinition(options.workspace)),
      ],
      hooks: [
        requestHooks,
        ...(options.toolPolicy ? [hook(ToolTask, { beforeTool: options.toolPolicy })] : []),
        ...(secrets ? [hook(ToolTask, { afterTool: (_call, result) => secrets.maskResult(result) })] : []),
      ],
    });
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
    const mcp = () => options.mcp?.extensions() ?? [];
    let agent: Agent | undefined;
    const self = () => {
      if (!agent) throw new Error("the agent is still starting");
      return agent;
    };
    const childrenTools = childrenExtension({
      mainModel: () => self().#model,
      childModel: (model) => childModel(models, model),
      tryHeld: (model) => availability.tryForChild(model.provider, model.modelId),
      held: (model) => availability.refusesChild(model.provider, model.modelId),
      max: () => options.children.max(),
      place: () => options.children.place(),
      at: (place) => options.children.at?.(place),
      extensions: () => childExtensions,
      last: async (conversationId, context) => lastStep(await self().#harness.conversation(conversationId, context), context).catch(() => undefined),
      failed: async (failure, context) => {
        const last = await lastStep(await self().#harness.conversation(Number(failure.child.conversationId) as ConversationId, context), context).catch(() => undefined);
        return options.children.failed(last === undefined ? failure : { ...failure, last }, context);
      },
      withdraw: async (submission, conversation = ROOT_CONVERSATION_ID) => {
        await self().#harness.abortSubmission(Number(submission) as SubmissionId, context, conversation);
      },
      stop: (id, byApp) => self().stopChild(id, undefined, byApp),
      activity: (conversation) => self().#activity(conversation),
      interrupt: (child) => self().interruptChild(child),
      settled: (conversation) => self().#releaseScreen(conversation),
      left: async (children) => (options.scopes ? options.scopes.left(children) : []),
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
    const appCalls = new AppCalls();
    const childExtensions = { add: [child], remove: [bot] };
    const registry = createRegistry();
    registry.install(fitImages);
    registry.install(coding);
    registry.install(bot);
    registry.install(tasks);
    registry.install(defineExtension({ name: "app-calls", tasks: [appCalls.task] }));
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

    harness = await Harness.open(
      storage,
      {
        models: environments.wrap(retentions.wrap(warming ? warming.wrap(watched) : watched)),
        identity: POTS_IDENTITY,
        registry,
        settings: {
          get extensions() {
            return [fitImages, coding, bot, tasks, codemode, ...mcp()];
          },
          steeringMode: "all",
          followUpMode: "all",
          afterFailedRun: "continue",
          get retry() {
            const now = Date.now();
            const next = availability.nextEnd(now);
            const gap = next === undefined ? MAX_GAP_MS : Math.min(MAX_GAP_MS, Math.max(1_000 * TIME_SCALE, next - now + 1_000));
            return { enabled: true, maxRetries: Number.MAX_SAFE_INTEGER, baseDelayMs: FIRST_GAP_MS, maxAgentDelayMs: Math.round(gap) };
          },
          get compaction() {
            const main = agent ? agent.#model : modelRef(options.model);
            const set = options.compaction();
            const policy = compactionFor(models, main, set, modelRef(options.ownModel?.() ?? options.model));
            const others = new Set(children.flatMap((child) => (child.model !== undefined && child.model !== `${main.provider}/${main.modelId}` ? [child.model] : [])));
            if (others.size === 0) return policy;
            return { ...policy, modelOverrides: Object.fromEntries([...others].map((model) => [model, compactionFor(models, modelRef(model), set)])) };
          },
        },
        env: () => (options.scopes ? options.scopes.env({ cwd: options.workspace, shellEnv: options.shellEnv }) : new NodeExecutionEnv({ cwd: options.workspace, shellEnv: options.shellEnv })),
        ...(options.telemetry ? { telemetry: options.telemetry } : {}),
        onReport: (report) => {
          options.log("pi report", { type: report.kind, error: String(report.error) });
          if (report.kind === "storage_failed" && agent) agent.#failure = report.error instanceof Error ? report.error : new Error(String(report.error));
        },
      },
      context,
    );
    const root = await harness.root(context, { agent: { model: modelRef(options.model), thinkingLevel: options.thinking } });
    const before = (await harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context))?.model;
    const kept = (await harness.snapshot(StandInDoc, ROOT_CONVERSATION_ID, context))?.now;
    const standIn = kept && options.standIn?.(kept);
    await root.configure({ cwd: options.workspace }, context);
    agent = new Agent(options, harness, root, outputs);
    if (before) agent.#model = before;
    agent.#background = background;
    agent.#warming = warming;
    agent.#retentions = retentions;
    agent.#childExtensions = childExtensions;
    agent.#startChild = childrenTools.start;
    agent.#appCalls = appCalls;
    agent.#childModel = (model) => routineChildModel(models, model);
    await agent.#watchRun();
    await agent.#watchInbox();
    await agent.#watchChildren((list) => (children = list));
    await agent.#holdUnfinishedStops();
    await agent.configure(standIn?.model ?? options.model, standIn?.thinking ?? options.thinking, standIn && kept);
    return agent;
  }

  async resume(): Promise<void> {
    this.#harness.resume();
    this.#resumed = true;
    this.#interruptWaits();
    const left = await this.#harness.snapshot(BackgroundCommandsDoc, ROOT_CONVERSATION_ID, context);
    for (const task of Object.keys(left?.commands ?? {})) void this.#tellEnd(task, true);
    for (const stop of this.#unfinishedStops.splice(0)) await this.#finishStop(stop);
  }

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
      const ended = this.#runInputs !== undefined && inputs?.[0] !== this.#runInputs[0] ? this.#runInputs : undefined;
      if (inputs === undefined) this.#runSince = undefined;
      else if (this.#runSeen && (this.#runInputs === undefined || ended)) this.#runSince = Date.now();
      this.#runSeen = true;
      this.#runInputs = inputs;
      this.#tools = live.tools ?? [];
      queueMicrotask(() => this.#interruptWaits());
      if (!ended && !changed) return;
      // A pi-durable observer may not await or call the Session: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/types.ts#L1147-L1148
      queueMicrotask(() => {
        try {
          if (ended && !this.#background.screenRuns()) this.#releaseScreen(String(ROOT_CONVERSATION_ID));
          if (changed) for (const listener of this.#runListeners) listener(inputs);
        } catch (error) {
          this.#options.log("a run change failed", { error: String(error) });
        }
      });
    };
    this.#disposeView = await this.#observe(LiveDoc, update);
  }

  async #watchInbox(): Promise<void> {
    this.#disposeInbox = await this.#observe(InboxDoc, (inbox) => {
      this.#personWaits = personWaits(inbox);
      const waits = this.#personWaits;
      queueMicrotask(() => {
        this.#background.setWaiting(waits);
        this.#interruptWaits();
      });
    });
  }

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

  get failure(): Error | undefined {
    return this.#failure;
  }

  backgroundCommands(): RunningCommand[] {
    return this.#background.running();
  }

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
    // pi-durable can call an observer before the attaching promise resolves: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/types.ts#L1147
    if (!changed) update(observation.value);
    return () => observation.detach();
  }

  tidied(): Promise<Tidied | undefined> {
    return this.#root.commit(lastTidied, context);
  }

  async shownAt(section: string): Promise<number | undefined> {
    const { messages } = await this.#root.context(context);
    return messages.findLast((message) => message.role === "system" && message.sections?.[section] !== undefined)?.timestamp;
  }

  async #watchChildren(changed: (children: readonly ChildInfo[]) => void): Promise<void> {
    await this.#root.commit(async (tx) => {
      await tx.doc(Children, ROOT_CONVERSATION_ID);
    }, context);
    this.#disposeChildren = await this.#observe(Children, (value) => {
      const list = Object.values(value.children)
        .map(childInfo)
        .sort((a, b) => a.startedAt - b.startedAt);
      this.#children = list;
      changed(list);
      for (const listener of this.#childrenListeners) listener();
    });
  }

  get children(): readonly ChildInfo[] {
    return this.#children;
  }

  async childrenNow(children: readonly ChildInfo[] = this.#children): Promise<ChildInfo[]> {
    return Promise.all(
      children.map(async (child) => {
        if (child.since === undefined || child.stoppedAt !== undefined) return child;
        const activity = await this.#activity(Number(child.conversationId) as ConversationId);
        return activity === undefined ? child : { ...child, activity };
      }),
    );
  }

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

  async tools(): Promise<AppTool[]> {
    this.#options.mcp?.reload();
    await this.#options.mcp?.ready("api()", undefined);
    const { callable } = await this.#root.agent(context);
    return callable.map(appTool);
  }

  async callTool(request: string, name: string, args: JsonObject): Promise<JsonValue> {
    this.#options.mcp?.reload();
    await this.#options.mcp?.ready(name, undefined);
    return this.#appCalls.call(this.#harness, request, name, args, context);
  }

  async interruptChild(child: ChildInfo): Promise<string> {
    const before = await this.#activity(Number(child.conversationId) as ConversationId);
    if (before === undefined) return `Could not read what ${child.id} does now, so nothing was interrupted.`;
    if (before.calls.length === 0) {
      const now = describeActivity({ ...before, waiting: 0 }, Date.now());
      return `${child.id} is in no tool call now, so nothing was interrupted.${now.length > 0 ? ` ${now.join(" ")}` : ""}`;
    }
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

  async #configureChildren(): Promise<void> {
    const children = this.#children.filter((child) => child.stoppedAt === undefined);
    if (children.length === 0) return;
    const model = this.#model;
    await this.#root.commit(async (tx) => {
      for (const child of children) {
        await configure(tx, Number(child.conversationId) as ConversationId, { extensions: this.#childExtensions, ...(child.model === undefined ? { model } : {}) });
      }
    }, context);
  }

  async stopChild(id: string, by?: string, byApp = false): Promise<string> {
    const found = await this.#root.commit(async (tx) => {
      const state = await tx.doc(Children, ROOT_CONVERSATION_ID);
      const record = Object.hasOwn(state.children, id) ? state.children[id] : undefined;
      if (!record || (by !== undefined && record.parent !== by)) return undefined;
      if (byApp && record.stoppedAt === undefined) record.stoppedByApp = true;
      const records = [record, ...descendants(state, id).map((below) => state.children[below]!)].filter((each) => !each.stopFinished);
      for (const each of records) {
        for (const reporter of stopOf(state, each).live) {
          const submission = await tx.submissionByRequest(each.conversationId, `child:${reporter}`);
          if (submission?.type === "input" && submission.status === "done") keepAnswer(each, submission.answer);
        }
      }
      const stops = records.map((each) => {
        const marked = each.stoppedAt === undefined;
        each.stoppedAt ??= Date.now();
        delete each.since;
        return { marked, ...stopOf(state, each) };
      });
      await endWaits(tx, records);
      return { title: record.title, stops, parent: record.parent === undefined ? undefined : state.children[record.parent]?.conversationId };
    }, context);
    if (!found) return `No child ${id}${by === undefined ? "" : " of yours"}.`;
    for (const stop of found.stops) if (stop.marked) this.crashTests.afterStopMark?.(stop.id);
    await this.crashTests.holdAfterStopMark?.(id);
    for (const stop of found.stops) await this.#finishStop(stop);
    if (found.stops[0]?.id !== id) return `${id} ("${found.title}") was stopped before.`;
    const below = found.stops.slice(1).map((stop) => stop.id);
    const { scopes } = this.#options;
    const left = scopes ? await scopes.left(found.stops.map((stop) => stop.id)) : [];
    if (left?.length !== 0) {
      const parent = found.parent === undefined ? undefined : await this.#harness.conversation(found.parent, context);
      await this.#root.commit(async (tx) => {
        const state = await tx.doc(Children, ROOT_CONVERSATION_ID);
        const reader = readerOf(state, state.children[id]!);
        const to = reader.conversationId === ROOT_CONVERSATION_ID ? this.#root : parent;
        await to?.admit(tx, leftRunning(`child-stop-left:${id}`, { id, title: found.title }, "was stopped", below, left, Date.now(), reader));
      }, context);
    }
    return `Stopped ${id} ("${found.title}")${below.length > 0 ? ` and the children it started: ${below.join(", ")}` : ""}. Nothing comes back from ${below.length > 0 ? "them" : "it"}.`;
  }

  async #finishStop(stop: Stop): Promise<void> {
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
      if (!record) return;
      if (record.stoppedByApp) await this.#root.admit(tx, toldOfApp(`app-stop:${stop.id}`, `stopped your child ${stop.id} "${record.title}"]`, Date.now()));
      record.stopFinished = true;
    }, context);
  }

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

  async childChoiceProblem(choice: RoutineChildChoice): Promise<string | undefined> {
    if (choice.thinking != null && !(THINKING_LEVELS as readonly string[]).includes(choice.thinking))
      return `unknown thinking level "${choice.thinking}"; use one of ${THINKING_LEVELS.join(", ")}.`;
    if (choice.model == null) return undefined;
    const check = this.#childModel;
    if (!check) throw new Error("the agent is still starting");
    const found = await check(choice.model);
    return "refused" in found ? found.refused : undefined;
  }

  async startChild(who: { routine: string } | { tidy: true }, brief: string, choice: RoutineChildChoice = {}): Promise<{ id: string } | { refused: string } | { working: string }> {
    const start = this.#startChild;
    const check = this.#childModel;
    if (!start || !check) throw new Error("the agent is still starting");
    const chosen = choice.model ?? undefined;
    const model = chosen === undefined ? this.#model : await check(chosen).then((found) => ("refused" in found ? found : found.model));
    const thinking = (choice.thinking ?? DEFAULT_CHILD_THINKING) as Thinking;
    const names = "routine" in who ? { title: who.routine, from: `routine ${who.routine}` } : { title: "tidy", from: "Pots" };
    const started = await this.#root.commit(
      (tx) => start(tx, { ...names, ...who, brief, ...(chosen === undefined ? {} : { chosen }), model, thinking }, Date.now()),
      context,
    );
    if ("stopped" in started) throw new Error("a child that Pots starts has no parent");
    if ("held" in started) return { refused: started.held };
    if (!("full" in started)) return started;
    return { refused: `${started.full.length} children work now, as many as the cap (settings.maxChildren in bot.json)` };
  }

  async stopChildren(by?: string): Promise<string[]> {
    const results: string[] = [];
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
    try {
      await this.#background.close();
      await this.#harness.close(context);
    } finally {
      this.#releaseScreen();
      await this.#options.mcp?.close();
    }
  }

  #releaseScreen(conversation?: string): void {
    try {
      (this.#options.screen.leases ?? ScreenLeases.opened)?.release(this.#options.screen.bot, conversation);
    } catch (error) {
      this.#options.log("could not give up the screen", { error: String(error) });
    }
  }

  async submit(input: {
    id: string;
    text: string;
    steer: boolean;
    data?: JsonObject;
    caller?: TelemetrySpan | undefined;
    command?: string;
    tell?: (told: Told) => string | undefined;
  }): Promise<{
    id: string;
    text: string;
    trace?: TelemetryCarrier;
  }> {
    this.#options.mcp?.reload();
    const draft = {
      type: "input" as const,
      content: input.text,
      requestId: input.id,
      whenBusy: input.steer ? ("steer" as const) : ("followUp" as const),
      entry: { kind: WAKE_ENTRY, data: { ...input.data, wake: input.id } },
    };
    const caller = input.caller ? withTelemetry(input.caller, context) : context;
    const { command, tell } = input;
    let text = input.text;
    const submission =
      command === undefined && tell === undefined
        ? await this.#root.submit(draft, caller)
        : await this.#harness.submission(
            await this.#root.commit(async (tx) => {
              text = input.text;
              if (tell && (await tx.submissionByRequest(ROOT_CONVERSATION_ID, input.id)) === undefined) {
                const doc = await tx.doc(ToldDoc, ROOT_CONVERSATION_ID);
                const told: Told = {};
                for (const fact of TOLD) {
                  const kept = doc[fact];
                  if (!kept) continue;
                  const carrier = await tx.submissionByRequest(ROOT_CONVERSATION_ID, kept.by);
                  if (carrier?.status === "unanswered" && carrier.entry === undefined) delete doc[fact];
                  else told[fact] = kept.value;
                }
                const news = tell(told);
                for (const fact of TOLD) {
                  const value = told[fact];
                  if (value !== undefined && value !== doc[fact]?.value) doc[fact] = { value, by: input.id };
                }
                if (news) text = `${text}\n\n${news}`;
              }
              const id = await this.#root.admit(tx, { ...draft, content: text });
              if (command !== undefined) delete (await tx.doc(BackgroundCommandsDoc, ROOT_CONVERSATION_ID)).commands[command];
              return id;
            }, caller),
            context,
          );
    if (!submission) throw new Error("the submission is gone");
    const { trace } = await submission.status(context);
    return { id: String(submission.id), text, ...(trace ? { trace } : {}) };
  }

  async submitted(id: string): Promise<boolean> {
    return this.#root.commit(async (tx) => (await tx.submissionByRequest(ROOT_CONVERSATION_ID, id)) !== undefined, context);
  }

  async runError(inputs: readonly string[]): Promise<string | undefined> {
    for (const id of inputs) {
      const submission = await this.#harness.submission(Number(id) as SubmissionId, context);
      const record = (submission ? await submission.status(context) : undefined) as { status: string; reason?: string; detail?: unknown } | undefined;
      if (record?.status === "unanswered" && record.reason === "model_error") return String(record.detail ?? "the model request failed");
    }
    return undefined;
  }

  async pending(ids: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (const id of ids) {
      const submission = await this.#harness.submission(Number(id) as SubmissionId, context);
      const record = submission ? await submission.status(context) : undefined;
      if (record?.status === "queued" || record?.status === "placed") found.add(id);
    }
    return found;
  }

  get runInputs(): readonly string[] | undefined {
    return this.#runInputs;
  }

  get runSince(): number | undefined {
    return this.#runSince;
  }

  get retry(): { at: number; error: string } | undefined {
    return this.#retry;
  }

  onRetryChange(listener: (retry: { at: number; error: string } | undefined) => void): void {
    this.#retryListeners.add(listener);
  }

  async owesAnswer(): Promise<boolean> {
    const last = (await this.#root.context(context)).messages.at(-1);
    return last !== undefined && last.role !== "assistant";
  }

  async openWakes(): Promise<string[]> {
    const wakes: string[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await this.#root.entries({}, 20, cursor, context);
      for (const entry of page.items) {
        const wake = entry.kind === WAKE_ENTRY ? (entry.data as { wake?: unknown } | undefined)?.wake : undefined;
        if (typeof wake === "string") wakes.unshift(wake);
        const message = AssistantEntry.is(entry) ? entry.model?.[0] : undefined;
        if (message?.role === "assistant" && closesWakes(message)) return wakes;
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return wakes;
  }

  async waitingInputs(): Promise<string[]> {
    const inbox = await this.#harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, context);
    return [...(this.#runInputs ?? []), ...(inbox?.items ?? []).flatMap((item) => (item.mode === "write" ? [] : [String(item.id)]))];
  }

  failing(): Promise<Failing | undefined> {
    return readFailing((cursor) => this.#root.entries({}, 20, cursor as Cursor | undefined, context), pricedIn(this.#models));
  }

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

  onChildrenChange(listener: () => void): void {
    this.#childrenListeners.add(listener);
  }

  onRunChange(listener: (inputs: readonly string[] | undefined) => void): void {
    this.#runListeners.add(listener);
  }

  async page(): Promise<{ from: number; to: number }> {
    const page = await this.#options.database.get<{ from: number; to: number }>(
      `SELECT coalesce((SELECT max(id) FROM pi_entries WHERE conversation_id = ?1 AND head IS NOT NULL AND json_extract(record, '$.kind') = 'pi.reset'),
         (SELECT min(id) FROM pi_entries WHERE conversation_id = ?1), 0) AS "from",
         coalesce((SELECT max(id) FROM pi_entries WHERE conversation_id = ?1), 0) AS "to"`,
      ROOT_CONVERSATION_ID,
    );
    return page!;
  }

  async turnPage(handoff: string): Promise<void> {
    this.#warming?.cancel(String(ROOT_CONVERSATION_ID));
    await this.#root.reset(handoff, context);
  }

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

  async cacheEntry(): Promise<CacheEntry | undefined> {
    const written = this.#retentions.written;
    if (!written || written.retention !== "long" || written.lifetimeMs === undefined) return undefined;
    const { model } = written;
    if (model.provider !== this.#model.provider || model.id !== this.#model.modelId || written.thinking !== this.#thinking) return undefined;
    const head = (await this.#root.context(context)).head;
    if (head && (written.entryAtSend === undefined || head.id > written.entryAtSend)) return undefined;
    const price = (counts: Partial<Usage>) =>
      calculateCost(model, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, ...counts }).total;
    const cacheWrite = model.cost.cacheWrite > 0;
    // pi-ai prices a 1-hour cache write at twice the input price, as Anthropic does: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/models.ts#L1300-L1310
    const write = (tokens: number) => (cacheWrite ? { cacheWrite: tokens, cacheWrite1h: tokens } : { input: tokens });
    const tokens = written.prompt + written.output;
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

  async configure(model: string, thinking: Thinking, standIn?: StandIn): Promise<void> {
    await requireChatModel(this.#models, model);
    const from = `${this.#model.provider}/${this.#model.modelId}`;
    this.#model = modelRef(model);
    this.#thinking = thinking;
    this.#warming?.cancel();
    await this.#root.commit(async (tx) => {
      await configure(tx, ROOT_CONVERSATION_ID, { model: this.#model, thinkingLevel: thinking });
      const kept = await tx.doc(StandInDoc, ROOT_CONVERSATION_ID);
      if (standIn) kept.now = structuredClone(standIn);
      else delete kept.now;
      if (from !== model) await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: MODEL_SWITCH_ENTRY, data: { from, to: model, ...(standIn ? { why: standIn.why } : {}) } });
    }, context);
    await this.#configureChildren();
  }

  async contextStatus(): Promise<ContextStatus> {
    const own = modelRef(this.#options.ownModel?.() ?? this.#options.model);
    return { used: await this.contextUsed(), ...limitsOf(this.#models, this.#model, compactionFor(this.#models, this.#model, this.#options.compaction(), own)) };
  }

  compactAt(model: string): number {
    const ref = modelRef(model);
    return limitsOf(this.#models, ref, compactionFor(this.#models, ref, this.#options.compaction())).compactAt;
  }

  async contextUsed(): Promise<number> {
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
    for (const message of messages.slice(index + 1)) used += PI_ESTIMATE_UNDERCOUNT * estimateMessageTokens(message);
    if (index < 0 && !messages.some((message) => message.role === "system")) {
      const parts = await Promise.all(this.#options.sections.map(async (part) => (await part.render()) ?? ""));
      used += PI_ESTIMATE_UNDERCOUNT * estimateMessageTokens({ role: "user", content: parts.join("\n\n"), timestamp: 0 });
    }
    return used;
  }
}

function stopOf(state: Readonly<ChildrenState>, record: Readonly<ChildRecord>): Stop {
  return {
    id: record.id,
    title: record.title,
    conversationId: record.conversationId,
    live: Object.entries(state.live).flatMap(([reporter, child]) => (child === record.id ? [reporter] : [])),
  };
}

const requestSignal = (api: object) => (api as { signal?: AbortSignal }).signal;

function closesWakes(message: AssistantMessage): boolean {
  if (message.stopReason === "stop" || message.stopReason === "length") return true;
  return message.stopReason === "error" && !isRetryableAssistantError(message) && !carriesOn(endedBy(message.errorMessage ?? ""));
}

function pricedIn(models: Models): (message: AssistantMessage) => boolean {
  return (message) => priced(models.getModel(message.provider, message.model));
}

const windowOf = (models: Models, ref: ModelRef) => models.getModel(ref.provider, ref.modelId)?.contextWindow ?? DEFAULT_WINDOW;

function compactionFor(models: Models, ref: ModelRef, set: Compaction, own = ref): Required<Compaction> {
  const larger = windowOf(models, ref) - windowOf(models, own);
  const window = larger > 0 ? windowOf(models, own) : windowOf(models, ref);
  const fit = (tokens: number) => Math.min(tokens, Math.floor(window * MAX_WINDOW_SHARE));
  return {
    reserveTokens: (set.reserveTokens ?? fit(RESERVE_TOKENS)) + Math.max(0, larger),
    keepRecentTokens: set.keepRecentTokens ?? fit(DEFAULT_COMPACTION_POLICY.keepRecentTokens),
    backgroundTokens: set.backgroundTokens ?? fit(DEFAULT_COMPACTION_POLICY.backgroundTokens),
  };
}

function limitsOf(models: Models, ref: ModelRef, policy: Required<Compaction>): { window: number; compactAt: number } {
  const window = windowOf(models, ref);
  return { window, compactAt: window - policy.reserveTokens - Math.max(0, policy.backgroundTokens) };
}

async function requireChatModel(models: Models, model: string, signal?: AbortSignal): Promise<void> {
  await requireModel(models, model, (provider, id) => models.getModel(provider, id), signal);
}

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

const ROUTINE_MODEL_CHECK_MS = 20_000;

async function routineChildModel(models: Models, model: string): Promise<{ model: ModelRef } | { refused: string }> {
  const wait = ROUTINE_MODEL_CHECK_MS * TIME_SCALE;
  const signal = AbortSignal.timeout(wait);
  const late = { refused: `the check of ${model} did not end in ${wait / 1_000} s: its provider did not answer.` };
  const found = await within(childModel(models, model, signal), wait).catch((cause: unknown) =>
    signal.aborted ? late : { refused: `the check of ${model} failed: ${cause instanceof Error ? cause.message : String(cause)}` },
  );
  return found ?? late;
}
