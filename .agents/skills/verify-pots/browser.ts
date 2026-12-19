// Run one journey, a Playwright script, in each browser engine against a run's pages. Each engine gets its own
// context with a video, and every request that is not a GET is logged with its status. The journal hides link tokens.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { environment, evidenceFile, fail, type Flags, type Run } from "./lib.ts";

export interface Journey {
  readonly page: Page;
  readonly context: BrowserContext;
  /** chrome, firefox or webkit. */
  readonly engine: string;
  readonly run: Run;
  /** A new local setup page link from the run's gateway. */
  readonly setupLink: () => Promise<string>;
  /** A screenshot into this engine's evidence. */
  readonly shot: (name: string) => Promise<void>;
  /** A line in this engine's journal.jsonl. */
  readonly note: (data: Record<string, unknown>) => void;
}

const ENGINES = ["chrome", "firefox", "webkit"];

/** A page link's token, as in /s/<token>, ?link=<token> or #<token>, while the run's gateway still answers it. */
const hide = (text: string) => text.replace(/(?<=[/=#])[\w-]{16,}/g, "[link]");

export async function browse(run: Run, journeyFile: string | undefined, flags: Flags, setupLink: () => Promise<string>): Promise<void> {
  if (!journeyFile) fail("browser <id> <journey.ts> [--engines chrome,firefox,webkit] [--width px] [--height px]");
  // The options name folders of the evidence: all of them are checked before anything is made.
  const engines = (flags.one("engines") ?? "chrome,firefox,webkit").split(",");
  const unknown = engines.filter((engine) => !ENGINES.includes(engine));
  if (unknown.length) fail(`unknown engine ${unknown.join(", ")}: ${ENGINES.join(", ")}`);
  const viewport = { width: Number(flags.one("width") ?? 1280), height: Number(flags.one("height") ?? 800) };
  if (![viewport.width, viewport.height].every((size) => Number.isInteger(size) && size > 0)) fail("--width and --height are whole numbers of pixels");
  const journey = (await import(pathToFileURL(resolve(journeyFile)).href)) as { default: (journey: Journey) => Promise<void> };
  const playwright = await import("playwright-core");
  const results: Record<string, unknown>[] = [];
  for (const engine of engines) {
    const dir = join(run.evidence, "browser", `${engine}-${viewport.width}`);
    mkdirSync(dir, { recursive: true });
    const journal = join(dir, "journal.jsonl");
    const note = (data: Record<string, unknown>) => appendFileSync(journal, `${hide(JSON.stringify({ at: new Date().toISOString(), ...data }))}\n`);
    let browser: Browser | undefined;
    try {
      // Chrome is the installed Google Chrome; Firefox and WebKit are Playwright's builds.
      const chrome = ["/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync);
      const env = Object.fromEntries(Object.entries(environment(run)).filter((pair): pair is [string, string] => pair[1] !== undefined));
      browser = engine === "chrome" ? await playwright.chromium.launch({ headless: true, env, ...(chrome ? { executablePath: chrome } : {}) }) : await playwright[engine as "firefox" | "webkit"].launch({ headless: true, env });
      const context = await browser.newContext({ viewport, locale: "en-US", recordVideo: { dir, size: viewport } });
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      page.on("response", (response) => {
        const req = response.request();
        if (req.method() !== "GET") note({ request: `${req.method()} ${req.url()}`, status: response.status(), origin: req.headers().origin ?? "(none)" });
      });
      note({ engine, version: browser.version(), viewport });
      await journey.default({ page, context, engine, run, setupLink, note, shot: async (name) => void (await page.screenshot({ path: evidenceFile(run, join(dir, `${name}.png`)), fullPage: flags.has("full-page") })) });
      await context.close();
      results.push({ engine, version: browser.version(), ok: true });
    } catch (error) {
      note({ error: String(error) });
      results.push({ engine, ok: false, error: String(error).split("\n")[0] });
    } finally {
      await browser?.close();
    }
  }
  writeFileSync(join(run.evidence, "browser", `summary-${viewport.width}.json`), hide(JSON.stringify(results, null, 2)));
  for (const result of results) console.log(JSON.stringify(result));
  if (results.some((result) => !result.ok)) process.exitCode = 1;
}
