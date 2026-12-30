import { Schema } from "effect";

export type Address = string;

export const PlaceKind = Schema.Literals(["channel", "dm", "group", "forum", "document", "call"]);
export type PlaceKind = typeof PlaceKind.Type;

export const PlaceInfo = Schema.Struct({
  address: Schema.String,
  name: Schema.optional(Schema.String),
  kind: PlaceKind,
  description: Schema.optional(Schema.String),
});
export type PlaceInfo = typeof PlaceInfo.Type;

export const PersonInfo = Schema.Struct({
  address: Schema.String,
  name: Schema.optional(Schema.String),
  realName: Schema.optional(Schema.String),
  bot: Schema.optional(Schema.Boolean),
});
export type PersonInfo = typeof PersonInfo.Type;

export const FileInfo = Schema.Struct({
  name: Schema.optional(Schema.String),
  type: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Finite),
});
export type FileInfo = typeof FileInfo.Type;

export const PreviewInfo = Schema.Struct({
  site: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
});
export type PreviewInfo = typeof PreviewInfo.Type;

export const Happening = Schema.Struct({
  kind: Schema.NonEmptyString,
  at: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 8.64e15 })),
  place: Schema.optional(PlaceInfo),
  placeName: Schema.optional(Schema.String),
  thread: Schema.optional(Schema.String),
  threadName: Schema.optional(Schema.String),
  threadRoot: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  replyTo: Schema.optional(Schema.String),
  quote: Schema.optional(
    Schema.Struct({
      author: Schema.optional(Schema.String),
      text: Schema.optional(Schema.String),
      deleted: Schema.optional(Schema.Boolean),
      part: Schema.optional(Schema.Boolean),
    }),
  ),
  alsoInPlace: Schema.optional(Schema.Boolean),
  forwardedFrom: Schema.optional(Schema.String),
  previews: Schema.optional(Schema.Array(PreviewInfo)),
  placeholder: Schema.optional(Schema.String),
  person: Schema.optional(PersonInfo),
  fromMe: Schema.Boolean,
  mentionsMe: Schema.optional(Schema.Boolean),
  text: Schema.optional(Schema.String),
  mentions: Schema.optional(Schema.Array(Schema.String)),
  files: Schema.optional(Schema.Array(FileInfo)),
  sendId: Schema.optional(Schema.String),
  raw: Schema.optional(Schema.Unknown),
  past: Schema.optional(Schema.Boolean),
  nested: Schema.optional(Schema.Struct({ person: Schema.optional(Schema.String), raw: Schema.Unknown })),
});
export type Happening = typeof Happening.Type;

export function nestedOf(authors: readonly (Address | undefined)[], raw: unknown): { nested?: NonNullable<Happening["nested"]> } {
  if (authors.length === 0) return {};
  const [first] = authors;
  return { nested: { ...(first !== undefined && authors.every((author) => author === first) ? { person: first } : {}), raw } };
}

export interface FormOpening {
  readonly form: string;
  readonly extra?: string;
  readonly place?: Address;
  readonly thread?: Address;
  readonly message?: Address;
  readonly person?: Address;
  readonly data?: unknown;
}

export interface ButtonPress {
  readonly message: Address;
  readonly place: Address;
  readonly thread?: Address;
  readonly person?: Address;
}

export type ConnectionChange =
  | { readonly state: "dropped"; readonly reason: string }
  | { readonly state: "back"; readonly replayed: boolean }
  | { readonly state: "gave up"; readonly reason: string };

export interface ChannelSink {
  receive(eventId: string, raw: unknown, once?: ButtonPress): Promise<"first" | void>;
  store(eventId: string, raw: unknown): Promise<void>;
  connection(change: ConnectionChange): void;
  readonly firstStart: boolean;
  logged(message: Address, only?: "own"): Promise<unknown[]>;
  threadOf?(message: Address): Promise<Address | undefined>;
  threadName?(thread: Address): Promise<string | undefined>;
  threads(place: Address): Promise<Address[]>;
  places(): Promise<Address[]>;
  form(name: string): Promise<Record<string, unknown> | undefined>;
  formOpened(id: string, opening: FormOpening): Promise<void>;
  formOpening(id: string): Promise<FormOpening | undefined>;
  sending(place: Address): Promise<void>;
  log(message: string, data?: Record<string, unknown>): void;
}

export interface MissedMessages {
  readonly since: number;
  read(place: Address, read: (since: number) => Promise<void>): Promise<void>;
  readonly signal: AbortSignal;
}

export interface SavedStarts {
  readonly since?: number;
  readonly starts: Readonly<Record<Address, number>>;
  forget(): void;
}

export interface SentMessage {
  readonly message: Address;
  readonly place: Address;
  readonly raw: unknown;
}

export const MAY_HAVE_BEEN_SENT = "it may have gone through (a message may have been sent)";

export class NotSent extends Error {
  static from(error: unknown): NotSent {
    return error instanceof NotSent ? error : new NotSent(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

export class Unclear extends Error {
  constructor(why: string, options?: ErrorOptions) {
    super(`${why.replace(/\.$/, "")}; ${MAY_HAVE_BEEN_SENT}, so it was not sent again`, options);
  }

  static from(error: unknown): Unclear {
    return error instanceof Unclear ? error : new Unclear(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

export async function beforePost<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw NotSent.from(error);
  }
}

export interface AutomaticLine {
  readonly answering: Address;
}

export const CALL_FILES = { folder: "calls", days: 1 } as const;

export interface Recording {
  readonly of: "sound" | "picture";
  readonly since: number;
  readonly until?: number;
  readonly path: string;
}

export interface Scene {
  readonly inside: boolean;
  readonly people: readonly string[];
  readonly sends: string;
  readonly saying?: { readonly text: string; readonly soFar: string; readonly held?: true };
  readonly waiting?: readonly string[];
  readonly stoodBack?: StoodBack;
  readonly picture?: string;
  readonly noPicture?: string;
  readonly recordings: readonly Recording[];
}

export interface StoodBack {
  readonly since: number;
  readonly names: readonly string[];
}

export interface Heard {
  readonly message?: Address;
  readonly at: number;
}

export interface Words extends Heard {
  readonly message: Address;
  readonly person?: Address;
}

export interface LiveCalls {
  thinking(): string | undefined;
  scene(place: Address): Promise<Scene | undefined>;
  picture(name: string): Uint8Array | undefined;
  leave(): Promise<void>;
  spokenAloud(message: Address): boolean;
  speaksOn(words: Words): Promise<boolean>;
  decided(heard: readonly Heard[], woke: boolean): void;
  runEnded(place: Address): void;
  stoodBack(place: Address): StoodBack | undefined;
  comesBack(place: Address, since: number): Promise<void>;
}

export interface ChannelAdapter {
  readonly id: string;
  readonly me: PersonInfo | undefined;
  start(sink: ChannelSink): Promise<void>;
  backfill?(sink: ChannelSink, missed: MissedMessages): Promise<void>;
  readonly retriesItself?: true;
  savedStarts?(): SavedStarts | undefined;
  stop(): Promise<void>;
  owns(address: Address): boolean;
  placeOf(address: Address): Address | undefined;
  translate(raw: unknown, receivedAt?: number): Promise<Happening[]>;
  send(to: Address, text: string, sendId: string, line?: AutomaticLine): Promise<SentMessage>;
  checkText?(to: Address, text: string, line?: AutomaticLine): string | undefined | Promise<string | undefined>;
  findSent?(to: Address, sendId: string, since: number, text?: string, ofOtherSends?: ReadonlySet<Address>): Promise<SentMessage | undefined>;
  canFindSent?(to: Address): boolean;
  readonly repeatsDroppedFor?: number;
  react(message: Address, emoji: string, remove: boolean): Promise<void>;
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  fetchFile?(file: FileInfo, signal: AbortSignal): Promise<Uint8Array | AsyncIterable<Uint8Array>>;
  readonly working?: WorkingSign;
  readonly live?: LiveCalls;
}

export interface WorkingSign {
  readonly every: number;
  readonly on?: "message";
  readonly whileWorking?: true;
  where?(at: Address): Address;
  show(at: Address, signal?: AbortSignal): Promise<void>;
  stop?(at: Address): Promise<void>;
}

export interface ChannelModule {
  readonly noWakeFrom?: string;
  validateChannel?(config: ChannelConfig): void;
  createChannel(config: ChannelConfig, env: ChannelEnv): ChannelAdapter | Promise<ChannelAdapter>;
}

export interface ChannelConfig {
  readonly id: string;
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface ChannelEnv {
  readonly botDir: string;
  readonly botName: string;
  readonly http?: ChannelHttp;
  readonly screen?: Readonly<Record<string, string>>;
  readonly outliving?: (argv: readonly string[]) => readonly string[];
  log(message: string, data?: Record<string, unknown>): void;
}

export interface ChannelRequest {
  readonly method: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: Buffer;
  readonly url: string;
}

export interface ChannelResponse {
  readonly status: number;
  readonly body?: unknown;
  readonly text?: string;
}

export interface ChannelHttp {
  serve(handler: (request: ChannelRequest) => Promise<ChannelResponse>): { readonly path: string; close(): void };
  publicUrl(): string | undefined;
}
