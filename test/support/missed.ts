import type { Address, MissedMessages } from "../../src/core/channel.ts";

export function missedSince(since: number | undefined, starts: Readonly<Record<Address, number>> = {}, signal: AbortSignal = new AbortController().signal, lostAt = since ?? 0) {
  const read: Address[] = [];
  const unread: Record<Address, string> = {};
  const missed: MissedMessages = {
    signal,
    since: lostAt,
    read: async (place, body) => {
      const start = starts[place] ?? since;
      if (start === undefined) return;
      try {
        await body(start);
        read.push(place);
      } catch (error) {
        signal.throwIfAborted();
        unread[place] = String(error);
      }
    },
  };
  return { missed, read, unread };
}
