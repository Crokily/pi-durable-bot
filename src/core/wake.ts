import type { TelemetryCarrier, TelemetrySpan } from "@earendil-works/pi-telemetry";
import type { Address, PersonInfo, PlaceInfo, Scene } from "./channel.ts";
import type { JudgeAnswer } from "./judge.ts";

export interface WakeFile {
  readonly name?: string;
  readonly type?: string;
  readonly size?: number;
  readonly path?: string;
  readonly url?: string;
  readonly error?: string;
}

export interface Receipt {
  readonly status: string;
  readonly at: number;
}

export interface MessageShown {
  readonly person?: PersonInfo;
  readonly fromMe: boolean;
  readonly text: string;
  readonly deleted?: boolean;
  readonly receipts?: readonly Receipt[];
}

export interface OwnMessage {
  readonly message: Address;
  readonly text?: string;
  readonly receipts: readonly Receipt[];
}

export interface WakeEvent {
  readonly id: number;
  readonly kind: string;
  readonly at: number;
  readonly message?: Address;
  readonly thread?: Address;
  readonly threadName?: string;
  readonly person?: PersonInfo;
  readonly mentionsMe: boolean;
  readonly text?: string;
  readonly data?: string;
  readonly edited?: boolean;
  readonly deleted?: boolean;
  readonly threadStart?: MessageShown;
  readonly earlier?: readonly (MessageShown & { readonly at: number })[];
  readonly quote?: string;
  readonly replyTo?: { readonly message: Address } & Partial<MessageShown>;
  readonly on?: MessageShown;
  readonly files?: readonly WakeFile[];
}

export interface Happened {
  readonly kind: string;
  readonly at: number;
  readonly person?: PersonInfo;
  readonly fromMe: boolean;
  readonly text?: string;
  readonly changed?: true;
}

export type PlaceWakeReason = "mention" | "dm" | "relevant" | "heard" | "interaction" | "steer";

export interface PlaceWake {
  readonly id: string;
  readonly reason: PlaceWakeReason;
  readonly place: PlaceInfo;
  readonly events: readonly WakeEvent[];
  readonly receipts?: readonly OwnMessage[];
  readonly judged?: (JudgeAnswer & { readonly by?: "own model"; readonly judgeError?: string }) | { readonly error: string };
  readonly scene?: Scene;
  readonly since?: { readonly count: number; readonly newest: readonly Happened[] };
}

export interface Delivered {
  readonly submission: string;
  readonly run?: TelemetryCarrier | undefined;
}

export interface WakeTarget {
  isWorkingOn(place: Address, within?: readonly Address[]): boolean;
  deliver(wake: PlaceWake, caller?: TelemetrySpan): Promise<Delivered>;
  ownMessage?(place: Address, at: number): void;
  beforeSend?(place: Address): Promise<void>;
  responsibilities(): Promise<string>;
  readonly name: string;
}
