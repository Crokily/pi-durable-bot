import type { LinkWakes } from "../../src/pages/links.ts";

export function recordWakes(woke: { note: string; requestId: string }[], failing: { failWakes: number } = { failWakes: 0 }): LinkWakes {
  const seen = new Set(woke.map((wake) => wake.requestId));
  let waiting: { note: string; requestId: string }[] = [];
  return {
    add: async (_tx, note, requestId) => {
      if (failing.failWakes > 0) {
        failing.failWakes -= 1;
        waiting = [];
        throw new Error("database is locked");
      }
      if (seen.has(requestId) || waiting.some((wake) => wake.requestId === requestId)) return;
      waiting.push({ note, requestId });
    },
    added: () => {
      for (const wake of waiting) {
        seen.add(wake.requestId);
        woke.push(wake);
      }
      waiting = [];
    },
  };
}
