// What the others show, as the script of the site finds it: what someone presents, someone's camera. Once a second
// each is drawn small and set against the second before. One that changed and then stood still shows something new,
// and that goes in the log. A wake brings the newest picture of each that has changed since the bot last got one.
// A pixel has changed when its red, green and blue together moved by OTHER; a page flip that keeps the red moves the
// rest. A part has changed when SHARE of its pixels did: a page flip or a scroll, not a cursor or one word; a person
// who holds something up to the camera, not one who talks.
// Pots runs this again when it comes back to a call it is in, also a newer Pots, and it goes on from what it saw.
(() => {
  const seat = window.potsSeat;
  if (!seat || window.top !== window) return;
  seat.shown?.stop();
  const SMALL = 160;
  const OTHER = 40;
  const SHARE = { presentation: 0.002, camera: 0.25 };
  const GONE = 10_000;
  const parts = seat.shown?.parts ?? new Map();
  const mine = (video) => video.srcObject?.getVideoTracks?.().some((track) => seat.mine?.(track)) ?? false;
  const base64 = (bytes) => {
    let text = "";
    for (let at = 0; at < bytes.length; at += 32_768) text += String.fromCharCode(...bytes.subarray(at, at + 32_768));
    return btoa(text);
  };
  const small = (part) => {
    const { video } = part;
    const height = Math.max(1, Math.round((SMALL * video.videoHeight) / video.videoWidth));
    if (part.paper?.canvas.height !== height) part.paper = new OffscreenCanvas(SMALL, height).getContext("2d", { willReadFrequently: true });
    part.paper.drawImage(video, 0, 0, SMALL, height);
    return part.paper.getImageData(0, 0, SMALL, height).data;
  };
  const changed = (kind, now, before) => {
    if (!before || before.length !== now.length) return true;
    let count = 0;
    for (let at = 0; at < now.length; at += 4) if (Math.abs(now[at] - before[at]) + Math.abs(now[at + 1] - before[at + 1]) + Math.abs(now[at + 2] - before[at + 2]) >= OTHER) count++;
    return count >= SHARE[kind] * (now.length / 4);
  };
  const lookAtParts = () => {
    const now = Date.now();
    const found = new Set();
    for (const { id, kind, name, video } of seat.now().state === "in" ? (window.potsSite?.parts?.() ?? []) : []) {
      if (!video.videoWidth || video.readyState < 2 || mine(video)) continue;
      const part = parts.get(id) ?? {};
      parts.set(id, Object.assign(part, { kind, name, video, gone: undefined }));
      found.add(id);
      const pixels = small(part);
      const before = part.last;
      part.last = pixels;
      if (!before) {
        part.scene = pixels;
        seat.emit({ e: "shown", kind, name });
      } else if (changed(kind, pixels, before)) part.since ??= now;
      else {
        if (changed(kind, pixels, part.scene)) seat.emit({ e: "shown", kind, name, ...(part.since ? { from: part.since } : {}) });
        part.scene = pixels;
        part.since = undefined;
      }
    }
    for (const [id, part] of parts) {
      if (found.has(id)) continue;
      part.gone ??= now;
      if (now - part.gone > GONE) parts.delete(id);
    }
  };
  const frameOf = async ({ video }, width) => {
    const scale = Math.min(1, width / video.videoWidth);
    const canvas = new OffscreenCanvas(Math.round(video.videoWidth * scale), Math.round(video.videoHeight * scale));
    const paper = canvas.getContext("2d");
    paper.imageSmoothingQuality = "high";
    paper.drawImage(video, 0, 0, canvas.width, canvas.height);
    return base64(new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 })).arrayBuffer()));
  };
  // The newest picture of each part that changed since the bot last got one of it, at most width wide; with all, of
  // each part.
  seat.pictures = async (all, width) => {
    const given = [];
    for (const part of parts.values()) {
      if (part.gone || !part.video.videoWidth) continue;
      const pixels = small(part);
      if (!all && part.given && !changed(part.kind, pixels, part.given)) continue;
      given.push({ kind: part.kind, name: part.name, data: await frameOf(part, width), ...(part.since ? { moving: part.since } : {}) });
      part.given = pixels;
    }
    return given;
  };
  const watch = setInterval(lookAtParts, 1_000);
  seat.shown = { parts, stop: () => clearInterval(watch) };
})();
