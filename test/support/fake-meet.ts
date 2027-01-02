import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { chromeEnv } from "./chrome.ts";
import { WAIT_MS } from "./limits.ts";

const PAGE = `<!doctype html><html lang="en"><head><title>Meet - Weekly plan</title></head><body>
<div id="lobby"><button id="go">Join now</button></div>
<div id="call" hidden>
  <div data-participant-id="spaces/x/devices/1"><i>visual_effects</i><span>Nova (AI)</span><div class="bars a"></div></div>
  <div data-participant-id="spaces/x/devices/2"><span>Ann Lee</span><div class="bars a"></div></div>
  <button aria-label="Turn off microphone"><i>mic</i></button>
  <button id="cc" aria-label="Turn on captions"><i>closed_caption_off</i></button>
  <button id="hand" aria-label="Raise hand"><i>back_hand</i></button>
  <button id="share" aria-label="Share screen"><i>computer_arrow_up</i></button>
  <button id="mood" aria-label="Send a reaction"><i>mood</i></button>
  <span id="emoji" hidden><button data-emoji="👍">thumbs up</button></span>
  <button id="people" aria-label="People">2</button>
  <button id="chatbutton" aria-label="Chat with everyone"><i>chat</i></button>
  <button id="end" aria-label="Leave call"><i>call_end</i></button>
  <div id="captions" role="region" hidden>captions</div>
  <div id="chat" hidden><div id="rows"></div><textarea maxlength="4000" placeholder="Send a message"></textarea><button id="send" aria-label="Send a message"><i>send</i></button></div>
</div>
<div id="ended" hidden>You left the meeting</div>
<div id="asks" role="dialog" style="position:fixed;top:200px;left:300px;background:#fff" hidden>Are you still there? You will leave the call in 2 minutes.<button id="stay">Stay in the call</button><button id="go-now">Leave now</button></div>
<div id="live" aria-live="polite"></div>
<script>
const el = (id) => document.getElementById(id);
const shown = (id, on) => (el(id).hidden = !on);
const fake = (window.fake = { reactions: [], hands: 0, rows: 0, ids: 0 });
const enter = () => { shown("lobby", false); shown("call", true); };
el("go").onclick = () => {
  if (!fake.host) return setTimeout(enter, 100);
  el("lobby").textContent = "Asking to be let in. You'll join the call when someone lets you in";
};
fake.admit = enter;
el("end").onclick = () => { shown("call", false); for (const tile of document.querySelectorAll("[data-participant-id]")) tile.remove(); shown("ended", true); };
el("cc").onclick = () => { shown("captions", el("captions").hidden); el("captions").ariaLabel = el("captions").hidden ? null : "Captions"; el("cc").setAttribute("aria-label", el("captions").hidden ? "Turn on captions" : "Turn off captions"); };
el("hand").onclick = () => { const up = el("hand").getAttribute("aria-label") === "Raise hand"; el("hand").setAttribute("aria-label", up ? "Lower hand" : "Raise hand"); };
el("mood").onclick = () => shown("emoji", el("emoji").hidden);
document.querySelector("[data-emoji]").onclick = (e) => fake.reactions.push(e.target.dataset.emoji);
const floats = async (stream) => {
  if (!window.documentPictureInPicture || stream.getVideoTracks()[0].getSettings().displaySurface !== "monitor") return;
  const small = await documentPictureInPicture.requestWindow({ height: 489, width: 300 });
  small.document.body.append(...document.querySelectorAll("[data-participant-id]"));
};
const video = (tile, stream) => { const shown = Object.assign(document.createElement("video"), { muted: true, autoplay: true, srcObject: stream }); shown.style.width = "480px"; tile.append(shown); return shown.play(); };
const tile = (device, inner) => { const shown = document.createElement("div"); shown.dataset.participantId = "spaces/x/devices/" + device; shown.innerHTML = inner; el("call").prepend(shown); return shown; };
el("share").onclick = () => navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }).then((s) => ((fake.shared = s), video(tile(8, "<i>open_in_full</i><span>Presentation (You)</span>"), s), floats(s)), (e) => (fake.failed = String(e)));
const paper = (width, height) => { const canvas = Object.assign(document.createElement("canvas"), { width, height }); return { canvas, stream: canvas.captureStream(10), draw: (background, text) => { const c = canvas.getContext("2d"); c.fillStyle = background; c.fillRect(0, 0, width, height); c.fillStyle = "#14283d"; c.font = "40px sans-serif"; c.fillText(text, 40, 100); } }; };
fake.presents = (text, background = "#f6f9fb") => { if (!fake.screen) { fake.screen = paper(1918, 992); fake.screen.draw(background, text); video(tile(9, '<i>open_in_full</i><button aria-label="More options for Ann Lee"><i>more_vert</i></button>'), fake.screen.stream); } fake.screen.draw(background, text); };
fake.camera = (background) => { if (!fake.face) { fake.face = paper(640, 360); fake.face.draw(background, ""); video(document.querySelector('[data-participant-id$="/2"]'), fake.face.stream); } fake.face.draw(background, ""); };
fake.selfView = () => navigator.mediaDevices.getUserMedia({ video: true }).then((stream) => video(tile(5, ""), stream));
el("chatbutton").onclick = () => shown("chat", true);
fake.row = (text) => { const row = document.createElement("div"); row.dataset.messageId = "spaces/x/messages/" + ++fake.rows; row.innerText = text; const pin = document.createElement("button"); pin.textContent = "Pin message"; row.append(pin); el("rows").append(row); };
el("send").onclick = () => { if (fake.deafChat) return; const box = document.querySelector("textarea"); const text = box.value; box.value = ""; setTimeout(() => { fake.row(text); const row = el("rows").lastChild; setTimeout(() => (row.dataset.messageId += "-by-the-server"), 200); }, 50); };
fake.folds = () => document.querySelector('[data-participant-id$="/2"]').remove();
fake.asksToStay = () => shown("asks", true);
el("stay").onclick = () => { fake.stayed = true; shown("asks", false); };
el("go-now").onclick = () => { shown("asks", false); el("end").click(); };
fake.comes = (device, name) => { const tile = document.querySelector('[data-participant-id$="/2"]').cloneNode(true); tile.dataset.participantId = "spaces/x/devices/" + device; tile.querySelector("span").textContent = name; el("call").prepend(tile); el("people").textContent = String(document.querySelectorAll("[data-participant-id]").length); };
fake.shows = (html) => { el("slide")?.remove(); const slide = document.createElement("div"); slide.id = "slide"; slide.innerHTML = html; slide.style.cssText = "position:fixed;top:250px;left:100px;font-size:40px"; document.body.append(slide); };
fake.chat = () => [...document.querySelectorAll("[data-message-id]")].map((row) => row.firstChild.textContent);
fake.chatOff = () => Object.assign(document.querySelector("textarea"), { disabled: true, placeholder: "Chat isn't available" });
fake.admitted = [];
fake.waits = (name) => { const row = document.createElement("div"); row.innerHTML = "<span></span><button>Admit</button>"; row.firstChild.textContent = name; row.lastChild.onclick = () => { fake.admitted.push(name); row.remove(); }; el("call").append(row); };
fake.leaves = () => (el("people").textContent = "1");
fake.types = (name, text) => { if (!el("chat").hidden) fake.row(text); el("live").textContent = name + " says in chat: " + text; };
fake.announces = (text) => (el("live").textContent = text);
const bytes = (...parts) => parts.flat();
const varint = (n) => { const out = []; while (n > 127) { out.push((n & 127) | 128); n >>>= 7; } return [...out, n]; };
const part = (field, value) => (typeof value === "number" ? [field << 3, ...varint(value)] : [(field << 3) | 2, ...varint(value.length), ...value]);
const string = (text) => [...new TextEncoder().encode(text)];
const channel = new RTCPeerConnection().createDataChannel("captions_v2");
const zipped = async (list) => [...new Uint8Array(await new Response(new Blob([new Uint8Array(list)]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer())];
fake.sends = (list) => channel.dispatchEvent(new MessageEvent("message", { data: new Uint8Array(list).buffer }));
fake.caption = async (id, device, text) => { if (el("captions").hidden) return; const body = bytes(part(3, string(text)), part(6, string("spaces/x/devices/" + device))); const caption = part(1, bytes(part(1, id), part(2, 1), part(3, body))); fake.sends(caption.length > 290 ? part(2, await zipped(caption)) : part(1, caption)); };
fake.speaks = (device, ms) => { const bars = document.querySelector('[data-participant-id$="/' + device + '"] .bars'); let n = 0; const timer = setInterval(() => (bars.className = "bars " + (n++ % 2 ? "a" : "b")), 60); setTimeout(clearInterval, ms, timer); };
fake.says = async (device, text) => { const id = ++fake.ids; const words = text.split(" "); fake.speaks(device, words.length * 120); for (let n = 1; n <= words.length; n++) { fake.caption(id, device, words.slice(0, n).join(" ")); await new Promise((r) => setTimeout(r, 120)); } return id; };
</script></body></html>`;

export interface FakeMeet {
  readonly url: string;
  close(): Promise<void>;
}

export async function startFakeMeet(): Promise<FakeMeet> {
  const server: Server = createServer((_request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://localhost:${port}/abc-defg-hij`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function startScreen(): Promise<{ readonly env: Record<string, string>; stop(): void } | undefined> {
  if (process.platform === "win32") {
    const { HOME = "", USERPROFILE = "" } = chromeEnv();
    return { env: { HOME, USERPROFILE }, stop: () => {} };
  }
  if (process.platform !== "linux") return { env: {}, stop: () => {} };
  if (spawnSync("which", ["Xvfb"]).status !== 0) return undefined;
  const screen: ChildProcess = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", "1280x900x24", "-nolisten", "tcp", "-noreset"], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
  let number = "";
  screen.stdio[3]!.on("data", (data: Buffer) => (number += String(data)));
  for (const until = Date.now() + WAIT_MS; !number.includes("\n") && Date.now() < until; ) await sleep(50);
  if (!number.trim()) throw new Error("Xvfb did not start");
  return { env: { DISPLAY: `:${number.trim()}` }, stop: () => void screen.kill() };
}
