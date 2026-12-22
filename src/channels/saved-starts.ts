import { readFileSync, rmSync } from "node:fs";
import type { Address, SavedStarts } from "../core/channel.ts";
import { writeState } from "../core/env-file.ts";

export function savedStarts<P>(file: string, place: (id: string) => Address, time: (start: P) => number): SavedStarts | undefined {
  let state: { recovering?: Record<string, P>; fallback?: P; ended?: string[] };
  try {
    state = JSON.parse(readFileSync(file, "utf8")) as typeof state;
  } catch {
    return undefined;
  }
  const { recovering, fallback, ended: _, ...others } = state;
  if (recovering === undefined && fallback === undefined) return undefined;
  return {
    ...(fallback === undefined ? {} : { since: time(fallback) }),
    starts: Object.fromEntries(Object.entries(recovering ?? {}).map(([id, start]) => [place(id), time(start)])),
    forget: () => (Object.keys(others).length > 0 ? writeState(file, others) : rmSync(file, { force: true })),
  };
}
