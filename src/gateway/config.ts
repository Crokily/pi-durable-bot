import type { TelemetrySpan } from "@earendil-works/pi-telemetry";
import { Context } from "effect";
import type { Address } from "../core/channel.ts";
import type { Judge } from "../core/judge.ts";
import type { Delivered } from "../core/wake.ts";
import type { RoutineDue } from "./routines.ts";
import type { DueTimer } from "./timers.ts";
import type { WakerSettings } from "./waker.ts";

export type Print = (message: string, data?: Record<string, unknown>) => void;

export type RunCommand = (
  command: string,
  env: Record<string, string>,
  signal: AbortSignal,
  onOutput: (text: string) => void,
) => Promise<{ exitCode: number } | { error: string }>;

export interface GatewayOptions {
  readonly bot: string;
  readonly judge: () => Judge | undefined;
  readonly callJudge?: () => Judge;
  readonly settings: () => WakerSettings;
  readonly wakeFrom?: (channel: string) => ReadonlySet<Address> | undefined;
  readonly fireTimer: (timer: DueTimer, caller?: TelemetrySpan) => Promise<Delivered>;
  readonly runCommand?: RunCommand;
  readonly startChild?: (routine: string, brief: string, choice: { model: string | null; thinking: string | null }, due: RoutineDue) => Promise<{ child: string } | { error: string } | { working: string }>;
  readonly childWorks?: (routine: string) => boolean;
  readonly modelFails?: () => Promise<boolean>;
  readonly filesDir: string;
  readonly mask?: (text: string) => string;
  readonly print: Print;
}

export class GatewayConfig extends Context.Service<GatewayConfig, GatewayOptions>()("pots/gateway/GatewayConfig") {}
