import { connect } from "node:net";
import { pipeline } from "node:stream";
import { expect, it, onTestFinished, vi } from "vitest";
import { createWebSocketStream, WebSocketServer } from "ws";
import type { Language } from "../src/core/language.ts";
import { renderDesktopPage } from "../src/pages/desktop-page.ts";
import { chromePath, startChrome } from "./support/chrome.ts";
import { FakeVnc, SECURITY_NONE } from "./support/vnc.ts";

const path = chromePath();

async function serveDesktop(resizable = false, area: [number, number, number, number] = [3750, 1305, 180, 26], lang: Language = "en") {
  const chrome = await startChrome(path!);
  onTestFinished(() => chrome.stop());
  const size = resizable ? { width: 1280, height: 800 } : { width: 5120, height: 2003 };
  const displays = resizable ? undefined : [{ x: 0, y: 339, width: 2560, height: 1664 }, { x: 2560, y: 0, width: 2560, height: 1440 }];
  const vnc = await FakeVnc.start({ ...size, resizable, security: [SECURITY_NONE] });
  onTestFinished(() => vnc.close());
  const ws = new WebSocketServer({ server: chrome.server });
  onTestFinished(() => ws.close());
  ws.on("connection", (socket) => {
    const stream = createWebSocketStream(socket);
    pipeline(stream, connect(vnc.port, "127.0.0.1"), stream, () => socket.terminate());
  });
  const now = Date.now();
  const link = { state: "open" as const, mine: false, now, expires: now + 900_000, resizable, size: null };
  const html = renderDesktopPage(
    { ...link, id: "D1", text: "Enter the code", input: "code", area, minutes: 15, expiresAt: link.expires, startedAt: null, madeFor: null },
    "Ada", { lang, quickTunnel: false, remote: "darwin" },
  );
  const url = chrome.serve(html);
  chrome.serveFile(url, "state", JSON.stringify(link));
  chrome.serveFile(url, "start", JSON.stringify({ ok: true, now, expires: link.expires, started: now, resizable, size, displays }));
  return { chrome, url, size, vnc };
}

async function openPhone(area?: [number, number, number, number], viewport = { width: 360, height: 700 }) {
  const { chrome, url, size, vnc } = await serveDesktop(false, area);
  const page = await chrome.openUrl(url, { ...viewport, mobile: true });
  const touch = (type: string, ...points: [number, number][]) => page.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
  const center = (selector: string) => page.eval<[number, number]>(`(() => {
    const r = document.querySelector('${selector}').getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2];
  })()`);
  const tap = async (selector: string) => {
    await touch("touchStart", await center(selector));
    await touch("touchEnd");
  };
  const project = (px: number, py: number) => page.eval<{ x: number; y: number; visible: boolean; scale: number }>(`(() => {
    const c = document.querySelector('#screen canvas'), r = c.getBoundingClientRect();
    const x = r.left + ${px} * r.width / c.width, y = r.top + ${py} * r.height / c.height;
    return { x, y, scale: r.width / c.width, visible: y < visualViewport.height && document.elementFromPoint(x, y) === c };
  })()`);
  await vi.waitFor(async () => expect(await page.eval(`document.querySelector('#start-button').disabled`)).toBe(false));
  await tap("#start-button");
  await vi.waitFor(async () => expect(await page.eval(`document.querySelector('#screen canvas')?.width`)).toBe(size.width));
  return { page, touch, tap, center, project, vnc };
}

it.skipIf(!path)("the browser fills the link's end and its minutes into the page's words, in each language", { timeout: 60_000 }, async () => {
  const lines: Record<Language, [RegExp, RegExp]> = {
    en: [/^The link works until \d{2}:\d{2}\s[AP]M · 15 minutes after Start$/, /^The link ends at \d{2}:\d{2}\s[AP]M · only this device can use it$/],
    zh: [/^链接 \d{2}:\d{2} 后失效 · 开始后有 15 分钟$/, /^链接 \d{2}:\d{2} 后失效 · 只有这台设备能用$/],
    pt: [/^O link expira às \d{2}:\d{2} · 15 minutos depois de começar$/, /^O link expira às \d{2}:\d{2} · só este dispositivo pode usá-lo$/],
  };
  for (const lang of ["en", "zh", "pt"] as const) {
    const { chrome, url, size } = await serveDesktop(false, undefined, lang);
    const page = await chrome.openUrl(url);
    const text = (id: string) => page.eval<string>(`document.getElementById('${id}').textContent`);
    await vi.waitFor(async () => expect(await text("start-meta")).toMatch(lines[lang][0]));
    await page.eval(`document.getElementById('start-button').click()`);
    await vi.waitFor(async () => expect(await page.eval(`document.querySelector('#screen canvas')?.width`)).toBe(size.width));
    await vi.waitFor(async () => expect(await text("hint-meta")).toMatch(lines[lang][1]));
  }
});

it.skipIf(!path)("a phone can find and tap a field on the second display without dragging the desktop", { timeout: 60_000 }, async () => {
  const { page, touch, tap, project, vnc } = await openPhone();
  const field = () => project(3840, 1318);
  const borderless = () => page.eval(`(() => {
    const screen = document.querySelector('#screen').getBoundingClientRect();
    const dock = document.querySelector('#dock').getBoundingClientRect();
    return screen.left === 0 && screen.top === 0 && screen.width === visualViewport.width && screen.height === visualViewport.height &&
      dock.left > 0 && dock.top > 0 && dock.right < screen.right && dock.bottom < screen.bottom;
  })()`);
  const frames = () => page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))");

  const dock = () => page.eval(`(() => {
    const d = document.querySelector('#dock');
    return { buttons: [...d.children].map(b => b.id), side: d.classList.contains('side'),
      done: d.querySelector('#done').innerText, height: d.querySelector('#keyboard-button').offsetHeight };
  })()`);
  const controls = { buttons: ["chip", "home-button", "keyboard-button", "more-button", "done"], side: false, done: "Done", height: 46 };
  expect(await dock()).toEqual(controls);
  expect(await page.eval(`document.querySelector('#hint').hidden`)).toBe(true);
  expect((await field()).visible).toBe(true);
  expect(await borderless()).toBe(true);
  await page.send("Emulation.setDeviceMetricsOverride", { width: 844, height: 390, mobile: true, deviceScaleFactor: 1 });
  await frames();
  expect(await dock()).toEqual({ ...controls, side: true });
  expect(await borderless()).toBe(true);
  const rotated = await field();
  expect(rotated.visible).toBe(true);
  expect(rotated.scale * 26).toBeGreaterThanOrEqual(43);

  await Promise.all([touch("touchStart", [320, 180]), touch("touchMove", [356, 180]), touch("touchEnd")]);
  expect((await field()).x).toBeGreaterThan(rotated.x + 15);
  await touch("touchStart", [320, 220], [410, 220]);
  await touch("touchMove", [320, 120], [410, 120]);
  await touch("touchEnd");
  const { pointers, keys } = vnc.connections[0]!;
  await vi.waitFor(() => expect(pointers.some((p) => p.mask & 24)).toBe(true));

  await touch("touchStart", [320, 180], [410, 180]);
  await touch("touchEnd");
  await vi.waitFor(() => expect(pointers.some((p) => p.mask === 4)).toBe(true));

  await tap("#more-button");
  await tap("#pad-toggle");
  expect(await page.eval(`document.querySelector('#hand-cursor').hidden`)).toBe(false);
  await tap("#more-button");
  await tap("#direct-button");
  expect(await page.eval(`document.querySelector('#hand-cursor').hidden`)).toBe(true);
  await tap("#more-button");
  await tap("#screens-button");
  expect(await page.eval(`document.querySelectorAll('#displays button[data-display] canvas').length`)).toBe(2);
  await tap("#displays button[data-display]");
  expect(await page.eval(`(() => {
    const canvas = document.querySelector("#map canvas").getBoundingClientRect();
    const map = document.querySelector("#map").getBoundingClientRect();
    return canvas.top >= map.top - 1 && canvas.bottom <= map.bottom + 1;
  })()`)).toBe(true);
  await tap("#map canvas");
  expect((await project(1280, 1171)).visible).toBe(true);
  expect((await field()).visible).toBe(false);
  await touch("touchStart", [300, 160]);
  await touch("touchMove", [360, 200]);
  await touch("touchEnd");
  const middle = () => page.eval<number[]>(`(() => {
    const c = document.querySelector('#screen canvas'), r = c.getBoundingClientRect();
    return [(innerWidth / 2 - r.x) * c.width / r.width, (innerHeight / 2 - r.y) * c.height / r.height];
  })()`);
  const before = await middle();
  await tap("#more-button");
  await tap("#sheet-picture [data-mode=actual]");
  const after = await middle();
  expect((await project(1280, 1171)).scale).toBe(1);
  expect(Math.abs(before[0]! - after[0]!)).toBeLessThan(1);
  expect(Math.abs(before[1]! - after[1]!)).toBeLessThan(1);
  await tap("#home-button");
  const home = await field();
  expect(home.visible).toBe(true);
  expect(home.scale * 26).toBeGreaterThanOrEqual(43);
  await touch("touchStart", [home.x, home.y]);
  await touch("touchEnd");
  await tap("#keyboard-button");
  expect(await page.eval(`document.activeElement.id`)).toBe("typed");
  // The on-screen keyboard can shrink the visual viewport without affecting the layout viewport (https://developer.mozilla.org/en-US/docs/Web/API/Visual_Viewport_API).
  await page.eval(`Object.defineProperty(visualViewport, 'height', { value: 175 }); visualViewport.dispatchEvent(new Event('resize'))`);
  await frames();
  expect((await field()).visible).toBe(true);
  await page.send("Input.insertText", { text: "7" });
  await vi.waitFor(() => expect(keys).toContainEqual({ keysym: 55, down: true }));
  const clicks = pointers.filter((p) => p.mask & 7);
  expect(clicks.map((p) => p.mask)).toEqual([4, 1]);
  expect(Math.abs(clicks[1]!.x - 3840)).toBeLessThan(2);
  expect(Math.abs(clicks[1]!.y - 1318)).toBeLessThan(2);
});

it.skipIf(!path)("the instructions open only when there is room next to the controls, even on the same touch screen", { timeout: 60_000 }, async () => {
  const { page, project, tap } = await openPhone(undefined, { width: 1024, height: 768 });
  const instructions = () => page.eval(`document.querySelector('#hint').hidden === false`);
  expect(await page.eval(`document.querySelector('#dock').classList.contains('side')`)).toBe(true);
  expect(await instructions()).toBe(true);
  await page.send("Emulation.setDeviceMetricsOverride", { width: 360, height: 700, mobile: true, deviceScaleFactor: 1 });
  await vi.waitFor(async () => expect(await instructions()).toBe(false));
  await tap("#chip");
  expect(await instructions()).toBe(true);
  await page.eval(`Promise.all(document.querySelector('#hint').getAnimations().map(a => a.finished)).then(() => true)`);
  for (const x of [3751, 3929]) for (const y of [1306, 1330]) expect((await project(x, y)).visible).toBe(true);
});

it.skipIf(!path)("the floating controls leave even the last row in reach on a short edge", { timeout: 60_000 }, async () => {
  const { page, touch, tap, center, project, vnc } = await openPhone([450, 1977, 180, 26]);
  const checkCorners = async () => {
    for (const x of [451, 629]) for (const y of [1978, 2002]) expect((await project(x, y)).visible).toBe(true);
  };
  await checkCorners();
  const field = await project(540, 1990);
  await touch("touchStart", [field.x, field.y]);
  await touch("touchEnd");
  await touch("touchStart", await center("#dock"));
  await touch("touchMove", [350, 400]);
  await touch("touchEnd");
  expect(await page.eval(`document.querySelector('#dock').getBoundingClientRect().left`)).toBeGreaterThan(280);
  await checkCorners();
  await page.send("Emulation.setDeviceMetricsOverride", { width: 804, height: 256, mobile: true, deviceScaleFactor: 1 });
  await vi.waitFor(async () => expect(await page.eval(`(() => {
    const dock = document.querySelector('#dock');
    return dock.classList.contains('side') && dock.getBoundingClientRect().bottom < 256 &&
      dock.querySelector('#done span').offsetWidth > 0 && !!document.querySelector('#more #screens-button');
  })()`)).toBe(true));
  await checkCorners();
  await tap("#more-button");
  expect(await page.eval(`document.querySelector('#screens-button').offsetWidth`)).toBeGreaterThan(0);
  await tap("#screens-button");
  expect(await page.eval(`document.querySelectorAll('#displays [data-display]').length`)).toBe(2);
  await vi.waitFor(() => expect(vnc.connections[0]!.pointers.filter((p) => p.mask)).toHaveLength(1));
});

it.skipIf(!path)("a small mark on a large desktop opens at 1:1 in a computer browser", { timeout: 60_000 }, async () => {
  const { chrome, url, size } = await serveDesktop();
  const page = await chrome.openUrl(url, { width: 1024, height: 800 });
  await vi.waitFor(async () => expect(await page.eval(`document.querySelector('#start-button').disabled`)).toBe(false));
  await page.eval(`document.querySelector('#start-button').click()`);
  await vi.waitFor(async () => expect(await page.eval(`document.querySelector('#screen canvas')?.width`)).toBe(size.width));
  expect(await page.eval(`(() => {
    const c = document.querySelector('#screen canvas'), r = c.getBoundingClientRect();
    return { scale: r.width / c.width, hit: document.elementFromPoint(r.x + 3840, r.y + 1318) === c,
      hint: !document.querySelector('#hint').hidden };
  })()`)).toEqual({ scale: 1, hit: true, hint: true });
  expect(await page.eval(`[...document.querySelector('#session').childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.data)`)).toEqual([]);
  expect(await page.eval(`(() => {
    document.querySelector('#more-button').click();
    document.querySelector('#menu [data-mode=actual]').click();
    const c = document.querySelector('#screen canvas'), r = c.getBoundingClientRect();
    return [r.x + 3840, r.y + 1318];
  })()`)).toEqual([512, 400]);
});

it.skipIf(!path)("a phone can resize the desktop even when browser bars shorten the visual viewport", { timeout: 60_000 }, async () => {
  const { chrome, url, vnc } = await serveDesktop(true);
  const page = await chrome.openUrl(url, {
    width: 390,
    height: 844,
    mobile: true,
    before: `Object.defineProperty(visualViewport, 'height', { value: 790 })`,
  });
  await vi.waitFor(async () => expect(await page.eval(`document.querySelector('#start-button').disabled`)).toBe(false));
  await page.eval(`document.querySelector('#start-button').click()`);
  await vi.waitFor(() => expect(vnc.width).toBe(500));
  const height = await page.eval<number>(`document.querySelector('#screen').getBoundingClientRect().height`);
  expect(vnc.height).toBe(Math.round(height * 500 / 390));
});
