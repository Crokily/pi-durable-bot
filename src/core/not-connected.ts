import { subscribe } from "node:diagnostics_channel";

const failedToOpen = new WeakSet<object>();

/** Node's fetch and undici give the error of a connection that did not open (DNS, connect, TLS) here, and the same error to its request: https://github.com/nodejs/undici/blob/v8.12.4/docs/docs/api/DiagnosticsChannel.md#undiciclientconnecterror */
subscribe("undici:client:connectError", (event) => void failedToOpen.add((event as { error: Error }).error));

/** Node names the call that failed: https://nodejs.org/api/errors.html#errorsyscall */
const OPENING = new Set(["getaddrinfo", "connect"]);

export function notConnected(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (failedToOpen.has(error) || OPENING.has(String((error as { syscall?: unknown }).syscall))) return true;
  // Node tries each address of a host, then fails with the error of each: https://github.com/nodejs/node/blob/v24.22.1/lib/net.js#L1492
  if (error instanceof AggregateError && error.errors.length > 0) return error.errors.every(notConnected);
  return notConnected(error.cause);
}

export class NoAnswer extends Error {}

const NO_ANSWER = new Set(["ENOTFOUND", "EAI_AGAIN", "ETIMEOUT", "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "ETIMEDOUT"]);

export function noAnswer(error: unknown): boolean {
  return error instanceof Error && (error instanceof NoAnswer || NO_ANSWER.has(String((error as { code?: unknown }).code)) || notConnected(error) || noAnswer(error.cause));
}
