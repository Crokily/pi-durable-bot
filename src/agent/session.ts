import { type ClientIdentityTarget, getOpenCodeSessionHeaders } from "@earendil-works/pi-ai/utils/identity";
import { uuidv7 } from "@earendil-works/pi-ai/utils/uuid";

/**
 * A session ID for a request outside a conversation, only where pi sends OpenCode's required routing header with it.
 * Other providers keep the request they had: pi-ai keys prompt caches and per-session state by the session ID.
 */
export function oneOffSessionId(model: ClientIdentityTarget): { sessionId?: string } {
  const sessionId = uuidv7();
  return getOpenCodeSessionHeaders(model, sessionId) ? { sessionId } : {};
}
