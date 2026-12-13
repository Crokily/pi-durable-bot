import { describe, expect, it } from "vitest";
import { safeReason } from "../src/core/safe-reason.ts";

describe("safeReason", () => {
  it("removes a key the person typed, even when the provider echoes it", () => {
    const key = "my-typed-key-12345";
    const reason = safeReason(new Error(`401 {"error":{"message":"Incorrect API key provided: ${key}"}}`), [key]);
    expect(reason).not.toContain(key);
    expect(reason).toBe("401 Incorrect API key provided: …");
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

  it("keeps one short line and the HTTP status", () => {
    expect(safeReason("first line\nsecond")).toBe("first line");
    expect(safeReason("x".repeat(30).split("").join(" ").repeat(20)).length).toBeLessThanOrEqual(241);
    expect(safeReason(undefined, [], "no answer")).toBe("no answer");
  });
});
