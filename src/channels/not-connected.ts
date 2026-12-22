const CONNECT_FAILURES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

/** When every address it tried fails, Node emits one AggregateError (https://nodejs.org/docs/latest-v24.x/api/net.html#socketconnectoptions-connectlistener). */
export function notConnected(error: unknown): boolean {
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(notConnected);
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: unknown };
  return (typeof code === "string" && CONNECT_FAILURES.has(code)) || (cause !== undefined && notConnected(cause));
}
