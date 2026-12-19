import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { PromptInput } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { TelemetrySpan } from "@earendil-works/pi-telemetry";
import { Agent, type Database, openDatabase } from "../agent/agent.ts";
import type { CommandRecord } from "../agent/background.ts";
import { type Availability, CHECKS_MS, type Failing, type HoldInfo, MAX_GAP_MS, namedWait, NOTICE_MS } from "../agent/availability.ts";
import { type ChildFailure, type ChildInfo, describeChild, failureRequestId } from "../agent/children.ts";
import type { MemoryNote } from "../agent/memory.ts";
import { type Codemode, createCodemode } from "../agent/codemode.ts";
import { SCREEN_VARIABLES, screenOf } from "../agent/screen.ts";
import type { MacLock } from "../macos/lock.ts";
import type { WindowsLock } from "../windows/lock.ts";
import type { OwnVnc } from "../windows/ultravnc.ts";
import { createJudge } from "../agent/judge.ts";
import { Mcp, type Seen } from "../agent/mcp.ts";
import { modelRef, piLoginHelpers } from "../agent/models.ts";
import { openResources } from "../agent/resources.ts";
import { CommandScopes, scopeSupport } from "../agent/scopes.ts";
import type { CacheWarmingMode } from "../agent/warming.ts";
import { loadChannel, validateChannel } from "../channels/load.ts";
import { terminalChannel } from "../channels/terminal/index.ts";
import type { Address, ChannelAdapter, ChannelConfig } from "../core/channel.ts";
import { MEMORY_DIR, POTS_HOME, SECRETS_DIR } from "../core/home.ts";
import { carriesOn, endedBy, endedLine, type OutageLines, outageLines, stopOf, waitingLine } from "../core/outage.ts";
import { KnownSecrets } from "../core/secrets.ts";
import { addMissingColumns } from "../core/sql.ts";
import { VERSION } from "../core/version.ts";
import type { Judge } from "../core/judge.ts";
import { formatTime } from "../core/time.ts";
import type { Delivered, PlaceWake, WakeEvent, WakeTarget } from "../core/wake.ts";
import type { Print, RunCommand } from "../gateway/config.ts";
import { renderForms } from "../gateway/forms.ts";
import { Gateway, type TimersHandle } from "../gateway/gateway.ts";
import { LINE_ID, LINE_IDS, type OutageNotice } from "../gateway/log.ts";
import { ANSWER_KINDS } from "../gateway/waker.ts";
import { Working } from "../gateway/working.ts";
import { describeSchedule, describeWork, type RoutineInput, renderRoutines } from "../gateway/routines.ts";
import { addWakeIn, type DueTimer, type Timer } from "../gateway/timers.ts";
import type { PageHost } from "../pages/host.ts";
import { BotPages, secretCrashTests } from "../pages/store.ts";
import { vncPasswordPath } from "../pages/desktop.ts";
import { decodeVncPasswordFile } from "../pages/rfb.ts";
import { ControlServer } from "./control.ts";
import { type BotDefinition, type BotPaths, botPaths } from "./definition.ts";
import { type RawStatus, statusFacts } from "./status-facts.ts";
import { describeMachine } from "./machine.ts";
import { countMemoryChange, listMemoryFiles, loadIndex, memoryProgress, recordMemoryChange, settleMemory } from "./memory.ts";
import { IdleCacheWatch } from "./idle-cache.ts";
import { notedModels, paidBy } from "./model-notes.ts";
import {
  childMemorySection,
  childSection,
  contextSection,
  folderSection,
  identitySection,
  IDLE_CACHE_SOURCE,
  isIdleCacheWake,
  LOOK,
  logSection,
  memorySection,
  type ModelNotes,
  type PostedLine,
  type PromptFacts,
  renderCacheUse,
  renderChildFailure,
  renderCommandEnded,
  renderContext,
  renderTidy,
  renderExtraction,
  renderHandoff,
  renderLeftScopes,
  renderMemoryNote,
  renderModelBack,
  renderModelReturn,
  type StoppedChild,
  renderPlaceWake,
  renderTimerWake,
  routineBrief,
  workSection,
} from "./prompt.ts";

const WAKES_SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_wakes (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  reason TEXT NOT NULL,
  place TEXT,
  text TEXT NOT NULL,
  submission TEXT,
  at_address TEXT,
  waited INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS bot_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_working (
  submission TEXT PRIMARY KEY,
  place TEXT NOT NULL,
  at TEXT NOT NULL,
  wanted INTEGER NOT NULL,
  since INTEGER,
  event_at INTEGER NOT NULL DEFAULT 0
);
`;

/** Columns added to tables of an earlier version. */
/** The crash and hold files of a bot folder work only in the tests, whose gateways have this set. */
const CRASH_TESTS = process.env.POTS_TEST_CRASH_FILES === "1";

const ADDED_COLUMNS = [
  ["bot_wakes", "at_address", "TEXT"],
  ["bot_wakes", "waited", "INTEGER NOT NULL DEFAULT 0"],
  ["bot_working", "event_at", "INTEGER NOT NULL DEFAULT 0"],
] as const;

/** The typing people wait to see for one submission. */
interface Typing {
  /** The place, and where in it: the message or thread, or the place. */
  readonly place: Address;
  readonly at: Address;
  /** When the message people wait on came (Unix ms, the platform's): a message of the bot's from before it does not answer it. */
  readonly eventAt: number;
  /** When the bot learned that people wait (Unix ms, this computer's). */
  readonly wanted: number;
  /** When the typing first showed, for the cap. */
  since?: number;
  shown?: boolean;
}

/** A model Pots holds, for pots status: why in the words of the lines, and the children that stopped for it. */
type HeldModel = HoldInfo & { why: string; children: string[] };

/** The later of two typings: the newer message, then the later wish. */
const later = (a: Typing, b: Typing) => a.eventAt > b.eventAt || (a.eventAt === b.eventAt && a.wanted >= b.wanted);

export interface BotEnvironment {
  /** The folder with every bot's folder. */
  botsDir: string;
  /** The `pots` command for the agent's shell, scripts and scheduled jobs. */
  potsCommand: string;
  /** pi's model layer, shared by all bots of the process. */
  models: Models;
  /** pi's setting cacheWarming, read again as it changes; without it, nothing is warmed. */
  cacheWarming?: () => CacheWarmingMode;
  /** The gateway's page server, which every bot shares. */
  pages: PageHost;
  /** On Windows: Pots' own VNC server and the lock screen, which every bot shares. */
  windows?: { vnc: OwnVnc; lock: WindowsLock };
  /** On macOS: one Screen Sharing connection for as long as the screen Pots unlocked is in use. */
  mac?: MacLock;
  /** Pots' watch on the model requests of every bot of the process. */
  availability?: Availability;
}

/** What the agent is told about the computer it runs on. Checked once per process, from when the gateway loads. */
const MACHINE = describeMachine();
/**
 * In place of pi's sections when there is nothing to list. They kept the sections after them in place, which pi-durable
 * no longer needs since pi 1.9: it sends a section that comes or goes alone.
 */
const NO_PROJECT_CONTEXT = "Project-specific instructions and guidelines: none found.";
const NO_SKILLS = "Skills: none found.";
/** The judge's "respond" from which people see the bot typing: below it, most wakes got no answer. */
const WORKING_RESPOND = 0.8;

/**
 * The event of a wake that people wait on the bot for, so they see it typing while it works: a DM, a mention, a use of
 * its button, menu, command or form, or what the judge found it should very likely answer. A steer is judged by the
 * same rules, without the judge, which does not see it.
 */
/** The model and thinking level of a definition, as one string to compare. */
function liveModel(definition: BotDefinition): string {
  return JSON.stringify([definition.model, definition.thinking]);
}

/**
 * A channel's settings with the bot's name, which its adapter takes too, as one string to compare. Without wakeFrom,
 * which the gateway reads as each event comes: a change to it does not start the adapter again.
 */
function liveChannel(channel: ChannelConfig, botName: string): string {
  return JSON.stringify([botName, { ...channel, wakeFrom: undefined }]);
}

/** Each channel's wakeFrom as a set, by channel ID; a channel without one is not in it. */
function wakeFromSets(definition: BotDefinition): Map<string, ReadonlySet<Address>> {
  return new Map(definition.channels.flatMap((channel) => (Array.isArray(channel.wakeFrom) ? [[channel.id, new Set(channel.wakeFrom as readonly string[])] as const] : [])));
}

function waitedOn(wake: PlaceWake): WakeEvent | undefined {
  const answers = (event: WakeEvent) => ANSWER_KINDS.has(event.kind);
  switch (wake.reason) {
    case "dm":
      return wake.events.at(-1);
    case "mention":
      return wake.events.findLast((event) => event.mentionsMe);
    case "interaction":
      return wake.events.findLast(answers);
    case "relevant":
      return wake.judged && "respond" in wake.judged && wake.judged.respond >= WORKING_RESPOND ? wake.events.at(-1) : undefined;
    case "steer":
      return wake.place.kind === "dm" ? wake.events.at(-1) : wake.events.findLast((event) => event.mentionsMe || answers(event));
    default:
      return undefined;
  }
}

/**
 * One bot: a person with a name, an AGENTS.md, responsibilities, memory, timed wakes, a workspace and one long
 * conversation. It joins the gateway (channels) and the agent (pi-durable).
 */
export class Bot implements WakeTarget {
  readonly id: string;
  readonly paths: BotPaths;
  #definition: BotDefinition;
  /** What runs now: the model and each channel's settings. After an apply that failed, it may differ from the definition. */
  readonly #live: { model?: string; channels: Map<string, string> };
  /** Each channel's wakeFrom, as the gateway reads it for each event; set before a changed channel starts. */
  #wakeFrom: Map<string, ReadonlySet<Address>>;
  readonly #env: BotEnvironment;
  readonly #print: Print;
  readonly #sql: Database;
  readonly #gateway: Gateway;
  readonly #timers: TimersHandle;
  readonly #agent: Agent;
  /** The bot's pages and links, served by the gateway's page server. */
  readonly #pages: BotPages;
  /** The notes of what the memory passes changed, which the next wake that goes out takes. */
  readonly #notes: MemoryNote[];
  /** The scopes of the bot's commands, on Linux with a systemd user manager. */
  readonly #scopes: CommandScopes | undefined;
  /** What the bot's commands left running when this gateway started, which the next wake that goes out takes. */
  #left: string | undefined;
  /** The scopes of commands the last gateway still waited on, which this start stopped; undefined when it could not look. */
  readonly #stoppedScopes: ReadonlySet<string> | undefined;
  /** Undefined when bot.json says "judge": "off". */
  #judge: Judge | undefined;
  readonly #control: ControlServer;
  /** Which place each wake submission is about, for "is the bot working on this place". */
  readonly #submissionPlaces = new Map<string, Address>();
  /** Where in its place each wake submission is about: the message or thread, for the children it starts. */
  readonly #submissionAt = new Map<string, Address>();
  /**
   * How the last failed run ended, for pots status and pots chat; over: when a later run ended well, so that failure is
   * history, not the bot's state now.
   */
  #lastError: { at: number; error: string; over?: number } | undefined;
  /** A run ended without an answer in a way the bot goes on from by itself, once its model answers or a login changes. */
  #mayCarryOn = false;
  /** When the bot last went on by itself: not again within a few minutes, however often a model of its provider answers. */
  #carriedOnAt = 0;
  /** A try to go on by itself, held until those few minutes pass. */
  #carryOnLater: NodeJS.Timeout | undefined;
  /** A model answered or a login changed while the bot worked: looked at again when that run ends without an answer. */
  #carryOnAfter = false;
  /** The children that stopped for their model whose return the main agent was told, "<id>@<endedAt>", in this process. */
  readonly #toldBack = new Set<string>();
  /** The lines that the agent is stuck, one look at a time. */
  #stuckLook: Promise<void> = Promise.resolve();
  /** Stop listening to the availability. */
  #unlisten: (() => void)[] = [];
  /** Places the agent sent or reacted to in its current busy period. */
  readonly #touched = new Set<Address>();
  /** The typing people see where the agent works. */
  readonly #working: Working;
  /**
   * The submissions whose people see the agent typing once it works on them, until it sends there or that run ends:
   * where (the place, and the message or thread), and since when it shows. Kept in bot_working for a restart.
   */
  readonly #typing = new Map<string, Typing>();
  /** The submissions of runs that ended lately, which a wake handed over too late for its run must not show. */
  readonly #ended = new Set<string>();
  /** The inputs of the run the typing follows. */
  #typingRun: readonly string[];
  /** Per place, when the bot last began to post there (Unix ms, this computer's). */
  readonly #postedAt = new Map<Address, number>();
  /** The wake before the main conversation's prompt cache runs out, after it was idle. */
  readonly #idleCache: IdleCacheWatch;

  private constructor(init: {
    id: string;
    paths: BotPaths;
    definition: BotDefinition;
    env: BotEnvironment;
    print: Print;
    sql: Database;
    gateway: Gateway;
    timers: TimersHandle;
    agent: Agent;
    pages: BotPages;
    judge: Judge | undefined;
    notes: MemoryNote[];
    scopes: CommandScopes | undefined;
    left: string | undefined;
    stoppedScopes: readonly string[] | undefined;
  }) {
    this.id = init.id;
    this.paths = init.paths;
    this.#definition = init.definition;
    this.#live = {
      model: liveModel(init.definition),
      channels: new Map(init.definition.channels.map((channel) => [channel.id, liveChannel(channel, init.definition.name)])),
    };
    this.#wakeFrom = wakeFromSets(init.definition);
    this.#env = init.env;
    this.#print = init.print;
    this.#sql = init.sql;
    this.#gateway = init.gateway;
    this.#timers = init.timers;
    this.#agent = init.agent;
    this.#pages = init.pages;
    this.#notes = init.notes;
    this.#scopes = init.scopes;
    this.#left = init.left;
    this.#stoppedScopes = init.stoppedScopes && new Set(init.stoppedScopes);
    this.#judge = init.judge;
    this.#control = new ControlServer(init.paths.socket, this.#routes());
    this.#working = new Working({
      sign: (at) => this.#gateway.adapterFor(at).working,
      print: (message, data) => this.#print(message, data),
    });
    this.#typingRun = this.#agent.runInputs ?? [];
    this.#idleCache = new IdleCacheWatch({
      entry: () => this.#agent.cacheEntry(),
      busy: () => {
        if (this.#agent.runInputs !== undefined || this.#agent.retry !== undefined) return "run";
        const { provider, modelId } = modelRef(this.#definition.model);
        const held =
          this.#mayCarryOn || heldModel(this.#env.availability, this.#definition.model) !== undefined || this.#env.availability?.waitFor(provider, modelId) !== undefined;
        return held ? "held" : undefined;
      },
      lastWakeWasOurs: async () => {
        // The newest wake as it was written, then its timer by its key.
        const last = await this.#sql.get<{ id: string }>("SELECT id FROM bot_wakes ORDER BY rowid DESC LIMIT 1");
        const timer = last?.id.startsWith("timer:") ? Number(last.id.slice("timer:".length)) : undefined;
        if (timer === undefined || !Number.isSafeInteger(timer)) return false;
        const row = await this.#sql.get<Pick<Timer, "set_by" | "source" | "request_id" | "child">>("SELECT set_by, source, request_id, child FROM bot_timers WHERE id = ?", timer);
        return row !== undefined && isIdleCacheWake(row);
      },
      paidBy: (provider) => paidBy(this.#env.models, provider),
      wake: async (note, requestId) => {
        await this.#timers.add(Date.now(), note, { source: IDLE_CACHE_SOURCE, requestId });
      },
      print: (message, data) => this.#print(message, data),
    });
    // The run the last process left unfinished, so its end is seen too.
    let working: readonly string[] = this.#agent.runInputs ?? [];
    this.#agent.onRunChange((inputs) => {
      if (!inputs) this.#touched.clear();
      // A run ended: its last request starts an idle stretch.
      if (!inputs) this.#idleCache.look();
      this.#print(inputs ? "agent working" : "agent idle", inputs ? { inputs } : {});
      this.#followRun(inputs);
      // A run grows by the inputs that come while it works, and it ended when its first input changes: pi-durable can
      // end one run and start the next in one commit, with no idle between.
      const ran = working.length > 0 && inputs?.[0] !== working[0] ? working : undefined;
      working = inputs ?? [];
      if (!ran) return;
      // A later run can reply while we look up why this one ended.
      const endedAt = Date.now();
      void this.#agent.runError(ran).then((error) => {
        if (!error) {
          if (this.#lastError && this.#lastError.over === undefined) this.#lastError = { ...this.#lastError, over: Date.now() };
          this.#mayCarryOn = false;
          this.#carryOnAfter = false;
          return;
        }
        this.#lastError = { at: endedAt, error };
        this.#print("agent run failed", { error });
        return this.#tellEnded(ran, error, endedAt);
      });
    });
    // The model failed and the run waits to ask it again: a line where people wait, once it has waited long enough.
    this.#agent.onRetryChange((retry) => {
      if (retry) this.#tellStuck();
    });
  }

  static async start(id: string, dir: string, definition: BotDefinition, env: BotEnvironment, print: Print): Promise<Bot> {
    const paths = botPaths(dir);
    await mkdir(paths.workspace, { recursive: true, mode: 0o700 });
    for (const folder of [paths.memory, MEMORY_DIR]) await mkdir(folder, { recursive: true, mode: 0o700 });
    // Before 0.3 the bot's AGENTS.md was persona.md.
    const persona = join(dir, "persona.md");
    if (existsSync(persona) && !existsSync(paths.agents)) await rename(persona, paths.agents);
    for (const file of [paths.responsibilities, paths.notes]) if (!existsSync(file)) await writeFile(file, "");

    // One SQLite file: gateway (gw_), bot (bot_) and pi-durable (pi_) tables on one connection.
    const sql = await openDatabase(paths.db);
    let started: Bot | undefined;
    let agent: Agent | undefined;
    try {
      started = await Bot.#open(id, paths, sql, definition, env, print, (opened) => (agent = opened));
      return started;
    } finally {
      if (!started) {
        await agent?.close().catch(() => {});
        await sql.close().catch(() => {});
      }
    }
  }

  static async #open(
    id: string,
    paths: BotPaths,
    sql: Database,
    definition: BotDefinition,
    env: BotEnvironment,
    print: Print,
    opened: (agent: Agent) => void,
  ): Promise<Bot> {
    await sql.exec(WAKES_SCHEMA);
    await addMissingColumns(sql, ADDED_COLUMNS);
    // The version whose prompt the conversation shows.
    const shownVersion = (await sql.all<{ value: string }>("SELECT value FROM bot_state WHERE key = 'prompt_version'"))[0]?.value;

    let bot: Bot | undefined;
    const self = () => {
      if (!bot) throw new Error("the bot is still starting");
      return bot;
    };
    const current = () => (bot ? bot.#definition : definition);
    const settings = () => current().settings;
    const judge = createJudge(definition.judge, env.models, () => current().model);
    let startLists: Map<string, ReadonlySet<Address>> | undefined;
    // The environment of bash commands, of routines' commands and of the stdio MCP servers. Without the screen's variables: a command that uses
    // the screen goes through the screen tool, which holds the screen for one agent at a time. Without POTS_FROM, which
    // only a routine's command has, and POTS_CHILD, which only a child's commands have.
    const without = new Set<string>([...SCREEN_VARIABLES, "POTS_FROM", "POTS_CHILD"]);
    const shellEnv: Record<string, string> = {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !without.has(entry[0]))),
      POTS_BOT: id,
      PATH: `${dirname(env.potsCommand)}${delimiter}${process.env.PATH ?? ""}`,
      HOME: process.env.HOME ?? homedir(),
    };
    // Each command in a systemd scope of its own, where the user manager allows. First, before anything can start a
    // command: the scopes of the commands that the last gateway still waited on when it ended stop, and what commands
    // left running is told at the next wake.
    const support = await scopeSupport(POTS_HOME);
    const scopes = support ? new CommandScopes(support, id) : undefined;
    const recovered = await scopes?.recover().catch((error: unknown) => {
      print("could not look at the scopes of earlier commands", { error: String(error) });
      return undefined;
    });
    if (recovered?.stopped.length) print("stopped the scopes of commands the last gateway waited on", { scopes: recovered.stopped });
    const left = recovered?.left.length ? renderLeftScopes(recovered.left, Date.now()) : undefined;
    // Pots' own secrets: the secrets folder, and the files bot.json names, its channels' tokens and its VNC password,
    // from the same paths as the code that uses them. A VNC password file as vncpasswd writes it is decoded.
    const secrets = new KnownSecrets(
      () => {
        const { channels, vnc } = current();
        return [SECRETS_DIR, ...channels.flatMap((channel) => (typeof channel.secrets === "string" ? [channel.secrets] : [])), ...(vnc?.passwordFile ? [vncPasswordPath(vnc.passwordFile, SECRETS_DIR)] : [])];
      },
      (data) => decodeVncPasswordFile(data)?.toString("utf8"),
    );
    const gateway = await Gateway.open(sql, {
      bot: id,
      judge: () => (bot ? bot.#judge : judge),
      settings,
      wakeFrom: (channel) => (bot ? bot.#wakeFrom : (startLists ??= wakeFromSets(definition))).get(channel),
      fireTimer: (timer, caller) => self().#deliverTimer(timer, caller),
      runCommand: commandRunner(paths.workspace, shellEnv, scopes),
      // A routine's child: no place, and the model and thinking level the routine chose, or the defaults.
      startChild: async (routine, brief, choice, due) => {
        const started = await self().#agent.startChild(routine, routineBrief(brief, due), choice);
        return "id" in started ? { child: started.id } : "working" in started ? started : { error: started.refused };
      },
      childWorks: (routine) => self().#workingChildren().some((each) => each.routine === routine),
      filesDir: paths.files,
      mask: (text) => secrets.mask(text),
      print,
    });
    const timers = gateway.timers;
    // The look, once per bot: a bot or person that changes or removes it keeps it that way.
    if (!(await sql.get("SELECT 1 AS x FROM bot_state WHERE key = 'look_added'"))) {
      if (!(await timers.routines()).routines.some((routine) => routine.name === LOOK.name)) await timers.addRoutine(LOOK);
      await sql.run("INSERT INTO bot_state (key, value) VALUES ('look_added', ?)", VERSION);
    }
    // A page's answers and a one-time link that is used or ends wake the bot now, as pots wake does, once per request
    // ID: written in the link's own transaction, then the timers look again.
    const statusOf: { read?: () => Promise<RawStatus> } = {};
    const pages = await BotPages.open({
      id,
      dir: paths.dir,
      sql,
      secretsDir: SECRETS_DIR,
      name: () => current().name,
      wakes: {
        add: async (tx, note, requestId) => {
          const now = Date.now();
          await addWakeIn(tx, { dueAt: now, note, now, source: "pages", requestId });
        },
        added: () => void timers.changed().catch((error: unknown) => print("timers did not look again", { error: String(error) })),
      },
      print,
      desktop: { vnc: () => current().vnc, screen: () => screenOf(current().screen, process.env), ...(env.windows ? { ownVnc: () => env.windows?.vnc } : {}) },
      login: { models: () => env.models, ...piLoginHelpers },
      // The chat page's status line: the bot's own status, once the bot is made below.
      // The page is the bot's terminal DM, so its terminal channel is not one of the chat apps the page lists.
      chat: {
        status: async () => statusFacts(await statusOf.read?.(), current().channels.find((channel) => channel.type === "terminal")?.id),
        terminal: () => terminalChannel(paths.dir, current().channels)?.dir,
      },
    });
    // Crash tests: between the steps of a password page's submission. The next start must finish the sequence.
    if (CRASH_TESTS) Object.assign(pages.crashTests, secretCrashTests(paths.dir, print));
    // A person who had the screen through a desktop page before a stop keeps it, before any agent runs again.
    await pages.desktop.holdScreens();
    const machine = await MACHINE;
    const facts = (): PromptFacts => ({
      id,
      name: current().name,
      paths,
      botsDir: env.botsDir,
      pots: env.potsCommand,
      machine,
      secretsDir: SECRETS_DIR,
      sharedMemory: MEMORY_DIR,
      ...(scopes ? { scopes: { slice: scopes.support.slice, prefix: scopes.prefix } } : {}),
    });
    // Pots' notes on the models signed in now: a login or a logout changes them, the main agent sees it from its next page.
    // Every request renders its sections, also the pinned ones; the notes are checked again at most every 30 seconds,
    // so a provider whose check is slow holds up one request, not each.
    let checked: { at: number; notes: Promise<ModelNotes[]> } | undefined;
    const noted = () => {
      if (checked === undefined || Date.now() - checked.at > 30_000) checked = { at: Date.now(), notes: notedModels(env.models).catch(() => []) };
      return checked.notes;
    };
    // AGENTS.md and skills as a pi session finds them from the bot's working directory, so its own folder's AGENTS.md.
    const resources = await openResources(paths.workspace, print);
    // After the bot's own sections, as pi puts them after a custom system prompt. Rendered in this order, so the skills
    // are those of the same scan.
    const projectContext = {
      name: "project_context",
      render: async () => {
        await resources.reload();
        return resources.projectContext() ?? NO_PROJECT_CONTEXT;
      },
    };
    const skills = { name: "skills", render: () => resources.skills() ?? NO_SKILLS };
    // pi's model section: the model the request goes to, which a child can have of its own and bot.json can change, so
    // each request names its own. Without a request, as when the context is estimated, the bot's model.
    const modelSection = {
      name: "model",
      render: (input?: PromptInput) => {
        const { provider, modelId } = input?.agent.model ?? modelRef(current().model);
        return resources.model({ id: modelId, name: env.models.getModel(provider, modelId)?.name ?? modelId, provider });
      },
    };
    // MCP servers from pi's mcp.json, which pi and pots mcp share; they connect now, in the background. Read again before
    // each request, so a change counts from the next wake. What each server sent when it last connected is in bot_state
    // (mcp_seen), so after a restart the codemode section shows the servers as before while they connect.
    const mcp = await Mcp.open({
      cwd: paths.workspace,
      projectTrusted: () => resources.projectTrusted(),
      env: shellEnv,
      models: env.models,
      seen: {
        load: async () => JSON.parse((await sql.get<{ value: string }>("SELECT value FROM bot_state WHERE key = 'mcp_seen'"))?.value ?? "{}") as Record<string, Seen>,
        save: async (seen) => {
          await sql.run("INSERT INTO bot_state (key, value) VALUES ('mcp_seen', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify(seen));
        },
      },
      mask: (text) => secrets.mask(text),
      log: print,
    });
    // pi's code mode, for every agent of the bot; its scripts call the servers' tools, and its section lists each server
    // as a namespace, as pi 1.9's does. The section reads mcp.json again (servers), so a server added while a child
    // works reaches it at its next request.
    const codemode = createCodemode();
    const codemodeSection = { name: "codemode", render: (...args: Parameters<Codemode["section"]>) => codemode.section(...args), servers: true };
    // The memory: files in the bot's memory folder and in the one all bots share. Extraction with
    // settings.memoryExtraction, the tidy with settings.memoryTidy.
    const folders = { own: paths.memory, shared: MEMORY_DIR };
    const memoryOn = () => settings().autoMemory;
    const indexes = async () => ({ own: await loadIndex(folders.own), shared: await loadIndex(folders.shared) });
    /** The notes of what the memory passes changed, for the next wake: in the process, as in Claude Code. */
    const notes: MemoryNote[] = [];
    const agent = await Agent.open({
      database: sql,
      secrets,
      models: env.models,
      ...(env.availability ? { availability: env.availability } : {}),
      modelBack: (failing, now) => self().#modelBack(failing, now),
      ...(env.cacheWarming ? { cacheWarming: env.cacheWarming } : {}),
      model: definition.model,
      thinking: definition.thinking,
      compaction: () => settings().compaction,
      workspace: paths.workspace,
      shellEnv,
      ...(scopes ? { scopes } : {}),
      screen: {
        current: () => screenOf(current().screen, process.env),
        bot: paths.dir,
        name: () => current().name,
        before: env.mac
          ? (held) => env.mac!.beforeScreen(current().vnc, held)
          : env.windows
            ? async () => {
                const unlock = await env.windows!.lock.beforeScreen();
                return unlock.locked ? unlock.note : undefined;
              }
            : undefined,
      },
      // The start of every request, so the provider's prompt cache can keep it: only facts that stay the same. What
      // changes from one wake to the next (the time, the context use, the bot's own address in a channel) is in the
      // wake. The bot's own sections are pinned for the page; a new name shows at once, as AGENTS.md and skills do,
      // since people change them on purpose. New sections go at the end, before the memory, and every section but the
      // memory always has a text.
      sections: [
        { name: "identity", render: () => identitySection(facts()) },
        { name: "work", render: async () => workSection(facts(), await noted()), pin: true },
        { name: "log", render: () => logSection(facts()), pin: true },
        { name: "folder", render: () => folderSection(facts()), pin: true },
        // About the context; its name is from before the bot had a memory. A new name would send the section again, once
        // in every conversation.
        { name: "memory", render: () => contextSection(facts()), pin: true },
        projectContext,
        skills,
        codemodeSection,
        modelSection,
        // Without the memory, no section; pi-durable sends only its removal.
        { name: "remembered", render: async () => (memoryOn() ? memorySection(facts(), await indexes()) : undefined), pin: true },
      ],
      children: {
        max: () => settings().maxChildren,
        // The same for every child, so children share the start of their requests; then the memory's indexes, as they
        // were when the child started.
        sections: [
          // Pinned, so a login or a failed check while a child works does not change the start of its requests.
          { name: "child", render: async () => childSection(facts(), await noted()), pin: true },
          { name: "log", render: () => logSection(facts()) },
          { name: "folder", render: () => folderSection(facts(), true) },
          projectContext,
          skills,
          codemodeSection,
          modelSection,
          { name: "remembered", render: async () => (memoryOn() ? childMemorySection(facts(), await indexes()) : undefined), pin: true },
        ],
        place: () => (bot ? bot.#currentPlace() : undefined),
        at: (place) => (bot ? bot.#currentAt(place) : undefined),
        failed: (failure) => self().#deliverChildFailure(failure),
      },
      // What a new version says counts at once; without an upgrade, the sections stay as the page began.
      ...(shownVersion === VERSION
        ? {}
        : {
            refreshPinned: () =>
              sql.run("INSERT INTO bot_state (key, value) VALUES ('prompt_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", VERSION),
          }),
      memory: {
        enabled: memoryOn,
        extracts: () => settings().memoryExtraction,
        tidies: () => settings().memoryTidy,
        folders,
        extraction: async (messages) => renderExtraction(messages, await listMemoryFiles(folders), folders),
        tidy: async (progress) => renderTidy(facts(), progress, await indexes()),
        progress: () => memoryProgress(sql),
        changed: (source) => recordMemoryChange(sql, source),
        counted: () => countMemoryChange(sql),
        settle: (update) => settleMemory(sql, update),
        noted: (note) => notes.push(note),
      },
      places: () => (bot ? bot.#runPlaces() : []),
      commandEnded: (record, restarted) => self().#deliverCommandEnded(record, restarted),
      actions: {
        send: (to, text, sendId, trace) => self().send(to, text, sendId, trace),
        react: (message, emoji, remove, trace) => self().react(message, emoji, remove, trace),
        call: (channel, method, params, trace) => self().call(channel, method, params, trace),
      },
      codemode,
      mcp,
      telemetry: gateway.telemetry,
      log: print,
    }).catch(async (error: unknown) => {
      await mcp.close();
      await gateway.stop().catch(() => {});
      throw error;
    });
    opened(agent);

    bot = new Bot({ id, paths, definition, env, print, sql, gateway, timers, agent, pages, judge, notes, scopes, left, stoppedScopes: recovered?.looked ? recovered.stopped : undefined });
    // Crash tests: with one of these files in the bot folder, the process dies at that point, once.
    const crashTest = (file: string, message: string, key: string) => (id: string) => {
      if (!CRASH_TESTS || !existsSync(file)) return;
      unlinkSync(file);
      print(message, { [key]: id });
      process.kill(process.pid, "SIGKILL");
    };
    // Right after the platform accepts the next send, before the outbox records it. The next start must find that
    // message instead of sending it again.
    gateway.outbox.afterPlatformSend = crashTest(paths.crashAfterSend, "crash test: dying after the platform send", "sendId");
    // Right after the bot took a wake, before the gateway records that. The next start must deliver the same wake again,
    // which the agent counts once, instead of deciding its events anew.
    gateway.waker.afterDeliver = crashTest(paths.crashAfterWake, "crash test: dying after the wake", "wakeId");
    // Around the wake of a child's failure. The next start must wake the main agent once.
    agent.crashTests.beforeChildFailure = crashTest(paths.crashBeforeChildFailure, "crash test: dying before the child's failure wake", "reporter");
    agent.crashTests.afterChildFailure = crashTest(paths.crashAfterChildFailure, "crash test: dying after the child's failure wake", "reporter");
    // Right after a stop marked a child stopped, before its work ended. The next start must end that work.
    agent.crashTests.afterStopMark = crashTest(paths.crashAfterChildStop, "crash test: dying after marking the child stopped", "child");
    // Holds, each while its file is there: after a stop marked its children stopped, before their work ends; and in a
    // child's start of a child, before it commits.
    const hold = (file: string, message: string, key: string) => async (id: string) => {
      if (!CRASH_TESTS || !existsSync(file)) return;
      print(message, { [key]: id });
      while (existsSync(file)) await new Promise((resolve) => setTimeout(resolve, 100));
    };
    agent.crashTests.holdAfterStopMark = hold(paths.holdAfterChildStop, "crash test: holding after the stop mark", "child");
    agent.crashTests.holdChildStart = hold(paths.holdChildStart, "crash test: holding the start of a child", "starter");
    // After a child answered, before its reporter keeps the answer: held while the file is there, or until the reporter
    // is aborted. A stop then must still keep the answer. A file with a child's ID holds only that child.
    agent.crashTests.beforeChildKeep = async (child, signal) => {
      if (!CRASH_TESTS || !existsSync(paths.holdChildKeep)) return;
      const only = (await readFile(paths.holdChildKeep, "utf8").catch(() => "")).trim();
      if (only !== "" && only !== child) return;
      print("crash test: holding the child's end", { child });
      while (existsSync(paths.holdChildKeep) && !signal.aborted) await new Promise((resolve) => setTimeout(resolve, 100));
      signal.throwIfAborted();
    };
    // Right before a memory pass forks the main conversation. The next start must make the pass.
    agent.crashTests.beforeMemoryPass = () => crashTest(paths.crashBeforeMemoryPass, "crash test: dying before the memory pass", "bot")(id);
    // Right after the note about the model's failures is kept, before the answer that came with it. The next start must
    // ask the model again with that note, and keep no second one.
    agent.crashTests.afterModelBack = () => crashTest(paths.crashAfterModelBack, "crash test: dying after the note that the model answers again", "bot")(id);
    // Right after a command's move to the background is kept, before its call returns; right after the end of a moved
    // command is kept, before the main agent is told. The next start must tell the main agent once.
    agent.crashTests.afterCommandMove = crashTest(paths.crashAfterCommandMove, "crash test: dying after a command moved", "task");
    agent.crashTests.afterCommandOutcome = crashTest(paths.crashAfterCommandOutcome, "crash test: dying after a background command's end was kept", "task");
    // The output file of a moved command fails while this file is there.
    agent.crashTests.breakCommandLog = () => CRASH_TESTS && existsSync(paths.breakCommandLog);
    for (const row of await sql.all<{ submission: string; place: string; where: string | null }>(
      "SELECT submission, place, at_address AS \"where\" FROM bot_wakes WHERE submission IS NOT NULL AND place IS NOT NULL ORDER BY at DESC LIMIT 1000",
    )) {
      bot.#submissionPlaces.set(row.submission, row.place);
      if (row.where) bot.#submissionAt.set(row.submission, row.where);
    }
    await bot.#loadTyping();
    let adapters: ChannelAdapter[] = [];
    try {
      adapters = await Promise.all(definition.channels.map((channel) => bot!.#loadChannel(channel)));
      await gateway.start(bot, adapters);
      await agent.resume();
      // The run the last process left unfinished goes on: where people waited, and the bot did not send since, they see it typing again.
      bot.#restoreTyping();
      // A run that waits for its model since before the restart: a line its chat app did not take is posted again. A run
      // that ended so that the bot goes on by itself goes on once its model answers or a login changes.
      if (agent.retry) bot.#tellStuck();
      // A run that ended without an answer just before the last process stopped: its line, which went out once, if at all.
      const failure = await agent.runFailure();
      if (failure?.reason === "model_error" && !agent.runInputs && (await agent.owesAnswer())) {
        // When the run ended, not when this process started.
        bot.#lastError = { at: failure.endedAt ?? Date.now(), error: failure.detail ?? "the model request failed" };
        await bot.#tellEnded(failure.inputs, failure.detail ?? "", bot.#lastError.at);
      }
      if (env.availability) {
        bot.#unlisten.push(
          env.availability.onWorks((provider, model, ended) => {
            void bot!.#carryOn(provider);
            void bot!.#childrenBack(`${provider}/${model}`, ended);
          }),
          env.availability.onLoginsChanged(() => {
            void bot!.#carryOn();
            // The new login ended the checks of the models that children stopped for: they start again, at once.
            watchChildren(env.availability!, stoppedChildren(bot!.#agent.children, bot!.#definition.model), bot!.#definition.model);
          }),
          env.availability.onUnchecked(() => void bot!.#tellUnchecked()),
        );
        // The holds ended with the last process: a run that stopped makes one try now, and the models of the children
        // that stopped for theirs are held and checked again.
        if (bot.#mayCarryOn) void bot.#carryOn();
        watchChildren(env.availability, stoppedChildren(agent.children, definition.model), definition.model);
      }
      await timers.start();
      if (existsSync(paths.firstWake)) {
        // Once, also when a crash came between the wake and the file's removal.
        await timers.add(Date.now(), await readFile(paths.firstWake, "utf8"), { requestId: "first-wake" });
        unlinkSync(paths.firstWake);
      }
      statusOf.read = () => bot!.#status();
      await pages.resume();
      await bot.#control.start();
      env.pages.register(pages);
      pages.startCleanup();
    } catch (error) {
      bot.#working.close();
      bot.#idleCache.close();
      await timers.stop();
      await gateway.stop();
      throw error;
    }
    print("bot started", { name: definition.name, model: definition.model, judge: definition.judge, channels: adapters.map((adapter) => adapter.id) });
    return bot;
  }

  /**
   * Stop in this order: no new wakes (a decision in progress is finished and delivered), then the agent (its work in
   * progress is interrupted and goes on after the next start), then the gateway. The gateway takes the agent's actions
   * until the agent has stopped, so an action is never refused while the agent still works. Last, the scopes of the
   * commands that were still running then.
   */
  async stop(): Promise<void> {
    this.#env.pages.unregister(this.id);
    for (const unlisten of this.#unlisten.splice(0)) unlisten();
    clearTimeout(this.#carryOnLater);
    this.#idleCache.close();
    // Also a wake that is still on its way shows nothing any more.
    this.#working.close();
    // The commands that the routines and the agent interrupt as they stop are those the bot was waiting on.
    this.#scopes?.close();
    try {
      await this.#pages.stopCleanup();
      await this.#pages.desktop.stop();
      this.#pages.login.stop();
      this.#pages.chat.stop();
      await this.#control.stop();
      await this.#gateway.pauseWakes();
      await this.#agent.close();
    } finally {
      // Also when a step above failed: a bot that is stopped must not keep its channels or its file open.
      try {
        await this.#gateway.stop();
      } finally {
        await this.#sql.close().catch(() => {});
        // What commands that returned left running goes on.
        const stopped = (await this.#scopes?.stopInterrupted()) ?? 0;
        if (stopped > 0) this.#print("stopped the scopes of commands that still ran", { commands: stopped });
      }
    }
    this.#print("bot stopped");
  }

  /**
   * Apply a changed bot.json while running, and restore the previous definition when that fails. A channel that replaces
   * a running one is checked first, so a wrong entry does not stop the running one. A new channel is not: one whose
   * secrets file is not there yet keeps trying to connect, as at the start.
   */
  async applyDefinition(next: BotDefinition): Promise<void> {
    const before = this.#definition;
    for (const channel of next.channels) {
      const running = this.#live.channels.get(channel.id);
      if (running !== undefined && running !== liveChannel(channel, next.name)) await validateChannel(channel);
    }
    try {
      await this.#configureModel(next);
      // The new lists, before a new adapter can bring an event: an adapter that does not change takes its list at once.
      this.#wakeFrom = wakeFromSets(next);
      await this.#configureChannels(next);
    } catch (error) {
      this.#wakeFrom = wakeFromSets(before);
      const restoreErrors = await this.#restoreDefinition(before);
      if (restoreErrors.length) {
        const detail = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
        throw new AggregateError([error, ...restoreErrors], `${detail(error)}; restoring the previous definition failed: ${restoreErrors.map(detail).join("; ")}`);
      }
      throw error;
    }
    this.#definition = next;
    if (before.judge !== next.judge) this.#judge = createJudge(next.judge, this.#env.models, () => this.#definition.model);
    // Another model: a run that stopped for the old one tries the new one at once.
    if (before.model !== next.model) void this.#carryOn();
    this.#print("definition applied", { name: next.name, model: next.model, judge: next.judge, channels: next.channels.map((channel) => channel.id) });
  }

  async #configureModel(definition: BotDefinition): Promise<void> {
    const next = liveModel(definition);
    if (this.#live.model === next) return;
    this.#live.model = undefined;
    // Also for the children that have no model of their own: they use the main one.
    await this.#agent.configure(definition.model, definition.thinking);
    this.#live.model = next;
    // Back on the model whose cache entry the main conversation wrote last, it counts again.
    this.#idleCache.look();
  }

  async #configureChannels(definition: BotDefinition, restoring?: unknown[]): Promise<void> {
    const live = this.#live.channels;
    const desired = new Map(definition.channels.map((channel) => [channel.id, liveChannel(channel, definition.name)]));
    const attempt = async (change: () => Promise<void>) => {
      try {
        await change();
      } catch (error) {
        if (!restoring) throw error;
        restoring.push(error);
      }
    };
    // Stop the old adapter before constructing its replacement, which may need the state it saved on stop.
    for (const id of live.keys()) {
      if (desired.has(id)) continue;
      await attempt(async () => {
        live.delete(id);
        await this.#gateway.removeChannel(id);
      });
    }
    for (const channel of definition.channels) {
      const config = desired.get(channel.id)!;
      if (live.get(channel.id) === config) continue;
      await attempt(async () => {
        if (live.delete(channel.id)) await this.#gateway.removeChannel(channel.id);
        // Only replacements require a connection before committing. A newly added or restored channel keeps
        // the gateway's normal background retries, as it does when a bot starts.
        const replacing = !restoring && this.#definition.channels.some(({ id }) => id === channel.id);
        await this.#gateway.addChannel(await this.#loadChannel(channel, definition.name), replacing);
        live.set(channel.id, config);
      });
    }
  }

  async #restoreDefinition(definition: BotDefinition): Promise<unknown[]> {
    const errors: unknown[] = [];
    await this.#configureModel(definition).catch((error) => errors.push(error));
    await this.#configureChannels(definition, errors);
    return errors;
  }

  #loadChannel(config: ChannelConfig, botName = this.#definition.name): Promise<ChannelAdapter> {
    return loadChannel(config, {
      botDir: this.paths.dir,
      botName,
      http: this.#env.pages.channelHttp(this.id, config.id),
      log: (message, data) => this.#print(`${config.id}: ${message}`, data),
    });
  }

  // ---- WakeTarget ----

  get name(): string {
    return this.#definition.name;
  }

  isWorkingOn(place: Address): boolean {
    // A child that works for the place: new events there go to the main agent, which can pass them on.
    if (this.#workingChildren(place).length > 0) return true;
    const inputs = this.#agent.runInputs;
    if (!inputs) return false;
    if (this.#touched.has(place)) return true;
    return inputs.some((submission) => this.#submissionPlaces.get(submission) === place);
  }

  /** The children that work now, for one place or all. */
  #workingChildren(place?: Address) {
    return this.#agent.children.filter((child) => child.since !== undefined && child.stoppedAt === undefined && (place === undefined || child.place === place));
  }

  /** Where in a place the main agent works now: the message or thread of the newest wake of its run there. */
  #currentAt(place: Address): Address | undefined {
    const submission = (this.#agent.runInputs ?? []).findLast((each) => this.#submissionPlaces.get(each) === place && this.#submissionAt.has(each));
    return submission === undefined ? undefined : this.#submissionAt.get(submission);
  }

  /** The places of the wakes the main agent's run works on now. */
  #runPlaces(): Address[] {
    return [...new Set((this.#agent.runInputs ?? []).flatMap((submission) => this.#submissionPlaces.get(submission) ?? []))];
  }

  /** The place the main agent works on now, when its run is about one place. */
  #currentPlace(): Address | undefined {
    const places = new Set((this.#agent.runInputs ?? []).map((submission) => this.#submissionPlaces.get(submission)).filter((place) => place !== undefined));
    return places.size === 1 ? [...places][0] : undefined;
  }

  async deliver(wake: PlaceWake, caller?: TelemetrySpan): Promise<Delivered> {
    const me = this.#gateway.channels.find((channel) => channel.owns(wake.place.address))?.me;
    const children = await this.#agent.childrenNow(this.#workingChildren(wake.place.address));
    const text = renderPlaceWake(wake, await this.#agent.contextStatus(), me, children, this.#agent.backgroundCommands());
    const event = waitedOn(wake);
    const about = event ?? wake.events.at(-1);
    const at = about?.thread ?? about?.message;
    // Every wake from a place joins a running run at its next step, also one from another place, as a coworker sees a
    // message while at work. It is a person's: a command of the main agent that holds the run up moves to the
    // background, and a wait of the main agent ends.
    const delivered = await this.#submit(wake.id, wake.reason, wake.place.address, text, true, caller, at, { person: true });
    if (event) {
      // People wait on the bot for this wake: while its model cannot answer, Pots tells them so.
      await this.#sql
        .run("UPDATE bot_wakes SET waited = 1 WHERE id = ?", wake.id)
        .catch((error: unknown) => this.#print("could not keep that people wait on a wake", { error: String(error) }));
      // A steer goes into the run at its next step, which can be long in coming: it shows at once, unless the run waits
      // for its model, which is told instead.
      const waiting = this.#agent.retry !== undefined;
      await this.#wantTyping(delivered.submission, wake.place.address, at ?? wake.place.address, event.at, !waiting);
      if (waiting) this.#tellStuck();
    }
    return delivered;
  }

  responsibilities(): Promise<string> {
    return readFile(this.paths.responsibilities, "utf8").catch(() => "");
  }

  async #deliverTimer(timer: DueTimer, caller?: TelemetrySpan): Promise<Delivered> {
    const children = await this.#agent.childrenNow(this.#workingChildren());
    // A wake a child set from its own commands, which have its ID in POTS_CHILD.
    const child = timer.set_by === "agent" && timer.child !== null ? this.#agent.children.find((each) => each.id === timer.child) : undefined;
    const text = renderTimerWake(timer, await this.#agent.contextStatus(), children, child, this.#agent.backgroundCommands());
    // A page's wake is a person's: an answer they gave, a link they used. It joins a running run as a message does.
    const person = timer.set_by === "agent" && timer.child === null && timer.source === "pages";
    const delivered = await this.#submit(`timer:${timer.id}`, timer.set_by === "agent" ? "timer" : timer.set_by, child?.place, text, person, caller, child?.at, person ? { person } : {});
    // A child that works for a place woke the agent: the people there see it typing, where the child was started.
    if (child?.place) await this.#wantTyping(delivered.submission, child.place, child.at ?? child.place, Date.now());
    return delivered;
  }

  /** A child could not go on: a wake for the main agent, once per reporter, also when this runs again after a restart. */
  async #deliverChildFailure(failure: ChildFailure): Promise<string> {
    // Handed over before a restart: the same submission, and no second wake in the trace.
    const id = failureRequestId(failure.reporter);
    const before = (await this.#sql.all<{ submission: string }>("SELECT submission FROM bot_wakes WHERE id = ?", id))[0];
    if (before) return before.submission;
    const text = renderChildFailure(failure, await this.#agent.contextStatus(), Date.now(), this.#agent.backgroundCommands());
    const place = failure.child.place;
    const delivered = await this.#gateway.wake({ reason: "child", child: failure.child.id, ...(place ? { place } : {}) }, (caller) =>
      this.#submit(id, "child", place, text, false, caller, failure.child.at),
    );
    if (place) {
      // People wait for the child's work there: while the main agent's model cannot answer either, Pots tells them so.
      await this.#sql
        .run("UPDATE bot_wakes SET waited = 1 WHERE id = ?", id)
        .catch((error: unknown) => this.#print("could not keep that people wait on a wake", { error: String(error) }));
      await this.#wantTyping(delivered.submission, place, failure.child.at ?? place, Date.now());
    }
    return delivered.submission;
  }

  /**
   * A moved command ended: the main agent gets its end at its next step, or a run of its own. Once: the input takes the
   * command's record out in its commit. It works for no place, so no one sees typing for it.
   */
  async #deliverCommandEnded(record: CommandRecord, restarted: boolean): Promise<void> {
    if (CRASH_TESTS && existsSync(this.paths.failCommandEnd)) {
      unlinkSync(this.paths.failCommandEnd);
      throw new Error("crash test: the end of a background command could not be told");
    }
    const children = await this.#agent.childrenNow(this.#workingChildren());
    // Unknown when this start could not look at the scopes.
    const scope = record.unit === undefined ? undefined : this.#stoppedScopes?.has(record.unit);
    const text = renderCommandEnded(record, { restarted, ...(scope === undefined ? {} : { scopeStopped: scope }) }, await this.#agent.contextStatus(), children, this.#agent.backgroundCommands());
    await this.#gateway.wake({ reason: "command", command: record.task }, (caller) =>
      this.#submit(`command-end:${record.task}`, "command", undefined, text, true, caller, undefined, { command: record.task }),
    );
  }

  /**
   * at: where in the place, the message or thread, when the wake is about one. person: a person's, which ends what holds
   * the main agent up. command: the end of this moved command.
   */
  async #submit(
    id: string,
    reason: string,
    place: Address | undefined,
    text: string,
    steer: boolean,
    caller?: TelemetrySpan,
    at?: Address,
    more: { person?: boolean; command?: string } = {},
  ): Promise<Delivered> {
    // What the memory passes changed since the last wake, once, at the end of this one, as Claude Code tells it. Taken
    // at once, so two wakes never give the same note; not by a wake given again after a crash, which does not go out
    // again; and put back when the wake could not go out.
    // The same for what the bot's commands left running when this gateway started.
    const again = await this.#agent.submitted(id);
    const notes = again ? [] : this.#notes.splice(0);
    const left = again ? undefined : this.#left;
    if (left) {
      this.#left = undefined;
      text = `${text}\n\n${left}`;
    }
    if (notes.length > 0) {
      const read = await this.#agent.readFiles().catch(() => new Set<string>());
      const stale = (paths: readonly string[]) => paths.filter((path) => basename(path) === "MEMORY.md" || read.has(path));
      text = [text, ...notes.map((note) => renderMemoryNote(note, stale([...note.written, ...note.deleted])))].join("\n\n");
    }
    let submitted;
    try {
      submitted = await this.#agent.submit({
        id,
        text,
        steer,
        data: { reason, ...(place ? { place } : {}), ...(more.person ? { person: true } : {}) },
        caller,
        ...(more.command === undefined ? {} : { command: more.command }),
      });
    } catch (error) {
      this.#notes.unshift(...notes);
      this.#left ??= left;
      throw error;
    }
    const { id: submission, trace } = submitted;
    if (place) this.#submissionPlaces.set(submission, place);
    if (place && at) this.#submissionAt.set(submission, at);
    await this.#sql.run(
      "INSERT OR IGNORE INTO bot_wakes (id, at, reason, place, text, submission, at_address) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id,
      Date.now(),
      reason,
      place ?? null,
      text,
      submission,
      place && at ? at : null,
    );
    return { submission, run: trace };
  }

  // ---- When the model cannot answer ----

  /** bot.json's lines over the defaults. */
  #lines(): OutageLines {
    return outageLines(this.#definition.outage);
  }

  /** The places where people wait on the bot for these wakes, and in each the message they wait on last, when known. */
  async #waitedPlaces(submissions: readonly string[]): Promise<Map<Address, Address | undefined>> {
    if (submissions.length === 0) return new Map();
    const rows = await this.#sql.all<{ place: string; answering: string | null }>(
      "SELECT place, at_address AS answering FROM bot_wakes WHERE waited = 1 AND place IS NOT NULL AND submission IN (SELECT value FROM json_each(?)) ORDER BY at",
      JSON.stringify(submissions),
    );
    const places = new Map<Address, Address | undefined>();
    for (const row of rows) places.set(row.place, row.answering ?? places.get(row.place));
    return places;
  }

  /** Tell, in a look of its own after the ones before it, the places that wait that the agent is stuck. */
  #tellStuck(): void {
    this.#stuckLook = this.#stuckLook.then(() => this.#stuck()).catch((error: unknown) => this.#print("could not tell that the model cannot answer", { error: String(error) }));
  }

  /**
   * The run asks its model again: once it has failed a minute or more, or its provider named a time a minute or more
   * away, one line in each place where people wait on a wake the run has or that waits behind it. Without its model,
   * the agent cannot say so itself; people would see only silence. The line says why in plain words, never the error,
   * which can name the model's configuration in a place others share. Not while Pots holds the model: the run stops.
   */
  async #stuck(): Promise<void> {
    if (!this.#agent.retry || heldModel(this.#env.availability, this.#definition.model)) return;
    const failing = await this.#agent.failing();
    if (!failing) return;
    const now = Date.now();
    const until = failing.until !== undefined && failing.until - now >= NOTICE_MS ? failing.until : undefined;
    if (now - failing.since < NOTICE_MS && until === undefined) return;
    const places = await this.#waitedPlaces(await this.#agent.waitingInputs());
    const text = waitingLine(this.#lines(), failing.cause, until, now);
    // Still the same failing: the model may have answered meanwhile.
    if (!this.#agent.retry || (await this.#agent.failing())?.since !== failing.since) return;
    for (const [place, answering] of places) {
      // The line says it, or one before it did: no typing there until the model answers.
      this.#stopTyping(place);
      this.#postLine({ sendId: `stuck:${failing.since}:${place}`, place, text, answering, since: failing.since });
    }
  }

  /** A run ended without an answer: one line in each place where people waited on its wakes, saying how it goes on. */
  async #tellEnded(inputs: readonly string[], error: string, endedAt: number): Promise<void> {
    const ended = endedBy(error);
    const again = this.#carryOnAfter;
    this.#carryOnAfter = false;
    if (carriesOn(ended)) {
      this.#mayCarryOn = true;
      if (again) void this.#carryOn();
    }
    // Why, and when the bot goes on; once Pots no longer checks the model, that.
    const lines = this.#lines();
    const hold = heldModel(this.#env.availability, this.#definition.model);
    let text: string = lines[ended];
    if (ended === "stopped" || ended === "noUsage") {
      const cause = stopOf(error)?.cause ?? (await this.#agent.failing().catch(() => undefined))?.cause ?? "other";
      text = hold?.unchecked ? lines.unchecked : endedLine(lines, ended, cause, namedWait(error) ?? hold?.until);
    }
    for (const [place, answering] of await this.#waitedPlaces(inputs)) {
      this.#postLine({ sendId: `ended:${inputs[0]}:${place}`, place, text, answering, since: endedAt }, inputs);
    }
  }

  /**
   * Pots no longer checks the main agent's model: 6 hours without an answer, and no time named. One line in each place
   * told since then that the bot would go on by itself, for a run that stopped and has not gone on.
   */
  async #tellUnchecked(): Promise<void> {
    const hold = heldModel(this.#env.availability, this.#definition.model);
    if (!hold?.unchecked || !this.#mayCarryOn || this.#agent.runInputs) return;
    try {
      // The hold is shared by all bots. In each place, only a reply since our last line there counts.
      const rows = await this.#sql.all<{ place: string; answering: string | null; since: number }>(
        `SELECT to_address AS place, answering, coalesce(sent_at, created_at) AS since FROM gw_outbox
         WHERE ${LINE_IDS} AND send_id NOT LIKE 'unchecked:%' AND created_at >= ? ORDER BY created_at, rowid`,
        hold.since,
      );
      const places = new Map(rows.map((row) => [row.place, row]));
      for (const { place, answering, since } of places.values()) {
        this.#postLine({ sendId: `unchecked:${hold.since}:${place}`, place, text: this.#lines().unchecked, answering: answering ?? undefined, since });
      }
    } catch (error) {
      this.#print("could not tell that the model is no longer checked", { error: String(error) });
    }
  }

  /** Take a place in the outbox at once: the agent's next send must not pass this line. */
  #postLine(notice: OutageNotice, wakes: readonly string[] = []): void {
    void this.#gateway.postLine(notice, wakes).catch((error: unknown) => {
      this.#print("could not post that the model cannot answer", { place: notice.place, error: String(error) });
    });
  }

  /**
   * Go on by itself where a run stopped, for its model, its login or its usage, once a model of its provider answers
   * (provider) and the main agent's model is not held, pi's logins change, the model changes, or at the start. At most
   * once in a few minutes.
   */
  async #carryOn(provider?: string): Promise<void> {
    if (provider !== undefined && provider !== modelRef(this.#definition.model).provider) return;
    if (this.#agent.runInputs) {
      // Such as a run that goes on with the old login: its end looks again.
      this.#carryOnAfter = true;
      return;
    }
    if (!this.#mayCarryOn || heldModel(this.#env.availability, this.#definition.model)) return;
    const wait = this.#carriedOnAt + MAX_GAP_MS - Date.now();
    if (wait > 0) {
      // Not lost: one try once the few minutes pass, which looks again at how things are then.
      this.#carryOnLater ??= setTimeout(() => {
        this.#carryOnLater = undefined;
        void this.#carryOn();
      }, wait);
      this.#carryOnLater.unref();
      return;
    }
    this.#carriedOnAt = Date.now();
    try {
      const failure = await this.#agent.runFailure();
      if (failure?.reason !== "model_error" || !carriesOn(endedBy(failure.detail ?? "")) || !(await this.#agent.owesAnswer())) {
        this.#mayCarryOn = false;
        return;
      }
      if (await this.#agent.carryOn(`carry-on:${failure.task}`)) this.#print("carrying on where the run stopped", { ...(provider ? { provider } : { logins: "changed" }) });
    } catch (error) {
      this.#print("could not carry on where the run stopped", { error: String(error) });
    }
  }

  /**
   * A model answered (answered: "provider/modelId"), and the holds that answer ended (ended: "provider/modelId", or
   * "provider" for all its models): the main agent is woken once for the children that stopped for such a model and
   * that it was not told of yet.
   */
  async #childrenBack(answered: string, ended: readonly string[]): Promise<void> {
    const candidates = stoppedChildren(this.#agent.children, this.#definition.model).filter(
      ({ model }) => !heldModel(this.#env.availability, model) && (model === answered || ended.some((key) => model === key || model.startsWith(`${key}/`))),
    );
    if (candidates.length === 0) return;
    try {
      const back = await untold(this.#sql, this.#toldBack, candidates);
      if (back.length === 0) return;
      const told = back.map(toldKey);
      for (const each of told) this.#toldBack.add(each);
      const text = renderModelReturn(back, Date.now(), await this.#agent.contextStatus());
      const id = `model-back:|${told.join("|")}|`;
      await this.#gateway
        .wake({ reason: "model", models: [...new Set(back.map((each) => each.model))].join(" ") }, (caller) => this.#submit(id, "model", undefined, text, false, caller))
        .catch((error: unknown) => {
          for (const each of told) this.#toldBack.delete(each);
          throw error;
        });
    } catch (error) {
      this.#print("could not tell that a model answers again", { error: String(error) });
    }
  }

  /**
   * For pots status, while the main agent's last request failed: since when, why, until when its provider asked to
   * wait, the next try (none while one is out), and the last error.
   */
  async #waiting(): Promise<{ waiting?: { since: number; cause: string; until?: number; next?: number; error: string } }> {
    const failing = await this.#agent.failing().catch(() => undefined);
    if (!failing) return {};
    const until = failing.until !== undefined && failing.until > Date.now() ? failing.until : undefined;
    const next = this.#agent.retry?.at;
    return { waiting: { since: failing.since, cause: this.#lines()[failing.cause], ...(until === undefined ? {} : { until }), ...(next === undefined ? {} : { next }), error: failing.error } };
  }

  /**
   * The note for the agent when its model answers again; undefined when the failing was too short to tell. The children
   * it names count as told while it goes out, so a wake does not tell them too, and as untold again when it is not kept.
   */
  async #modelBack(failing: Failing, now: number): Promise<{ text: string; dropped: () => void } | undefined> {
    const posted = await this.#sql.all<PostedLine>(
      `SELECT o.to_address AS place, p.name AS name, o.text AS text, o.state AS state, o.created_at AS at FROM gw_outbox o LEFT JOIN gw_places p ON p.address = o.to_address WHERE ${LINE_IDS} AND o.created_at >= ? ORDER BY o.created_at`,
      failing.since,
    );
    // The children that stopped for their model, whose model is not held now, that the agent was not told of yet.
    const children = await untold(
      this.#sql,
      this.#toldBack,
      stoppedChildren(this.#agent.children, this.#definition.model).filter(({ model }) => !heldModel(this.#env.availability, model)),
    );
    if (now - failing.since < NOTICE_MS && failing.ended.length === 0 && posted.length === 0 && children.length === 0) return undefined;
    const told = children.map(toldKey);
    for (const each of told) this.#toldBack.add(each);
    const dropped = () => told.forEach((each) => this.#toldBack.delete(each));
    try {
      return { text: renderModelBack(failing, posted, now, await this.#agent.contextStatus(), children), dropped };
    } catch (error) {
      dropped();
      throw error;
    }
  }

  // ---- Actions, for the agent's tools and the command line ----

  /** trace: the agent's tool call, when the action comes from one. */
  async send(to: Address, text: string, sendId: string, trace?: TelemetrySpan) {
    if (LINE_ID.test(sendId)) throw new Error(`send ID ${JSON.stringify(sendId)}: IDs that start with stuck:, paused:, ended: or unchecked: are Pots' own lines`);
    const started = Date.now();
    // The wakes the agent works on now: the send links to them.
    const sent = await this.#gateway.send(sendId, to, text, this.#agent.runInputs ?? [], trace);
    this.#touch(sent.place);
    if (sent.place) this.#answered(sent.place, (typing) => typing.wanted <= started);
    return sent;
  }

  /**
   * The channel is about to post a message of the bot's in a place, for a send or a platform call: the typing there
   * stops first, so it does not show again under the message.
   */
  async beforeSend(place: Address): Promise<void> {
    this.#postedAt.set(place, Date.now());
    await this.#working.beforeSend(place);
  }

  /**
   * A message of the agent's reached the log, sent by any way: it answers the typing there of the messages before it,
   * by the platform's time, and the typing that showed when the bot last began to post there. A message of the same
   * time (Telegram's are to the second) does not count as after: it can be an older message that came late.
   */
  ownMessage(place: Address, at: number): void {
    const posted = this.#postedAt.get(place) ?? -Infinity;
    this.#answered(place, (typing) => typing.eventAt < at || typing.wanted <= posted);
  }

  async react(message: Address, emoji: string, remove: boolean, trace?: TelemetrySpan): Promise<void> {
    await this.#gateway.react(message, emoji, remove, trace);
    this.#touch(this.#gateway.adapterFor(message).placeOf(message));
  }

  call(channel: string, method: string, params: Record<string, unknown>, trace?: TelemetrySpan): Promise<unknown> {
    return this.#gateway.call(channel, method, params, trace);
  }

  #touch(place: Address | undefined): void {
    if (place && this.#agent.runInputs) this.#touched.add(place);
  }

  // ---- Typing ----

  /**
   * The typing that the last process left, for the submissions that still wait in the queue or that a run works on;
   * the rest (answered, withdrawn, or older than a day) goes.
   */
  async #loadTyping(): Promise<void> {
    await this.#sql.run("DELETE FROM bot_working WHERE wanted < ?", Date.now() - 24 * 60 * 60_000);
    const rows = await this.#sql.all<{ submission: string; place: string; at: string; wanted: number; since: number | null; event_at: number }>(
      "SELECT submission, place, at, wanted, since, event_at FROM bot_working ORDER BY wanted",
    );
    const pending = await this.#agent.pending(rows.map((row) => row.submission));
    for (const row of rows) {
      if (!pending.has(row.submission)) {
        await this.#sql.run("DELETE FROM bot_working WHERE submission = ?", row.submission);
        continue;
      }
      this.#typing.set(row.submission, {
        place: row.place,
        at: row.at,
        eventAt: row.event_at,
        wanted: row.wanted,
        ...(row.since !== null ? { since: row.since, shown: true } : {}),
      });
    }
  }

  /**
   * After a restart: in each place, the newest of what showed before and of what the run works on now shows again, with
   * the cap counted from when it first showed.
   */
  #restoreTyping(): void {
    const running = new Set(this.#agent.runInputs ?? []);
    const places = new Set<Address>();
    for (const [submission, typing] of this.#typing) {
      if (!typing.shown && !running.has(submission)) continue;
      this.#markShown(submission, typing);
      places.add(typing.place);
    }
    for (const place of places) this.#showNewest(place);
  }

  /**
   * People in a place wait on the agent for this submission, about a message from eventAt: they see it typing once it
   * works on it, or at once (now).
   */
  async #wantTyping(submission: string, place: Address, at: Address, eventAt: number, now = false): Promise<void> {
    // Given again after a crash, or for a run that is over already.
    if (this.#typing.has(submission) || this.#ended.has(submission)) return;
    const typing: Typing = { place, at, eventAt, wanted: Date.now() };
    this.#typing.set(submission, typing);
    await this.#sql
      .run("INSERT OR IGNORE INTO bot_working (submission, place, at, wanted, event_at) VALUES (?, ?, ?, ?, ?)", submission, place, at, typing.wanted, eventAt)
      .catch((error: unknown) => this.#print("could not keep where the bot shows typing", { error: String(error) }));
    if (now) this.#startTyping(submission, typing);
    this.#showTyping();
  }

  /** Show typing for the submissions the current run works on, once each. */
  #showTyping(): void {
    for (const submission of this.#agent.runInputs ?? []) {
      const typing = this.#typing.get(submission);
      if (typing && !typing.shown) this.#startTyping(submission, typing);
    }
  }

  #startTyping(submission: string, typing: Typing): void {
    this.#markShown(submission, typing);
    this.#working.start(typing.place, typing.at, typing.since);
  }

  /** It shows from now, or from when it first showed: kept for a restart. */
  #markShown(submission: string, typing: Typing): void {
    typing.shown = true;
    if (typing.since !== undefined) return;
    typing.since = Date.now();
    this.#sql
      .run("UPDATE bot_working SET since = ? WHERE submission = ?", typing.since, submission)
      .catch((error: unknown) => this.#print("could not keep where the bot shows typing", { error: String(error) }));
  }

  /** In a place, the typing of the newest message that people still wait on shows; with none, it stops. */
  #showNewest(place: Address): void {
    let newest: Typing | undefined;
    for (const typing of this.#typing.values()) if (typing.place === place && typing.shown && (!newest || later(typing, newest))) newest = typing;
    if (newest) this.#working.start(place, newest.at, newest.since);
    else this.#working.stop(place);
  }

  /** The run changed: the typing of a run that ended stops, and the typing of what the run works on now shows. */
  #followRun(inputs: readonly string[] | undefined): void {
    const ended = this.#typingRun.length > 0 && inputs?.[0] !== this.#typingRun[0] ? this.#typingRun : [];
    this.#typingRun = inputs ?? [];
    const stopped = new Set<Address>();
    for (const submission of ended) {
      this.#ended.add(submission);
      const typing = this.#typing.get(submission);
      if (!typing) continue;
      this.#typing.delete(submission);
      if (typing.shown) stopped.add(typing.place);
      this.#sql.run("DELETE FROM bot_working WHERE submission = ?", submission).catch(() => {});
    }
    // A steer that came too late for the run that ended goes into the next one: its people still wait.
    for (const place of stopped) this.#showNewest(place);
    // Only the last runs matter: a wake is handed over at most a moment after its run ends.
    for (const submission of this.#ended) {
      if (this.#ended.size <= 200) break;
      this.#ended.delete(submission);
    }
    this.#showTyping();
  }

  /**
   * The agent's message reached a place: the typing there that it answers stops, and the typing of a newer message that
   * people still wait on stays, until a new message there that people wait on it for.
   */
  #answered(place: Address, answers: (typing: Typing) => boolean): void {
    let any = false;
    for (const [submission, typing] of this.#typing) {
      if (typing.place !== place || !typing.shown || !answers(typing)) continue;
      any = true;
      this.#typing.delete(submission);
      this.#sql.run("DELETE FROM bot_working WHERE submission = ?", submission).catch(() => {});
    }
    if (any) this.#showNewest(place);
  }

  /**
   * No typing in the place for what the run waits on there: Pots said for the bot that it cannot work. What waits behind
   * the run shows when a run takes it.
   */
  #stopTyping(place: Address): void {
    let any = false;
    for (const [submission, typing] of this.#typing) {
      if (typing.place !== place || !typing.shown) continue;
      any = true;
      this.#typing.delete(submission);
      this.#sql.run("DELETE FROM bot_working WHERE submission = ?", submission).catch(() => {});
    }
    if (any) this.#working.stop(place);
  }

  async turnPage(note: string): Promise<{ notesChars: number }> {
    const notes = await readFile(this.paths.notes, "utf8").catch(() => "");
    await this.#agent.turnPage(renderHandoff(note, notes, this.paths.notes, await this.#agent.childrenNow(this.#workingChildren()), this.#agent.backgroundCommands()));
    this.#print("turn page", { notesChars: notes.length });
    return { notesChars: notes.length };
  }

  #routes() {
    const text = (value: unknown, name: string) => {
      if (typeof value !== "string") throw new Error(`"${name}" is required`);
      return value;
    };
    const optional = (value: unknown) => (typeof value === "string" && value ? value : undefined);
    return {
      "POST /send": async (body: Record<string, unknown>) =>
        this.send(text(body.to, "to"), text(body.text, "text"), typeof body.id === "string" && body.id ? body.id : `cli:${randomUUID()}`),
      "POST /react": async (body: Record<string, unknown>) => {
        await this.react(text(body.message, "message"), text(body.emoji, "emoji"), body.remove === true);
        return "ok";
      },
      "POST /call": async (body: Record<string, unknown>) =>
        this.call(text(body.channel, "channel"), text(body.method, "method"), (body.params as Record<string, unknown> | undefined) ?? {}),
      "POST /wake": async (body: Record<string, unknown>) => {
        // The page server's wakes say an answer came from a page; nothing else may claim that.
        if (body.from === "pages") throw new Error('--from pages is kept for the answers that come from your pages; choose another name');
        // Pots' own wakes before a prompt cache entry ends say so; nothing else may claim that.
        if (body.from === IDLE_CACHE_SOURCE || (typeof body.id === "string" && body.id.startsWith(`${IDLE_CACHE_SOURCE}:`)))
          throw new Error(`--from ${IDLE_CACHE_SOURCE} and request IDs that start with "${IDLE_CACHE_SOURCE}:" are kept for Pots' own wakes; choose another name`);
        const at = typeof body.at === "number" ? body.at : Date.now();
        const options = {
          ...(typeof body.from === "string" && body.from ? { source: body.from } : {}),
          ...(typeof body.child === "string" && body.child ? { child: body.child } : {}),
          ...(typeof body.id === "string" && body.id ? { requestId: body.id } : {}),
        };
        return this.#timers.add(at, typeof body.note === "string" ? body.note : "", options);
      },
      "GET /wakes": async () => this.#timers.pending(),
      "POST /wakes/cancel": async (body: Record<string, unknown>) => {
        if (!(await this.#timers.cancel(Number(body.id)))) throw new Error(`no pending wake ${String(body.id)}`);
        return "cancelled";
      },
      "GET /routines": async () => {
        const listing = await this.#timers.routines();
        return { ...listing, text: renderRoutines(listing, Date.now()) };
      },
      "POST /routines/add": async (body: Record<string, unknown>) => {
        const input: RoutineInput = { name: text(body.name, "name") };
        // A routine's name is the source of its wakes.
        if (input.name === IDLE_CACHE_SOURCE) throw new Error(`the name ${IDLE_CACHE_SOURCE} is kept for Pots' own wakes; choose another name`);
        if (typeof body.every === "number") input.every = body.every;
        if (typeof body.cron === "string") input.cron = body.cron;
        if (typeof body.note === "string") input.note = body.note;
        if (typeof body.run === "string") input.run = body.run;
        if (typeof body.child === "string") input.child = body.child;
        if (typeof body.model === "string") input.model = body.model;
        if (typeof body.thinking === "string") input.thinking = body.thinking;
        if (typeof body.timeout === "number") input.timeout = body.timeout;
        // A child's model and thinking level are checked as the task tool checks them, so the routine never starts a
        // child with ones it cannot use.
        if (input.child !== undefined) {
          const problem = await this.#agent.childChoiceProblem({ model: input.model?.trim() || null, thinking: input.thinking?.trim() || null });
          if (problem) throw new Error(problem);
        }
        const { routine, replaced } = await this.#timers.addRoutine(input);
        return `${replaced ? "Replaced" : "Added"} routine ${routine.name}: ${describeSchedule(routine)}, ${describeWork(routine)}\n  next: ${formatTime(routine.next_at)}`;
      },
      "POST /routines/remove": async (body: Record<string, unknown>) => {
        const name = text(body.name, "name");
        if (!(await this.#timers.removeRoutine(name))) throw new Error(`there is no routine ${JSON.stringify(name)}`);
        return `Removed routine ${name}.`;
      },
      "GET /forms": async () => {
        const forms = await this.#gateway.forms.list();
        return { forms, text: renderForms(forms) };
      },
      "POST /forms/add": async (body: Record<string, unknown>) => {
        const name = text(body.name, "name");
        if (body.form === undefined) throw new Error('"form" is required');
        const { form, replaced } = await this.#gateway.forms.add(name, body.form);
        return `${replaced ? "Replaced" : "Added"} form ${form.name}. A button with the ID form:${form.name} or form:${form.name}:<extra> opens it.`;
      },
      "POST /forms/remove": async (body: Record<string, unknown>) => {
        const name = text(body.name, "name");
        if (!(await this.#gateway.forms.remove(name))) throw new Error(`there is no form ${JSON.stringify(name)}`);
        return `Removed form ${name}.`;
      },
      "GET /context": async () => {
        const [status, cache] = await Promise.all([this.#agent.contextStatus(), this.#agent.cacheUse()]);
        return { ...status, cache, text: `${renderContext(status)}\n${renderCacheUse(cache)}` };
      },
      "POST /turn-page": async (body: Record<string, unknown>) => this.turnPage(text(body.note, "note")),
      "GET /children": async () => {
        const children = await this.#agent.childrenNow();
        const now = Date.now();
        return { children, text: children.length === 0 ? "No children." : children.map((child) => describeChild(child, now, { thinking: true })).join("\n") };
      },
      "POST /children/stop": async (body: Record<string, unknown>) => {
        // From a child's commands: only the children it started.
        const by = optional(body.by);
        if (body.all === true) {
          const results = await this.#agent.stopChildren(by);
          return results.length === 0 ? "No children to stop." : results.join("\n");
        }
        return this.#agent.stopChild(text(body.id, "id"), by);
      },
      "POST /page/link": async (body: Record<string, unknown>) => this.#env.pages.link(this.#pages, text(body.page, "page"), optional(body.for)),
      "POST /page/unlink": async (body: Record<string, unknown>) => this.#env.pages.unlink(this.#pages, text(body.link, "link")),
      "GET /page/list": async () => this.#env.pages.list(this.#pages),
      "POST /page/secret": async (body: Record<string, unknown>) =>
        this.#env.pages.secret(this.#pages, {
          file: text(body.file, "file"),
          keys: Array.isArray(body.keys) ? body.keys.map(String) : [],
          ...(optional(body.text) ? { text: optional(body.text)! } : {}),
          ...(optional(body.for) ? { person: optional(body.for)! } : {}),
        }),
      "GET /page/desktop": async () => this.#pages.desktop.layout(),
      "POST /page/desktop": async (body: Record<string, unknown>) =>
        this.#env.pages.desktop(this.#pages, {
          text: typeof body.text === "string" ? body.text : "",
          ...(optional(body.input) ? { input: optional(body.input)! } : {}),
          ...(optional(body.area) ? { area: optional(body.area)! } : {}),
          ...(typeof body.minutes === "number" ? { minutes: body.minutes } : {}),
          ...(optional(body.for) ? { person: optional(body.for)! } : {}),
        }),
      "POST /page/login": async (body: Record<string, unknown>) =>
        this.#env.pages.login(this.#pages, {
          ...(optional(body.provider) ? { provider: optional(body.provider)! } : {}),
          ...(optional(body.text) ? { text: optional(body.text)! } : {}),
          ...(optional(body.for) ? { person: optional(body.for)! } : {}),
        }),
      "GET /page/server": async () => this.#env.pages.status(),
      "POST /page/chat": async (body: Record<string, unknown>) => this.#env.pages.chat(this.#pages, { local: body.local === true, lan: body.lan === true, ...(optional(body.for) ? { person: optional(body.for)! } : {}) }),
      "GET /status": () => this.#status(),
    };
  }

  /** The bot's status, for pots status, pots chat and the chat page. */
  async #status() {
    return {
        id: this.id,
        version: VERSION,
        name: this.#definition.name,
        model: this.#definition.model,
        judge: this.#definition.judge,
        busy: this.#agent.runInputs !== undefined,
        ...(this.#agent.runSince !== undefined ? { busySince: this.#agent.runSince } : {}),
        ...(this.#agent.runInputs ? await this.#waiting() : {}),
        ...holdsNow(this.#env.availability, this.#lines(), stoppedChildren(this.#agent.children, this.#definition.model)),
        children: this.#workingChildren().length,
        ...(this.#lastError ? { lastError: this.#lastError } : {}),
        ...definitionError(this.paths.definitionError),
        channels: this.#gateway.channels.map((channel) => ({ id: channel.id, me: channel.me?.address })),
      };
  }

  /** A chat link for the setup page that made this bot, with its one-time hand-off code. */
  async setupChat(address: { local: boolean; lan: boolean }, replaces?: string): Promise<{ token: string; handoff: string }> {
    const made = await this.#pages.chat.create({ handoff: true, ...address });
    // A fresh hand-off: the one given before ends.
    if (replaces) await this.#pages.chat.revoke(replaces);
    return { token: made.token, handoff: made.handoff! };
  }
}

/** The first line of bot.json.error, when the gateway could not apply bot.json and the bot runs its last good definition. */
function definitionError(file: string): { definitionError?: string } {
  try {
    const line = readFileSync(file, "utf8").split("\n").find((each) => each.trim())?.trim();
    return line ? { definitionError: line } : {};
  } catch {
    return {};
  }
}

/**
 * The children that stopped for their model and wait for a message, with that model ("provider/modelId"): from Pots'
 * stop, which names it, or else the child's model, or the main agent's (main).
 */
function stoppedChildren(children: readonly ChildInfo[], main: string): StoppedChild[] {
  return children.flatMap((child) => {
    if (child.since !== undefined || child.stoppedAt !== undefined || child.endedAt === undefined || !child.failed?.startsWith("model_error: ")) return [];
    const detail = child.failed.slice("model_error: ".length);
    if (!carriesOn(endedBy(detail))) return [];
    return [{ child, model: stopOf(detail)?.model ?? child.model ?? main }];
  });
}

/** A stopped child as the wakes that told the main agent of it name it: its ID and when it stopped. */
const toldKey = ({ child }: StoppedChild) => `${child.id}@${child.endedAt}`;

/**
 * Of these stopped children, those the main agent was not told of yet: by a wake (its ID lists them), or by a note in
 * this process (told).
 */
async function untold(sql: Database, told: Set<string>, children: readonly StoppedChild[]): Promise<StoppedChild[]> {
  const left: StoppedChild[] = [];
  for (const each of children) {
    const key = toldKey(each);
    if (told.has(key)) continue;
    if (await sql.get("SELECT 1 AS x FROM bot_wakes WHERE reason = 'model' AND instr(id, ?) > 0", `|${key}|`)) {
      told.add(key);
      continue;
    }
    left.push(each);
  }
  return left;
}

/** Whether Pots holds a model, "provider/modelId", now. */
function heldModel(availability: Availability | undefined, model: string): HoldInfo | undefined {
  const { provider, modelId } = modelRef(model);
  return availability?.held(provider, modelId);
}

/**
 * At the start: the models of the children that stopped for theirs, other than the main agent's (main), in the last 6
 * hours or until a time still ahead, are held and checked again, as before the restart.
 */
function watchChildren(availability: Availability, stopped: readonly StoppedChild[], main: string): void {
  const now = Date.now();
  for (const { child, model } of stopped) {
    const detail = child.failed!.slice("model_error: ".length);
    if (model === main || endedBy(detail) === "login") continue;
    const until = namedWait(detail);
    if ((until === undefined || until <= now) && now - child.endedAt! >= CHECKS_MS) continue;
    const { provider, modelId } = modelRef(model);
    availability.watch(provider, modelId, { cause: stopOf(detail)?.cause ?? "limit", error: detail, since: child.endedAt!, ...(until !== undefined && until > now ? { until } : {}) });
  }
}

/** For pots status: the models Pots holds or checks, in the whole gateway, each with this bot's children that stopped for it. */
function holdsNow(availability: Availability | undefined, lines: OutageLines, stopped: readonly StoppedChild[]): { holds?: HeldModel[] } {
  const holds = (availability?.holds() ?? []).map((hold) => ({
    ...hold,
    why: lines[hold.cause],
    children: stopped.filter(({ model }) => model === hold.model || (hold.all && model.startsWith(`${hold.model.split("/")[0]}/`))).map(({ child }) => child.id),
  }));
  return holds.length === 0 ? {} : { holds };
}

/** Runs a routine's command as the bash tool runs one: the same shell, environment, working directory and scopes. */
function commandRunner(workspace: string, shellEnv: Record<string, string>, scopes: CommandScopes | undefined): RunCommand {
  const shell = scopes ? scopes.env({ cwd: workspace, shellEnv }) : new NodeExecutionEnv({ cwd: workspace, shellEnv });
  return async (command, env, signal, onOutput) => {
    const result = await shell.exec(command, { env: { ...shellEnv, ...env }, inheritEnv: false, onOutput: (text) => onOutput(text) }, withAbortSignal(signal, BACKGROUND_CONTEXT));
    return result.ok ? { exitCode: result.value.exitCode } : { error: result.error.message };
  };
}
