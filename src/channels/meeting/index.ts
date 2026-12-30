import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  type Address,
  type AutomaticLine,
  CALL_FILES,
  type ChannelAdapter,
  type ChannelConfig,
  type ChannelEnv,
  type ChannelSink,
  type Happening,
  type Heard,
  type LiveCalls,
  NotSent,
  type PersonInfo,
  type PlaceInfo,
  type Scene,
  type SentMessage,
  type StoodBack,
  type WorkingSign,
} from "../../core/channel.ts";
import { expandHome } from "../../core/env-file.ts";
import { Browser, SHOWN_MARK, startChrome, type Tab } from "./chrome.ts";
import { keepPicture, picturePath, Recorder } from "./recordings.ts";
import { siteScripts, tileOf } from "./scripts.ts";
import { longEnough, sameWords, sentences, transcribed, type Voice, voiceOf, wordsByScript } from "./voice.ts";

const SAME_CALL_MS = 10 * 60_000;
const SHOWN_TEXT_CHARS = 4_000;
const FRESH_PICTURE_MS = 3_000;
const PICTURE_MS = 1_200;
const WAKE_PICTURE_WIDTH = 1_280;
const TAKE_TRIES = 5;
const AROUND_WORDS_MS = 300;
const LAST_WORDS_MS = 10_000;
const SAID_BEFORE_LEAVING_MS = 30_000;

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

export const noWakeFrom = "a name in a call proves nothing, and its sound cannot leave out one person";

export function validateChannel(config: ChannelConfig): void {
  for (const key of ["profile", "transcribe", "voice", "thinking", "name", "picture"]) if (config[key] !== undefined && !text(config[key])) throw new Error(`channel ${config.id}: "${key}" must be text`);
  if (config.showPots !== undefined && typeof config.showPots !== "boolean") throw new Error(`channel ${config.id}: "showPots" must be a boolean`);
  for (const key of ["profile", "picture"]) if (config[key] !== undefined && !isAbsolute(expandHome(String(config[key])))) throw new Error(`channel ${config.id}: "${key}" must be a full path`);
}

export function createChannel(config: ChannelConfig, env: ChannelEnv): ChannelAdapter {
  validateChannel(config);
  return new MeetingChannel(config, env);
}

interface Person {
  readonly id: string;
  readonly name: string;
  readonly me?: boolean;
}

interface PageLine {
  readonly e: string;
  readonly n: number;
  readonly epoch?: string;
  readonly at: number;
  readonly id?: number | string;
  readonly who?: string;
  readonly text?: string;
  readonly from?: number;
  readonly to?: number;
  readonly name?: string;
  readonly people?: readonly Person[];
  readonly came?: readonly Person[];
  readonly went?: readonly Person[];
  readonly state?: CallState;
  readonly said?: string;
  readonly why?: string;
  readonly minutes?: number;
  readonly seconds?: number;
  readonly atOnce?: boolean;
  readonly mine?: boolean;
  readonly ears?: Ears;
}

type CallState = "waiting" | "in" | "refused" | "removed" | "out" | "";

interface Raw extends Omit<PageLine, "n" | "id"> {
  readonly place: PlaceInfo;
  readonly message?: Address;
  readonly person?: PersonInfo;
  readonly emoji?: string;
  readonly sendId?: string;
  readonly again?: boolean;
  readonly sameWords?: boolean;
  readonly secondEar?: boolean;
}

interface Call {
  readonly url: string;
  readonly place: Address;
  name: string;
  readonly port: number;
  readonly target: string;
  epoch: string;
  seen: number;
  state: CallState;
  lastIn: number;
  told: boolean;
  keeps: boolean;
  sound: number;
  readonly spoken: Record<Address, string>;
  language?: string;
  stoodBack?: StoodBack | undefined;
}

interface Ears {
  readonly captions?: string;
  readonly second?: "works" | "done" | "none" | "failed";
  readonly heard?: string;
}

interface Stretch {
  readonly unheardFrom: number;
  readonly to: number;
  readonly ears: Ears;
  readonly correctedAt?: number;
}

interface SeatNow {
  readonly people: readonly Person[];
  readonly saying: { readonly id: Address; readonly soFar: string; readonly held?: true } | null;
  readonly waiting: readonly Address[];
}

type Shot = { readonly data: string } | { readonly why: string };

interface Room {
  readonly call: Call;
  readonly browser: Browser;
  readonly tab: Tab;
  shared: Tab | undefined;
  recorder: Recorder | undefined;
  people: readonly Person[];
  leaving: boolean;
  picture: { readonly at: number; readonly shot: Promise<Shot> } | undefined;
  tries: number;
  pageWork: Promise<unknown>;
  voiceWork: Promise<void>;
  readonly voiceReads: Set<string>;
  readonly stretches: Map<Address, Stretch>;
  readonly listening: Map<Address, Promise<void>>;
  earFails: boolean;
}

type Params = Record<string, unknown>;

const OVER: ReadonlySet<CallState> = new Set(["refused", "removed", "out"]);

const others = (room: Room) => room.people.filter((person) => !person.me);

const typed = (call: Call, to: Address) => to.startsWith(`${call.place}/chat`);

const sentAt = (spoken: Address) => parseInt(spoken.slice(spoken.lastIndexOf("-") + 1), 36);

function earsText({ captions, second, heard }: Ears): string {
  if (!second) return captions || "(Meet took these words back)";
  if ((second === "done" || second === "none") && captions && heard && sameWords(captions, heard)) return `Captions and second ear: ${captions}`;
  const rest = heard
    ? { works: "(up to here; it has not finished the rest)", done: "", none: "(up to here; it heard no words after that)", failed: "(up to here; it failed on the rest)" }[second]
    : { works: "(has not finished)", done: "", none: "(heard no words)", failed: "(failed)" }[second];
  return `Captions: ${captions || "(wrote no words)"}\nSecond ear: ${[heard, rest].filter(Boolean).join(" ")}`;
}

const NOBODY_HEARD = "Nobody heard these words of yours: your voice made no sound for them.";

const NOT_IN_A_CALL = "you are in no call now; join one first";


class MeetingChannel implements ChannelAdapter {
  readonly id: string;
  readonly retriesItself = true;
  readonly #env: ChannelEnv;
  readonly #config: ChannelConfig;
  readonly #folder: string;
  readonly #files: string;
  readonly #voice: Voice | undefined;
  readonly #transcribe: string | undefined;
  #sink: ChannelSink | undefined;
  #last: Call | undefined;
  #room: Room | undefined;
  #reading: Promise<unknown> = Promise.resolve();
  #saving: Promise<unknown> = Promise.resolve();
  #newestSpoken = 0;
  #pictureFailed: string | undefined;
  readonly #unkept = new Map<string, Buffer>();

  constructor(config: ChannelConfig, env: ChannelEnv) {
    this.id = config.id;
    this.#config = config;
    this.#env = env;
    this.#folder = join(env.botDir, "meeting");
    this.#files = join(env.botDir, "files", "tmp", CALL_FILES.folder);
    this.#voice = voiceOf(text(config.voice), this.#processEnv);
    this.#transcribe = text(config.transcribe);
  }

  get #processEnv(): NodeJS.ProcessEnv {
    return { ...process.env, ...this.#env.screen };
  }

  get me(): PersonInfo | undefined {
    const mine = this.#room?.people.find((person) => person.me);
    return mine ? this.#person(mine) : undefined;
  }

  readonly live: LiveCalls = {
    thinking: () => (this.#room?.call.state === "in" ? (text(this.#config.thinking) ?? "low") : undefined),
    scene: (place) => this.#scene(place),
    picture: (name) => this.#unkept.get(name),
    leave: async () => {
      if (this.#room) await this.#leave(this.#room);
    },
    spokenAloud: (message) => this.#inside(message) && !typed(this.#room!.call, message),
    speaksOn: ({ message, person, at }) => this.#seat(message, `speaksOn?.(${JSON.stringify(person?.slice(this.id.length + 2))}, ${at})`).then((speaks) => speaks === true),
    decided: (heard, woke) => void this.#decided(heard, woke),
    runEnded: (place) => void this.#seat(place, "runEnded?.()"),
    stoodBack: (place) => (this.#last?.place === place ? this.#last.stoodBack : undefined),
    comesBack: (place, since) => this.#comesBack(place, since),
  };

  readonly working: WorkingSign = {
    every: 60_000,
    whileWorking: true,
    where: (at) => this.placeOf(at) ?? at,
    show: async (at) => this.#thinks(at, true),
    stop: async (at) => this.#thinks(at, false),
  };

  async start(sink: ChannelSink): Promise<void> {
    this.#sink = sink;
    await mkdir(this.#folder, { recursive: true });
    if (process.platform !== "win32") await chmod(this.#folder, 0o700);
    const saved = await this.#saved();
    if (!saved) return;
    this.#last = saved;
    let browser: Browser | undefined;
    try {
      browser = await Browser.connect(saved.port);
      const { targetInfos } = await browser.send<{ targetInfos: { targetId: string; title: string; type: string }[] }>("Target.getTargets");
      if (!targetInfos.some((each) => each.targetId === saved.target)) throw new Error("its tab is closed");
      const shared = targetInfos.find((each) => each.type === "page" && each.targetId !== saved.target);
      await this.#enter(saved, browser, await browser.attach(saved.target), shared && (await browser.attach(shared.targetId)));
    } catch (error) {
      this.#env.log("the call did not go on without Pots", { error: String(error) });
      await this.#gone(saved, browser, "Pots stopped and started again, and the call's Chrome was gone: you are no longer in the call. join goes back in.");
    }
  }

  async stop(): Promise<void> {
    const room = this.#room;
    this.#room = undefined;
    if (room) {
      await room.recorder?.stop(false);
      room.call.sound = room.recorder?.taken ?? room.call.sound;
      await this.#store(room.call);
      room.browser.disconnect();
    }
    await this.#reading;
    this.#sink = undefined;
  }

  owns(address: Address): boolean {
    return address.startsWith(`${this.id}:`);
  }

  placeOf(address: Address): Address | undefined {
    if (!this.owns(address) || address.startsWith(`${this.id}:@`)) return undefined;
    const [room, session] = address.split("/");
    if (!room || !session) throw new Error(`${address} is not an address of a call`);
    return `${room}/${session}`;
  }

  async translate(raw: unknown): Promise<Happening[]> {
    return happenings(raw as Raw);
  }

  checkText(to: Address, _text: string, line?: AutomaticLine): string | undefined {
    const call = this.#room?.call;
    if (!call || !this.#inside(to)) return call?.state === "in" ? `you are in another call now: ${call.place}` : NOT_IN_A_CALL;
    if (line || typed(call, to) || this.#voice) return undefined;
    return `this computer has no voice for calls: send to ${call.place}/chat to type it, or give the channel a "voice" (skill meetings)`;
  }

  async send(to: Address, message: string, sendId: string, line?: AutomaticLine): Promise<SentMessage> {
    const room = this.#room;
    if (!room || !this.#inside(to)) throw new NotSent(NOT_IN_A_CALL);
    const { call } = room;
    const { place } = call;
    const about = { at: Date.now(), place: this.#place(call), sendId, ...(this.me ? { person: this.me } : {}) };
    if (line || typed(call, to)) {
      const since = call.stoodBack?.since;
      const id = await this.#type(room, message);
      const address = `${place}/chat/${id}`;
      if (!line) await this.#comesBack(place, since);
      return { message: address, place, raw: { ...about, e: "own", message: address, text: TYPED + message } satisfies Raw };
    }
    this.#newestSpoken = Math.max(about.at, this.#newestSpoken + 1);
    const address = `${place}/own-${this.#newestSpoken.toString(36)}`;
    const ready = this.#dropHeld(room, Object.keys(call.spoken)).then(() => this.#save(room));
    call.spoken[address] = message;
    const kept = ready.then(() => true, () => false);
    room.voiceWork = Promise.all([room.voiceWork, kept]).then(([, isKept]) => (isKept ? this.#say(room, address, message) : undefined));
    await ready;
    return { message: address, place, raw: { ...about, e: "own", message: address, text: message } satisfies Raw };
  }

  async react(message: Address, emoji: string, remove: boolean): Promise<void> {
    const room = this.#room;
    if (!room || !this.#inside(message)) throw new NotSent(NOT_IN_A_CALL);
    if (remove) throw new Error("a reaction in a call goes away by itself");
    const since = room.call.stoodBack?.since;
    done(await this.#press(room, `react(${JSON.stringify(emoji)})`));
    await this.#comesBack(room.call.place, since);
    const at = Date.now();
    await this.#sink?.receive(`own-reaction:${at}`, { e: "reacted", at, place: this.#place(room.call), message, emoji } satisfies Raw);
  }

  async call(method: string, params: Params): Promise<unknown> {
    if (method === "join") return this.#join(params);
    const room = this.#room;
    if (!room) throw new Error(NOT_IN_A_CALL);
    const on = params.on !== false && params.up !== false;
    switch (method) {
      case "leave":
        return this.#leaveAfterWords(room);
      case "present": {
        const since = room.call.stoodBack?.since;
        const shown = (await this.#present(room, params)) as Answer;
        if (shown.done && params.stop !== true) await this.#comesBack(room.call.place, since);
        return shown;
      }
      case "stop":
        return this.#stopSpeaking(room);
      case "speak":
        return this.#speakNow(room);
      case "stepBack":
        return this.#stepBack(room, params);
      case "microphone":
      case "camera":
      case "hand":
        return done(await this.#press(room, `${method}(${on})`));
      case "admit":
        return done(await this.#press(room, `admit(${JSON.stringify(text(params.name) ?? null)})`));
      case "record":
        return this.#record(room, on);
      case "captions":
        return done(await this.#captions(room, text(params.language)));
      case "look":
        return this.#look(room);
      case "press":
        if (!text(params.button)) throw new Error('press needs "button": its name on the page');
        return done(await this.#press(room, `press(${JSON.stringify(params.button)})`));
    }
    if (!method.includes(".")) throw new Error(`unknown method ${method}: join, leave, present, stop, speak, stepBack, microphone, camera, hand, admit, record, captions, look, press, or a Chrome DevTools method such as Runtime.evaluate`);
    const { tab, ...rest } = params;
    if (tab === "shared" && !room.shared) throw new Error("you present nothing now");
    if (/^(Target|Browser)\./.test(method)) return room.browser.send(method, rest);
    return (tab === "shared" ? room.shared! : room.tab).send(method, rest);
  }

  #inside(address: Address): boolean {
    const call = this.#room?.call;
    return call?.state === "in" && (address === call.place || address.startsWith(`${call.place}/`));
  }

  #person({ id, name }: Person): PersonInfo {
    return { address: `${this.id}:@${id}`, ...(name ? { name } : {}) };
  }

  #place(call: Call): PlaceInfo {
    const { place, name } = call;
    const others = (this.#room?.call === call ? this.#room.people : []).filter((person) => !person.me).map((person) => person.name || "someone");
    const bot = this.#env.botName;
    const secondEar = this.#transcribe ? ` "Captions" is what Google Meet wrote, "Second ear" what a speech model of ${bot} heard of the same sound.` : "";
    const back = call.stoodBack
      ? ` ${bot} has stepped back, because the people here began to talk with each other, or with someone beside them whose words come under the same name. Such words are not for ${bot}. When somebody calls ${bot}, asks something of ${bot}, or goes on with what they and ${bot} were doing before that, the words are for ${bot} again.`
      : "";
    return {
      address: place,
      name,
      kind: "call",
      description: `A live call. In it now: ${[...others, `${bot} (this team member)`].join(", ")}. What people say comes as text that a machine made from their speech: names and words of another language are often wrong, also the name ${bot}.${secondEar} A text that starts with "${TYPED.trim()}" was typed.${back}`,
    };
  }

  #page<T = Answer>(room: Room, action: string): Promise<T> {
    return room.tab.run<T>(`potsSite.${action}`);
  }

  async #seat(at: Address, action: string): Promise<unknown> {
    return this.#inside(at) ? this.#room!.tab.run(`potsSeat.${action}`).catch(() => undefined) : undefined;
  }

  async #thinks(at: Address, on: boolean): Promise<void> {
    await this.#seat(at, `thinks(${on})`);
  }

  async #decided(heard: readonly Heard[], woke: boolean): Promise<void> {
    const room = this.#room;
    if (!room) return;
    if (!woke) await Promise.all(heard.map(({ message }) => message && room.listening.get(message)));
    const known = heard.filter(({ message, at }) => woke || !message || !((room.stretches.get(message)?.correctedAt ?? 0) > at));
    const before = `${room.call.place}/${room.call.epoch}-`;
    const idOf = ({ message, at }: Heard) => (!message || message.startsWith(`${before}lost-`) ? `lost-${at}` : message.slice(before.length));
    if (this.#room === room) await this.#seat(room.call.place, `decided?.(${JSON.stringify(known.map((each) => [idOf(each), each.at]))}, ${woke})`);
  }

  async #stepBack(room: Room, params: Params): Promise<unknown> {
    const { call } = room;
    if (call.state !== "in") throw new Error(NOT_IN_A_CALL);
    const given = params.names ?? [];
    if (!Array.isArray(given) || !given.every((name) => text(name))) throw new Error('stepBack takes "names": a list of what people call you there');
    const names = [...new Set([this.#env.botName, ...given.map((name) => text(name)!)])];
    call.stoodBack = { since: Math.max(Date.now(), this.#newestSpoken + 1), names };
    await this.#save(room);
    await this.#seat(call.place, "back?.(true)");
    return { done: true, wakesAtOnce: names };
  }

  async #comesBack(place: Address, since: number | undefined): Promise<void> {
    const call = this.#last;
    if (!call?.stoodBack || call.place !== place || call.stoodBack.since !== since) return;
    call.stoodBack = undefined;
    if (this.#room?.call !== call) return;
    await this.#save(this.#room).catch((error: unknown) => this.#env.log("that the bot is back in the call was not kept", { error: String(error) }));
    await this.#seat(place, "back?.(false)");
  }

  async #dropHeld(room: Room, before: readonly Address[]): Promise<void> {
    if (before.length && (await this.#seat(room.call.place, "instead?.()")) === true) await this.#unmade(room, before);
  }

  async #unmade(room: Room, ids: readonly Address[]): Promise<number> {
    await this.#read();
    const stillMade = ids.filter((id) => room.call.spoken[id] !== undefined);
    for (const id of stillMade) await this.#unsaid(room.call, id, "stopped");
    return stillMade.length;
  }

  async #join(params: Params): Promise<unknown> {
    const wanted = text(params.url);
    const url = wanted === undefined ? undefined : URL.parse(/^[a-z]+:\/\//i.test(wanted) ? wanted : `https://${wanted}`);
    if (!url) throw new Error('join needs "url": the link of the meeting');
    const now = this.#room;
    if (now && !OVER.has(now.call.state)) {
      if (roomOf(new URL(now.call.url)) === roomOf(url)) return { state: now.call.state, place: now.call.place, note: "you were already there" };
      throw new Error(`you are in ${now.call.place} now, and in one call at a time: leave it first`);
    }
    if (now) await this.#close(now);
    const profile = text(this.#config.profile);
    const scripts = await siteScripts(this.#folder, url.hostname, await this.#setup());
    const { browser, port } = await startChrome({
      profile: profile ? expandHome(profile) : join(this.#folder, "chrome"),
      env: this.#processEnv,
      flags: [],
      outliving: this.#env.outliving,
    });
    let room: Room | undefined;
    try {
      const { targetInfos } = await browser.send<{ targetInfos: { targetId: string; type: string }[] }>("Target.getTargets");
      const first = targetInfos.find((each) => each.type === "page");
      const tab = first ? await browser.attach(first.targetId) : await browser.newTab(false);
      const before = this.#last;
      const at = Date.now();
      const same = before && roomOf(new URL(before.url)) === roomOf(url) && at - before.lastIn < SAME_CALL_MS;
      url.searchParams.set("hl", "en");
      const call: Call = {
        url: url.href,
        place: same ? before.place : `${this.id}:#${roomOf(url)}/${session(at)}`,
        name: roomOf(url),
        port,
        target: tab.target,
        epoch: "",
        seen: 0,
        state: "",
        lastIn: at,
        told: false,
        keeps: typeof params.record === "boolean" ? params.record : same ? before.keeps : true,
        sound: 0,
        spoken: {},
        ...(same && before.stoodBack ? { stoodBack: before.stoodBack } : {}),
        ...(text(params.language) ? { language: text(params.language)! } : {}),
      };
      this.#last = call;
      await tab.send("Page.enable");
      await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: scripts.source });
      room = await this.#enter(call, browser, tab, undefined);
      await tab.send("Page.navigate", { url: url.href });
      for (const until = at + 30_000; !(await tab.run<boolean>("!!window.potsSite && document.readyState !== 'loading'").catch(() => false)); await sleep(100))
        if (Date.now() > until) throw new Error("the page of the meeting did not load within 30 s");
      const answer = await this.#page<Answer & { state: CallState }>(room, "join()");
      if (answer.state !== "in" && answer.state !== "waiting") {
        await this.#leave(room);
        return { ...answer, note: answer.state === "refused" ? "the page does not let you in" : "you are not in the call" };
      }
      await tab.run("potsSeat.look()");
      await this.#read();
      const { place } = call;
      return {
        state: answer.state,
        place,
        records: call.keeps,
        ...(scripts.note ? { script: scripts.note } : {}),
        ...(answer.state === "waiting"
          ? { note: "someone in the call must let you in; you will be told when you are in" }
          : { people: others(room).map((person) => person.name), send: this.#sends(place) }),
      };
    } catch (error) {
      if (room) await this.#close(room);
      else await browser.quit();
      throw error;
    }
  }

  async #setup(): Promise<Record<string, unknown>> {
    const own = text(this.#config.picture);
    const { tile, why } = await tileOf(own && expandHome(own), this.#config.showPots !== false);
    this.#pictureFailed = why;
    return { name: text(this.#config.name) ?? `${this.#env.botName} (AI)`, clips: this.#transcribe !== undefined, tile };
  }

  async #enter(call: Call, browser: Browser, tab: Tab, shared: Tab | undefined): Promise<Room> {
    const nothing = Promise.resolve();
    const room: Room = { call, browser, tab, shared, recorder: undefined, people: [], leaving: false, picture: undefined, tries: 0, pageWork: nothing, voiceWork: nothing, voiceReads: new Set(), stretches: new Map(), listening: new Map(), earFails: false };
    this.#room = room;
    browser.onEvent = (method, params, sessionId) => {
      if (method === "Runtime.bindingCalled" && params.name === "toPots" && sessionId === tab.session) void this.#read(JSON.parse(String(params.payload)) as PageLine);
      if (method === "Target.targetDestroyed" && params.targetId === room.shared?.target) room.shared = undefined;
      if (method === "Target.targetDestroyed" && params.targetId === tab.target && this.#room === room) browser.onClose();
    };
    browser.onClose = () => {
      if (this.#room !== room) return;
      void this.#gone(call, browser, "The call's Chrome closed: you are no longer in the call. join goes back in.");
    };
    await browser.send("Target.setDiscoverTargets", { discover: true });
    await tab.send("Runtime.enable");
    await tab.send("Runtime.addBinding", { name: "toPots" });
    await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    if (call.epoch) {
      const now = await tab.run<SeatNow>("potsSeat.now()");
      const wasIn = call.state === "in";
      room.people = now.people;
      await tab.run(`Object.assign(potsSetup, ${JSON.stringify(await this.#setup())})`);
      await this.#read();
      if (this.#room !== room) return room;
      for (const id of Object.keys(call.spoken)) if (now.saying?.id !== id && !now.waiting.includes(id)) await this.#unsaid(call, id, "restart");
      if (wasIn && call.state === "in") this.#inNow(room);
    }
    void this.#watch(room);
    return room;
  }

  async #watch(room: Room): Promise<void> {
    for (; this.#room === room; await sleep(2_000)) await this.#read();
  }

  #read(told?: PageLine): Promise<unknown> {
    return (this.#reading = this.#reading.then(async () => {
      const room = this.#room;
      if (!room) return;
      const { call } = room;
      if (told && told.n <= call.seen && told.epoch === call.epoch) return;
      const next = told?.n === call.seen + 1 && told.epoch === call.epoch;
      const news = next
        ? { epoch: call.epoch, events: [told] }
        : await room.tab.run<{ epoch: string; events: PageLine[] } | null>(`window.potsSeat ? potsSeat.since(${call.seen}) : null`).catch(() => null);
      if (!news) return;
      if (news.epoch !== call.epoch) {
        const reloaded = call.epoch !== "";
        [call.epoch, call.seen, call.sound] = [news.epoch, 0, 0];
        if (reloaded) return void this.#read();
      }
      for (const line of news.events) {
        if (line.n <= call.seen) continue;
        try {
          await this.#take(room, line);
        } catch (error) {
          this.#env.log("a line of the call was not taken", { line: line.e, tries: room.tries + 1, error: String(error) });
          if (++room.tries < TAKE_TRIES) break;
        }
        room.tries = 0;
        call.seen = line.n;
      }
      if (news.events.length) await this.#save(room);
    }));
  }

  async #take(room: Room, line: PageLine): Promise<void> {
    const { call } = room;
    const { n, id, epoch: _epoch, ...rest } = line;
    const receive = (raw: Partial<Raw> = {}) => this.#sink?.receive(`${call.epoch}.${n}`, { ...rest, place: this.#place(call), ...raw } satisfies Raw);
    const who = (person: string | undefined): PersonInfo | undefined => {
      const known = room.people.find((each) => each.id === person);
      return known ? this.#person(known) : person ? { address: `${this.id}:@${person}`, ...(line.name ? { name: line.name } : {}) } : undefined;
    };
    const person = who(line.who);
    switch (line.e) {
      case "message":
      case "edit": {
        void this.#pictureNow(room, 300);
        const message = `${call.place}/${call.epoch}-${id}`;
        const before = room.stretches.get(message) ?? { unheardFrom: line.from! - AROUND_WORDS_MS, to: 0, ears: {} };
        const hears = this.#transcribe !== undefined && !line.mine && line.to! > before.to;
        const ears: Ears = { ...before.ears, captions: line.text!, ...(hears ? { second: "works" as const } : {}) };
        room.stretches.set(message, { ...before, to: line.to!, ears });
        await receive({ message, ears, ...(person ? { person } : {}) });
        if (hears && !room.listening.has(message)) room.listening.set(message, this.#listen(room, message, person));
        return;
      }
      case "lost":
        if (this.#transcribe) {
          const lost = `lost-${line.n}`;
          room.listening.set(lost, this.#listenToLost(room, line, person).finally(() => room.listening.delete(lost)));
        } else await receive(person ? { person } : {});
        return;
      case "typed": {
        void this.#pictureNow(room, 300);
        const named = room.people.find((each) => !each.me && each.name === line.name);
        await receive({ message: `${call.place}/chat/${id}`, ...(named ? { person: this.#person(named) } : line.name ? { person: { address: `${this.id}:@${line.name}`, name: line.name } } : {}) });
        return;
      }
      case "people": {
        room.people = line.people!;
        for (const [index, [e, each]] of [...line.came!.map((p) => ["came", p] as const), ...line.went!.map((p) => ["went", p] as const)].entries())
          await this.#sink?.receive(`${call.epoch}.${n}.${index}`, { e, at: line.at, place: this.#place(call), person: this.#person(each) } satisfies Raw);
        return;
      }
      case "state": {
        const before = call.state;
        const state = line.state!;
        if (state === "in") {
          call.name = (await this.#page<string>(room, "title()").catch(() => "")) || call.name;
          await receive({ again: before === "waiting" || call.told });
          [call.state, call.told] = [state, true];
          this.#inNow(room);
          return;
        }
        await this.#stopRecording(room);
        const ended = OVER.has(state) && (before === "in" || before === "waiting");
        if (ended && !room.leaving) await receive();
        call.state = state;
        if (ended) await this.#close(room);
        return;
      }
      case "leash":
        await receive();
        room.leaving = true;
        return;
      case "cut":
      case "unsaid": {
        const spoken = call.spoken[String(id)];
        if (spoken === undefined) return;
        await receive({ message: String(id), ...(line.e === "unsaid" ? { text: spoken } : {}) });
        delete call.spoken[String(id)];
        return;
      }
      case "waits":
        if (call.spoken[String(id)] !== undefined) await receive({ text: call.spoken[String(id)]! });
        return;
      case "said":
        delete call.spoken[String(id)];
        return;
      case "behind":
        await room.tab.send("Page.bringToFront");
        await room.tab.run("potsSeat.again()");
        return;
      case "deaf":
        await receive({ secondEar: this.#transcribe !== undefined });
        return;
      case "saying": {
        const { stoodBack } = call;
        if (stoodBack && sentAt(String(id)) >= stoodBack.since) await this.#comesBack(call.place, stoodBack.since);
        return;
      }
      default:
        await receive();
    }
  }

  #inNow(room: Room): void {
    const { call } = room;
    const failed = (what: string) => (error: unknown) => this.#env.log(what, { error: String(error) });
    call.lastIn = Date.now();
    void this.#seat(call.place, `back?.(${call.stoodBack !== undefined})`);
    void (async () => {
      const why = (await room.tab.run<string | null>("potsSeat.dress()")) ?? this.#pictureFailed;
      if (why) await this.#tell(call, `picture:${call.epoch}`, `Your own picture could not be shown in the call, so the usual one is: ${why}`);
    })().catch(failed("the picture of the bot is not shown"));
    void this.#captions(room, call.language)
      .then((answer) => (answer.done ? undefined : this.#tell(call, `captions:${call.epoch}`, `Captions: ${answer.why ?? "they did not come on"}. ${JSON.stringify(answer.languages ?? answer.buttons ?? [])}`)))
      .catch(failed("captions not set"));
    if (call.keeps) void this.#startRecording(room).catch((error: unknown) => this.#notKept(room, "sound and picture", error));
  }

  async #startRecording(room: Room): Promise<void> {
    if (room.recorder && !room.recorder.broken) return;
    await this.#stopRecording(room);
    room.recorder = new Recorder(room.tab, this.#sessionFolder(room.call), room.call.sound, (what, error) => void this.#notKept(room, what, error));
    await room.recorder.start();
  }

  async #notKept(room: Room, what: string, error: unknown): Promise<void> {
    if (this.#room !== room) return;
    const why = error instanceof Error ? error.message : String(error);
    await this.#tell(room.call, `unkept:${Date.now()}`, `The ${what} of the call ${what === "sound" || what === "picture" ? "is" : "are"} no longer recorded: ${why}. record starts it again.`);
  }

  async #stopRecording(room: Room): Promise<void> {
    const { recorder } = room;
    if (!recorder) return;
    room.recorder = undefined;
    await recorder.stop(true);
    room.call.sound = recorder.taken;
  }

  async #tell(call: Call, id: string, what: string): Promise<void> {
    await this.#sink?.receive(id, { e: "told", at: Date.now(), place: this.#place(call), text: what } satisfies Raw);
  }

  async #gone(call: Call, browser: Browser | undefined, what: string): Promise<void> {
    this.#room = undefined;
    await browser?.quit();
    await this.#tell(call, `gone:${call.epoch}:${call.seen}`, what);
    await this.#end(call);
  }

  #captions(room: Room, language: string | undefined): Promise<Answer> {
    if (language) room.call.language = language;
    return this.#press(room, `captions(${JSON.stringify(language ?? null)})`);
  }

  async #record(room: Room, on: boolean): Promise<{ records: boolean }> {
    room.call.keeps = on;
    if (!on) await this.#stopRecording(room);
    else if (room.call.state === "in") await this.#startRecording(room);
    await this.#save(room);
    return { records: on };
  }

  #sessionFolder({ place }: Call): string {
    return join(this.#files, place.slice(this.id.length + 2).replace(/[^\w.-]+/g, "_"));
  }

  #sends(place: Address): string {
    return this.#voice ? `A send to ${place} is said aloud; a send to ${place}/chat is typed in the call's chat.` : `A send to ${place}/chat is typed in the call's chat. This computer has no voice for calls yet.`;
  }

  #pictureNow(room: Room, atMost: number): Promise<Shot> {
    if (room.picture && Date.now() - room.picture.at < atMost) return room.picture.shot;
    const shot = Promise.race<Shot>([
      room.tab.send<{ data: string }>("Page.captureScreenshot", { format: "jpeg", quality: 65 }),
      sleep(PICTURE_MS, { why: `it took longer than ${PICTURE_MS / 1_000} s this time` }, { ref: false }),
    ]).catch((error: unknown): Shot => ({ why: error instanceof Error ? error.message : String(error) }));
    room.picture = { at: Date.now(), shot };
    return shot;
  }

  async #scene(place: Address): Promise<Scene | undefined> {
    const room = this.#room;
    if (!room || !this.#inside(place)) return { inside: false, people: [], sends: "Nothing can be said or typed there now.", recordings: [] };
    void this.#thinks(place, true);
    const { spoken } = room.call;
    const [shot, now] = await Promise.all([this.#pictureNow(room, FRESH_PICTURE_MS), room.tab.run<SeatNow>("(potsSeat.told ?? potsSeat.now)()").catch(() => undefined)]);
    const saying = now?.saying && spoken[now.saying.id] !== undefined ? { text: spoken[now.saying.id]!, soFar: now.saying.soFar, ...(now.saying.held ? { held: true as const } : {}) } : undefined;
    const waiting = Object.entries(spoken).flatMap(([id, message]) => (id === now?.saying?.id ? [] : [message]));
    return {
      inside: true,
      people: others(room).map((person) => person.name || "someone"),
      sends: this.#sends(place),
      ...(saying ? { saying } : {}),
      ...(waiting.length ? { waiting } : {}),
      ...(room.call.stoodBack ? { stoodBack: room.call.stoodBack } : {}),
      ...("data" in shot ? { picture: await this.#given(room, await this.#smaller(room, shot.data)) } : { noPicture: shot.why }),
      recordings: room.recorder?.recordings ?? [],
    };
  }

  #smaller(room: Room, data: string): Promise<string> {
    return room.tab.run<string>(`potsSeat.smaller("${data}", ${WAKE_PICTURE_WIDTH})`).catch(() => data);
  }

  async #given(room: Room, data: string): Promise<string> {
    const path = picturePath(this.#sessionFolder(room.call));
    if (room.recorder) {
      await keepPicture(path, data);
      return path;
    }
    const name = basename(path);
    this.#unkept.set(name, Buffer.from(data, "base64"));
    setTimeout(() => this.#unkept.delete(name), CALL_FILES.days * 24 * 60 * 60_000).unref();
    return name;
  }

  async #look(room: Room): Promise<unknown> {
    const shot = await this.#pictureNow(room, 300);
    const path = picturePath(this.#sessionFolder(room.call));
    const keeps = room.recorder !== undefined;
    if ("data" in shot && keeps) await keepPicture(path, shot.data);
    return {
      state: room.call.state,
      people: room.people.map((person) => person.name),
      ...(!keeps ? { note: "no picture of this call is kept now, so there is none here; each wake still shows you the call" } : "data" in shot ? { picture: path } : { note: `no picture: ${shot.why}` }),
      recordings: room.recorder?.recordings ?? [],
      buttons: await this.#page<string[]>(room, "buttons()"),
    };
  }

  async #speakNow(room: Room): Promise<unknown> {
    const { saying } = await room.tab.run<SeatNow>("potsSeat.now()");
    const waiting = Object.keys(room.call.spoken).filter((id) => id !== saying?.id || saying.held);
    if (waiting.length === 0) return { done: false, why: "nothing of yours waits to be said" };
    await room.tab.run(`potsSeat.hurry(${JSON.stringify(waiting)})`);
    return { done: true, now: waiting.map((id) => room.call.spoken[id]) };
  }

  async #stopSpeaking(room: Room): Promise<{ stopped: boolean }> {
    const toSay = Object.keys(room.call.spoken);
    const cut = await room.tab.run<boolean>("potsSeat.stop()");
    const unmade = await this.#unmade(room, toSay);
    return { stopped: cut || unmade > 0 };
  }

  async #unsaid(call: Call, id: Address, why: string): Promise<void> {
    const spoken = call.spoken[id];
    if (spoken === undefined) return;
    delete call.spoken[id];
    await this.#sink?.receive(`unsaid:${id}`, { e: "unsaid", at: Date.now(), place: this.#place(call), message: id, text: spoken, why } satisfies Raw);
  }

  async #say(room: Room, id: Address, message: string): Promise<void> {
    const { call } = room;
    const parts = sentences(message);
    const waits = () => this.#room === room && call.spoken[id] !== undefined;
    if (!waits()) return;
    const fail = (why: string) => this.#unsaid(call, id, why);
    if (parts.length === 0) return fail("there are no words in it");
    const sounded: string[] = [];
    const silent: string[] = [];
    try {
      if (await this.#page<boolean>(room, "muted()")) return await fail("your microphone is off in the call");
      let next = this.#voice!(parts[0]!, message);
      for (const [index, part] of parts.entries()) {
        const sound = await next;
        const last = index === parts.length - 1;
        if (!last) (next = this.#voice!(parts[index + 1]!, message)).catch(() => {});
        if (!waits()) return;
        const taken = await room.tab.run<boolean | "silent">(`potsSeat.say(${JSON.stringify(id)}, ${index}, ${last}, ${JSON.stringify(part)}, "${sound.toString("base64")}")`);
        if (!taken) return;
        (taken === "silent" ? silent : sounded).push(part);
      }
    } catch (error) {
      if (this.#room !== room) return;
      const why = error instanceof Error ? error.message : String(error);
      if (sounded.length + silent.length === 0) return fail(why);
      this.#env.log("the voice made only a part of a message", { error: why });
      await room.tab.run(`potsSeat.breaks(${JSON.stringify(id)}, ${JSON.stringify(why)})`).catch(() => {});
    }
    await this.#tellUnheard(room, id, message, silent, sounded).catch((error: unknown) => this.#env.log("whether the voice left out words is not known", { error: String(error) }));
  }

  async #tellUnheard(room: Room, id: Address, message: string, silent: readonly string[], sounded: readonly string[]): Promise<void> {
    if (silent.length) await this.#tell(room.call, `silent:${id}`, `${NOBODY_HEARD} "${silent.join(" ")}"`);
    for (const [script, words] of wordsByScript(sounded.join(" "))) {
      if (room.voiceReads.has(script)) continue;
      const why = await this.#leavesOut(room, longEnough(words), message);
      if (this.#room !== room) return;
      if (why) await this.#tell(room.call, `left-out:${id}:${script}`, `${why} "${words}"`);
      else room.voiceReads.add(script);
    }
  }

  async #leavesOut(room: Room, words: string, message: string): Promise<string | undefined> {
    let sound: Buffer;
    try {
      sound = await this.#voice!(words, message);
    } catch (error) {
      return `Perhaps nobody heard these words of yours: asked for them alone, your voice failed (${error instanceof Error ? error.message : String(error)}).`;
    }
    return (await room.tab.run<boolean>(`potsSeat.says(${JSON.stringify(words)}, "${sound.toString("base64")}")`)) ? undefined : NOBODY_HEARD;
  }

  #oneByOne<T>(room: Room, work: () => Promise<T>): Promise<T> {
    const done = room.pageWork.then(work);
    room.pageWork = done.catch(() => {});
    return done;
  }

  #press(room: Room, action: string): Promise<Answer> {
    return this.#oneByOne(room, () => this.#page(room, action));
  }

  #type(room: Room, message: string): Promise<string> {
    return this.#oneByOne(room, async () => {
      if (this.#room !== room) throw new NotSent(NOT_IN_A_CALL);
      const box = await this.#page<Answer & { most?: number }>(room, "chatBox()");
      if (!box.done) throw new NotSent(`${box.why}; the buttons there: ${(box.buttons ?? []).join(", ")}`);
      if (box.most !== undefined && message.length > box.most) throw new NotSent(`a message in this chat can have at most ${box.most} characters; this one has ${message.length}`);
      await room.tab.send("Input.insertText", { text: message });
      const sent = await this.#page<Answer & { id?: string }>(room, "sendChat()");
      if (!sent.done) throw new NotSent(`${sent.why}; the buttons there: ${(sent.buttons ?? []).join(", ")}`);
      return sent.id ?? `own-${Date.now().toString(36)}`;
    });
  }

  async #listen(room: Room, message: Address, person: PersonInfo | undefined): Promise<void> {
    for (let now = room.stretches.get(message)!; now.ears.second === "works"; now = room.stretches.get(message)!) {
      const to = now.to + AROUND_WORDS_MS;
      const words = await this.#heard(room, now.unheardFrom, to);
      if (this.#room !== room) return;
      const latest = room.stretches.get(message)!;
      const heard = [latest.ears.heard, words].filter(Boolean).join(" ");
      const second = latest.to > now.to ? "works" : words === undefined ? "failed" : words ? "done" : "none";
      const ears: Ears = { ...latest.ears, ...(heard ? { heard } : {}), second };
      const same = !words || sameWords(heard, ears.captions ?? "");
      const at = Date.now();
      room.stretches.set(message, { ...latest, unheardFrom: words === undefined ? now.unheardFrom : to, ears, ...(same ? {} : { correctedAt: at }) });
      if (!words && second === "works") continue;
      await this.#sink?.receive(`heard:${message}:${to}`, {
        e: "edit",
        at,
        place: this.#place(room.call),
        message,
        ears,
        sameWords: same,
        ...(person ? { person } : {}),
      } satisfies Raw);
    }
    room.listening.delete(message);
  }

  async #listenToLost(room: Room, line: PageLine, person: PersonInfo | undefined): Promise<void> {
    const words = await this.#heard(room, line.from! - AROUND_WORDS_MS, line.to! + AROUND_WORDS_MS);
    if (this.#room !== room) return;
    const id = `lost-${line.n}`;
    const message = `${room.call.place}/${room.call.epoch}-${id}`;
    const base = { at: line.at, place: this.#place(room.call), ...(person ? { person } : {}) };
    await this.#sink?.receive(
      `heard:${message}`,
      words ? ({ e: "message", message, ears: { second: "done", heard: words }, ...base } satisfies Raw) : ({ e: "lost", ears: { second: words === undefined ? "failed" : "none" }, ...base } satisfies Raw),
    );
    if (words === "") await this.#seat(room.call.place, `decided?.([["lost-${line.at}", ${line.at}]], false)`);
  }

  async #heard(room: Room, from: number, to: number): Promise<string | undefined> {
    try {
      const wav = await room.tab.run<string | null>(`potsSeat.clip(${from}, ${to})`);
      const words = wav ? await transcribed(this.#transcribe!, Buffer.from(wav, "base64"), this.#processEnv) : "";
      room.earFails = false;
      return words;
    } catch (error) {
      if (this.#room !== room) return undefined;
      const why = error instanceof Error ? error.message : String(error);
      if (!room.earFails) await this.#tell(room.call, `ear:${room.call.epoch}:${to}`, `Your second ear fails: ${why}. You hear by the captions. You are told again only when it has worked in between.`);
      room.earFails = true;
      return undefined;
    }
  }

  async #present(room: Room, params: Params): Promise<unknown> {
    const { tab } = room;
    const hide = async () => {
      const was = await tab.run<boolean>("potsSeat.unshare()");
      const old = room.shared;
      room.shared = undefined;
      if (old) await room.browser.send("Target.closeTarget", { targetId: old.target }).catch(() => {});
      return was;
    };
    if (params.stop === true) return { done: true, note: (await hide()) ? "nothing of yours is on show now" : "you were not presenting" };
    if (params.screen === true) {
      await hide();
      return this.#share(room, "monitor");
    }
    const file = text(params.file);
    const url = file ? pathToFileURL(expandHome(file)).href : text(params.url);
    if (!url) throw new Error('present needs "url", "file", "screen": true or "stop": true');
    if (file && !existsSync(expandHome(file))) throw new Error(`there is no file ${file}`);
    if (!room.shared) {
      await hide();
      room.shared = await room.browser.newTab(true);
      await room.shared.send("Page.enable");
      await room.shared.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    }
    const { shared } = room;
    const went = await shared.send<{ errorText?: string }>("Page.navigate", { url });
    if (went.errorText) throw new Error(`${url}: ${went.errorText}`);
    const reads = <T>(expression: string) => shared.run<T>(expression, false);
    for (const until = Date.now() + 15_000; Date.now() < until && !(await reads<boolean>("document.readyState === 'complete'").catch(() => false)); ) await sleep(60);
    const from = params.play === true ? "v.currentTime" : typeof params.play === "number" ? String(params.play) : undefined;
    await reads(`(() => { const v = document.querySelector("video,audio"); if (v && (${from !== undefined} || /^(video|audio)\\//.test(document.contentType))) { v.pause(); if (/^(video|audio)\\//.test(document.contentType)) v.currentTime = 0; } })()`).catch(() => {});
    if (!(await tab.run<boolean>("potsSeat.sharing()"))) {
      const title = await reads<string>("document.title");
      await reads(`document.title = ${JSON.stringify(`${SHOWN_MARK} ${title}`)}`);
      const listed = async () => (await room.browser.send<{ targetInfo: { title: string } }>("Target.getTargetInfo", { targetId: shared.target })).targetInfo.title.startsWith(SHOWN_MARK);
      for (const until = Date.now() + 5_000; Date.now() < until && !(await listed()); ) await sleep(30);
      const answer = await this.#share(room, "browser").finally(() => reads(`document.title = ${JSON.stringify(title)}`).catch(() => {}));
      if (!answer.done) return answer;
    }
    const video = await shared
      .run<{ seconds: number | null; plays: boolean } | null>(`(async () => { const v = document.querySelector("video,audio"); if (!v) return null; ${from === undefined ? "" : `v.currentTime = ${from}; await v.play();`} return { seconds: Math.round(v.duration) || null, plays: !v.paused }; })()`, from !== undefined)
      .catch((error: unknown) => `it does not play: ${error instanceof Error ? error.message : String(error)}`);
    const { title, words, frames } = await reads<{ title: string; words: string; frames: number }>(
      '({ title: document.title, words: (document.body?.innerText ?? "").replace(/\\n{2,}/g, "\\n"), frames: [...document.querySelectorAll("iframe")].filter((e) => e.offsetWidth >= 200 && e.offsetHeight >= 100).length })',
    );
    const noVideo = frames ? 'none on the page itself, but parts of it come from other pages, which can hold one: press it with Input.dispatchMouseEvent and "tab": "shared"' : from === undefined ? undefined : "there is none on this page";
    return {
      done: true,
      note: "it is on its way; everyone sees it in a few seconds",
      title,
      ...(video ?? noVideo ? { video: video ?? noVideo } : {}),
      ...(words ? { text: words.slice(0, SHOWN_TEXT_CHARS) } : {}),
      ...(words.length > SHOWN_TEXT_CHARS ? { textCut: `this is the first ${SHOWN_TEXT_CHARS} of ${words.length} characters; Runtime.evaluate with "tab": "shared" reads the rest` } : {}),
    };
  }

  async #share(room: Room, surface: "monitor" | "browser"): Promise<Answer> {
    await room.tab.run(`potsSeat.wants("${surface}")`);
    const answer = await this.#press(room, "share()");
    const { shows, asks } = await room.tab.run<{ shows: boolean; asks: boolean }>("({ shows: potsSeat.sharing() === true, asks: potsSeat.asksPerson() })");
    if (shows) return { done: true };
    if (!asks) return done(answer);
    const allow = process.platform === "darwin" ? " macOS may first ask to allow it: System Settings > Privacy & Security > Screen & System Audio Recording, for the program that Pots runs under." : "";
    return { done: false, why: `the call's Chrome asks on this computer's screen what to show, and waits: someone at this computer, or you on your screen, chooses the screen in its window and presses Share.${allow} You will be told when it is on show, or refused` };
  }

  async #leaveAfterWords(room: Room): Promise<unknown> {
    const { call } = room;
    for (const end = Date.now() + SAID_BEFORE_LEAVING_MS; this.#room === room && call.state === "in" && Object.keys(call.spoken).length && Date.now() < end; await sleep(200)) {
      const saying = (await room.tab.run<SeatNow>("potsSeat.now()").catch(() => undefined))?.saying;
      const paused = saying?.held && call.spoken[saying.id];
      if (paused) return { left: false, why: `someone spoke into what you say, so it is paused, and you are still in the call: "${paused}" Heard of it so far: "${saying.soFar}" It goes on as usual. leave again goes when it is said; stop, then leave, goes at once` };
      await this.#read();
    }
    return this.#leave(room);
  }

  async #leave(room: Room): Promise<unknown> {
    room.leaving = true;
    const notSaid = Object.values(room.call.spoken);
    await this.#read();
    const answer = room.call.state === "in" ? await this.#page(room, "leave()").catch((error: unknown): Answer => ({ done: false, why: String(error) })) : { done: true };
    await room.tab.run("potsSeat.look()").catch(() => {});
    await this.#read();
    await this.#close(room);
    return { left: true, ...(notSaid.length ? { notSaid } : {}), ...(answer.done ? {} : { note: `the page did not leave (${answer.why ?? "no answer"}), so its Chrome was closed` }) };
  }

  async #close(room: Room): Promise<void> {
    await Promise.race([Promise.allSettled(room.listening.values()), sleep(LAST_WORDS_MS, undefined, { ref: false })]);
    if (this.#room !== room) return;
    this.#room = undefined;
    await room.recorder?.stop(true);
    await room.browser.quit();
    room.call.lastIn = Date.now();
    await this.#end(room.call);
  }

  async #end(call: Call): Promise<void> {
    if (!call.keeps) this.#unkept.clear();
    await this.#store(undefined);
    for (const id of Object.keys(call.spoken)) await this.#unsaid(call, id, "left");
  }

  async #saved(): Promise<Call | undefined> {
    try {
      const saved = JSON.parse(await readFile(join(this.#folder, "call.json"), "utf8")) as Call;
      return saved.port && saved.target && saved.place ? saved : undefined;
    } catch {
      return undefined;
    }
  }

  async #save(room: Room): Promise<void> {
    if (this.#room !== room) return;
    if (room.recorder) room.call.sound = room.recorder.taken;
    await this.#store(room.call);
  }

  #store(call: Call | undefined): Promise<unknown> {
    const written = JSON.stringify(call ?? {});
    return (this.#saving = this.#saving.then(() => this.#write(written)));
  }

  async #write(content: string): Promise<void> {
    const file = join(this.#folder, "call.json");
    await writeFile(`${file}.part`, content, { mode: 0o600 });
    await rename(`${file}.part`, file);
  }
}

interface Answer {
  readonly done?: boolean;
  readonly why?: string;
  readonly buttons?: readonly string[];
  readonly languages?: readonly string[];
}

function done(answer: Answer): Answer {
  if (answer.done) return answer;
  const { done: _, why, ...rest } = answer;
  throw new Error(`${why ?? "the page did not change"}${Object.keys(rest).length ? `. ${JSON.stringify(rest)}` : ""}`);
}

const roomOf = (url: URL) => url.pathname.replace(/^\/+|\/+$/g, "").replace(/[^\w.-]+/g, "-") || url.hostname;

const session = (at: number) => {
  const date = new Date(at);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}`;
};

const TYPED = "(typed in the chat) ";

const WHY_UNSAID: Record<string, string> = {
  left: "you left the call",
  stopped: "it was stopped before it began",
  restart: "the channel stopped and started again before your voice had made it",
  voice: "the voice command failed, or took too long to make the next words",
};

function happenings(raw: Raw): Happening[] {
  const { at, place, message, person } = raw;
  const base = { at, place, raw };
  const told = (what: string): Happening => ({ ...base, kind: "system", fromMe: false, mentionsMe: true, text: what });
  const logged = (what: string): Happening => ({ ...base, kind: "system", fromMe: false, past: true, text: what });
  const by = person ? { person } : {};
  switch (raw.e) {
    case "message":
      return [{ ...base, ...by, kind: "message", fromMe: false, message: message!, text: earsText(raw.ears!) }];
    case "edit":
      return [{ ...base, ...by, kind: "edit", fromMe: false, message: message!, text: earsText(raw.ears!), ...(raw.sameWords ? { past: true } : {}) }];
    case "typed":
      return [{ ...base, ...by, kind: "message", fromMe: false, message: message!, text: TYPED + (raw.text ?? "") }];
    case "own":
      return [{ ...base, ...by, kind: "message", fromMe: true, message: message!, text: raw.text ?? "", ...(raw.sendId ? { sendId: raw.sendId } : {}) }];
    case "cut":
      return [{ ...base, ...by, kind: "edit", fromMe: true, message: message!, text: `${raw.said} … (stopped here)` }, ...(raw.why === "voice" ? [told(`You were cut short after "${raw.said}": ${raw.text ?? WHY_UNSAID.voice}.`)] : [])];
    case "unsaid":
      return [
        { ...base, ...by, kind: "edit", fromMe: true, message: message!, text: `(not said) ${raw.text}` },
        ...(raw.why === "stopped" || raw.why === "left" ? [] : [told(`This was not said: ${WHY_UNSAID[raw.why ?? ""] ?? raw.why}. "${raw.text}"`)]),
      ];
    case "reacted":
      return [{ ...base, kind: "reaction_added", fromMe: true, message: message!, text: raw.emoji! }];
    case "came":
      return [{ ...base, ...by, kind: "join", fromMe: false }];
    case "went":
      return [{ ...base, ...by, kind: "leave", fromMe: false }];
    case "state":
      if (raw.state === "in") return [raw.again ? told("You are in the call.") : logged("You came into the call.")];
      return [told(`You are not in the call. ${raw.text ? `Its page says: "${raw.text}"` : "The page shows that it ended, or that you dropped out."} join tries again.`)];
    case "alone":
      return [told("Everyone else has left: only you are in the call.")];
    case "asks":
      return [told(`A window on the page of the call, which only you see: "${raw.text}" press takes one of its buttons; leave ends the call for you.`)];
    case "chosen":
      return [told(raw.why ? `Nothing of yours came on show in the call: ${raw.why}` : "What you present is on show in the call now.")];
    case "quiet":
      return [told(`Nobody has said or typed anything in the call for ${raw.minutes} minutes.`)];
    case "lost":
      return [{ ...base, ...by, kind: "system", fromMe: false, text: `(someone spoke here, and Meet wrote no words for it${raw.ears ? `; the second ear ${raw.ears.second === "failed" ? "failed" : "heard none"}` : ""})` }];
    case "waits":
      return [
        told(
          raw.atOnce
            ? `You asked with speak to say this, and it still waits, because nobody has left a gap of 0.3 s between their words in the last ${raw.seconds} s: "${raw.text}"${raw.said === undefined ? "" : ` Heard of it so far: "${raw.said}"`} It begins at the first such gap. stop drops it.`
            : raw.said === undefined
              ? `This still waits to be said, because nobody has paused for a second in the last ${raw.seconds} s: "${raw.text}" It is said at the next pause. speak says it at the next gap of 0.3 s between words, and who speaks into it still pauses it; stop drops it.`
              : `You paused in this because someone spoke, and it has not gone on, because nobody has paused for a second in the last ${raw.seconds} s: "${raw.text}" Heard of it so far: "${raw.said}" It goes on at the next pause after you are done. speak goes on at the next gap of 0.3 s between words, and who speaks into it still pauses it; stop ends it.`,
        ),
      ];
    case "drew":
      return [told(`What you drew in your picture failed, so the usual one is back: ${raw.text}`)];
    case "deaf":
      return [told(`Someone speaks in the call, but no captions come: they are off, or set to another language. ${raw.secondEar ? "Your second ear hears only a part of it: stretches in which Meet marks someone as speaking and writes no captions at all." : "Until that changes you hear nothing."} You are told this once in a call.`)];
    case "unread":
      return [told(`Some captions came in a form that the script of this site cannot read (${raw.text}), so you may miss words. The picture of the call shows them. You are told this once in a call.`)];
    case "leash":
      return [told("Pots was away for 5 minutes, so you left the call. join goes back in.")];
    case "notice":
      if (/muted you/i.test(raw.text ?? "")) return [told(`${raw.text}. Nobody hears you until you turn your microphone on.`)];
      return [{ ...base, kind: "system", fromMe: false, text: raw.text ?? "" }];
    case "told":
      return [told(raw.text ?? "")];
  }
  return [];
}
