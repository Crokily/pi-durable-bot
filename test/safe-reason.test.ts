import { describe, expect, it } from "vitest";
import { safeReason } from "../src/core/safe-reason.ts";

describe("safeReason", () => {
  it("removes a key the person typed, even when the provider echoes it", () => {
    const key = "my-typed-key-12345";
    const reason = safeReason(new Error(`401 {"error":{"message":"Incorrect API key provided: ${key}"}}`), [key]);
    expect(reason).not.toContain(key);
    expect(reason).toBe("401 Incorrect API key provided: …");
  });

  it("removes a part of a pasted code or address that the provider echoes", () => {
    const typed = ["authcode-77#state-1234567", "http://localhost:53692/callback?code=authcode-88&state=state-7654321"];
    expect(safeReason('400 {"error":{"message":"Invalid code: authcode-77"}}', typed)).toBe("400 Invalid code: …");
    expect(safeReason('400 {"error":{"message":"authcode-88 and state-7654321 do not match"}}', typed)).toBe("400 … and … do not match");
  });

  it("removes strings that look like keys", () => {
    expect(safeReason("401 bad key sk-proj-abcdefghijklmnop")).toBe("401 bad key …");
    expect(safeReason(`token ${"a".repeat(40)} refused`)).toBe("token … refused");
  });

  it("never passes raw JSON", () => {
    expect(safeReason('{"detail":"bad"}')).toBe("bad");
    expect(safeReason('400 {"weird":{"nested":1}}')).toBe("400: failed");
    expect(safeReason("{not json")).toBe("not json");
  });

  it("gives the provider's own words when pi wraps them in a long error", () => {
    const refusal = (status: number, body: string) => {
      const failed = `HTTP request failed. status=${status}; url=https://platform.claude.com/v1/oauth/token; body=${body}`;
      const wrapped = "Token exchange request failed. url=https://platform.claude.com/v1/oauth/token; redirect_uri=https://platform.claude.com/oauth/code/callback; response_type=authorization_code";
      return new Error(`${wrapped}; details=Error: ${failed}; stack=Error: ${failed}\n    at postJson (file:///pi-ai/dist/auth/oauth/anthropic.js:81:15)\n    at async Object.login [as login] (file:///pi-ai/dist/auth/oauth/anthropic.js:249:15)`);
    };
    expect(safeReason(refusal(403, '{\n  "error": {\n    "type": "forbidden",\n    "message": "Request not allowed"\n  }\n}'))).toBe("403: Request not allowed");
    expect(safeReason(refusal(400, '{"error": "invalid_grant", "error_description": "Invalid code"}'))).toBe("400: invalid_grant");
    expect(safeReason('400 {"error":{"message":"bad"}} {"trace":{"id":1}}')).toBe("400 bad");
  });

  it("keeps one short line and the HTTP status", () => {
    expect(safeReason("first line\nsecond")).toBe("first line");
    expect(safeReason("x".repeat(30).split("").join(" ").repeat(20)).length).toBeLessThanOrEqual(241);
    expect(safeReason(undefined, [], "no answer")).toBe("no answer");
  });
});
