import { setTimeout as sleep } from "node:timers/promises";
import { NotSent, Unclear } from "../core/channel.ts";
import { notConnected } from "../core/not-connected.ts";
import { either, request, type TimeLimit, untilAnswer } from "../core/request.ts";

export interface Asking {
  readonly platform: string;
  readonly what?: string;
  readonly changes: boolean;
  readonly ms: number;
  readonly channel: string;
  readonly stopping?: AbortSignal;
  readonly signal?: AbortSignal;
}

export interface Exchange {
  readonly signal: TimeLimit;
  send(url: string | URL, init: Omit<RequestInit, "signal">): Promise<Response>;
  again(ms: number): Promise<void>;
  unclear<E extends NotSent>(error: E): E | Unclear;
}

export async function ask<T>({ platform, what, changes, ms, channel, stopping, signal: caller }: Asking, work: (exchange: Exchange) => Promise<T>): Promise<T> {
  const unanswered = `${platform} did not answer${what ? ` ${what}` : ""}`;
  const { limit, answered } = untilAnswer(ms, `${unanswered} within ${Math.ceil(ms / 1000)} s`);
  const signal = either(limit, stopping, caller);
  let left = false;
  try {
    return await work({
      signal,
      send: async (url, init) => {
        signal.throwIfAborted();
        left = true;
        try {
          return await request(url, { ...init, signal });
        } catch (error) {
          if (signal.aborted) throw error;
          // fetch rejects with TypeError "fetch failed" and the network error as its cause (https://github.com/nodejs/undici/blob/v7.30.1/lib/web/fetch/index.js#L237).
          throw new Error(String((error as { cause?: unknown }).cause ?? error), { cause: error });
        }
      },
      again: (wait) => {
        left = false;
        return sleep(wait, undefined, { signal });
      },
      unclear: (error) => (changes ? Unclear.from(error) : error),
    });
  } catch (error) {
    if (caller?.aborted || error instanceof NotSent || error instanceof Unclear) throw error;
    const why = limit.aborted ? (limit.reason as Error).message : stopping?.aborted ? `channel ${channel} stopped` : `${unanswered}: ${error instanceof Error ? error.message : String(error)}`;
    throw changes && left && !notConnected(error) ? new Unclear(why, { cause: error }) : new NotSent(why, { cause: error });
  } finally {
    answered();
  }
}
