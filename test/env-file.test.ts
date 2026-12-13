import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { writePrivateFile } from "../src/core/env-file.ts";

const dir = mkdtempSync(join(tmpdir(), "pots-env-file-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(process.platform === "win32")("a private file", () => {
  it("is written readable only by this user, also one that others could read", () => {
    const file = join(dir, "models.json");
    writeFileSync(file, "old\n", { mode: 0o644 });
    writePrivateFile(file, "new\n");
    expect(readFileSync(file, "utf8")).toBe("new\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("written through a symbolic link, stays a link: the file it points to is written, also one that is not there yet", () => {
    const target = join(dir, "real.json");
    writeFileSync(target, "old\n", { mode: 0o644 });
    const link = join(dir, "linked.json");
    symlinkSync("real.json", link);
    writePrivateFile(link, "new\n");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe("real.json");
    expect(readFileSync(target, "utf8")).toBe("new\n");
    expect(statSync(target).mode & 0o777).toBe(0o600);

    const dangling = join(dir, "dangling.json");
    symlinkSync(join(dir, "later.json"), dangling);
    writePrivateFile(dangling, "first\n");
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(dir, "later.json"), "utf8")).toBe("first\n");
  });

  it("follows a relative link with .. from the folder it is in as the file system finds it, also a folder reached through a link", () => {
    // agent -> real/agent, and real/agent/models.json -> ../models.json, which is real/models.json.
    const top = mkdtempSync(join(dir, "linked-folder-"));
    mkdirSync(join(top, "real", "agent"), { recursive: true });
    writeFileSync(join(top, "real", "models.json"), "old\n");
    symlinkSync(join(top, "real", "agent"), join(top, "agent"));
    symlinkSync("../models.json", join(top, "real", "agent", "models.json"));
    writePrivateFile(join(top, "agent", "models.json"), "new\n");
    expect(readFileSync(join(top, "real", "models.json"), "utf8")).toBe("new\n");
    expect(() => statSync(join(top, "models.json"))).toThrow();
  });
});
