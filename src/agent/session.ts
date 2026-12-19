import { type ClientIdentityTarget, getOpenCodeSessionHeaders } from "@earendil-works/pi-ai/utils/identity";
import { uuidv7 } from "@earendil-works/pi-ai/utils/uuid";

// pi-ai sends the session ID in OpenCode's routing header, only to OpenCode: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/utils/identity.ts#L130-L135
export function oneOffSessionId(model: ClientIdentityTarget): { sessionId?: string } {
  const sessionId = uuidv7();
  return getOpenCodeSessionHeaders(model, sessionId) ? { sessionId } : {};
}
