import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/agent/agent.ts";
import type { Sql } from "../src/core/sql.ts";
import type { WakeTarget } from "../src/core/wake.ts";
import { Gateway } from "../src/gateway/gateway.ts";
import { FILES_DIR, SETTINGS } from "./support/core.ts";
import { type ChannelChange, type StartAnswer, UnsteadyChannel, UnsteadyPlatform } from "./support/unsteady-platform.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const TOLD_AFTER = 5 * MINUTE;
const LOOK = 10 * SECOND;

type Event =
  | { readonly kind: "a message"; readonly place: string; readonly travels: number }
  | { readonly kind: "a card from the bot"; readonly place: string }
  | { readonly kind: "goes silent" }
  | { readonly kind: "drops" }
  | { readonly kind: "gives up" }
  | { readonly kind: "comes back"; readonly replays: boolean }
  | { readonly kind: "starts from now"; readonly how: StartAnswer }
  | { readonly kind: "history from now"; readonly unreadable: readonly string[]; readonly lists: boolean; readonly answersAfter: number }
  | { readonly kind: "model"; readonly fails: boolean }
  | { readonly kind: "sleeps"; readonly minutes: number; readonly messages: readonly string[] }
  | { readonly kind: "stops"; readonly away: number }
  | { readonly kind: "is killed"; readonly afterWrites: number; readonly away: number };

type Step = { readonly event: Event; readonly wait: number };

interface Habits {
  readonly newestFirst: boolean;
  readonly talksEvery: number;
  readonly newPlaceEvery: number;
}

interface Life {
  readonly home: string;
  readonly channel: UnsteadyChannel;
  running?: { readonly gateway: Gateway; readonly sql: Sql };
  away?: number;
  writesLeft: number;
  stopping: boolean;
  over: boolean;
  end: () => Promise<void>;
}

interface Outage {
  readonly from: number;
  to?: number;
  checked?: boolean;
}

interface Wake {
  readonly id: number;
  readonly note: string;
  readonly created_at: number;
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const PLACES = Array.from({ length: 12 }, (_, index) => `place-${index + 1}`);
const TRAVELS = [0, 20, 1, 55] as const;
const target: WakeTarget = { name: "Coworker", isWorkingOn: () => false, deliver: async ({ id }) => ({ submission: id }), responsibilities: async () => "" };
const CONNECTION_WAKES = "SELECT id, note, created_at FROM bot_timers WHERE set_by = 'connection'";

class World {
  readonly #dir: string;
  readonly #platform: UnsteadyPlatform;
  readonly #talk: NodeJS.Timeout;
  readonly #ended: Promise<void>[] = [];
  readonly #given = new Set<number>();
  #finished = false;
  #homes = 0;
  #life: Life;
  #work = 0;
  #problem: unknown;
  readonly #outages: Outage[] = [];
  #told: "no" | "maybe later" | "later" | "yes" = "no";
  #lastWake = 0;
  readonly #unread = new Set<string>();
  #model = { fails: false, since: 0 };

  constructor(dir: string, { newestFirst, talksEvery, newPlaceEvery }: Habits) {
    this.#dir = dir;
    this.#platform = new UnsteadyPlatform(newestFirst);
    this.#life = this.#begins(this.#newHome());
    let said = 0;
    this.#talk = setInterval(() => {
      said++;
      const places = Math.min(PLACES.length, 1 + Math.floor(said / newPlaceEvery));
      this.happens({ kind: "a message", place: PLACES[said % newPlaceEvery === 0 ? places - 1 : said % places]!, travels: TRAVELS[said % TRAVELS.length]! });
    }, talksEvery * SECOND);
  }

  #newHome(): string {
    const home = join(this.#dir, String(++this.#homes));
    mkdirSync(home);
    return home;
  }

  #begins(home: string): Life {
    const channel = new UnsteadyChannel(this.#platform, (change) => life === this.#life && this.#sees(change));
    const life: Life = { home, channel, writesLeft: Infinity, stopping: false, over: false, end: async () => {} };
    this.#outages.push({ from: Date.now() });
    this.#runs(life).catch((error: unknown) => {
      if (!life.over && !life.stopping) this.#problem ??= error;
    });
    return life;
  }

  async #runs(life: Life): Promise<void> {
    const db = await openDatabase(join(life.home, "bot.sqlite"));
    await db.exec("PRAGMA synchronous = OFF");
    const gateway = await Gateway.open(this.#watched(life, db), {
      bot: "coworker",
      judge: () => undefined,
      settings: () => SETTINGS,
      modelFails: async () => this.#model.fails,
      fireTimer: async ({ id }) => {
        if (!life.over && this.#given.has(id)) throw new Error(`the bot got wake ${id} twice`);
        if (!life.over) this.#given.add(id);
        return { submission: `timer-${id}` };
      },
      filesDir: FILES_DIR,
      print: (text, data) => {
        if (!life.over && /not recorded|not read|timer failed|event failed/.test(text)) this.#problem ??= new Error(`${text}: ${JSON.stringify(data)}`);
      },
    });
    life.end = async () => {
      await gateway.stop();
      await db.close();
    };
    this.#given.clear();
    for (const { id } of await db.all<Wake>(`${CONNECTION_WAKES} AND state = 'fired'`)) this.#given.add(id);
    life.running = { gateway, sql: db };
    await gateway.start(target, [life.channel]);
    await gateway.timers.start();
  }

  #watched(life: Life, db: Sql): Sql {
    const worked = <T>(result: T): T => {
      this.#work++;
      return result;
    };
    const wrote = <T>(result: T): T => {
      if (!life.over && --life.writesLeft <= 0) this.#isKilled(life);
      return worked(result);
    };
    return {
      exec: (sql) => db.exec(sql).then(wrote),
      run: (sql, ...params) => db.run(sql, ...params).then(wrote),
      get: async <T extends object>(sql: string, ...params: never[]) => (sql.startsWith("INSERT") ? wrote : worked)(await db.get<T>(sql, ...params)),
      all: async <T extends object>(sql: string, ...params: never[]) => worked(await db.all<T>(sql, ...params)),
      transaction: (callback) => db.transaction(callback).then(wrote),
    };
  }

  #isKilled(life: Life): void {
    const home = this.#newHome();
    for (const file of ["bot.sqlite", "bot.sqlite-wal"]) if (existsSync(join(life.home, file))) copyFileSync(join(life.home, file), join(home, file));
    this.#isOver(life, home);
    this.#ended.push(life.channel.stop().then(life.end));
  }

  #isOver(life: Life, home: string): void {
    const outage = this.#outages.at(-1)!;
    this.#mayTellLater(outage, outage.to ?? Date.now());
    life.over = true;
    setTimeout(() => {
      if (!this.#finished) this.#life = this.#begins(home);
    }, life.away! * SECOND);
  }

  async #stops(life: Life): Promise<void> {
    await life.end();
    if (!life.over) this.#isOver(life, life.home);
  }

  #sees(change: ChannelChange): void {
    const latest = this.#outages.at(-1)!;
    const backJustNow = latest.to === Date.now();
    if (change === "connected") latest.to ??= Date.now();
    else if (change === "disconnected" && latest.to !== undefined) this.#outages.push({ from: Date.now() });
    else if (change === "starts" && backJustNow) delete latest.to;
  }

  happens(event: Event): void {
    const life = this.#life;
    const { connection } = life.channel;
    const platform = this.#platform;
    switch (event.kind) {
      case "a message": {
        const post = platform.post(event.place);
        return connection?.carries(post, event.travels);
      }
      case "a card from the bot":
        return void life.channel.sendsCard(event.place);
      case "goes silent":
        return connection?.goesSilent();
      case "drops":
        return connection?.drops("the connection closed");
      case "gives up":
        return connection?.givesUp();
      case "comes back":
        return void connection?.comesBack(event.replays);
      case "starts from now":
        platform.startAnswer = event.how;
        return;
      case "history from now":
        platform.history = event;
        return;
      case "model":
        if (event.fails !== this.#model.fails) this.#model = { fails: event.fails, since: Date.now() };
        return;
      case "sleeps": {
        const from = Date.now();
        connection?.goesSilent();
        event.messages.forEach((place, index) => {
          const post = platform.post(place, from + ((index + 1) * event.minutes * MINUTE) / (event.messages.length + 1));
          connection?.carries(post, 0);
        });
        platform.sleeps(event.minutes * MINUTE);
        vi.setSystemTime(from + event.minutes * MINUTE);
        return;
      }
      case "stops":
        if (life.over || life.away !== undefined) return;
        life.away = event.away;
        life.stopping = true;
        this.#ended.push(this.#stops(life));
        return;
      case "is killed":
        if (life.over || life.away !== undefined) return;
        life.away = event.away;
        life.writesLeft = event.afterWrites;
        if (event.afterWrites === 0) this.#isKilled(life);
        return;
    }
  }

  get #opens(): boolean {
    return !this.#life.over && !this.#life.running && this.#problem === undefined;
  }

  async #settles(): Promise<void> {
    for (let quiet = 0, seen = this.#work; quiet < 4 || this.#opens; quiet = seen === this.#work ? quiet + 1 : 0) {
      seen = this.#work;
      await turn();
    }
    if (this.#problem !== undefined) throw this.#problem;
    await this.#checks();
  }

  async passes(ms: number): Promise<void> {
    await this.#settles();
    let passed = false;
    setTimeout(() => (passed = true), ms);
    while (!passed) {
      vi.advanceTimersToNextTimer();
      await this.#settles();
    }
  }

  async #checks(): Promise<void> {
    const { over, stopping, running } = this.#life;
    if (over || stopping) return;
    const { gateway, sql } = running!;
    const outage = this.#outages.at(-1)!;
    const now = outage.to ?? Date.now();
    const down = this.#platform.awakeBetween(outage.from, now);
    this.#mayTellLater(outage, now);
    const [latest] = await sql.all<{ text: string }>("SELECT text FROM gw_events WHERE kind = 'connection' AND text LIKE 'read %' ORDER BY id DESC LIMIT 1");
    for (const wake of await sql.all<Wake>(`${CONNECTION_WAKES} AND id > ? ORDER BY id`, this.#lastWake)) {
      this.#lastWake = wake.id;
      this.#checksWake(wake);
    }
    if (latest && !latest.text.includes("Pots keeps trying")) this.#unread.clear();
    expect(gateway.downChannels.length > 0, "the gateway knows whether the channel is connected").toBe(outage.to === undefined);
    if (outage.to !== undefined || down < TOLD_AFTER + LOOK || this.#platform.awakeBetween(this.#model.since, now) < LOOK) return;
    if (!this.#model.fails) expect(this.#told, "the bot was told of a long loss").toBe("yes");
    else if (this.#told !== "yes") this.#told = "later";
  }

  #mayTellLater(outage: Outage, now: number): void {
    if (!outage.checked && this.#model.fails && this.#told === "no" && this.#platform.awakeBetween(outage.from, now) >= this.#soonest(outage, now)) this.#told = "maybe later";
    outage.checked = outage.to !== undefined;
  }

  #soonest(outage: Outage, at: number): number {
    return TOLD_AFTER - LOOK * this.#platform.sleepsBetween(outage.from, at);
  }

  #checksWake({ note, created_at: at }: Wake): void {
    const outage = this.#outages.findLast(({ from }) => from <= at)!;
    if (note.includes("has been disconnected since")) {
      expect(this.#told, `told a second time: ${note}`).not.toBe("yes");
      expect(this.#platform.awakeBetween(outage.from, at), `told too soon: ${note}`).toBeGreaterThanOrEqual(this.#soonest(outage, at));
      this.#told = "yes";
    } else {
      expect(note).toContain("is connected again");
      const unread = note.split("Pots keeps trying: ")[1]?.split(", ") ?? [];
      if (unread.every((where) => this.#unread.has(where))) expect(this.#told, `told of an end with no loss, or again of the same unread places: ${note}`).not.toBe("no");
      for (const where of unread) this.#unread.add(where);
      expect(outage.to, `told of the end before it: ${note}`).toBeDefined();
      this.#told = "no";
    }
  }

  async becomesSteady(): Promise<void> {
    this.happens({ kind: "starts from now", how: { opensAfter: 0, readyAfter: 0 } });
    this.happens({ kind: "history from now", unreadable: [], lists: true, answersAfter: 0 });
    this.happens({ kind: "model", fails: false });
    this.#life.writesLeft = Infinity;
    const connected = () => !this.#life.over && this.#life.running !== undefined && this.#outages.at(-1)!.to !== undefined;
    if (!this.#life.over && this.#life.channel.connection?.works === false) this.happens({ kind: "drops" });
    for (const from = Date.now(); !connected(); ) {
      expect(Date.now() - from, "the channel is connected again").toBeLessThan(45 * MINUTE);
      await this.passes(LOOK);
    }
    clearInterval(this.#talk);
    for (const from = Date.now(); Date.now() - from < 31 * MINUTE && (await this.#missing()).length > 0; ) await this.passes(MINUTE);
    await this.passes(4 * MINUTE);
  }

  async #logged(): Promise<string[]> {
    return (await this.#life.running!.sql.all<{ message: string }>("SELECT message FROM gw_events WHERE kind = 'message' ORDER BY id")).map((row) => row.message);
  }

  async #missing(): Promise<string[]> {
    const logged = new Set(await this.#logged());
    return this.#platform.owed.filter((address) => !logged.has(address));
  }

  async check(): Promise<void> {
    const { sql } = this.#life.running!;
    const logged = await this.#logged();
    expect(await this.#missing(), "messages the bot never heard").toEqual([]);
    expect(logged.filter((address, index) => logged.indexOf(address) !== index), "messages in the log twice").toEqual([]);
    expect(await sql.all("SELECT event_id FROM gw_inbox WHERE state != 'done'")).toEqual([]);
    expect(this.#told, "the bot was told that the channel is connected again").toMatch(/^(no|maybe later)$/);
    expect(await sql.all(`${CONNECTION_WAKES} AND state != 'fired'`)).toEqual([]);
  }

  async ends(): Promise<void> {
    this.#finished = true;
    while (this.#opens) await turn();
    if (!this.#life.over) this.#ended.push(this.#life.end());
    this.#life.over = true;
    let done = false;
    const all = Promise.allSettled(this.#ended).then(() => (done = true));
    for (let turns = 0; !done && turns < 1_000; turns++) {
      vi.advanceTimersToNextTimer();
      await turn();
    }
    await all;
  }
}

const record = <T>(model: { [K in keyof T]: fc.Arbitrary<T[K]> }) => fc.record<T>(model, { noNullPrototype: true });
const seconds = fc.oneof(
  { arbitrary: fc.constantFrom(0, 1, 10), weight: 3 },
  { arbitrary: fc.integer({ min: 1, max: 120 }), weight: 5 },
  { arbitrary: fc.integer({ min: 120, max: 420 }), weight: 2 },
);
const place = fc.constantFrom(...PLACES);
const travels = fc.constantFrom(...TRAVELS);
const away = fc.integer({ min: 1, max: 300 });
const how: fc.Arbitrary<StartAnswer> = fc.oneof(
  { arbitrary: record({ opensAfter: fc.constantFrom(0, 0, 3, 50), readyAfter: fc.constantFrom(0, 0, 4, 65, 75) }), weight: 3 },
  { arbitrary: fc.constantFrom<StartAnswer>("refused", "unreachable", "never"), weight: 2 },
);
const kind = <K extends Event["kind"]>(kind: K) => fc.constant(kind);
const silence = record({ kind: kind("goes silent") });
const drop = record({ kind: kind("drops") });
const surrender = record({ kind: kind("gives up") });
const comeback = record({ kind: kind("comes back"), replays: fc.boolean() });
const kill = record({ kind: kind("is killed"), afterWrites: fc.constantFrom(0, 1, 2, 3, 5, 9), away });
const event: fc.Arbitrary<Event> = fc.oneof(
  { arbitrary: record({ kind: kind("a message"), place, travels }), weight: 2 },
  { arbitrary: record({ kind: kind("a card from the bot"), place }), weight: 2 },
  { arbitrary: surrender, weight: 1 },
  { arbitrary: comeback, weight: 3 },
  { arbitrary: record({ kind: kind("starts from now"), how }), weight: 3 },
  {
    arbitrary: record({ kind: kind("history from now"), unreadable: fc.subarray(PLACES, { maxLength: 3 }), lists: fc.constantFrom(true, true, true, false), answersAfter: fc.constantFrom(0, 2, 6) }),
    weight: 3,
  },
  { arbitrary: record({ kind: kind("model"), fails: fc.boolean() }), weight: 1 },
  { arbitrary: record({ kind: kind("sleeps"), minutes: fc.integer({ min: 1, max: 90 }), messages: fc.array(place, { maxLength: 2 }) }), weight: 1 },
  { arbitrary: record({ kind: kind("stops"), away }), weight: 1 },
  { arbitrary: kill, weight: 3 },
);
const step = (event: fc.Arbitrary<Event>): fc.Arbitrary<Step> => record({ event, wait: seconds });
const steps = fc
  .array(
    fc.oneof(
      { arbitrary: fc.tuple(step(event)), weight: 3 },
      { arbitrary: fc.tuple(step(drop), step(fc.oneof(comeback, kill))), weight: 1 },
      { arbitrary: fc.tuple(step(silence), step(fc.oneof(drop, comeback, surrender, kill))), weight: 2 },
    ),
    { minLength: 1, maxLength: 20, size: "max" },
  )
  .map((parts) => parts.flat());
const habits: fc.Arbitrary<Habits> = record({ newestFirst: fc.boolean(), talksEvery: fc.integer({ min: 15, max: 50 }), newPlaceEvery: fc.integer({ min: 2, max: 12 }) });

async function goesThrough(steps: readonly Step[], habits: Habits): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pots-unsteady-"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: 0 });
  const world = new World(dir, habits);
  try {
    await world.passes(SECOND);
    for (const { event, wait } of steps) {
      world.happens(event);
      await world.passes(wait * SECOND);
    }
    await world.becomesSteady();
    await world.check();
  } finally {
    await world.ends();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
}

const diesUnnoticedWhileItReads: Step[] = [
  { event: { kind: "history from now", unreadable: [], lists: true, answersAfter: 6 }, wait: 200 },
  { event: { kind: "drops" }, wait: 100 },
  { event: { kind: "comes back", replays: false }, wait: 5 },
  { event: { kind: "goes silent" }, wait: 5 },
  { event: { kind: "a message", place: "a new place", travels: 0 }, wait: 420 },
  { event: { kind: "is killed", afterWrites: 0, away: 5 }, wait: 0 },
];

const dropsAgainWhileItReads: Step[] = [
  { event: { kind: "history from now", unreadable: [], lists: true, answersAfter: 6 }, wait: 200 },
  { event: { kind: "drops" }, wait: 100 },
  { event: { kind: "comes back", replays: false }, wait: 1 },
  { event: { kind: "goes silent" }, wait: 90 },
  { event: { kind: "drops" }, wait: 1 },
  { event: { kind: "comes back", replays: false }, wait: 300 },
];

const missedBeforeACard: Step[] = [
  { event: { kind: "goes silent" }, wait: 1 },
  { event: { kind: "a message", place: "a new place", travels: 0 }, wait: 90 },
  { event: { kind: "a card from the bot", place: "another place" }, wait: 1 },
  { event: { kind: "drops" }, wait: 1 },
  { event: { kind: "comes back", replays: false }, wait: 1 },
];

const comesBackAsItIsStartedAgain: Step[] = [
  { event: { kind: "starts from now", how: { opensAfter: 50, readyAfter: 0 } }, wait: 200 },
  { event: { kind: "drops" }, wait: 1 },
  { event: { kind: "a message", place: "a new place", travels: 0 }, wait: 298 },
  { event: { kind: "comes back", replays: true }, wait: 10 },
];

describe("a channel's connection, whatever happens to it", () => {
  it("brings every message to the log once, and tells the bot of each long loss and of its end once", { timeout: 120_000 }, async () => {
    let last = Promise.resolve();
    try {
      await fc.assert(
        fc.asyncProperty(steps, habits, (steps, habits) => (last = goesThrough(steps, habits))),
        {
          numRuns: 40,
          interruptAfterTimeLimit: 60_000,
          examples: [
            [diesUnnoticedWhileItReads, { newestFirst: true, talksEvery: 15, newPlaceEvery: 2 }],
            [dropsAgainWhileItReads, { newestFirst: true, talksEvery: 15, newPlaceEvery: 2 }],
            [missedBeforeACard, { newestFirst: false, talksEvery: 600, newPlaceEvery: 2 }],
            [comesBackAsItIsStartedAgain, { newestFirst: false, talksEvery: 600, newPlaceEvery: 2 }],
          ],
        },
      );
    } finally {
      await last.catch(() => {});
    }
  });
});
