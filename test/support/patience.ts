import { vi } from "vitest";
import { TEST_MS, WAIT_MS } from "./limits.ts";

const { waitFor, waitUntil } = vi;

vi.setConfig({ hookTimeout: TEST_MS, expect: { poll: { timeout: WAIT_MS } } });
vi.waitFor = (check, options) => waitFor(check, typeof options === "number" ? options : { timeout: WAIT_MS, ...options });
vi.waitUntil = (check, options) => waitUntil(check, typeof options === "number" ? options : { timeout: WAIT_MS, ...options });
