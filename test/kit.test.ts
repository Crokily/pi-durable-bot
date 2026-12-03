import { existsSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

// The page kit (kit/pots.js) in Node, without a browser: its plain functions, run as a browser runs the file, in a
// context of its own with no document. What needs a page (reading a form, the status line, reloading) is left to a
// browser.

const source = readFileSync(new URL("../kit/pots.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../kit/pots.css", import.meta.url), "utf8");
const ui = readFileSync(new URL("../kit/pots-ui.js", import.meta.url), "utf8");
// What the kit keeps in the browser in the clear: the reader's light or dark choice, under its one key.
const withoutTheme = (js: string) => js.replace(/localStorage\.(getItem|removeItem)\(KEY\)|localStorage\.setItem\(KEY, v\)/g, "");

/** The kit is plain JavaScript, with no types. */
type Kit = any;

function loadKit(): Kit {
  const context: Record<string, unknown> = {};
  runInNewContext(source, context);
  return context.PotsKit;
}

const kit = loadKit();

interface Call {
  url: string;
  body: { submission: string; version: string; partial?: boolean; answers: unknown };
}

/** A fake Pots: each try takes the next of the given results, a status or "throw" (no connection). */
function fakeIo(results: (number | "throw")[], version: () => Promise<string> = async () => "v3") {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const states: string[] = [];
  let ids = 0;
  const io = {
    fetch: async (url: string, init: { body: string }) => {
      calls.push({ url, body: JSON.parse(init.body) });
      const result = results.shift() ?? 200;
      if (result === "throw") throw new TypeError("Failed to fetch");
      return { ok: result >= 200 && result < 300, status: result, text: async () => (result === 400 ? "bad body" : "") };
    },
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    randomId: () => `id-${++ids}`,
    version,
    onStatus: (state: string) => states.push(state),
  };
  return { io, calls, sleeps, states };
}

const answers = { target: { question: "Where?", answer: { value: "test", label: "Test" } } };

describe("the page kit", () => {
  it("finds the page's own base in its path, also behind a path prefix", () => {
    expect(kit.pageBase("/p/AbC_-1/")).toBe("/p/AbC_-1/");
    expect(kit.pageBase("/p/AbC_-1/index.html")).toBe("/p/AbC_-1/");
    expect(kit.pageBase("/p/AbC_-1/docs/more.html")).toBe("/p/AbC_-1/");
    expect(kit.pageBase("/pots/p/AbC_-1/")).toBe("/pots/p/AbC_-1/");
    expect(kit.pageBase("/p/AbC_-1")).toBeNull();
    expect(kit.pageBase("/s/AbC_-1")).toBeNull();
  });

  it("makes submission IDs of 128 random bits", () => {
    let n = 0;
    const id = kit.newSubmissionId((bytes: Uint8Array) => bytes.forEach((_, i) => (bytes[i] = (n++ * 37) % 256)));
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(id.slice(0, 4)).toBe("0025");
  });

  it("counts UTF-8 bytes as Pots does", () => {
    for (const text of ["", "plain", "é", "部署计划", "✓ done", "👍🏽 ok", "\ud800 lone"]) expect(kit.utf8Length(text)).toBe(Buffer.byteLength(text, "utf8"));
  });

  it("gives each kind of question its answer, with the question's text and a comment apart", () => {
    const radio = (key: string, value: string, label: string, checked = false) => ({ kind: "radio", key, value, label, checked });
    const box = (key: string, value: string, label: string, checked = false) => ({ kind: "checkbox", key, value, label, checked });
    const text = (key: string, value: string, comment = false) => ({ kind: "text", key, value, comment });
    const result = kit.answersFrom([
      { id: "target", text: "Where should I deploy first?", fields: [radio("target", "test", "Test", true), radio("target", "prod", "Production")] },
      { id: "none", text: "Not answered", fields: [radio("none", "a", "A"), radio("none", "b", "B")] },
      { id: "notify", text: "Who should I tell?", fields: [box("a", "support", "Support", true), box("b", "sales", "Sales"), box("c", "ops", "Ops", true)] },
      { id: "step-3", text: "3. Migrate the data", fields: [radio("s3", "approve", "Approve"), radio("s3", "reject", "Needs changes", true), text("s3c", "  Try it on test first.  ", true)] },
      { id: "step-4", text: "4. Clean up", fields: [radio("s4", "approve", "Approve", true), text("s4c", "   ", true)] },
      { id: "section", text: "The plan", fields: [text("c", "Looks good", true)] },
      { id: "notes", text: "Anything else?", fields: [text("notes", "line 1\nline 2")] },
      { id: "env", text: "Environment", fields: [{ kind: "select", key: "env", multiple: false, selected: [{ value: "eu", label: "Europe" }] }] },
      { id: "envs", text: "Environments", fields: [{ kind: "select", key: "envs", multiple: true, selected: [{ value: "eu", label: "Europe" }, { value: "us", label: "US" }] }] },
      { id: "empty-select", text: "Region", fields: [{ kind: "select", key: "r", multiple: false, selected: [] }] },
      { id: "contact", text: "Contact", fields: [text("name", "Ada"), text("email", "ada@example.com"), radio("via", "mail", "Mail", true)] },
      { id: "notes", text: "Same ID again", fields: [text("x", "second")] },
    ]);
    expect(result).toEqual({
      target: { question: "Where should I deploy first?", answer: { value: "test", label: "Test" } },
      none: { question: "Not answered", answer: null },
      notify: { question: "Who should I tell?", answer: [{ value: "support", label: "Support" }, { value: "ops", label: "Ops" }] },
      "step-3": { question: "3. Migrate the data", answer: { value: "reject", label: "Needs changes" }, comment: "Try it on test first." },
      "step-4": { question: "4. Clean up", answer: { value: "approve", label: "Approve" } },
      section: { question: "The plan", comment: "Looks good" },
      notes: { question: "Anything else?", answer: "line 1\nline 2" },
      env: { question: "Environment", answer: { value: "eu", label: "Europe" } },
      envs: { question: "Environments", answer: [{ value: "eu", label: "Europe" }, { value: "us", label: "US" }] },
      "empty-select": { question: "Region", answer: null },
      contact: { question: "Contact", answer: { name: "Ada", email: "ada@example.com", via: { value: "mail", label: "Mail" } } },
      "notes-2": { question: "Same ID again", answer: "second" },
    });
  });

  it("sends one submission ID on every try, with the version the page was loaded at, until Pots takes it", async () => {
    const { io, calls, sleeps, states } = fakeIo(["throw", 503, "throw", 429, 200]);
    const result = await kit.deliver("/p/tok/", answers, io);
    expect(result).toEqual({ ok: true, submission: "id-1" });
    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(call.url).toBe("/p/tok/__pots/submit");
      expect(call.body).toEqual({ submission: "id-1", version: "v3", answers });
    }
    expect(sleeps).toEqual([1000, 2000, 4000, 8000]);
    expect(states.filter((state) => state !== "sending")).toEqual(["retrying", "retrying", "retrying", "retrying", "done"]);
  });

  it("marks a part of the answers as partial, with the same submission ID on every try", async () => {
    const { io, calls } = fakeIo(["throw", 200]);
    expect((await kit.deliver("/p/tok/", answers, io, { partial: true })).ok).toBe(true);
    expect(calls.map((call) => call.body)).toEqual([
      { submission: "id-1", version: "v3", partial: true, answers },
      { submission: "id-1", version: "v3", partial: true, answers },
    ]);
  });

  it("tells a question with an answer from one without: a choice with an empty value or text of spaces is none", () => {
    const choice = (value: string) => ({ value, label: value || "Choose…" });
    for (const answer of [null, "", "  \n", [], choice(""), { name: "", via: null, more: [] }, undefined])
      expect(kit.answered({ question: "Q", answer }), JSON.stringify(answer)).toBe(false);
    for (const answer of ["x", choice("eu"), [choice("eu")], { name: "", email: "ada@example.com" }, { via: choice("mail") }])
      expect(kit.answered({ question: "Q", answer }), JSON.stringify(answer)).toBe(true);
    expect(kit.answered({ question: "Q", answer: null, comment: "Looks good" })).toBe(true);
  });

  it("sends in a part the questions filled or changed since the last send, and an answer taken back", () => {
    const now = {
      target: { question: "Where?", answer: { value: "prod", label: "Production" } },
      notify: { question: "Who?", answer: [{ value: "support", label: "Support" }] },
      window: { question: "When?", answer: "" },
      notes: { question: "Anything else?", answer: "", comment: "Call me" },
    };
    expect(kit.unsent(now, {}).ids).toEqual(["target", "notify", "notes"]);
    // Only what the person filled: a box the page checked for them waits for the full send.
    expect(kit.unsent(now, {}, { target: true, notes: true })).toEqual({ answers: { target: now.target, notes: now.notes }, ids: ["target", "notes"] });
    // What Pots has, as the person left it, is not sent again; a new question text alone is no change.
    const sent = { target: kit.fingerprint({ question: "Where first?", answer: { value: "prod", label: "Production" } }), notes: kit.fingerprint(now.notes) };
    expect(kit.unsent(now, sent, { target: true, notes: true }).ids).toEqual([]);
    // A changed answer goes again; one emptied after it was sent goes as it is now.
    const changed = { ...now, target: { question: "Where?", answer: { value: "test", label: "Test" } }, notes: { question: "Anything else?", answer: "" } };
    expect(kit.unsent(changed, sent, { target: true }).answers).toEqual({ target: changed.target, notes: { question: "Anything else?", answer: "" } });
  });

  it("waits at most 30 seconds between tries, and keeps trying", async () => {
    const { io, sleeps } = fakeIo(Array(9).fill("throw"));
    expect((await kit.deliver("/p/tok/", answers, io)).ok).toBe(true);
    expect(sleeps).toEqual([1000, 2000, 4000, 8000, 15000, 30000, 30000, 30000, 30000]);
  });

  it("stops at a refused body or a revoked link, without trying again", async () => {
    const bad = fakeIo([400]);
    expect(await kit.deliver("/p/tok/", answers, bad.io)).toEqual({ ok: false, status: 400, message: "bad body", bytes: undefined });
    expect(bad.calls).toHaveLength(1);
    expect(bad.sleeps).toEqual([]);
    const gone = fakeIo([404]);
    expect((await kit.deliver("/p/tok/", answers, gone.io)).status).toBe(404);
    expect(gone.calls).toHaveLength(1);
  });

  it("takes the version Pots sent with the HTML file, from the page's own load entry", () => {
    const load = (serverTiming: unknown) => [{ entryType: "navigation", serverTiming }];
    expect(kit.servedVersion(load([{ name: "cache", description: "hit" }, { name: "pots-version", description: "0a1b2c3d4e5f6a7b" }]))).toBe("0a1b2c3d4e5f6a7b");
    // A browser without Server-Timing, or a page that changed while Pots sent it: the kit asks __pots/info.
    expect(kit.servedVersion(load([]))).toBeNull();
    expect(kit.servedVersion(load(undefined))).toBeNull();
    expect(kit.servedVersion([])).toBeNull();
    expect(kit.servedVersion(undefined)).toBeNull();
  });

  it("reads the page's version once, when it loads, and never again later", async () => {
    /** A fake __pots/info: each read takes the next result, a version, a status or "throw" (no connection). */
    const info = (results: (string | number | "throw")[]) => {
      const sleeps: number[] = [];
      let reads = 0;
      const io = {
        fetch: async (url: string) => {
          expect(url).toBe("/p/tok/__pots/info");
          reads++;
          const result = results.shift() ?? "throw";
          if (result === "throw") throw new TypeError("Failed to fetch");
          if (typeof result === "number") return { ok: false, status: result, json: async () => ({}) };
          return { ok: true, status: 200, json: async () => ({ page: "plan", version: result }) };
        },
        sleep: async (ms: number) => {
          sleeps.push(ms);
        },
      };
      return { io, sleeps, reads: () => reads };
    };
    const ok = info(["v7"]);
    expect(await kit.readVersion("/p/tok/", ok.io)).toBe("v7");

    // A failed first read is final: the page may change while the kit waits, so a second read could stamp the old
    // answers with the new version.
    const flaky = info(["throw", "v8"]);
    await expect(kit.readVersion("/p/tok/", flaky.io)).rejects.toEqual({ status: 0 });
    expect(flaky.reads()).toBe(1);
    expect(flaky.sleeps).toEqual([]);

    const busy = info([503, "v8"]);
    await expect(kit.readVersion("/p/tok/", busy.io)).rejects.toEqual({ status: 503 });
    expect(busy.reads()).toBe(1);

    const revoked = info([404]);
    await expect(kit.readVersion("/p/tok/", revoked.io)).rejects.toEqual({ status: 404 });
    expect(revoked.reads()).toBe(1);
  });

  it("never sends answers with a version read after the page loaded", async () => {
    // The page could not read its version when it loaded; the page has changed since, to v2. The kit keeps the failed
    // read, so nothing goes out, and the person is asked to reload; asking now would stamp the old answers with v2.
    const failedAtLoad = Promise.reject({ status: 0 });
    failedAtLoad.catch(() => {});
    let asked = 0;
    const stale = fakeIo([200], () => {
      asked++;
      return failedAtLoad;
    });
    const result = await kit.deliver("/p/tok/", answers, stale.io);
    expect(result).toEqual({ ok: false, status: 0, message: "no-version", bytes: undefined });
    expect(stale.calls).toEqual([]);
    expect(stale.sleeps).toEqual([]);
    expect(asked).toBe(1);

    const revoked = fakeIo([], async () => {
      throw { status: 404 };
    });
    expect(await kit.deliver("/p/tok/", answers, revoked.io)).toMatchObject({ ok: false, status: 404, message: "gone" });
    expect(revoked.calls).toEqual([]);
  });

  it("does not send answers over 64 KB", async () => {
    const { io, calls } = fakeIo([]);
    const big = { notes: { question: "Notes", answer: "部".repeat(22_000) } };
    const result = await kit.deliver("/p/tok/", big, io);
    expect(result.ok).toBe(false);
    expect(result.message).toBe("too-large");
    expect(result.bytes).toBeGreaterThan(64 * 1024);
    expect(calls).toEqual([]);
  });

  it("keeps in the browser only the light or dark choice and each form's draft, sealed, and writes no HTML from text", () => {
    expect(source).toContain('KEY = "pots-theme"');
    // Drafts are kept through storage(), and the one write of a draft is the value sealDraft encrypted (AES-GCM).
    const rest = withoutTheme(source).replace("return window.localStorage || null;", "");
    for (const word of ["localStorage", "sessionStorage", "indexedDB", "document.cookie", "innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function"])
      expect(rest, word).not.toContain(word);
    expect(source.match(/storage\(\)\.setItem\(/g)).toHaveLength(1);
    expect(source).toMatch(/sealDraft\(place, draft\)\.then\(function \(record\) \{[^]*?storage\(\)\.setItem\(place\.item, record\)/);
    expect(source).toContain('crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, place.key,');
    expect(source).toContain("textContent");
  });

  it("styles light and dark, and loads nothing from elsewhere", () => {
    // Every colour is a light-dark() pair, so the reader's switch (color-scheme) changes all of them.
    expect(css).toMatch(/color-scheme: light dark;/);
    expect(css).toMatch(/:root\[data-pots-theme="light"\] \{\s*color-scheme: light;/);
    expect(css).toMatch(/:root\[data-pots-theme="dark"\] \{\s*color-scheme: dark;/);
    expect(css).not.toMatch(/prefers-color-scheme/);
    expect(css).toMatch(/--pots-bg: light-dark\(/);
    expect(css).not.toMatch(/@import/);
    // Icons and the flow's arrowheads are data: URLs, drawn from the stylesheet itself; the one font is in the kit, with its licence.
    expect(css).not.toMatch(/url\((?!"data:image\/svg\+xml,|"fonts\/InterVariable-latin\.woff2")/);
    expect(existsSync(new URL("../kit/fonts/InterVariable-latin.woff2", import.meta.url))).toBe(true);
    expect(readFileSync(new URL("../kit/fonts/Inter-LICENSE.txt", import.meta.url), "utf8")).toContain("SIL Open Font License");
  });

  it("sets the accent, light and dark, in one line a page can override", () => {
    const lines = css.split("\n").filter((line) => /^\s*--pots-accent:/.test(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/light-dark\(#[0-9a-f]{6}, #[0-9a-f]{6}\)/);
  });

  it("keeps every class and colour of the first stylesheet, so pages written for it look right", () => {
    for (const name of ["pots-card", "pots-note", "pots-warn", "pots-row", "pots-badge", "pots-good", "pots-bad", "pots-muted", "pots-num", "pots-secondary", "pots-approve", "pots-comment", "pots-choice", "pots-banner"])
      expect(css, name).toContain(`.${name}`);
    for (const name of ["--pots-bg", "--pots-surface", "--pots-text", "--pots-muted", "--pots-border", "--pots-accent", "--pots-accent-soft", "--pots-code-bg", "--pots-radius", "--pots-font", "--pots-mono"])
      expect(css, name).toContain(`${name}:`);
    for (const selector of ["[data-pots-status]", '[data-state="done"]', '[data-pots-state="done"]', "[data-pots-error]"]) expect(css, selector).toContain(selector);
  });

  it("styles the parts that pots-ui.js draws, and lays a choice's explanation under its label", () => {
    for (const name of ["pots-tabbar", "pots-off", "pots-chart", "pots-hbars", "pots-fill", "pots-mark", "pots-stackbar", "pots-legend", "pots-data", "pots-sort", "pots-hide", "pots-toc", "pots-cols", "pots-stats", "pots-wide", "pots-scroll"])
      expect(css, name).toContain(`.${name}`);
    for (const name of ["pots-tabbar", "pots-off", "pots-chart", "pots-hbars", "pots-fill", "pots-mark", "pots-stackbar", "pots-legend", "pots-data", "pots-sort", "pots-hide", "pots-scroll"]) expect(ui, name).toContain(name);
    // The first stylesheet made a choice a flex row, which squeezed a title and its explanation into columns.
    expect(css).toMatch(/label:has\(> input\[type="radio"\]\)[^{]*\{[^}]*display: block;/);
    expect(css).toMatch(/> :is\(small, \.pots-muted\) \{\s*display: block;/);
  });
});

describe("the page helper", () => {
  /** pots-ui.js run as a browser runs it, before the page has loaded, with only what it touches at once. */
  function loadUi(lang: string) {
    const context: Record<string, unknown> = {
      document: { documentElement: { lang }, readyState: "loading", addEventListener: () => {} },
      Intl,
    };
    context.window = context;
    runInNewContext(ui, context);
    return context.PotsUI as { num: (text: string) => number };
  }

  it("reads numbers as people write them in table cells", () => {
    const { num } = loadUi("en");
    expect(num("€11,200")).toBe(11200);
    expect(num("-3.5 kg")).toBe(-3.5);
    expect(num("约 380 克")).toBe(380);
    expect(num("n/a")).toBeNaN();
    expect(num("−12")).toBe(-12);
    expect(num("12%")).toBe(12);
  });

  it("reads a cell as a number only when all of it is one, with the page's separators", () => {
    const en = loadUi("en").num;
    for (const text of ["Zebra 1", "€1,50", "€1.234,56", "10/5", "14:00", "1,2,3"]) expect(en(text), text).toBeNaN();
    expect(en("1,234,567.5")).toBe(1234567.5);
    const de = loadUi("de").num;
    expect(de("€1,50")).toBe(1.5);
    expect(de("€1.234,56")).toBe(1234.56);
    expect(de("1.5")).toBeNaN();
    expect(loadUi("fr").num("10 000,5 €")).toBe(10000.5);
    expect(loadUi("zh-CN").num("约 1，200 元")).toBe(1200);
  });

  it("starts also when the page's language tag is not valid", () => {
    expect(loadUi("not a language!").num("12")).toBe(12);
  });

  it("keeps nothing in the browser but the light or dark choice, writes no HTML from text, and loads nothing", () => {
    expect(ui).toContain('KEY = "pots-theme"');
    for (const word of ["localStorage", "sessionStorage", "indexedDB", "document.cookie", "innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", "fetch(", "XMLHttpRequest", "import(", "http://", "https://"])
      expect(withoutTheme(ui).replace('"http://www.w3.org/2000/svg"', ""), word).not.toContain(word);
    expect(ui).toContain("textContent");
  });
});
