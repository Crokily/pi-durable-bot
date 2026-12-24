import { vi } from "vitest";
import { WAIT_MS } from "./limits.ts";

const { waitFor } = vi;

vi.waitFor = (check, options) => waitFor(check, typeof options === "number" ? options : { timeout: WAIT_MS, ...options });
