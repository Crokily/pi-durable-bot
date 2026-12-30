declare const LIMITED: unique symbol;
export type TimeLimit = AbortSignal & { readonly [LIMITED]: true };

export const within = (ms: number): TimeLimit => AbortSignal.timeout(ms) as TimeLimit;

export const either = (limit: TimeLimit, ...others: readonly (AbortSignal | undefined)[]): TimeLimit =>
  AbortSignal.any([limit, ...others.filter((other) => other !== undefined)]) as TimeLimit;

export function untilAnswer(ms: number, late: string): { readonly limit: TimeLimit; readonly answered: () => void; readonly heard: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(late)), ms);
  timer.unref();
  return { limit: controller.signal as TimeLimit, answered: () => clearTimeout(timer), heard: () => timer.refresh() };
}

export const request = (url: string | URL, init: RequestInit & { readonly signal: TimeLimit }): Promise<Response> => fetch(url, init);

export async function download(host: string, url: string | URL, ms: number, { signal, ...init }: RequestInit & { readonly signal: AbortSignal }): Promise<Response> {
  const { limit, answered } = untilAnswer(ms, `${host} did not answer within ${Math.ceil(ms / 1000)} s`);
  try {
    return await request(url, { ...init, signal: either(limit, signal) });
  } finally {
    answered();
  }
}
