import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Chrome, chromeEnv, chromePath, kitPage, startChrome } from "./support/chrome.ts";

// The page kit's moving parts (kit/pots-ui.js), its layout (kit/pots.css) and pots.js's answer forms in headless Chrome,
// and the pages skill's screenshot script. Skipped where no Chrome or Chromium is installed.

const path = chromePath();

describe.skipIf(!path)("the page helper in a browser", { timeout: 15_000 }, () => {
  let chrome: Chrome;
  beforeAll(async () => {
    chrome = await startChrome(path!);
  }, 30_000);
  afterAll(async () => {
    await chrome?.stop();
  });

  it("draws a line chart whose values are huge and equal, with a few ticks", async () => {
    const page = await chrome.open(kitPage(""));
    try {
      // 1e16 + 1 is 1e16: a tick step of 1 never moved on.
      const ticks = await page.eval<number>(
        `const t = document.createElement("table");
         t.setAttribute("data-pots-chart", "line");
         t.innerHTML = "<thead><tr><th>Day</th><th>V</th></tr></thead><tbody><tr><td>a</td><td>10000000000000000</td></tr><tr><td>b</td><td>10000000000000000</td></tr></tbody>";
         document.querySelector("main").append(t);
         PotsUI.chart(t);
         document.querySelectorAll(".pots-linebox line").length`,
        2000,
      );
      expect(ticks).toBeGreaterThan(0);
      expect(ticks).toBeLessThanOrEqual(12);
    } finally {
      await page.close();
    }
  });

  it("draws a line chart of 50,000 rows and three series, with a bounded number of points", { timeout: 20_000 }, async () => {
    const page = await chrome.open(kitPage(""));
    try {
      const drawn = await page.eval<{ paths: number; points: number }>(
        `const t = document.createElement("table");
         t.setAttribute("data-pots-chart", "line");
         const rows = [];
         // Values from 0 to 99, and one spike of 1000 in the middle.
         for (let i = 0; i < 50000; i++) rows.push("<tr><td>" + i + "</td><td>" + (i === 25000 ? 1000 : i % 100) + "</td><td>" + (i % 37) + "</td><td>" + (i % 51) + "</td></tr>");
         t.innerHTML = "<thead><tr><th>x</th><th>a</th><th>b</th><th>c</th></tr></thead><tbody>" + rows.join("") + "</tbody>";
         document.querySelector("main").append(t);
         PotsUI.chart(t);
         const paths = [...document.querySelectorAll(".pots-linebox path")];
         ({ paths: paths.length, points: Math.max(...paths.map((p) => p.getAttribute("d").split(/[ML]/).length - 1)) })`,
        10_000,
      );
      expect(drawn.paths).toBe(3);
      expect(drawn.points).toBeLessThanOrEqual(2000);
      // A spike in the middle stays.
      const top = await page.eval<number>(`Math.min(...[...document.querySelector(".pots-linebox path").getAttribute("d").matchAll(/[ML][\\d.]+ ([\\d.]+)/g)].map((m) => +m[1]))`);
      expect(top).toBeLessThan(20);
    } finally {
      await page.close();
    }
  });

  it("sorts a column of text as text, a column of numbers as numbers, and takes data-value first", async () => {
    const page = await chrome.open(
      kitPage(`<table data-pots-sort id="t"><thead><tr><th>Name</th><th>Size</th><th>Price</th><th>Cost</th></tr></thead><tbody>
        <tr><td>Zebra 1</td><td data-value="2">medium</td><td>−12</td><td>€1,50</td></tr>
        <tr><td>Apple 2</td><td data-value="3">large</td><td>5</td><td>€10</td></tr>
        <tr><td>Bear 3</td><td data-value="1">small</td><td>-3</td><td>€2</td></tr></tbody></table>`),
    );
    try {
      const column = async (i: number) => {
        await page.eval(`document.querySelectorAll("#t th button")[${i}].click()`);
        return page.eval<string[]>(`[...document.querySelectorAll("#t tbody tr")].map((r) => r.cells[0].textContent)`);
      };
      expect(await column(0)).toEqual(["Apple 2", "Bear 3", "Zebra 1"]);
      expect(await column(1)).toEqual(["Bear 3", "Zebra 1", "Apple 2"]);
      // −12 is negative.
      expect(await column(2)).toEqual(["Zebra 1", "Bear 3", "Apple 2"]);
      // On an English page "€1,50" is not a number (it was 150), so the column sorts as text: "€1,50", "€2", "€10".
      expect(await column(3)).toEqual(["Zebra 1", "Bear 3", "Apple 2"]);
    } finally {
      await page.close();
    }
  });

  it("reads numbers with the page's decimal comma", async () => {
    const page = await chrome.open(
      kitPage(
        `<table data-pots-chart="bar" data-max="2000"><thead><tr><th>Ort</th><th>Kosten</th></tr></thead><tbody>
          <tr><td>A</td><td>€1.234,56</td></tr><tr><td>B</td><td>€1,50</td></tr><tr><td>C</td><td data-value="500">fünfhundert</td></tr></tbody></table>`,
        { lang: "de" },
      ),
    );
    try {
      const widths = await page.eval<string[]>(`[...document.querySelectorAll(".pots-fill")].map((f) => f.style.getPropertyValue("--v"))`);
      expect(widths).toEqual([`${((1234.56 / 2000) * 100).toFixed(2)}%`, "0.07%", "25.00%"]);
    } finally {
      await page.close();
    }
  });

  it("opens the tab with an empty required field when the form is sent, and focuses the field", async () => {
    const page = await chrome.open(
      kitPage(`<form id="f"><div data-pots-tabs>
        <section data-tab="One"><input name="a" value="x"></section>
        <section data-tab="Two"><input name="b" id="b" required></section>
      </div><button>Send</button></form>`),
    );
    try {
      const after = await page.eval<{ hidden: boolean; focused: string; sent: boolean }>(
        `let sent = false;
         document.getElementById("f").addEventListener("submit", (e) => { e.preventDefault(); sent = true; });
         document.querySelector("#f > button").click();
         ({ hidden: document.getElementById("b").closest("section").classList.contains("pots-off"), focused: document.activeElement.id, sent })`,
      );
      expect(after).toEqual({ hidden: false, focused: "b", sent: false });
    } finally {
      await page.close();
    }
  });

  it("does each part once, when the helper is loaded twice or a part is called again", async () => {
    const page = await chrome.open(
      kitPage(
        `<table data-pots-chart="bar" id="c"><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>x</td><td>1</td></tr></tbody></table>
         <div data-pots-tabs id="tabs"><section data-tab="One">1</section><section data-tab="Two">2</section></div>
         <table data-pots-sort id="t"><thead><tr><th>N</th></tr></thead><tbody><tr><td>2</td></tr><tr><td>1</td></tr><tr><td>3</td></tr></tbody></table>`,
        { scripts: 2 },
      ),
    );
    try {
      const seen = await page.eval<{ charts: number; tabbars: number; buttons: number; order: string[] }>(
        `PotsUI.chart(document.getElementById("c"));
         PotsUI.tabs(document.getElementById("tabs"));
         PotsUI.sortable(document.getElementById("t"));
         document.querySelector("#t th button").click();
         ({ charts: document.querySelectorAll(".pots-chart").length, tabbars: document.querySelectorAll(".pots-tabbar").length,
            buttons: document.querySelectorAll("#t th button").length, order: [...document.querySelectorAll("#t td")].map((d) => d.textContent) })`,
      );
      expect(seen).toEqual({ charts: 1, tabbars: 1, buttons: 1, order: ["1", "2", "3"] });
    } finally {
      await page.close();
    }
  });

  it("keeps going past a chart with an empty head and a filter with a bad selector", async () => {
    const page = await chrome.open(
      kitPage(`<table data-pots-chart="line" id="c"><thead></thead><tbody><tr><td>a</td><td>1</td></tr><tr><td>b</td><td>2</td></tr></tbody></table>
        <input data-pots-filter="#">
        <div data-pots-tabs><section data-tab="One">1</section><section data-tab="Two">2</section></div>
        <table data-pots-sort><thead><tr><th>N</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>`),
    );
    try {
      const seen = await page.eval<{ chart: boolean; tabs: number; sort: number }>(
        `({ chart: !!document.querySelector(".pots-chart svg"), tabs: document.querySelectorAll(".pots-tabbar").length, sort: document.querySelectorAll(".pots-sort").length })`,
      );
      expect(seen).toEqual({ chart: true, tabs: 1, sort: 1 });
    } finally {
      await page.close();
    }
  });

  it("leaves a chart's table as it was when the chart fails", async () => {
    const page = await chrome.open(kitPage(""));
    try {
      const seen = await page.eval<{ figures: number; parent: string }>(
        `const t = document.createElement("table");
         t.setAttribute("data-pots-chart", "bar");
         t.innerHTML = "<tbody><tr><td>a</td><td>1</td></tr></tbody>";
         document.querySelector("main").append(t);
         // A page script broke something the chart needs.
         t.setAttribute("data-marks", "1 a");
         const keep = String.prototype.split;
         String.prototype.split = () => { throw new Error("broken"); };
         try { PotsUI.chart(t); } catch {} finally { String.prototype.split = keep; }
         ({ figures: document.querySelectorAll("figure").length, parent: t.parentElement.tagName })`,
      );
      expect(seen).toEqual({ figures: 0, parent: "MAIN" });
    } finally {
      await page.close();
    }
  });

  it("names each tab panel by its tab, lets the keyboard reach a text panel, and follows the reading direction", async () => {
    const page = await chrome.open(
      kitPage(`<div data-pots-tabs><section data-tab="One">first</section><section data-tab="Two">second</section><section data-tab="Three"><a href="#">link</a></section></div>`, { dir: "rtl" }),
    );
    try {
      const a11y = await page.eval<{ named: boolean[]; tabindex: (string | null)[] }>(
        `const panels = [...document.querySelectorAll("[role=tabpanel]")];
         ({ named: panels.map((p) => document.getElementById(p.getAttribute("aria-labelledby"))?.getAttribute("aria-controls") === p.id),
            tabindex: panels.map((p) => p.getAttribute("tabindex")) })`,
      );
      expect(a11y).toEqual({ named: [true, true, true], tabindex: ["0", "0", null] });
      await page.eval(`document.querySelector("[role=tab]").focus()`);
      // Right to left, the next tab is on the left.
      await page.key("ArrowLeft", "ArrowLeft", 37);
      expect(await page.eval(`document.activeElement.textContent`)).toBe("Two");
      await page.key("ArrowRight", "ArrowRight", 39);
      expect(await page.eval(`document.activeElement.textContent`)).toBe("One");
    } finally {
      await page.close();
    }
  });

  it("moves the contents row without animation when the reader asks for reduced motion", async () => {
    const sections = Array.from({ length: 10 }, (_, i) => `<h2 id="s${i}">Section number ${i}</h2><p style="height:600px">text</p>`).join("");
    const links = Array.from({ length: 10 }, (_, i) => `<a href="#s${i}">Section number ${i}</a>`).join(" ");
    const page = await chrome.open(kitPage(`<nav class="pots-toc">${links}</nav>${sections}`), {
      width: 390,
      media: { "prefers-reduced-motion": "reduce" },
      before: `window.__behaviors = []; const keep = Element.prototype.scrollTo;
        Element.prototype.scrollTo = function (o) { window.__behaviors.push(o && o.behavior); return keep.apply(this, arguments); };`,
    });
    try {
      const behaviors = await page.eval<string[]>(
        `document.getElementById("s7").scrollIntoView();
         new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(window.__behaviors))))`,
      );
      expect(behaviors.length).toBeGreaterThan(0);
      expect(behaviors).not.toContain("smooth");
    } finally {
      await page.close();
    }
  });

  it("keeps a reference line's name on a phone's screen at the end of the scale", async () => {
    const page = await chrome.open(
      kitPage(`<table data-pots-chart="bar" data-marks="100 Budget; 50 Half; 0 Start"><thead><tr><th>A</th><th>B</th></tr></thead>
        <tbody><tr><td>x</td><td>60</td></tr><tr><td>y</td><td>90</td></tr></tbody></table>`),
      { width: 390 },
    );
    try {
      const seen = await page.eval<{ scroll: number; inner: number; track: DOMRect; names: DOMRect[]; lines: DOMRect[] }>(
        `const text = (e) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect().toJSON(); };
         ({ scroll: document.documentElement.scrollWidth, inner: innerWidth,
            track: document.querySelector(".pots-marks .pots-track").getBoundingClientRect().toJSON(),
            names: [...document.querySelectorAll(".pots-marks .pots-track > span")].map(text),
            lines: [...document.querySelectorAll("li:not(.pots-marks) .pots-mark")].slice(0, 3).map((m) => m.getBoundingClientRect().toJSON()) })`,
      );
      expect(seen.scroll).toBe(seen.inner);
      const [end, middle, start] = seen.names;
      // At the ends, inside the bar; in the middle, centred over its line.
      expect(end!.right).toBeLessThanOrEqual(seen.track.right + 0.5);
      expect(start!.left).toBeGreaterThanOrEqual(seen.track.left - 0.5);
      expect(Math.abs((middle!.left + middle!.right) / 2 - seen.lines[1]!.left)).toBeLessThan(2);
    } finally {
      await page.close();
    }
  });

  it("lays phone tabs in columns out in one column while the tabs show", async () => {
    const page = await chrome.open(
      kitPage(`<div class="pots-cols pots-wide" data-pots-tabs="phone">
        <section data-tab="Thu"><h3>Thursday</h3><p>Flights arrive</p></section>
        <section data-tab="Fri"><h3>Friday</h3><p>Planning</p></section></div>`),
      { width: 700 },
    );
    try {
      const seen = await page.eval<{ bar: number; panel: number; tabsShown: boolean }>(
        `const bar = document.querySelector(".pots-tabbar"), panel = document.querySelector("[role=tabpanel]:not(.pots-off)");
         ({ bar: bar.getBoundingClientRect().left, panel: panel.getBoundingClientRect().left, tabsShown: getComputedStyle(bar).display !== "none" })`,
      );
      expect(seen.tabsShown).toBe(true);
      expect(seen.panel).toBe(seen.bar);
    } finally {
      await page.close();
    }
  });
  it("puts no gap between the tabs and their panel on a phone", async () => {
    const page = await chrome.open(
      kitPage(`<section><h2>Plan</h2><div data-pots-tabs><section data-tab="One">first</section><section data-tab="Two">second</section></div></section>`),
      { width: 390 },
    );
    try {
      const top = await page.eval<string>(`getComputedStyle(document.querySelector("[role=tabpanel]:not(.pots-off)")).marginTop`);
      expect(top).toBe("0px");
    } finally {
      await page.close();
    }
  });

  it("draws a fork's line from the first lane's middle to the last one's, for 2 to 5 lanes, either way round", async () => {
    for (const dir of ["ltr", "rtl"]) {
      for (let n = 2; n <= 5; n++) {
        const lanes = Array.from({ length: n }, (_, i) => `<div class="pots-lane"><h4>Way ${i + 1}</h4><div class="pots-node">Step</div></div>`).join("");
        const page = await chrome.open(kitPage(`<div class="pots-flow"><div class="pots-node">Start</div><div class="pots-lanes">${lanes}</div></div>`, { dir }), { width: 1200 });
        try {
          const seen = await page.eval<{ line: [number, number]; middles: number[] }>(
            `const lanes = [...document.querySelectorAll(".pots-lane")];
             const middles = lanes.map((l) => { const r = l.getBoundingClientRect(); return (r.left + r.right) / 2; });
             // The line is the union of each lane's ::before.
             const parts = lanes.map((l) => { const r = l.getBoundingClientRect(), s = getComputedStyle(l, "::before"); return s.content === "none" ? null : [r.left + parseFloat(s.left), r.right - parseFloat(s.right)]; }).filter(Boolean);
             ({ line: [Math.min(...parts.map((p) => p[0])), Math.max(...parts.map((p) => p[1]))], middles })`,
          );
          expect(Math.abs(seen.line[0] - Math.min(...seen.middles))).toBeLessThan(1);
          expect(Math.abs(seen.line[1] - Math.max(...seen.middles))).toBeLessThan(1);
        } finally {
          await page.close();
        }
      }
    }
  });

  it("gives a light and dark switch that wins over the system, is kept for other pages, and is forgotten when it is the system's", async () => {
    const dark = { "prefers-color-scheme": "dark" };
    const state = `({ bg: getComputedStyle(document.body).backgroundColor, theme: document.documentElement.getAttribute("data-pots-theme"),
      kept: localStorage.getItem("pots-theme"), buttons: document.querySelectorAll(".pots-theme").length,
      icon: document.querySelector(".pots-theme")?.getAttribute("data-icon"), pressed: document.querySelector(".pots-theme")?.getAttribute("aria-pressed") })`;
    // pots.js and pots-ui.js together make one switch.
    const both = kitPage("<p>Hi</p>").replace("</head>", '<script src="../../__pots/kit/pots.js" defer></script></head>');
    let page = await chrome.open(both, { media: dark });
    try {
      await page.eval("localStorage.clear()");
      expect(await page.eval(state)).toEqual({ bg: "rgb(12, 13, 15)", theme: null, kept: null, buttons: 1, icon: "sun", pressed: "true" });
      expect(await page.eval(`document.querySelector(".pots-theme").click(); ${state}`)).toEqual({
        bg: "rgb(255, 255, 255)", theme: "light", kept: "light", buttons: 1, icon: "moon", pressed: "false",
      });
    } finally {
      await page.close();
    }
    // Another page of the host starts light; back to dark is the system's own choice, so nothing is kept.
    page = await chrome.open(kitPage("<p>Hi</p>"), { media: dark });
    try {
      expect(await page.eval(state)).toMatchObject({ bg: "rgb(255, 255, 255)", theme: "light", icon: "moon" });
      expect(await page.eval(`document.querySelector(".pots-theme").click(); ${state}`)).toMatchObject({
        bg: "rgb(12, 13, 15)", theme: null, kept: null, icon: "sun",
      });
    } finally {
      await page.eval("localStorage.clear()");
      await page.close();
    }
    // A page with one look gets no switch, and keeps its colour scheme also when the reader chose dark on another page:
    // dark on a page that set only dark text would hide it.
    page = await chrome.open('<!doctype html><html><head><script src="../../__pots/kit/pots.js"></script></head><body><p>Hi</p></body></html>', {
      media: { "prefers-color-scheme": "light" },
      before: `localStorage.setItem("pots-theme", "dark")`,
    });
    try {
      expect(await page.eval(`({ buttons: document.querySelectorAll(".pots-theme").length, scheme: document.documentElement.style.colorScheme, computed: getComputedStyle(document.documentElement).colorScheme })`)).toEqual({
        buttons: 0, scheme: "", computed: "normal",
      });
    } finally {
      await page.eval("localStorage.clear()");
      await page.close();
    }
  });

  it("gives a page with CSS of its own and both looks the switch, with its own icons and a plain look the page can change", async () => {
    const own = (head: string) =>
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>:root { color-scheme: light dark; } body { margin: 0; background: light-dark(#fafaf7, #101010); color: light-dark(#222, #eee); } ${head}</style>` +
      `<script src="../../__pots/kit/pots.js" defer></script></head><body><p>Hi</p></body></html>`;
    const state = `(() => { const b = document.querySelector(".pots-theme"), s = b && getComputedStyle(b);
      return { bg: getComputedStyle(document.body).backgroundColor, scheme: document.documentElement.style.colorScheme, buttons: document.querySelectorAll(".pots-theme").length,
        icon: b?.querySelector("svg circle") ? "sun" : b?.querySelector("svg path") ? "moon" : null, kitIcon: b?.getAttribute("data-icon") ?? null,
        position: s?.position, top: s?.top, width: s?.width, colour: s?.color }; })()`;
    let page = await chrome.open(own(""), { media: { "prefers-color-scheme": "light" } });
    try {
      await page.eval("localStorage.clear()");
      expect(await page.eval(state)).toEqual({ bg: "rgb(250, 250, 247)", scheme: "", buttons: 1, icon: "moon", kitIcon: null, position: "absolute", top: "8px", width: "32px", colour: "rgb(34, 34, 34)" });
      // The choice sets color-scheme on <html>, so the page's light-dark() colours follow it.
      expect(await page.eval(`document.querySelector(".pots-theme").click(); ${state}`)).toMatchObject({ bg: "rgb(16, 16, 16)", scheme: "dark", icon: "sun", colour: "rgb(238, 238, 238)" });
      expect(await page.eval(`document.querySelector(".pots-theme").click(); ${state}`)).toMatchObject({ bg: "rgb(250, 250, 247)", scheme: "", icon: "moon" });
    } finally {
      await page.eval("localStorage.clear()");
      await page.close();
    }
    // The page's own rule for the switch wins over its plain look; pots-ui.js alone makes the same switch.
    page = await chrome.open(own(".pots-theme { top: 40px; width: 44px; }").replace("pots.js", "pots-ui.js"));
    try {
      expect(await page.eval(state)).toMatchObject({ buttons: 1, icon: "moon", position: "absolute", top: "40px", width: "44px" });
    } finally {
      await page.close();
    }
  });
});

describe.skipIf(!path)("the answer forms of pots.js in a browser", { timeout: 20_000 }, () => {
  let chrome: Chrome;
  beforeAll(async () => {
    chrome = await startChrome(path!);
  }, 30_000);
  afterAll(async () => {
    await chrome?.stop();
  });

  /** A page with CSS of its own and pots.js, and a form of four questions. */
  const formPage = ({ lang = "en", css = "", between = "", script = "" } = {}) =>
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>body { margin: 0; font: 16px/1.5 sans-serif; } main { padding: 16px; } fieldset, section, label { display: block; margin: 0 0 16px; } ${css}</style>
<script src="../../__pots/kit/pots.js" defer></script></head><body><main><h1>Plan</h1>
<form data-pots data-pots-done="Thanks">
  <fieldset data-pots-question="target"><legend>Where first?</legend>
    <label><input type="radio" name="target" value="test" required> Test</label>
    <label><input type="radio" name="target" value="prod"> Production</label></fieldset>${between}
  <fieldset data-pots-question="notify"><legend>Who?</legend>
    <label><input type="checkbox" name="notify" value="support" checked> Support</label>
    <label><input type="checkbox" name="notify" value="sales"> Sales</label></fieldset>${between}
  <section data-pots-question="step"><h2>Migrate</h2>
    <select name="when"><option value="">Choose…</option><option value="now">Now</option><option value="later">Later</option></select>
    <details><summary>Comment</summary><textarea name="step-comment" data-pots-comment></textarea></details></section>
  <label data-pots-question="pin">PIN <input type="password" name="pin"></label>
  <button type="submit">Send</button>
</form>${script}</main></body></html>`;
  /** Sets a field's value as typing does. */
  const set = (selector: string, value: string) =>
    `(() => { const f = document.querySelector(${JSON.stringify(selector)}); f.value = ${JSON.stringify(value)}; f.dispatchEvent(new Event("input", { bubbles: true })); f.dispatchEvent(new Event("change", { bubbles: true })); })()`;
  /** Waits in the page until the expression is true, at most 3 seconds. */
  const until = (expression: string) =>
    `(async () => { for (let i = 0; i < 60; i++) { if (${expression}) return true; await new Promise((r) => setTimeout(r, 50)); } throw new Error("never: " + ${JSON.stringify(expression)}); })()`;
  const drafts = `Object.keys(localStorage).filter((k) => k.startsWith("pots-draft:"))`;
  const bar = `(() => { const b = document.querySelector(".pots-partial"), r = b.getBoundingClientRect(), s = getComputedStyle(b);
    return { shown: !b.hidden && r.height > 0, text: b.querySelector(".pots-partial-status").textContent, disabled: b.querySelector("button").disabled,
      inView: r.top >= 0 && r.bottom <= innerHeight, nearBottom: innerHeight - r.bottom < 60, position: s.position,
      sent: [...document.querySelectorAll("[data-pots-sent]")].map((q) => q.getAttribute("data-pots-question") + " " + q.getAttribute("data-pots-sent")) }; })()`;

  it("keeps what a person filled per link, encrypted, puts it back after a reload, and deletes it when all is sent", async () => {
    // A script of the page's own hears the draft come back as it hears typing.
    const html = formPage({ script: `<script>window.heard = 0; document.addEventListener("change", () => window.heard++);</script>` });
    let page = await chrome.open(html, { width: 390 });
    const url = await page.eval<string>("location.href");
    try {
      await page.eval("localStorage.clear()");
      await page.eval(`document.querySelector('input[value="prod"]').click(); document.querySelector('input[value="support"]').click()`);
      await page.eval(set('select[name="when"]', "later"));
      await page.eval(set('textarea[name="step-comment"]', "Try it on test first"));
      await page.eval(set('input[name="pin"]', "4711"));
      await page.eval(until(`${drafts}.length === 1 && localStorage.getItem(${drafts}[0]).length > 100`));
      // Other pages of the host share the browser's storage: they see a name and a sealed value, not the answers or the link.
      const kept = await page.eval<{ name: string; value: string }>(`({ name: ${drafts}[0], value: localStorage.getItem(${drafts}[0]) })`);
      expect(kept.name).toMatch(/^pots-draft:[0-9a-f]{32}$/);
      expect(Object.keys(JSON.parse(kept.value)).sort()).toEqual(["at", "data", "iv"]);
      for (const text of ["prod", "later", "Try it", "4711", new URL(url).pathname]) expect(kept.value, text).not.toContain(text);

      await page.reload();
      await page.eval(until(`document.querySelector('input[value="prod"]').checked`));
      expect(
        await page.eval(`({ support: document.querySelector('input[value="support"]').checked, when: document.querySelector('select').value,
          comment: document.querySelector("textarea").value, open: document.querySelector("details").open, pin: document.querySelector('input[name="pin"]').value, heard: window.heard > 0 })`),
      ).toEqual({ support: false, when: "later", comment: "Try it on test first", open: true, pin: "", heard: true });
    } finally {
      await page.close();
    }

    // Another tab of the same link has the draft; another link to the same page has its own.
    page = await chrome.openUrl(url, { width: 390 });
    const other = await chrome.open(html, { width: 390 });
    try {
      await page.eval(until(`document.querySelector('input[value="prod"]').checked`));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await other.eval(`document.querySelector('input[value="prod"]').checked || document.querySelector("textarea").value`)).toBe("");
      // All of it sent: the draft goes, and a reload gives the form as the page wrote it.
      const before = chrome.submitted.length;
      await page.eval(`document.querySelector('button[type="submit"]').click()`);
      await page.eval(until(`document.querySelector("form").getAttribute("data-pots-state") === "done"`));
      const sent = chrome.submitted.slice(before);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.body.partial).toBeUndefined();
      expect(sent[0]!.body.answers.step).toEqual({ question: "Migrate", answer: { value: "later", label: "Later" }, comment: "Try it on test first" });
      expect(await page.eval(drafts)).toEqual([]);
      await page.reload();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await page.eval(`document.querySelector('input[value="prod"]').checked || document.querySelector("textarea").value`)).toBe("");
    } finally {
      await page.close();
      await other.close();
    }
  });

  it("keeps a draft per page file, so two answer pages under one link do not share theirs", async () => {
    const html = formPage({});
    const first = await chrome.open(html, { width: 390 });
    const url = await first.eval<string>("location.href");
    const second = await chrome.openUrl(chrome.serveFile(url, "other.html", html), { width: 390 });
    try {
      await first.eval("localStorage.clear()");
      await first.eval(`document.querySelector('input[value="prod"]').click()`);
      await first.eval(until(`${drafts}.length === 1`));
      await second.reload();
      await new Promise((resolve) => setTimeout(resolve, 300));
      // The other page neither shows the first one's draft nor drops it.
      expect(await second.eval(`document.querySelector('input[value="prod"]').checked`)).toBe(false);
      expect(await second.eval(`${drafts}.length`)).toBe(1);
      await second.eval(`document.querySelector('input[value="test"]').click()`);
      await second.eval(until(`${drafts}.length === 2`));
      await first.reload();
      await first.eval(until(`document.querySelector('input[value="prod"]').checked`));
    } finally {
      await first.close();
      await second.close();
    }
  });

  it("keeps one draft for one page file, however its name is encoded in the address", async () => {
    const html = formPage({});
    const page = await chrome.open(html, { width: 390 });
    const url = await page.eval<string>("location.href");
    await page.close();
    const plain = await chrome.openUrl(chrome.serveFile(url, "Q&A.html", html), { width: 390 });
    try {
      await plain.eval("localStorage.clear()");
      await plain.eval(`document.querySelector('input[value="prod"]').click()`);
      await plain.eval(until(`${drafts}.length === 1`));
    } finally {
      await plain.close();
    }
    // The same file, its name encoded as another link to it may have it.
    const encoded = await chrome.openUrl(chrome.serveFile(url, "Q%26A.html", html), { width: 390 });
    try {
      await encoded.eval(until(`document.querySelector('input[value="prod"]').checked`));
    } finally {
      await encoded.close();
    }
  });

  it("sends what is filled from a bar that stays in view as a partial answer, marks what Pots has, and sends a changed answer again", async () => {
    const page = await chrome.open(formPage({ between: '<div style="height: 900px">Read this first.</div>' }), { width: 390, height: 700 });
    try {
      await page.eval("localStorage.clear()");
      // Nothing filled: no bar yet.
      expect(await page.eval(bar)).toMatchObject({ shown: false });
      await page.eval(`document.querySelector('input[value="test"]').click()`);
      await page.eval(until(`!document.querySelector(".pots-partial").hidden`));
      expect(await page.eval(bar)).toEqual({ shown: true, text: "1/4 filled", disabled: false, inView: true, nearBottom: true, position: "sticky", sent: [] });
      // Further down the form, it is still at the bottom of the screen.
      await page.eval("scrollTo(0, 1200)");
      expect(await page.eval(bar)).toMatchObject({ inView: true, nearBottom: true });

      let before = chrome.submitted.length;
      await page.eval(`document.querySelector(".pots-partial button").click()`);
      await page.eval(until(`document.querySelector("[data-pots-sent]")`));
      expect(chrome.submitted.slice(before).map((each) => each.body)).toEqual([
        { submission: expect.stringMatching(/^[0-9a-f]{32}$/), version: "v1", partial: true, answers: { target: { question: "Where first?", answer: { value: "test", label: "Test" } } } },
      ]);
      expect(await page.eval(bar)).toMatchObject({ text: "1/4 filled · 1 sent", disabled: true, sent: ["target ✓ Sent"] });

      // A changed answer is not what Pots has: its mark goes, and the next send takes it with the new ones.
      await page.eval(`document.querySelector('input[value="prod"]').click()`);
      await page.eval(set("textarea", "Check the backup"));
      await page.eval(until(`!document.querySelector(".pots-partial button").disabled`));
      expect(await page.eval(bar)).toMatchObject({ text: "2/4 filled", sent: [] });
      before = chrome.submitted.length;
      await page.eval(`document.querySelector(".pots-partial button").click()`);
      await page.eval(until(`document.querySelectorAll("[data-pots-sent]").length === 2`));
      expect(Object.keys(chrome.submitted[before]!.body.answers)).toEqual(["target", "step"]);

      // What was sent is part of the draft.
      await page.reload();
      await page.eval(until(`document.querySelectorAll("[data-pots-sent]").length === 2`));
      expect(await page.eval(bar)).toMatchObject({ text: "2/4 filled · 2 sent", disabled: true });

      // A send Pots refused says so in the bar, and can be tried again.
      chrome.answerWith(400);
      await page.eval(`document.querySelector('input[value="sales"]').click()`);
      await page.eval(until(`!document.querySelector(".pots-partial button").disabled`));
      await page.eval(`document.querySelector(".pots-partial button").click()`);
      await page.eval(until(`document.querySelector(".pots-partial-status").textContent === "Not sent (400)"`));
      expect(await page.eval(bar)).toMatchObject({ disabled: false, sent: ["target ✓ Sent", "step ✓ Sent"] });
      chrome.answerWith(200);

      // The full send takes everything, and the bar and the marks go.
      before = chrome.submitted.length;
      await page.eval(`document.querySelector('button[type="submit"]').click()`);
      await page.eval(until(`document.querySelector("form").getAttribute("data-pots-state") === "done"`));
      expect(Object.keys(chrome.submitted[before]!.body.answers)).toEqual(["target", "notify", "step", "pin"]);
      expect(chrome.submitted[before]!.body.partial).toBeUndefined();
      expect(await page.eval(bar)).toMatchObject({ shown: false, sent: [] });
    } finally {
      chrome.answerWith(200);
      await page.close();
    }
  });

  it("gives the bar a plain look and words of the page's language that the page can change, and fixes it to the screen where sticky would not follow", async () => {
    let page = await chrome.open(formPage({ lang: "zh-CN", css: ".pots-partial { bottom: 40px; }" }), { width: 390 });
    try {
      await page.eval(`document.querySelector('input[value="test"]').click()`);
      await page.eval(until(`!document.querySelector(".pots-partial").hidden`));
      expect(await page.eval(`(() => { const b = document.querySelector(".pots-partial"); return [b.textContent, getComputedStyle(b).bottom, getComputedStyle(b).position]; })()`)).toEqual([
        "已填 1/4先发已填的",
        "40px",
        "sticky",
      ]);
    } finally {
      await page.eval("localStorage.clear()");
      await page.close();
    }
    // overflow-x: hidden on both html and body makes the body a box that clips and does not scroll: sticky stays put.
    page = await chrome.open(formPage({ css: "html, body { overflow-x: hidden; }", between: '<div style="height: 900px"></div>' }), { width: 390, height: 700 });
    try {
      await page.eval(`document.querySelector('input[value="test"]').click()`);
      await page.eval(until(`!document.querySelector(".pots-partial").hidden`));
      expect(await page.eval(bar)).toMatchObject({ shown: true, position: "fixed", inView: true, nearBottom: true });
      // Past the end of the form, it goes.
      await page.eval(`document.body.insertAdjacentHTML("beforeend", '<div style="height: 1500px"></div>'); document.querySelector('button[type="submit"]').scrollIntoView({ block: "start" })`);
      await page.eval(until(`document.querySelector(".pots-partial").hidden`));
    } finally {
      await page.eval("localStorage.clear()");
      await page.close();
    }
    // One question has no part to send first.
    page = await chrome.open(`<!doctype html><html><head><script src="../../__pots/kit/pots.js"></script></head><body><form data-pots><label data-pots-question="a">A <input name="a"></label><button>Send</button></form></body></html>`);
    try {
      await page.eval(set('input[name="a"]', "x"));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await page.eval(`document.querySelectorAll(".pots-partial").length`)).toBe(0);
    } finally {
      await page.eval("localStorage.clear()");
      await page.close();
    }
  });
});

describe.skipIf(!path)("the pages skill's screenshot script", () => {
  let chrome: Chrome;
  const out = mkdtempSync(join(tmpdir(), "pots-shot-"));
  beforeAll(async () => {
    chrome = await startChrome(path!);
  }, 30_000);
  afterAll(async () => {
    await chrome?.stop();
    rmSync(out, { recursive: true, force: true });
  });

  it("takes a phone-width page at that width, not a crop of a wider one", async () => {
    const url = chrome.serve(kitPage(`<p id="w">width</p><script>document.getElementById("w").textContent = innerWidth;</script>`));
    const png = join(out, "phone.png");
    // Not spawnSync: the page comes from this process.
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(process.execPath, [fileURLToPath(new URL("../skills/pages/shot.mjs", import.meta.url)), url, "390", png, "dark"], { env: { ...chromeEnv(), CHROME: path }, timeout: 30_000 }, (error, out, err) =>
        error ? reject(new Error(`${error.message}\n${err}`)) : resolve(out),
      ),
    );
    const report = JSON.parse(stdout);
    expect(report).toMatchObject({ width: 390, innerWidth: 390, scrollsSideways: false, errors: [] });
    // The PNG's width, from its header.
    expect(readFileSync(png).readUInt32BE(16)).toBe(390);
  }, 40_000);

  it("takes a page taller than 16000px in parts that cover all of it", async () => {
    const url = chrome.serve(kitPage(`<div style="height: 26600px"></div>`));
    const png = join(out, "long.png");
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(process.execPath, [fileURLToPath(new URL("../skills/pages/shot.mjs", import.meta.url)), url, "390", png], { env: { ...chromeEnv(), CHROME: path }, timeout: 30_000 }, (error, out, err) =>
        error ? reject(new Error(`${error.message}\n${err}`)) : resolve(out),
      ),
    );
    const report = JSON.parse(stdout);
    expect(report.files).toEqual([png, join(out, "long-2.png")]);
    // The heights, from the PNG headers, add up to the page's.
    const heights = report.files.map((f: string) => readFileSync(f).readUInt32BE(20));
    expect(heights[0]).toBe(16000);
    expect(heights[0] + heights[1]).toBe(report.height);
  }, 40_000);
});
