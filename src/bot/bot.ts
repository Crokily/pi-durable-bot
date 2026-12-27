import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { mkdir, readFile, rename, statfs, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { JsonObject, PromptInput } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { TelemetrySpan } from "@earendil-works/pi-telemetry";
import { Agent, type Database, openDatabase, type Told } from "../agent/agent.ts";
import type { CommandRecord } from "../agent/background.ts";
import { type Availability, CHECKS_MS, type Failing, type HoldInfo, MAX_GAP_MS, namedWait, NOTICE_MS } from "../agent/availability.ts";
import { type ChildFailure, type ChildInfo, describeChild, failureRequestId, THINKING_LEVELS } from "../agent/children.ts";
import type { MemoryNote } from "../agent/memory.ts";
import { type Codemode, createCodemode } from "../agent/codemode.ts";
import { SCREEN_VARIABLES, screenOf } from "../agent/screen.ts";
import type { MacLock } from "../macos/lock.ts";
import type { WindowsLock } from "../windows/lock.ts";
import type { OwnVnc } from "../windows/ultravnc.ts";
import { createJudge } from "../agent/judge.ts";
import { Mcp, type Seen } from "../agent/mcp.ts";
import { modelRef, piLoginHelpers, within } from "../agent/models.ts";
import { openResources } from "../agent/resources.ts";
import { CommandScopes, outlivingCommand, scopeSupport } from "../agent/scopes.ts";
import type { CacheWarmingMode } from "../agent/warming.ts";
import { loadChannel, UnmadeChannel, validateChannel, validateWakeFrom } from "../channels/load.ts";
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
import { dmHandover, LINE_ID, LINE_IDS, type OutageNotice } from "../gateway/log.ts";
import { ANSWER_KINDS } from "../gateway/waker.ts";
import { type ChildSign, Working, WORKING_CAP_MS } from "../gateway/working.ts";
import { describeSchedule, describeWork, type RoutineInput, renderRoutines } from "../gateway/routines.ts";
import { addWakeIn, type DueTimer, type Timer } from "../gateway/timers.ts";
import type { PageHost } from "../pages/host.ts";
import { BotPages, secretCrashTests } from "../pages/store.ts";
import { vncPasswordPath } from "../pages/desktop.ts";
import { decodeVncPasswordFile } from "../pages/rfb.ts";
import { ControlServer } from "./control.ts";
import { type BotDefinition, type BotPaths, botPaths, type FallbackModel } from "./definition.ts";
import { withLogoutNote } from "./new-bot.ts";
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
  renderDisconnected,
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
  renderVersionChange,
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

const CRASH_TESTS = process.env.POTS_TEST_CRASH_FILES === "1";

const ADDED_COLUMNS = [
  ["bot_wakes", "at_address", "TEXT"],
  ["bot_wakes", "waited", "INTEGER NOT NULL DEFAULT 0"],
  ["bot_working", "event_at", "INTEGER NOT NULL DEFAULT 0"],
] as const;

interface Typing {
  readonly place: Address;
  readonly at: Address;
  readonly eventAt: number;
  readonly wanted: number;
  readonly child?: string;
  since?: number;
  shown?: boolean;
}

type HeldModel = HoldInfo & { why: string; children: string[] };

interface ActiveFallback {
  model: string;
  thinking?: BotDefinition["thinking"];
  why: string;
  since: number;
}

interface CarriedWaits {
  places: Record<string, { origin: string; answering?: string }>;
}

const later = (a: Typing, b: Typing) => a.eventAt > b.eventAt || (a.eventAt === b.eventAt && a.wanted >= b.wanted);

const FALLBACK_CHECK_MS = 20_000;

export async function availableModels(
  models: Models,
  provider: string,
  wait = FALLBACK_CHECK_MS,
): Promise<{ status: "ok"; ids: Set<string> } | { status: "timeout" | "failed" }> {
  const signal = AbortSignal.timeout(wait);
  const lookup = (async () => models.getAvailable(provider, { signal }))();
  return within(lookup, wait)
    .then((list) => (list === undefined ? ({ status: "timeout" } as const) : ({ status: "ok", ids: new Set(list.map((each) => each.id)) } as const)))
    .catch(() => (signal.aborted ? ({ status: "timeout" } as const) : ({ status: "failed" } as const)));
}

function modelChain(definition: BotDefinition): FallbackModel[] {
  const seen = new Set<string>([definition.model]);
  const chain: FallbackModel[] = [{ model: definition.model, thinking: definition.thinking }];
  for (const entry of definition.fallback ?? []) {
    if (seen.has(entry.model)) continue;
    seen.add(entry.model);
    chain.push(entry);
  }
  return chain;
}

function skipReason(hold: HoldInfo): string {
  if (hold.cause === "limit") return "usage limit reached";
  if (hold.cause === "overloaded") return "provider overloaded";
  if (hold.cause === "network") return "network error";
  if (hold.cause === "slow") return "timed out";
  return "held";
}

function fallbackWhy(skipped: readonly { model: string; why: string }[], primary: string): string {
  const first = skipped.find((each) => each.model === primary)?.why ?? skipped[0]?.why ?? "usage limit reached";
  const others = skipped.filter((each) => each.model !== primary);
  if (others.length === 0) return first;
  return `${first}; also skipped ${others.map((each) => `${each.model} (${each.why})`).join(", ")}`;
}

function parseActiveFallback(raw: string | undefined, definition: BotDefinition): ActiveFallback | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ActiveFallback>;
    if (typeof parsed.model !== "string" || typeof parsed.why !== "string" || typeof parsed.since !== "number") return undefined;
    if (parsed.model === definition.model) return undefined;
    const entry = definition.fallback?.find((each) => each.model === parsed.model);
    if (!entry) return undefined;
    return { model: parsed.model, ...(entry.thinking === undefined ? {} : { thinking: entry.thinking }), why: parsed.why, since: parsed.since };
  } catch {
    return undefined;
  }
}

function parseCarriedWaits(raw: string | undefined): CarriedWaits {
  if (!raw) return { places: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<CarriedWaits>;
    if (!parsed.places || typeof parsed.places !== "object" || Array.isArray(parsed.places)) return { places: {} };
    const places: CarriedWaits["places"] = {};
    for (const [place, value] of Object.entries(parsed.places)) {
      if (typeof value?.origin !== "string") continue;
      places[place] = { origin: value.origin, ...(typeof value.answering === "string" ? { answering: value.answering } : {}) };
    }
    return { places };
  } catch {
    return { places: {} };
  }
}

export interface BotEnvironment {
  botsDir: string;
  potsCommand: string;
  models: Models;
  cacheWarming?: () => CacheWarmingMode;
  pages: PageHost;
  windows?: { vnc: OwnVnc; lock: WindowsLock };
  mac?: MacLock;
  availability?: Availability;
  releaseNotice?: () => string | undefined;
}

const MACHINE = describeMachine();
// SQLite lets its write-ahead log grow to about 4 MB before it writes it back: https://www.sqlite.org/wal.html#ckpt
const ROOM_TO_WORK = 8 * 1024 * 1024;
const NO_PROJECT_CONTEXT = "Project-specific instructions and guidelines: none found.";
const NO_SKILLS = "Skills: none found.";
const WORKING_MIN_RESPOND = 0.8;
const CONTEXT_SECTION_NAME = "memory";

function callThinking(own: BotDefinition["thinking"], call: ChannelAdapter["live"]): BotDefinition["thinking"] {
  const asked = THINKING_LEVELS.find((level) => level === call?.thinking());
  return asked && THINKING_LEVELS.indexOf(asked) < THINKING_LEVELS.indexOf(own) ? asked : own;
}

function liveModel(model: string, thinking: BotDefinition["thinking"]): string {
  return JSON.stringify([model, thinking]);
}

function liveChannel(channel: ChannelConfig, botName: string): string {
  return JSON.stringify([botName, { ...channel, wakeFrom: undefined }]);
}

function wakeFromSets(definition: BotDefinition): Map<string, ReadonlySet<Address>> {
  return new Map(definition.channels.flatMap((channel) => (Array.isArray(channel.wakeFrom) ? [[channel.id, new Set(channel.wakeFrom as readonly string[])] as const] : [])));
}

const showsWork = ({ channels }: Gateway, place: Address) => channels.find((channel) => channel.owns(place))?.working?.whileWorking === true;

function placeOf(gateway: Gateway, address: Address): Address {
  try {
    return gateway.adapterFor(address).placeOf(address) ?? address;
  } catch {
    return address;
  }
}

function childSigns(gateway: Gateway, agent: Agent, typing: Iterable<Typing>): ChildSign[] {
  const reportWaits = new Set<string>();
  if (!agent.retry) for (const { child, shown, wanted } of typing) if (child !== undefined && !shown && Date.now() - wanted < WORKING_CAP_MS) reportWaits.add(child);
  return agent.children.flatMap(({ id, place, at, since, stoppedAt }) => {
    if (place === undefined || stoppedAt !== undefined || (since === undefined && !reportWaits.has(id)) || showsWork(gateway, place)) return [];
    return [{ place: placeOf(gateway, place), at: at ?? place }];
  });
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
      return wake.judged && "respond" in wake.judged && wake.judged.respond >= WORKING_MIN_RESPOND ? wake.events.at(-1) : undefined;
    case "steer":
      return wake.place.kind === "dm" ? wake.events.at(-1) : wake.events.findLast((event) => event.mentionsMe || answers(event));
    default:
      return undefined;
  }
}

export class Bot implements WakeTarget {
  readonly id: string;
  readonly paths: BotPaths;
  #definition: BotDefinition;
  readonly #live: { model?: string; channels: Map<string, string> };
  #wakeFrom: Map<string, ReadonlySet<Address>>;
  readonly #env: BotEnvironment;
  readonly #print: Print;
  readonly #sql: Database;
  readonly #gateway: Gateway;
  readonly #timers: TimersHandle;
  readonly #agent: Agent;
  readonly #pages: BotPages;
  readonly #notes: MemoryNote[];
  readonly #scopes: CommandScopes | undefined;
  #left: string | undefined;
  readonly #versionChange: { from: string; key: string } | undefined;
  readonly #stoppedScopes: ReadonlySet<string> | undefined;
  #judge: Judge | undefined;
  readonly #control: ControlServer;
  readonly #submissionPlaces = new Map<string, Address>();
  readonly #submissionAt = new Map<string, Address>();
  #lastError: { at: number; error: string; over?: number } | undefined;
  #activeFallback: ActiveFallback | undefined;
  #carriedWaits: CarriedWaits = { places: {} };
  #recheckFallback = false;
  #switchQueue: Promise<void> = Promise.resolve();
  #mayCarryOn = false;
  #carriedOnAt = 0;
  #carryOnLater: NodeJS.Timeout | undefined;
  #carryOnAfter = false;
  readonly #toldBack = new Set<string>();
  #stuckLook: Promise<void> = Promise.resolve();
  #unlisten: (() => void)[] = [];
  readonly #touched = new Set<Address>();
  readonly #working: Working;
  readonly #typing = new Map<string, Typing>();
  readonly #ended = new Set<string>();
  #typingRun: readonly string[];
  readonly #postedAt = new Map<Address, number>();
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
    versionChange: { from: string; key: string } | undefined;
    stoppedScopes: readonly string[] | undefined;
    activeFallback: ActiveFallback | undefined;
    carriedWaits: CarriedWaits;
  }) {
    this.id = init.id;
    this.paths = init.paths;
    this.#definition = init.definition;
    this.#activeFallback = init.activeFallback;
    this.#carriedWaits = init.carriedWaits;
    this.#live = {
      model: liveModel(this.#activeModel(), this.#activeThinking()),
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
    this.#versionChange = init.versionChange;
    this.#stoppedScopes = init.stoppedScopes && new Set(init.stoppedScopes);
    this.#judge = init.judge;
    this.#control = new ControlServer(init.paths.socket, this.#routes());
    this.#working = new Working({
      sign: (at) => this.#gateway.adapterFor(at).working,
      children: () => childSigns(this.#gateway, this.#agent, this.#typing.values()),
      print: (message, data) => this.#print(message, data),
    });
    this.#typingRun = this.#agent.runInputs ?? [];
    this.#idleCache = new IdleCacheWatch({
      entry: () => this.#agent.cacheEntry(),
      busy: () => {
        if (this.#agent.runInputs !== undefined || this.#agent.retry !== undefined) return "run";
        const active = this.#activeModel();
        const { provider, modelId } = modelRef(active);
        const held = this.#mayCarryOn || heldModel(this.#env.availability, active) !== undefined || this.#env.availability?.waitFor(provider, modelId) !== undefined;
        return held ? "held" : undefined;
      },
      lastWakeWasOurs: async () => {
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
    let working: readonly string[] = this.#agent.runInputs ?? [];
    this.#agent.onRunChange((inputs) => {
      if (!inputs) this.#touched.clear();
      if (!inputs) this.#idleCache.look();
      this.#print(inputs ? "agent working" : "agent idle", inputs ? { inputs } : {});
      this.#followRun(inputs);
      const ran = working.length > 0 && inputs?.[0] !== working[0] ? working : undefined;
      working = inputs ?? [];
      if (!ran) return;
      const endedAt = Date.now();
      void this.#agent.runError(ran).then((error) =>
        this.#enqueue(async () => {
          if (!error) {
            if (this.#lastError && this.#lastError.over === undefined) this.#lastError = { ...this.#lastError, over: Date.now() };
            this.#mayCarryOn = false;
            this.#carryOnAfter = false;
            await this.#clearCarriedWaits();
            if (!this.#agent.runInputs && this.#activeFallback) await this.#recheckHigherPriorityNow();
            return;
          }
          this.#lastError = { at: endedAt, error };
          this.#print("agent run failed", { error });
          await this.#tellEndedNow(ran, error, endedAt);
          if (!this.#agent.runInputs && this.#recheckFallback && this.#activeFallback) await this.#recheckHigherPriorityNow();
        }),
      );
    });
    this.#agent.onChildrenChange(() => {
      for (const place of this.#working.places) if (showsWork(this.#gateway, place)) this.#showNewest(place);
      this.#working.childrenChanged();
    });
    this.#agent.onRetryChange((retry) => {
      if (retry) this.#tellStuck();
    });
  }

  static async start(id: string, dir: string, definition: BotDefinition, env: BotEnvironment, print: Print): Promise<Bot> {
    const paths = botPaths(dir);
    await mkdir(paths.workspace, { recursive: true, mode: 0o700 });
    for (const folder of [paths.memory, MEMORY_DIR]) await mkdir(folder, { recursive: true, mode: 0o700 });
    const persona = join(dir, "persona.md");
    if (existsSync(persona) && !existsSync(paths.agents)) await rename(persona, paths.agents);
    for (const file of [paths.responsibilities, paths.notes]) if (!existsSync(file)) await writeFile(file, "");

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
    const shownVersion = (await sql.all<{ value: string }>("SELECT value FROM bot_state WHERE key = 'prompt_version'"))[0]?.value;
    const versionChange = shownVersion !== undefined && shownVersion !== VERSION ? { from: shownVersion, key: `${shownVersion} ${VERSION} ${Date.now()}` } : undefined;
    const savedFallback = parseActiveFallback((await sql.get<{ value: string }>("SELECT value FROM bot_state WHERE key = 'active_fallback'"))?.value, definition);
    const activeFallback =
      savedFallback && env.models.getModel(modelRef(savedFallback.model).provider, modelRef(savedFallback.model).modelId) ? savedFallback : undefined;
    if (!activeFallback && (await sql.get("SELECT 1 AS x FROM bot_state WHERE key = 'active_fallback'"))) {
      await sql.run("DELETE FROM bot_state WHERE key = 'active_fallback'");
    }
    const carriedWaits = parseCarriedWaits((await sql.get<{ value: string }>("SELECT value FROM bot_state WHERE key = 'carried_waits'"))?.value);
    const startModel = activeFallback?.model ?? definition.model;
    const startThinking = activeFallback?.thinking ?? definition.thinking;

    let bot: Bot | undefined;
    const self = () => {
      if (!bot) throw new Error("the bot is still starting");
      return bot;
    };
    const current = () => (bot ? bot.#definition : definition);
    const currentModel = () => (bot ? bot.#activeModel() : startModel);
    const settings = () => current().settings;
    const judge = createJudge(definition.judge, env.models, currentModel);
    const ownJudge = createJudge("main", env.models, currentModel)!;
    let startLists: Map<string, ReadonlySet<Address>> | undefined;
    const without = new Set<string>([...SCREEN_VARIABLES, "POTS_FROM", "POTS_CHILD"]);
    const shellEnv: Record<string, string> = {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !without.has(entry[0]))),
      POTS_BOT: id,
      PATH: `${dirname(env.potsCommand)}${delimiter}${process.env.PATH ?? ""}`,
      HOME: process.env.HOME ?? homedir(),
    };
    const support = await scopeSupport(POTS_HOME);
    const scopes = support ? new CommandScopes(support, id) : undefined;
    const recovered = await scopes?.recover().catch((error: unknown) => {
      print("could not look at the scopes of earlier commands", { error: String(error) });
      return undefined;
    });
    if (recovered?.stopped.length) print("stopped the scopes of commands the last gateway waited on", { scopes: recovered.stopped });
    const left = recovered?.left.length ? renderLeftScopes(recovered.left, Date.now()) : undefined;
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
      callJudge: () => ownJudge,
      settings,
      wakeFrom: (channel) => (bot ? bot.#wakeFrom : (startLists ??= wakeFromSets(definition))).get(channel),
      fireTimer: (timer, caller) => self().#deliverTimer(timer, caller),
      runCommand: commandRunner(paths.workspace, shellEnv, scopes),
      startChild: async (routine, brief, choice, due) => {
        const started = await self().#agent.startChild(routine, routineBrief(brief, due), choice);
        return "id" in started ? { child: started.id } : "working" in started ? started : { error: started.refused };
      },
      childWorks: (routine) => self().#workingChildren().some((each) => each.routine === routine),
      modelFails: async () => bot !== undefined && (heldModel(env.availability, bot.#activeModel()) !== undefined || (bot.#agent.runInputs !== undefined && (await bot.#agent.failing()) !== undefined)),
      filesDir: paths.files,
      mask: (text) => secrets.mask(text),
      print,
    });
    const timers = gateway.timers;
    if (!(await sql.get("SELECT 1 AS x FROM bot_state WHERE key = 'look_added'"))) {
      if (!(await timers.routines()).routines.some((routine) => routine.name === LOOK.name)) await timers.addRoutine(LOOK);
      await sql.run("INSERT INTO bot_state (key, value) VALUES ('look_added', ?)", VERSION);
    }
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
      desktop: {
        vnc: () => current().vnc,
        screen: () => screenOf(current().screen, process.env),
        ...(env.mac ? { checkScreenSharing: (port, clientPort) => env.mac!.checkServer(port, clientPort) } : {}),
        ...(env.windows ? { ownVnc: () => env.windows?.vnc } : {}),
      },
      login: { models: () => env.models, ...piLoginHelpers },
      chat: {
        status: async () => statusFacts(await statusOf.read?.(), current().channels.find((channel) => channel.type === "terminal")?.id),
        terminal: () => terminalChannel(paths.dir, current().channels)?.dir,
      },
    });
    if (CRASH_TESTS) Object.assign(pages.crashTests, secretCrashTests(paths.dir, print));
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
    let checked: { at: number; notes: Promise<ModelNotes[]> } | undefined;
    const noted = () => {
      if (checked === undefined || Date.now() - checked.at > 30_000) checked = { at: Date.now(), notes: notedModels(env.models).catch(() => []) };
      return checked.notes;
    };
    const resources = await openResources(paths.workspace, print);
    const projectContext = {
      name: "project_context",
      render: async () => {
        await resources.reload();
        return resources.projectContext() ?? NO_PROJECT_CONTEXT;
      },
    };
    const skills = { name: "skills", render: () => resources.skills() ?? NO_SKILLS };
    const modelSection = (main: boolean) => ({
      name: "model",
      render: (input?: PromptInput) => {
        const { provider, modelId } = input?.agent.model ?? modelRef(currentModel());
        const base = resources.model({ id: modelId, name: env.models.getModel(provider, modelId)?.name ?? modelId, provider });
        const fallback = main && bot ? bot.#activeFallback : undefined;
        if (!fallback || `${provider}/${modelId}` !== fallback.model) return base;
        const note = `You are using fallback model ${fallback.model} instead of ${current().model} (${fallback.why}).`;
        if (!base) return note;
        return base.endsWith("</model>") ? `${base.slice(0, -"</model>".length)}${note}\n</model>` : `${base}\n${note}`;
      },
    });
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
    const codemode = createCodemode();
    const codemodeSection = { name: "codemode", render: (...args: Parameters<Codemode["section"]>) => codemode.section(...args), servers: true };
    const folders = { own: paths.memory, shared: MEMORY_DIR };
    const memoryOn = () => settings().autoMemory;
    const indexes = async () => ({ own: await loadIndex(folders.own), shared: await loadIndex(folders.shared) });
    const notes: MemoryNote[] = [];
    const agent = await Agent.open({
      callPictures: { folder: paths.files, unkept: (name) => gateway.channels.map((channel) => channel.live?.picture(name)).find((bytes) => bytes !== undefined) },
      database: sql,
      secrets,
      models: env.models,
      ...(env.availability ? { availability: env.availability } : {}),
      modelBack: (failing, now) => self().#modelBack(failing, now),
      ...(env.cacheWarming ? { cacheWarming: env.cacheWarming } : {}),
      model: startModel,
      thinking: startThinking,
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
            ? async (held) => {
                const unlock = await env.windows!.lock.beforeScreen(held);
                return unlock.locked ? unlock.note : undefined;
              }
            : undefined,
      },
      sections: [
        { name: "identity", render: () => identitySection(facts()) },
        { name: "work", render: async () => workSection(facts(), await noted()), pin: true },
        { name: "log", render: () => logSection(facts()), pin: true },
        { name: "folder", render: () => folderSection(facts()), pin: true },
        { name: CONTEXT_SECTION_NAME, render: () => contextSection(facts()), pin: true },
        projectContext,
        skills,
        codemodeSection,
        modelSection(true),
        { name: "remembered", render: async () => (memoryOn() ? memorySection(facts(), await indexes()) : undefined), pin: true },
      ],
      children: {
        max: () => settings().maxChildren,
        sections: [
          { name: "child", render: async () => childSection(facts(), await noted()), pin: true },
          { name: "log", render: () => logSection(facts()) },
          { name: "folder", render: () => folderSection(facts(), true) },
          projectContext,
          skills,
          codemodeSection,
          modelSection(false),
          { name: "remembered", render: async () => (memoryOn() ? childMemorySection(facts(), await indexes()) : undefined), pin: true },
        ],
        place: () => (bot ? bot.#currentPlace() : undefined),
        at: (place) => (bot ? bot.#currentAt(place) : undefined),
        failed: (failure) => self().#deliverChildFailure(failure),
      },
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

    bot = new Bot({ id, paths, definition, env, print, sql, gateway, timers, agent, pages, judge, notes, scopes, left, versionChange, stoppedScopes: recovered?.looked ? recovered.stopped : undefined, activeFallback, carriedWaits });
    const crashTest = (file: string, message: string, key: string) => (id: string) => {
      if (!CRASH_TESTS || !existsSync(file)) return;
      unlinkSync(file);
      print(message, { [key]: id });
      process.kill(process.pid, "SIGKILL");
    };
    gateway.outbox.afterPlatformSend = crashTest(paths.crashAfterSend, "crash test: dying after the platform send", "sendId");
    gateway.waker.afterDeliver = crashTest(paths.crashAfterWake, "crash test: dying after the wake", "wakeId");
    agent.crashTests.beforeChildFailure = crashTest(paths.crashBeforeChildFailure, "crash test: dying before the child's failure wake", "reporter");
    agent.crashTests.afterChildFailure = crashTest(paths.crashAfterChildFailure, "crash test: dying after the child's failure wake", "reporter");
    agent.crashTests.afterStopMark = crashTest(paths.crashAfterChildStop, "crash test: dying after marking the child stopped", "child");
    const hold = (file: string, message: string, key: string) => async (id: string) => {
      if (!CRASH_TESTS || !existsSync(file)) return;
      print(message, { [key]: id });
      while (existsSync(file)) await new Promise((resolve) => setTimeout(resolve, 100));
    };
    agent.crashTests.holdAfterStopMark = hold(paths.holdAfterChildStop, "crash test: holding after the stop mark", "child");
    agent.crashTests.holdChildStart = hold(paths.holdChildStart, "crash test: holding the start of a child", "starter");
    agent.crashTests.beforeChildKeep = async (child, signal) => {
      if (!CRASH_TESTS || !existsSync(paths.holdChildKeep)) return;
      const only = (await readFile(paths.holdChildKeep, "utf8").catch(() => "")).trim();
      if (only !== "" && only !== child) return;
      print("crash test: holding the child's end", { child });
      while (existsSync(paths.holdChildKeep) && !signal.aborted) await new Promise((resolve) => setTimeout(resolve, 100));
      signal.throwIfAborted();
    };
    agent.crashTests.beforeMemoryPass = () => crashTest(paths.crashBeforeMemoryPass, "crash test: dying before the memory pass", "bot")(id);
    agent.crashTests.afterModelBack = () => crashTest(paths.crashAfterModelBack, "crash test: dying after the note that the model answers again", "bot")(id);
    agent.crashTests.afterCommandMove = crashTest(paths.crashAfterCommandMove, "crash test: dying after a command moved", "task");
    agent.crashTests.afterCommandOutcome = crashTest(paths.crashAfterCommandOutcome, "crash test: dying after a background command's end was kept", "task");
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
      adapters = await Promise.all(definition.channels.map((channel) => bot!.#loadOrStandIn(channel)));
      if (existsSync(paths.firstWake)) {
        await bot.#deliverTimer(await timers.add(Date.now(), withLogoutNote(await readFile(paths.firstWake, "utf8")), { requestId: "first-wake" }));
        unlinkSync(paths.firstWake);
      }
      await gateway.start(bot, adapters);
      await agent.resume();
      bot.#restoreTyping();
      if (agent.retry) bot.#tellStuck();
      const failure = await agent.runFailure();
      if (failure?.reason === "model_error" && !agent.runInputs && (await agent.owesAnswer())) {
        bot.#lastError = { at: failure.endedAt ?? Date.now(), error: failure.detail ?? "the model request failed" };
        await bot.#enqueue(() => bot!.#tellEndedNow(failure.inputs, failure.detail ?? "", bot!.#lastError!.at));
      }
      if (env.availability) {
        bot.#unlisten.push(
          env.availability.onWorks((provider, model, ended) => {
            void bot!.#enqueue(async () => {
              const before = bot!.#activeModel();
              if (bot!.#activeFallback) await bot!.#recheckHigherPriorityNow();
              await bot!.#carryOn(bot!.#activeModel() === before ? provider : undefined);
            });
            void bot!.#childrenBack(`${provider}/${model}`, ended);
          }),
          env.availability.onLoginsChanged(() => {
            void bot!.#enqueue(async () => {
              if (bot!.#activeFallback) await bot!.#recheckHigherPriorityNow();
              await bot!.#carryOn();
            });
            watchChildren(env.availability!, stoppedChildren(bot!.#agent.children, bot!.#activeModel()), bot!.#activeModel());
          }),
          env.availability.onUnchecked(() => void bot!.#tellUnchecked()),
          env.availability.keepChecking((provider, model, all) => bot!.#shouldKeepChecking(provider, model, all)),
        );
        if (bot.#activeFallback) env.availability.ensureChecking();
        if (bot.#mayCarryOn) void bot!.#enqueue(() => bot!.#carryOn());
        else if (bot.#activeFallback && !agent.runInputs) void bot!.#enqueue(() => bot!.#recheckHigherPriorityNow());
        watchChildren(env.availability, stoppedChildren(agent.children, bot.#activeModel()), bot.#activeModel());
      }
      await timers.start();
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

  async stop(): Promise<void> {
    this.#env.pages.unregister(this.id);
    for (const unlisten of this.#unlisten.splice(0)) unlisten();
    clearTimeout(this.#carryOnLater);
    this.#idleCache.close();
    this.#working.close();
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
      try {
        await this.#gateway.stop();
      } finally {
        await this.#sql.close().catch(() => {});
        const stopped = (await this.#scopes?.stopInterrupted()) ?? 0;
        if (stopped > 0) this.#print("stopped the scopes of commands that still ran", { commands: stopped });
      }
    }
    this.#print("bot stopped");
  }

  async applyDefinition(next: BotDefinition): Promise<void> {
    const before = this.#definition;
    const beforeFallback = this.#activeFallback;
    for (const channel of next.channels) {
      const old = before.channels.find(({ id }) => id === channel.id);
      if (this.#mustMake(channel, next.name)) await validateChannel(channel);
      else if (!isDeepStrictEqual(old?.wakeFrom, channel.wakeFrom)) await validateWakeFrom(channel);
    }
    const primaryChanged = before.model !== next.model || before.thinking !== next.thinking;
    const matchedEntry = !primaryChanged && beforeFallback ? next.fallback?.find((entry) => entry.model === beforeFallback.model) : undefined;
    const nextFallback: ActiveFallback | undefined = matchedEntry
      ? { model: matchedEntry.model, ...(matchedEntry.thinking === undefined ? {} : { thinking: matchedEntry.thinking }), why: beforeFallback!.why, since: beforeFallback!.since }
      : undefined;
    const targetModel = nextFallback ? nextFallback.model : next.model;
    const targetThinking = nextFallback ? (nextFallback.thinking ?? next.thinking) : next.thinking;
    try {
      await this.#configureModel(targetModel, targetThinking);
      this.#wakeFrom = wakeFromSets(next);
      await this.#configureChannels(next);
    } catch (error) {
      this.#wakeFrom = wakeFromSets(before);
      const restoreErrors = await this.#restoreDefinition(before, beforeFallback);
      if (restoreErrors.length) {
        const detail = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
        throw new AggregateError([error, ...restoreErrors], `${detail(error)}; restoring the previous definition failed: ${restoreErrors.map(detail).join("; ")}`);
      }
      throw error;
    }
    this.#definition = next;
    if (!isDeepStrictEqual(beforeFallback, nextFallback)) {
      this.#activeFallback = nextFallback;
      await this.#saveActiveFallback(nextFallback);
    }
    if (before.judge !== next.judge) this.#judge = createJudge(next.judge, this.#env.models, () => this.#activeModel());
    if (before.model !== next.model) void this.#enqueue(() => this.#carryOn());
    if (!isDeepStrictEqual(before.fallback, next.fallback)) {
      this.#env.availability?.ensureChecking();
      if (!this.#activeFallback && next.fallback?.length && heldModel(this.#env.availability, next.model)?.cause === "limit") {
        void this.#enqueue(() => this.#tryFallbackFromCurrent());
      } else if (this.#activeFallback) {
        void this.#enqueue(() => this.#recheckHigherPriorityNow());
      }
    }
    this.#print("definition applied", { name: next.name, model: next.model, judge: next.judge, channels: next.channels.map((channel) => channel.id) });
  }

  async #configureModel(model: string, thinking: BotDefinition["thinking"]): Promise<void> {
    const next = liveModel(model, thinking);
    if (this.#live.model === next) return;
    this.#live.model = undefined;
    await this.#agent.configure(model, thinking);
    this.#live.model = next;
    this.#idleCache.look();
  }

  async #configureChannels(definition: BotDefinition, restoring?: unknown[]): Promise<void> {
    const live = this.#live.channels;
    const desired = new Set(definition.channels.map(({ id }) => id));
    const attempt = async (change: () => Promise<void>) => {
      try {
        await change();
      } catch (error) {
        if (!restoring) throw error;
        restoring.push(error);
      }
    };
    for (const id of live.keys()) {
      if (desired.has(id)) continue;
      await attempt(async () => {
        live.delete(id);
        await this.#gateway.channels.find((channel) => channel.id === id)?.live?.leave();
        await this.#gateway.removeChannel(id);
      });
    }
    for (const channel of definition.channels) {
      if (!this.#mustMake(channel, definition.name)) continue;
      await attempt(async () => {
        const replacing = !restoring && !this.#unmade(channel.id) && this.#definition.channels.some(({ id }) => id === channel.id);
        if (live.delete(channel.id)) await this.#gateway.removeChannel(channel.id);
        await this.#gateway.addChannel(await (restoring ? this.#loadOrStandIn(channel, definition.name) : this.#loadChannel(channel, definition.name)), replacing);
        live.set(channel.id, liveChannel(channel, definition.name));
      });
    }
  }

  async #restoreDefinition(definition: BotDefinition, fallback: ActiveFallback | undefined): Promise<unknown[]> {
    const errors: unknown[] = [];
    const model = fallback?.model ?? definition.model;
    const thinking = fallback?.thinking ?? definition.thinking;
    await this.#configureModel(model, thinking).catch((error) => errors.push(error));
    await this.#configureChannels(definition, errors);
    return errors;
  }

  #unmade(id: string): UnmadeChannel | undefined {
    const running = this.#gateway.channels.find((channel) => channel.id === id);
    return running instanceof UnmadeChannel ? running : undefined;
  }

  #mustMake(channel: ChannelConfig, botName: string): boolean {
    const unmade = this.#unmade(channel.id);
    return unmade ? !isDeepStrictEqual(unmade.config, channel) : this.#live.channels.get(channel.id) !== liveChannel(channel, botName);
  }

  #loadOrStandIn(config: ChannelConfig, botName?: string): Promise<ChannelAdapter> {
    return this.#loadChannel(config, botName).catch((error: unknown) => new UnmadeChannel(config, error));
  }

  #loadChannel(config: ChannelConfig, botName = this.#definition.name): Promise<ChannelAdapter> {
    const scopes = this.#scopes?.support;
    const screen = () => screenOf(this.#definition.screen, process.env).env;
    return loadChannel(config, {
      botDir: this.paths.dir,
      botName,
      http: this.#env.pages.channelHttp(this.id, config.id),
      get screen() {
        return screen();
      },
      ...(scopes ? { outliving: (argv: readonly string[]) => outlivingCommand(scopes, this.id, argv) } : {}),
      log: (message, data) => this.#print(`${config.id}: ${message}`, data),
    });
  }

  get name(): string {
    return this.#definition.name;
  }

  get definition(): BotDefinition {
    return this.#definition;
  }

  get failure(): Error | undefined {
    return this.#sql.storageError ?? this.#agent.failure;
  }

  async canWrite(): Promise<boolean> {
    try {
      const { bavail, bsize } = await statfs(dirname(this.paths.db));
      if (bavail * bsize < ROOM_TO_WORK) return false;
      const sql = await openDatabase(this.paths.db, { busyTimeoutMs: 0 });
      await sql
        .run("INSERT INTO bot_state (key, value) VALUES ('storage_back_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(Date.now()))
        .finally(() => sql.close());
      return true;
    } catch {
      return false;
    }
  }

  isWorkingOn(place: Address, within: readonly Address[] = []): boolean {
    const here = [place, ...within];
    if (this.#workingChildren(here).length > 0) return true;
    const inputs = this.#agent.runInputs;
    if (!inputs) return false;
    if (this.#touched.has(place)) return true;
    return inputs.some((submission) => here.some((address) => address === this.#submissionPlaces.get(submission)));
  }

  #workingChildren(here?: readonly Address[]) {
    return this.#agent.children.filter((child) => child.since !== undefined && child.stoppedAt === undefined && (here === undefined || here.some((address) => address === child.place)));
  }

  #currentAt(place: Address): Address | undefined {
    const submission = (this.#agent.runInputs ?? []).findLast((each) => this.#submissionPlaces.get(each) === place && this.#submissionAt.has(each));
    return submission === undefined ? undefined : this.#submissionAt.get(submission);
  }

  #runPlaces(): Address[] {
    return [...new Set((this.#agent.runInputs ?? []).flatMap((submission) => this.#submissionPlaces.get(submission) ?? []))];
  }

  #currentPlace(): Address | undefined {
    const places = new Set((this.#agent.runInputs ?? []).map((submission) => this.#submissionPlaces.get(submission)).filter((place) => place !== undefined));
    return places.size === 1 ? [...places][0] : undefined;
  }

  async deliver(wake: PlaceWake, caller?: TelemetrySpan): Promise<Delivered> {
    const channel = this.#gateway.channels.find((channel) => channel.owns(wake.place.address));
    const here = [wake.place.address, ...wake.events.flatMap(({ thread, message }) => [thread, message]).filter((address) => address !== undefined)];
    const children = await this.#agent.childrenNow(this.#workingChildren(here));
    const text = renderPlaceWake(wake, await this.#agent.contextStatus(), channel?.me, children, this.#agent.backgroundCommands());
    const event = waitedOn(wake);
    const shows = event ?? (showsWork(this.#gateway, wake.place.address) ? wake.events.at(-1) : undefined);
    const about = event ?? wake.events.at(-1);
    const at = channel?.working?.on === "message" ? (about?.message ?? about?.thread) : (about?.thread ?? about?.message);
    const wrote = wake.events.some((e) => e.kind === "message" && !e.deleted);
    const dm = wake.place.kind === "dm" && wrote;
    if (wrote && this.#env.availability) {
      const active = this.#activeModel();
      const { provider, modelId } = modelRef(active);
      this.#env.availability.allowTry(provider, modelId);
      if (heldModel(this.#env.availability, active)) {
        for (const entry of modelChain(this.#definition)) {
          if (entry.model === active) continue;
          const ref = modelRef(entry.model);
          this.#env.availability.allowTry(ref.provider, ref.modelId);
        }
      }
    }
    const delivered = await this.#submit(wake.id, wake.reason, wake.place.address, text, true, caller, at, { person: true, dm });
    if (event) {
      await this.#sql
        .run("UPDATE bot_wakes SET waited = 1 WHERE id = ?", wake.id)
        .catch((error: unknown) => this.#print("could not keep that people wait on a wake", { error: String(error) }));
    }
    if (shows) {
      const waiting = this.#agent.retry !== undefined;
      await this.#wantTyping(delivered.submission, wake.place.address, at ?? wake.place.address, shows.at, { now: !waiting });
      if (event && waiting) this.#tellStuck();
    }
    return delivered;
  }

  responsibilities(): Promise<string> {
    return readFile(this.paths.responsibilities, "utf8").catch(() => "");
  }

  async #deliverTimer(timer: DueTimer, caller?: TelemetrySpan): Promise<Delivered> {
    const children = await this.#agent.childrenNow(this.#workingChildren());
    const child = timer.set_by === "agent" && timer.child !== null ? this.#agent.children.find((each) => each.id === timer.child) : undefined;
    const text = renderTimerWake(timer, await this.#agent.contextStatus(), children, child, this.#agent.backgroundCommands());
    const person = timer.set_by === "agent" && timer.child === null && timer.source === "pages";
    const delivered = await this.#submit(`timer:${timer.id}`, timer.set_by === "agent" ? "timer" : timer.set_by, child?.place, text, person, caller, child?.at, {
      ...(person ? { person } : {}),
      ...(timer.set_by === "connection" && timer.source ? { told: timer.source } : {}),
    });
    if (child?.place) await this.#wantTyping(delivered.submission, placeOf(this.#gateway, child.place), child.at ?? child.place, Date.now(), { child: child.id });
    return delivered;
  }

  async #deliverChildFailure(failure: ChildFailure): Promise<string> {
    const id = failureRequestId(failure.reporter);
    const before = (await this.#sql.all<{ submission: string }>("SELECT submission FROM bot_wakes WHERE id = ?", id))[0];
    if (before) return before.submission;
    const text = renderChildFailure(failure, await this.#agent.contextStatus(), Date.now(), this.#agent.backgroundCommands());
    const place = failure.child.place;
    const delivered = await this.#gateway.wake({ reason: "child", child: failure.child.id, ...(place ? { place } : {}) }, (caller) =>
      this.#submit(id, "child", place, text, false, caller, failure.child.at),
    );
    if (place) {
      await this.#sql
        .run("UPDATE bot_wakes SET waited = 1 WHERE id = ?", id)
        .catch((error: unknown) => this.#print("could not keep that people wait on a wake", { error: String(error) }));
      await this.#wantTyping(delivered.submission, placeOf(this.#gateway, place), failure.child.at ?? place, Date.now(), { child: failure.child.id });
    }
    return delivered.submission;
  }

  async #deliverCommandEnded(record: CommandRecord, restarted: boolean): Promise<void> {
    if (CRASH_TESTS && existsSync(this.paths.failCommandEnd)) {
      unlinkSync(this.paths.failCommandEnd);
      throw new Error("crash test: the end of a background command could not be told");
    }
    const children = await this.#agent.childrenNow(this.#workingChildren());
    const scope = record.unit === undefined ? undefined : this.#stoppedScopes?.has(record.unit);
    const text = renderCommandEnded(record, { restarted, ...(scope === undefined ? {} : { scopeStopped: scope }) }, await this.#agent.contextStatus(), children, this.#agent.backgroundCommands());
    await this.#gateway.wake({ reason: "command", command: record.task }, (caller) =>
      this.#submit(`command-end:${record.task}`, "command", undefined, text, true, caller, undefined, { command: record.task }),
    );
  }

  async #submit(
    id: string,
    reason: string,
    place: Address | undefined,
    text: string,
    steer: boolean,
    caller?: TelemetrySpan,
    at?: Address,
    more: { person?: boolean; command?: string; dm?: boolean; told?: string } = {},
  ): Promise<Delivered> {
    const again = await this.#agent.submitted(id);
    if (!this.#agent.runInputs && this.#recheckFallback && this.#activeFallback) await this.#enqueue(() => this.#recheckHigherPriorityNow());
    const channel = place === undefined ? undefined : this.#gateway.channels.find((each) => each.owns(place));
    await this.#configureModel(this.#activeModel(), callThinking(this.#activeThinking(), channel?.live));
    const down = this.#gateway.downChannels.filter((channel) => channel.reason !== undefined && channel.id !== more.told);
    if (down.length > 0) text = `${text}\n${renderDisconnected(down)}`;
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
        tell: (told) => this.#news(told, more.dm),
      });
    } catch (error) {
      this.#notes.unshift(...notes);
      this.#left ??= left;
      throw error;
    }
    const { id: submission, trace } = submitted;
    text = submitted.text;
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

  #news(told: Told, dm = false): string | undefined {
    const news: string[] = [];
    const change = this.#versionChange;
    if (change && told.ran !== change.key) {
      news.push(renderVersionChange(change.from, VERSION));
      told.ran = change.key;
    }
    const notice = dm && told.release !== VERSION && this.#env.releaseNotice?.();
    if (notice) {
      news.push(notice);
      told.release = VERSION;
    }
    return news.length > 0 ? news.join("\n\n") : undefined;
  }

  #lines(): OutageLines {
    return outageLines(this.#definition.outage);
  }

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

  #tellStuck(): void {
    this.#stuckLook = this.#stuckLook.then(() => this.#stuck()).catch((error: unknown) => this.#print("could not tell that the model cannot answer", { error: String(error) }));
  }

  #activeModel(): string {
    return this.#activeFallback?.model ?? this.#definition.model;
  }

  #activeThinking(): BotDefinition["thinking"] {
    return this.#activeFallback?.thinking ?? this.#definition.thinking;
  }

  #higherPriorityModels(): string[] {
    if (!this.#activeFallback || !this.#definition.fallback?.length) return [];
    const chain = modelChain(this.#definition);
    const index = chain.findIndex((entry) => entry.model === this.#activeFallback!.model);
    return index <= 0 ? [] : chain.slice(0, index).map((entry) => entry.model);
  }

  #shouldKeepChecking(provider: string, model: string, all: boolean): boolean {
    const held = `${provider}/${model}`;
    return this.#higherPriorityModels().some((candidate) => candidate === held || (all && candidate.startsWith(`${provider}/`)));
  }

  #enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.#switchQueue.then(work).catch((error: unknown) => this.#print("fallback check failed", { error: String(error) }));
    this.#switchQueue = next;
    return next;
  }

  async #saveActiveFallback(fallback: ActiveFallback | undefined): Promise<void> {
    if (!fallback) {
      await this.#sql.run("DELETE FROM bot_state WHERE key = 'active_fallback'");
      return;
    }
    await this.#sql.run(
      "INSERT INTO bot_state (key, value) VALUES ('active_fallback', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      JSON.stringify(fallback),
    );
  }

  async #saveCarriedWaits(next: CarriedWaits): Promise<void> {
    this.#carriedWaits = next;
    if (Object.keys(next.places).length === 0) {
      await this.#sql.run("DELETE FROM bot_state WHERE key = 'carried_waits'");
      return;
    }
    await this.#sql.run(
      "INSERT INTO bot_state (key, value) VALUES ('carried_waits', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      JSON.stringify(next),
    );
  }

  async #mergeCarriedWaits(inputs: readonly string[]): Promise<void> {
    const origin = inputs[0];
    if (!origin) return;
    const current = await this.#waitedPlaces(inputs);
    if (current.size === 0) return;
    const places: CarriedWaits["places"] = { ...this.#carriedWaits.places };
    for (const [place, answering] of current) {
      places[place] ??= { origin, ...(answering === undefined ? {} : { answering }) };
      if (answering !== undefined) places[place] = { ...places[place]!, answering };
    }
    await this.#saveCarriedWaits({ places });
  }

  async #dropCarriedPlaces(places: readonly string[]): Promise<void> {
    if (places.length === 0 || Object.keys(this.#carriedWaits.places).length === 0) return;
    const next: CarriedWaits["places"] = { ...this.#carriedWaits.places };
    let changed = false;
    for (const place of places) {
      if (!Object.hasOwn(next, place)) continue;
      delete next[place];
      changed = true;
    }
    if (changed) await this.#saveCarriedWaits({ places: next });
  }

  async #clearCarriedWaits(): Promise<void> {
    if (Object.keys(this.#carriedWaits.places).length === 0) return;
    await this.#saveCarriedWaits({ places: {} });
  }

  async #waitedPlacesWithCarried(submissions: readonly string[]): Promise<Map<Address, { origin: string; answering?: Address }>> {
    const places = new Map<Address, { origin: string; answering?: Address }>();
    for (const [place, entry] of Object.entries(this.#carriedWaits.places)) places.set(place, entry);
    const origin = submissions[0];
    if (origin) {
      for (const [place, answering] of await this.#waitedPlaces(submissions)) {
        const earlier = places.get(place);
        places.set(place, { origin: earlier?.origin ?? origin, ...(answering !== undefined ? { answering } : earlier?.answering !== undefined ? { answering: earlier.answering } : {}) });
      }
    }
    return places;
  }

  async #pickModel(options: { excluding?: string } = {}): Promise<{ entry: FallbackModel; why: string } | undefined> {
    const chain = modelChain(this.#definition);
    const used = await this.#agent.contextUsed();
    const availableByProvider = new Map<string, ReturnType<typeof availableModels>>();
    const availableFor = (provider: string): ReturnType<typeof availableModels> => {
      let cached = availableByProvider.get(provider);
      if (!cached) {
        cached = availableModels(this.#env.models, provider);
        availableByProvider.set(provider, cached);
      }
      return cached;
    };
    const skipped: { model: string; why: string }[] = [];
    for (const entry of chain) {
      if (entry.model === options.excluding) {
        const hold = heldModel(this.#env.availability, entry.model);
        skipped.push({ model: entry.model, why: hold ? skipReason(hold) : "usage limit reached" });
        continue;
      }
      const hold = heldModel(this.#env.availability, entry.model);
      if (hold) {
        skipped.push({ model: entry.model, why: skipReason(hold) });
        continue;
      }
      const { provider, modelId } = modelRef(entry.model);
      if (!this.#env.models.getModel(provider, modelId)) {
        skipped.push({ model: entry.model, why: "unknown model" });
        continue;
      }
      const checked = await availableFor(provider);
      if (checked.status !== "ok") {
        skipped.push({ model: entry.model, why: checked.status === "timeout" ? "availability check timed out" : "availability check failed" });
        continue;
      }
      if (!checked.ids.has(modelId)) {
        skipped.push({ model: entry.model, why: "not signed in" });
        continue;
      }
      const { compactAt } = this.#agent.compactLimits(entry.model);
      if (!(used < compactAt)) {
        skipped.push({ model: entry.model, why: "context too large" });
        continue;
      }
      return { entry, why: fallbackWhy(skipped, this.#definition.model) };
    }
    return undefined;
  }

  async #switchModel(entry: FallbackModel, why: string, from: string): Promise<void> {
    const isPrimary = entry.model === this.#definition.model;
    const thinking = isPrimary ? this.#definition.thinking : (entry.thinking ?? this.#definition.thinking);
    const fallback: ActiveFallback | undefined = isPrimary
      ? undefined
      : { model: entry.model, ...(entry.thinking === undefined ? {} : { thinking: entry.thinking }), why, since: Date.now() };
    this.#live.model = undefined;
    await this.#agent.switchModel(entry.model, thinking, { from, why: isPrimary ? "higher-priority model available" : why });
    this.#activeFallback = fallback;
    await this.#saveActiveFallback(fallback);
    this.#live.model = liveModel(entry.model, thinking);
    this.#recheckFallback = false;
    this.#idleCache.look();
    if (fallback) this.#env.availability?.ensureChecking();
    this.#print(isPrimary ? "returned to primary model" : "switched to fallback model", { from, to: entry.model, ...(isPrimary ? {} : { why }) });
  }

  async #recheckHigherPriorityNow(): Promise<void> {
    if (!this.#activeFallback) {
      this.#recheckFallback = false;
      return;
    }
    if (this.#agent.runInputs !== undefined) {
      this.#recheckFallback = true;
      return;
    }
    const chain = modelChain(this.#definition);
    const currentIndex = chain.findIndex((entry) => entry.model === this.#activeFallback!.model);
    if (currentIndex <= 0) {
      this.#recheckFallback = false;
      return;
    }
    const picked = await this.#pickModel();
    if (!picked) {
      this.#recheckFallback = false;
      return;
    }
    if (this.#agent.runInputs !== undefined) {
      this.#recheckFallback = true;
      return;
    }
    const pickedIndex = chain.findIndex((entry) => entry.model === picked.entry.model);
    if (pickedIndex < 0 || pickedIndex >= currentIndex) {
      this.#recheckFallback = false;
      return;
    }
    await this.#switchModel(picked.entry, picked.why, this.#activeFallback.model);
  }

  async #tryFallbackFromCurrent(): Promise<void> {
    if (!this.#definition.fallback?.length || this.#agent.runInputs !== undefined) return;
    const active = this.#activeModel();
    const hold = heldModel(this.#env.availability, active);
    if (!hold || hold.cause !== "limit") return;
    const picked = await this.#pickModel({ excluding: active });
    if (!picked || picked.entry.model === active || this.#agent.runInputs !== undefined) return;
    await this.#switchModel(picked.entry, picked.why, active);
  }

  async #stuck(): Promise<void> {
    if (!this.#agent.retry || heldModel(this.#env.availability, this.#activeModel())) return;
    const failing = await this.#agent.failing();
    if (!failing) return;
    const now = Date.now();
    const until = failing.until !== undefined && failing.until - now >= NOTICE_MS ? failing.until : undefined;
    if (now - failing.since < NOTICE_MS && until === undefined) return;
    const places = await this.#waitedPlacesWithCarried(await this.#agent.waitingInputs());
    const text = waitingLine(this.#lines(), failing.cause, until, now);
    if (!this.#agent.retry || (await this.#agent.failing())?.since !== failing.since) return;
    for (const [place, { answering }] of places) {
      this.#stopTyping(placeOf(this.#gateway, place));
      this.#postLine({ sendId: `stuck:${failing.since}:${place}`, place, text, answering, since: failing.since });
    }
  }

  async #tellEndedNow(inputs: readonly string[], error: string, endedAt: number): Promise<void> {
    const ended = endedBy(error);
    const failedModel = stopOf(error)?.model ?? (await this.#agent.lastErrorModel().catch(() => undefined)) ?? this.#activeModel();
    if (ended === "noUsage" && this.#definition.fallback?.length) {
      const active = this.#activeModel();
      if (failedModel !== active && !heldModel(this.#env.availability, active)) {
        await this.#mergeCarriedWaits(inputs);
        this.#mayCarryOn = true;
        this.#carryOnAfter = false;
        await this.#carryOn(undefined, true);
        return;
      }
      const picked = await this.#pickModel({ excluding: failedModel });
      if (picked) {
        await this.#mergeCarriedWaits(inputs);
        await this.#switchModel(picked.entry, picked.why, failedModel);
        this.#mayCarryOn = true;
        this.#carryOnAfter = false;
        await this.#carryOn(undefined, true);
        return;
      }
    }
    const again = this.#carryOnAfter;
    this.#carryOnAfter = false;
    if (carriesOn(ended)) {
      this.#mayCarryOn = true;
      if (again) await this.#carryOn();
    }
    const lines = this.#lines();
    const hold = heldModel(this.#env.availability, failedModel);
    let text: string = lines[ended];
    if (ended === "stopped" || ended === "noUsage") {
      const cause = stopOf(error)?.cause ?? (await this.#agent.failing().catch(() => undefined))?.cause ?? "other";
      let until = namedWait(error) ?? hold?.until;
      if (ended === "noUsage" && this.#definition.fallback?.length) {
        const holds = modelChain(this.#definition)
          .map((entry) => heldModel(this.#env.availability, entry.model))
          .filter((each): each is HoldInfo => each !== undefined);
        until = holds.length > 0 && holds.every((each) => each.until !== undefined) ? Math.min(...holds.map((each) => each.until!)) : undefined;
      }
      text = hold?.unchecked ? lines.unchecked : endedLine(lines, ended, cause, until);
    }
    const places = await this.#waitedPlacesWithCarried(inputs);
    for (const [place, { origin, answering }] of places) {
      this.#postLine({ sendId: `ended:${origin}:${place}`, place, text, answering, since: endedAt }, inputs);
    }
    if (ended === "refused") await this.#clearCarriedWaits();
    else await this.#dropCarriedPlaces([...places.keys()]);
  }

  async #tellUnchecked(): Promise<void> {
    const hold = heldModel(this.#env.availability, this.#activeModel());
    if (!hold?.unchecked || !this.#mayCarryOn || this.#agent.runInputs) return;
    try {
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

  #postLine(notice: OutageNotice, wakes: readonly string[] = []): void {
    void this.#gateway.postLine(notice, wakes).catch((error: unknown) => {
      this.#print("could not post that the model cannot answer", { place: notice.place, error: String(error) });
    });
  }

  async #carryOn(provider?: string, immediate = false): Promise<void> {
    const active = this.#activeModel();
    if (provider !== undefined && provider !== modelRef(active).provider) return;
    if (this.#agent.runInputs) {
      this.#carryOnAfter = true;
      return;
    }
    if (!this.#mayCarryOn || heldModel(this.#env.availability, active)) return;
    if (!immediate) {
      const wait = this.#carriedOnAt + MAX_GAP_MS - Date.now();
      if (wait > 0) {
        this.#carryOnLater ??= setTimeout(() => {
          this.#carryOnLater = undefined;
          void this.#enqueue(() => this.#carryOn());
        }, wait);
        this.#carryOnLater.unref();
        return;
      }
      this.#carriedOnAt = Date.now();
    }
    try {
      const failure = await this.#agent.runFailure();
      if (failure?.reason !== "model_error" || !carriesOn(endedBy(failure.detail ?? "")) || !(await this.#agent.owesAnswer())) {
        this.#mayCarryOn = false;
        return;
      }
      if (await this.#agent.carryOn(`carry-on:${failure.task}`)) this.#print("carrying on where the run stopped", { ...(provider ? { provider } : { model: active }) });
    } catch (error) {
      this.#print("could not carry on where the run stopped", { error: String(error) });
    }
  }

  async #childrenBack(answered: string, ended: readonly string[]): Promise<void> {
    const candidates = stoppedChildren(this.#agent.children, this.#activeModel()).filter(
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

  async #waiting(): Promise<{ waiting?: { since: number; cause: string; until?: number; next?: number; error: string } }> {
    const failing = await this.#agent.failing().catch(() => undefined);
    if (!failing) return {};
    const until = failing.until !== undefined && failing.until > Date.now() ? failing.until : undefined;
    const next = this.#agent.retry?.at;
    return { waiting: { since: failing.since, cause: this.#lines()[failing.cause], ...(until === undefined ? {} : { until }), ...(next === undefined ? {} : { next }), error: failing.error } };
  }

  async #modelBack(failing: Failing, now: number): Promise<{ text: string; dropped: () => void } | undefined> {
    const posted = await this.#sql.all<PostedLine>(
      `SELECT o.to_address AS place, p.name AS name, o.text AS text, o.state AS state, o.created_at AS at FROM gw_outbox o LEFT JOIN gw_places p ON p.address = o.to_address WHERE ${LINE_IDS} AND o.created_at >= ? ORDER BY o.created_at`,
      failing.since,
    );
    const children = await untold(
      this.#sql,
      this.#toldBack,
      stoppedChildren(this.#agent.children, this.#activeModel()).filter(({ model }) => !heldModel(this.#env.availability, model)),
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

  async send(to: Address, text: string, sendId: string, trace?: TelemetrySpan) {
    if (LINE_ID.test(sendId)) throw new Error(`send ID ${JSON.stringify(sendId)}: IDs that start with stuck:, paused:, ended: or unchecked: are Pots' own lines`);
    const started = Date.now();
    const sent = await this.#gateway.send(sendId, to, text, this.#agent.runInputs ?? [], trace);
    this.#touch(sent.place);
    if (sent.place && !showsWork(this.#gateway, sent.place)) this.#answered(sent.place, (typing) => typing.wanted <= started);
    return sent;
  }

  async beforeSend(place: Address): Promise<void> {
    this.#postedAt.set(place, Date.now());
    if (!showsWork(this.#gateway, place)) await this.#working.beforeSend(place);
  }

  ownMessage(place: Address, at: number): void {
    if (showsWork(this.#gateway, place)) return;
    const posted = this.#postedAt.get(place) ?? -Infinity;
    this.#answered(place, (typing) => typing.eventAt < at || typing.wanted <= posted);
    this.#working.afterSend(place);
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

  #restoreTyping(): void {
    const running = new Set(this.#agent.runInputs ?? []);
    const places = new Set<Address>();
    for (const [submission, typing] of this.#typing) {
      if (!typing.shown && !running.has(submission)) continue;
      this.#markShown(submission, typing);
      places.add(typing.place);
    }
    for (const place of places) this.#showNewest(place);
    this.#working.childrenChanged();
  }

  async #wantTyping(submission: string, place: Address, at: Address, eventAt: number, { now = false, child }: { now?: boolean; child?: string }): Promise<void> {
    if (this.#typing.has(submission) || this.#ended.has(submission)) return;
    const typing: Typing = { place, at, eventAt, wanted: Date.now(), ...(child === undefined ? {} : { child }) };
    this.#typing.set(submission, typing);
    await this.#sql
      .run("INSERT OR IGNORE INTO bot_working (submission, place, at, wanted, event_at) VALUES (?, ?, ?, ?, ?)", submission, place, at, typing.wanted, eventAt)
      .catch((error: unknown) => this.#print("could not keep where the bot shows typing", { error: String(error) }));
    if (now) this.#startTyping(submission, typing);
    this.#showTyping();
  }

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

  #markShown(submission: string, typing: Typing): void {
    typing.shown = true;
    if (typing.since !== undefined) return;
    typing.since = Date.now();
    this.#sql
      .run("UPDATE bot_working SET since = ? WHERE submission = ?", typing.since, submission)
      .catch((error: unknown) => this.#print("could not keep where the bot shows typing", { error: String(error) }));
  }

  #showNewest(place: Address): void {
    let newest: Typing | undefined;
    for (const typing of this.#typing.values()) if (typing.place === place && typing.shown && (!newest || later(typing, newest))) newest = typing;
    if (newest) this.#working.start(place, newest.at, newest.since);
    else if (!showsWork(this.#gateway, place) || this.#workingChildren([place]).length === 0) this.#working.stop(place);
  }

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
    for (const place of stopped) this.#showNewest(place);
    for (const submission of this.#ended) {
      if (this.#ended.size <= 200) break;
      this.#ended.delete(submission);
    }
    this.#showTyping();
  }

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
        if (body.from === "pages") throw new Error('--from pages is kept for the answers that come from your pages; choose another name');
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
        if (input.name === IDLE_CACHE_SOURCE) throw new Error(`the name ${IDLE_CACHE_SOURCE} is kept for Pots' own wakes; choose another name`);
        if (typeof body.every === "number") input.every = body.every;
        if (typeof body.cron === "string") input.cron = body.cron;
        if (typeof body.note === "string") input.note = body.note;
        if (typeof body.run === "string") input.run = body.run;
        if (typeof body.child === "string") input.child = body.child;
        if (typeof body.model === "string") input.model = body.model;
        if (typeof body.thinking === "string") input.thinking = body.thinking;
        if (typeof body.timeout === "number") input.timeout = body.timeout;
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
      "GET /tools": async () => ({ tools: await this.#agent.tools() }),
      "POST /tools/call": async (body: Record<string, unknown>) => {
        const args = body.arguments ?? {};
        if (typeof args !== "object" || Array.isArray(args)) throw new Error('"arguments" must be an object');
        return this.#agent.callTool(randomUUID(), text(body.name, "name"), args as JsonObject);
      },
      "GET /children": async () => {
        const children = await this.#agent.childrenNow();
        const now = Date.now();
        return { children, text: children.length === 0 ? "No children." : children.map((child) => describeChild(child, now, { thinking: true })).join("\n") };
      },
      "POST /children/stop": async (body: Record<string, unknown>) => {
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
      "POST /status": async (body: Record<string, unknown>) => {
        const handover = await dmHandover(this.#sql, text(body.message, "message"));
        return { ...(await this.#status()), handover };
      },
    };
  }

  async #status() {
    const active = this.#activeModel();
    const fallback = this.#activeFallback;
    return {
        id: this.id,
        version: VERSION,
        name: this.#definition.name,
        model: active,
        ...(fallback ? { fallback: { primary: this.#definition.model, why: fallback.why, since: fallback.since } } : {}),
        judge: this.#definition.judge,
        busy: this.#agent.runInputs !== undefined,
        ...(this.#agent.runSince !== undefined ? { busySince: this.#agent.runSince } : {}),
        ...(this.#agent.runInputs ? await this.#waiting() : {}),
        ...holdsNow(this.#env.availability, this.#lines(), stoppedChildren(this.#agent.children, active)),
        children: this.#workingChildren().length,
        ...(this.#lastError ? { lastError: this.#lastError } : {}),
        ...(this.failure ? { failure: this.failure.message } : {}),
        ...definitionError(this.paths.definitionError),
        channels: channelStates(this.#gateway),
      };
  }

  setupChat(address: { local: boolean; lan: boolean }, replaces?: string): Promise<{ token: string; handoff: string } | "ended"> {
    return this.#pages.chat.handOff(address, replaces);
  }
}

function channelStates(gateway: Gateway): { id: string; me: Address | undefined; down?: { since: number; reason?: string } }[] {
  const down = new Map(gateway.downChannels.map(({ id, ...state }) => [id, state]));
  return gateway.channels.map(({ id, me }) => ({ id, me: me?.address, ...(down.has(id) ? { down: down.get(id)! } : {}) }));
}

function definitionError(file: string): { definitionError?: string } {
  try {
    const line = readFileSync(file, "utf8").split("\n").find((each) => each.trim())?.trim();
    return line ? { definitionError: line } : {};
  } catch {
    return {};
  }
}

function stoppedChildren(children: readonly ChildInfo[], main: string): StoppedChild[] {
  return children.flatMap((child) => {
    if (child.since !== undefined || child.stoppedAt !== undefined || child.endedAt === undefined || !child.failed?.startsWith("model_error: ")) return [];
    const detail = child.failed.slice("model_error: ".length);
    if (!carriesOn(endedBy(detail))) return [];
    return [{ child, model: stopOf(detail)?.model ?? child.model ?? main }];
  });
}

const toldKey = ({ child }: StoppedChild) => `${child.id}@${child.endedAt}`;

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

function heldModel(availability: Availability | undefined, model: string): HoldInfo | undefined {
  const { provider, modelId } = modelRef(model);
  return availability?.held(provider, modelId);
}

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

function holdsNow(availability: Availability | undefined, lines: OutageLines, stopped: readonly StoppedChild[]): { holds?: HeldModel[] } {
  const holds = (availability?.holds() ?? []).map((hold) => ({
    ...hold,
    why: lines[hold.cause],
    children: stopped.filter(({ model }) => model === hold.model || (hold.all && model.startsWith(`${hold.model.split("/")[0]}/`))).map(({ child }) => child.id),
  }));
  return holds.length === 0 ? {} : { holds };
}

function commandRunner(workspace: string, shellEnv: Record<string, string>, scopes: CommandScopes | undefined): RunCommand {
  const shell = scopes ? scopes.env({ cwd: workspace, shellEnv }) : new NodeExecutionEnv({ cwd: workspace, shellEnv });
  return async (command, env, signal, onOutput) => {
    const result = await shell.exec(command, { env: { ...shellEnv, ...env }, inheritEnv: false, onOutput: (text) => onOutput(text) }, withAbortSignal(signal, BACKGROUND_CONTEXT));
    return result.ok ? { exitCode: result.value.exitCode } : { error: result.error.message };
  };
}
