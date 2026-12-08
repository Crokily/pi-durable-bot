import type { Api, Model } from "@earendil-works/pi-ai";
import { getOpenCodeSessionHeaders } from "@earendil-works/pi-ai/utils/identity";
import { uuidv7 } from "@earendil-works/pi-ai/utils/uuid";

/**
 * A session ID for a one-off request only where pi sends OpenCode's required routing header.
 * Other providers keep the request they had.
 */
export function oneOffSessionId(model: Model<Api>): { sessionId?: string } {
  const sessionId = uuidv7();
  return getOpenCodeSessionHeaders(model, sessionId) ? { sessionId } : {};
}
