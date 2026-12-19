import { safeReason } from "../core/safe-reason.ts";

export interface RawStatus {
  busy?: boolean;
  busySince?: number;
  waiting?: { since?: number; cause?: string; until?: number; next?: number };
  holds?: { model: string; why?: string }[];
  children?: number;
  lastError?: { at: number; error: string; over?: number };
  definitionError?: string;
  channels?: { id: string }[];
}

export interface StatusFacts {
  running: boolean;
  busy?: { since?: number };
  waiting?: { cause: string; until?: number; next?: number };
  holds?: { model: string; why: string }[];
  children?: number;
  lastError?: { at: number; error: string };
  definitionError?: string;
  notRunning?: string;
  channels: string[];
}

export function statusFacts(raw: RawStatus | undefined, here?: string, notRunning?: string): StatusFacts {
  if (!raw) return { running: false, ...(notRunning ? { notRunning: safeReason(notRunning) } : {}), channels: [] };
  const waiting = raw.waiting?.cause !== undefined ? { cause: sentence(raw.waiting.cause), ...(raw.waiting.until ? { until: raw.waiting.until } : {}), ...(raw.waiting.next ? { next: raw.waiting.next } : {}) } : undefined;
  return {
    running: true,
    ...(raw.busy && !waiting ? { busy: raw.busySince !== undefined ? { since: raw.busySince } : {} } : {}),
    ...(waiting ? { waiting } : {}),
    ...(raw.holds?.length ? { holds: raw.holds.map((hold) => ({ model: hold.model, why: hold.why ?? "" })) } : {}),
    ...(raw.children ? { children: raw.children } : {}),
    ...(raw.lastError && raw.lastError.over === undefined ? { lastError: { at: raw.lastError.at, error: safeReason(raw.lastError.error, [], "the model request failed") } } : {}),
    ...(raw.definitionError ? { definitionError: safeReason(raw.definitionError) } : {}),
    channels: (raw.channels ?? []).map((channel) => channel.id).filter((channel) => channel !== here),
  };
}

function sentence(text: string): string {
  const line = text.trim();
  if (!line) return line;
  const first = line[0]!.toLocaleUpperCase() + line.slice(1);
  if (/[.!?…。！？]$/.test(first)) return first;
  return /[\u3000-\u9fff\uff00-\uffef]$/.test(first) ? `${first}。` : `${first}.`;
}
