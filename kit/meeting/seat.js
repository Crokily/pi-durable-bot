// The bot's place in a call, in the page: its microphone, its picture, what it says and when, what the room sounds
// like, and the log of what happened, which waits here while Pots is away. It knows no meeting site: the script of the
// site (meet.google.com.js) sets window.potsSite and tells it what it sees.
(() => {
  if (window.potsSeat || window.top !== window) return;
  const setup = window.potsSetup ?? {};
  const seat = (window.potsSeat = { epoch: Date.now().toString(36), log: [], heardFrom: Date.now(), sound: [], name: setup.name ?? "Bot" });
  const LEASH = setup.leash ?? 5 * 60_000;

  let count = 0;
  const emit = (event) => {
    const line = { n: ++count, at: Date.now(), ...event };
    seat.log.push(line);
    if (seat.log.length > 20_000) seat.log.shift();
    try {
      window.toPots?.(JSON.stringify({ ...line, epoch: seat.epoch }));
    } catch {}
  };
  seat.emit = emit;
  seat.since = (n) => {
    seat.heardFrom = Date.now();
    return { epoch: seat.epoch, events: seat.log.filter((line) => line.n > n) };
  };

  const base64 = (bytes) => {
    let text = "";
    for (let at = 0; at < bytes.length; at += 32_768) text += String.fromCharCode(...bytes.subarray(at, at + 32_768));
    return btoa(text);
  };
  seat.smaller = async (jpeg, width) => {
    const picture = await createImageBitmap(new Blob([Uint8Array.from(atob(jpeg), (letter) => letter.charCodeAt(0))]));
    if (picture.width <= width) return jpeg;
    const canvas = new OffscreenCanvas(width, Math.round((picture.height * width) / picture.width));
    const paper = canvas.getContext("2d");
    paper.imageSmoothingQuality = "high";
    paper.drawImage(picture, 0, 0, canvas.width, canvas.height);
    return base64(new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 })).arrayBuffer()));
  };

  const connect = AudioNode.prototype.connect;
  const own = new WeakSet();
  let ctx, mic, mix, room, none, tape;
  const audio = () => {
    if (!ctx) {
      ctx = new AudioContext({ sampleRate: 48_000 });
      mic = ctx.createMediaStreamDestination();
      mix = ctx.createMediaStreamDestination();
      const hum = ctx.createConstantSource();
      room = ctx.createGain();
      connect.call(room, mix);
      none = ctx.createGain();
      none.gain.value = 0;
      connect.call(hum, none);
      connect.call(none, mic);
      connect.call(none, mix);
      connect.call(none, ctx.destination);
      hum.start();
    }
    if (ctx.state !== "running") void ctx.resume();
    return ctx;
  };

  // Its picture in the call: the felt Pots, a puppet of a head, two legs and two eyes, or a picture of the bot's own.
  // By itself it only does what a body does: it stands still, leans in when someone speaks, nods and gets busy when the
  // bot wakes, and moves with its own voice. Whatever else it shows is the bot's: seat.acts takes a function that draws.
  // pots.sh is a small tab at its side, inside what Meet shows of the picture in an upright tile.
  const WIDE = 1280;
  const HIGH = 720;
  // Where each part is in pots-parts.webp (x, y, width, height), and where it stands in the picture.
  const PARTS = { head: [0, 0, 440, 237], left: [442, 0, 135, 227], right: [579, 0, 135, 227], eye: [0, 239, 84, 116], shadow: [180, 239, 380, 120] };
  const HEAD = [638, 280];
  const FEET = [
    ["left", 555, 540, "swingLeft"],
    ["right", 727, 540, "swingRight"],
  ];
  const EYES = [-42, 56];
  const TAB = [48, -122];
  const LEG = 230;
  const HIP = 200;
  // All that moves is inside this part of the picture, so only this is drawn anew.
  const STAGE = [340, 70, 680, 540];
  const STILL = { near: 1, x: 0, y: 0, tilt: 0, tall: 1, lookX: 0, lookY: 0, open: 1, left: 0, right: 0, swingLeft: 0, swingRight: 0 };
  // How much of each is a pixel, or about that.
  const PIXEL = { near: 0.004, x: 1, y: 1, tilt: 0.005, tall: 0.008, lookX: 1, lookY: 1, open: 0.02, left: 1, right: 1, swingLeft: 0.01, swingRight: 0.01 };
  const tile = { own: null, body: null, parts: null, tab: null };
  const pose = { ...STILL };
  const speed = Object.fromEntries(Object.keys(STILL).map((key) => [key, 0]));
  const drawn = {};
  let speaking;
  let loudAt = 0;
  let canvas, g;
  let worksUntil = 0;
  let doing = "rests";
  let since = Date.now();
  let side = 1;
  let acting = null;
  let kept = null;
  let blinkAt = Date.now() + 3_000;
  let movedAt = Date.now();
  let drawnAt = 0;
  const picture = async (data) => (data ? createImageBitmap(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))])) : null);
  // What it says is null, or why the bot's own picture is not shown.
  seat.dress = async () => {
    const { own, body, parts, tab } = (window.potsSetup ?? {}).tile ?? {};
    let why = null;
    const mine = await picture(own).catch((error) => void (why = String(error.message ?? error)));
    Object.assign(tile, { own: mine ?? null, body: await picture(body), parts: await picture(parts), tab: await picture(tab) });
    drawnAt = 0;
    draw();
    return why;
  };
  // How loud its own voice is now, from 0 to 1.
  const voiced = (now) => {
    const { buffer, started } = speaking;
    const [from, to] = [-40, 40].map((ms) => Math.max(0, Math.floor(((now - started + ms) / 1000) * buffer.sampleRate)));
    const piece = buffer.getChannelData(0).subarray(from, to);
    let sum = 0;
    for (let i = 0; i < piece.length; i += 8) sum += piece[i] ** 2;
    // Voices are at 0.14 most of the time, and at 0.22 where they are loud.
    return Math.min(1, (Math.sqrt((8 * sum) / (piece.length || 1)) / 0.22) ** 1.5);
  };
  // It goes on listening until it is clear whether it is asked for something.
  const HEARS = 1_600;
  // Seconds: how long it works on one side, and for how long of it the feet tap.
  const BEAT = 1.5;
  const TAPS = 0.8;
  // A felt puppet moves as in a stop-motion film, 12 pictures a second; more only costs.
  const FRAME = 83;
  const does = () => (speaking?.node ? "speaks" : Date.now() < worksUntil ? "works" : others(HEARS) ? "listens" : "rests");
  const stands = (now) => {
    const t = (now - since) / 1000;
    if (doing === "speaks") {
      return { near: 1.03, y: -4, tilt: 0.045 * Math.sin(t * 1.9), x: 7 * Math.sin(t * 1.3), lookY: -3 };
    }
    if (doing === "works") {
      // First a nod: it has heard. Work that takes long goes on more slowly, so that it does not draw the eye.
      if (t < 0.3) return { near: 1.03, y: 58, tall: 0.9, lookY: 30, open: 0.7 };
      const at = Math.min(t, 20) + Math.max(0, t - 20) * 0.55;
      // It turns to one side, one foot and then the other taps, a short rest, and the other side.
      const beat = (at % BEAT) - 0.35;
      const to = Math.floor(at / BEAT) % 2 ? side : -side;
      const step = beat > 0 && beat < TAPS ? Math.sin((beat / TAPS) * 2 * Math.PI) : 0;
      return { y: 24 - 7 * Math.abs(step), tall: 0.95, x: 20 * to, tilt: 0.075 * to, lookX: 46 * to, lookY: 44, open: 0.8, left: 19 * Math.max(0, step * to), right: 19 * Math.max(0, -step * to) };
    }
    if (doing === "listens") {
      const nod = t % 3.4 > 3 ? 14 : 0;
      return { near: 1.07, tilt: 0.13 * side, x: 10 * side, y: nod - 2, lookX: -6 * side, lookY: nod / 2 - 3, open: 1.1 };
    }
    // Now and then it looks around.
    const glance = t % 13;
    return glance > 11.5 ? { lookX: 26 * side, tilt: 0.02 * side } : {};
  };
  // Each part follows as on a spring, so nothing jumps, and a new pose begins with a small swing.
  const move = (now, wanted) => {
    const next = does();
    if (next !== doing) {
      // It looks up when it is done.
      if (doing === "works") speed.y -= 300;
      if (next === "listens") side = -side;
      [doing, since] = [next, now];
    }
    const to = { ...STILL, ...(wanted ?? stands(now)) };
    if (speaking?.node) {
      const loud = voiced(now);
      to.y -= 20 * loud;
      to.tall += 0.13 * loud;
    }
    if (now > blinkAt + 180) blinkAt = now + 3_000 + Math.random() * 4_000;
    else if (now > blinkAt) to.open = 0.1;
    const time = Math.min(0.25, (now - movedAt) / 1000);
    movedAt = now;
    const steps = Math.max(1, Math.ceil(time / 0.01));
    for (const key in STILL) {
      const quick = key === "open" ? 45 : wanted || key === "left" || key === "right" || doing === "speaks" ? 26 : doing === "works" && now - since < 300 ? 20 : 13;
      for (let i = 0; i < steps; i++) {
        speed[key] += (quick * quick * (to[key] - pose[key]) - 1.25 * quick * speed[key]) * (time / steps);
        pose[key] += speed[key] * (time / steps);
      }
    }
  };
  const part = (name, x, y, w = PARTS[name][2], h = PARTS[name][3]) => g.drawImage(tile.parts, ...PARTS[name], x, y, w, h);
  const puppet = () => {
    const { near, x, y, tilt, tall, lookX, lookY, open } = pose;
    g.save();
    if (!acting) {
      g.beginPath();
      g.rect(...STAGE);
      g.clip();
      g.drawImage(tile.body, ...STAGE, ...STAGE);
    }
    g.translate(640, 540);
    g.scale(near, near);
    g.translate(-640, -540);
    for (const [name, footX, footY, swing] of FEET) {
      g.globalAlpha = Math.max(0, 1 - Math.max(0, pose[name]) / 130) * Math.max(0.12, 1 - Math.abs(pose[swing]));
      part("shadow", footX - 110, footY - 60);
    }
    g.globalAlpha = 1;
    // The feet stay where they are, and the legs lean after the head.
    for (const [name, footX, footY, swing] of FEET) {
      g.save();
      g.translate(footX, footY - pose[name]);
      g.rotate((0.7 * x) / LEG);
      // A leg swings from where it meets the head.
      g.translate(0, -HIP);
      g.rotate(pose[swing]);
      g.translate(0, HIP);
      part(name, -67, -222);
      if (name === "right" && tile.tab) g.drawImage(tile.tab, ...TAB);
      g.restore();
    }
    g.translate(HEAD[0] + x, HEAD[1] + y);
    g.rotate(tilt);
    g.scale(1 / Math.sqrt(tall), tall);
    part("head", -220, -118);
    // An eye that goes to the side of the head is seen narrower.
    EYES.forEach((eyeX, i) => {
      const at = eyeX + lookX;
      const w = PARTS.eye[2] * Math.sqrt(1 - (at / 260) ** 2);
      const h = PARTS.eye[3] * open;
      g.drawImage(tile.parts, i * PARTS.eye[2], ...PARTS.eye.slice(1), at - w / 2, lookY - 9 - h / 2, w, h);
    });
    g.restore();
  };
  // A picture of the bot's own moves as a whole, and at rest it is just as it was given.
  const whole = () => {
    const { own, tab } = tile;
    const { near, x, y, tilt, tall, left, right } = pose;
    // Large enough that no edge of it shows.
    const zoom = Math.max(1, near) + Math.abs(tall - 1) / 3 + Math.abs(x) / 400 + Math.abs(y) / 500 + Math.abs(tilt) / 5;
    const scale = Math.max(WIDE / own.width, HIGH / own.height) * zoom;
    g.save();
    g.translate(WIDE / 2 + x, HIGH / 2 + (y + left + right) / 3);
    g.rotate(tilt / 5);
    g.drawImage(own, (-own.width * scale) / 2, (-own.height * scale) / 2, own.width * scale, own.height * scale);
    g.restore();
    if (tab) g.drawImage(tab, 775, 418);
  };
  // What the bot draws with: g is the picture, 1280 x 720; pots(pose) moves the puppet to that pose and paints it, and
  // pots.page(x, y, turn, size) paints a sheet of paper. t is in seconds.
  let sheet;
  const pots = (wanted = {}) => {
    move(Date.now(), wanted);
    if (tile.own) whole();
    else puppet();
  };
  pots.page = (x, y, turn = 0, size = 1) => {
    if (!sheet) {
      sheet = new OffscreenCanvas(400, 500);
      const c = sheet.getContext("2d");
      const box = (color, ...at) => {
        c.fillStyle = color;
        c.beginPath();
        c.roundRect(...at);
        c.fill();
      };
      [c.shadowColor, c.shadowBlur, c.shadowOffsetY] = ["rgba(20, 34, 90, 0.35)", 26, 10];
      box("#fffdf8", 40, 40, 320, 410, 14);
      c.shadowColor = "transparent";
      box("#ff9d6e", 76, 84, 150, 26, 13);
      [248, 210, 248, 180, 230].forEach((w, i) => box("#c9d6f7", 76, 150 + i * 52, w, 20, 10));
    }
    g.save();
    g.translate(x, y);
    g.rotate(turn);
    g.scale(size / 2, size / 2);
    g.drawImage(sheet, -200, -245);
    g.restore();
  };
  // The bot's own turn at the picture: a name from window.potsMoves, or a function (t, g, pots) that draws. It goes on
  // until the bot shows something else, or nothing (null), or is done with what it does; or for that many seconds. When
  // the bot wakes before they are over, the picture shows its work first, and then this again.
  const ends = () => {
    [acting, kept] = [kept, null];
    drawnAt = 0;
  };
  seat.acts = (what, seconds) => {
    const from = Date.now();
    const act = typeof what === "string" ? window.potsMoves?.[what] : what;
    if (what && typeof act !== "function") throw new Error(`no such move: ${what}. There are ${Object.keys(window.potsMoves ?? {}).join(", ")}, or give a function (t, g, pots) => { … }`);
    if (!act || seconds || from >= worksUntil) kept = null;
    acting = act ? { act, from, until: seconds ? from + seconds * 1000 : from < worksUntil ? null : Infinity } : null;
    drawnAt = 0;
  };
  const draw = () => {
    if (!g || !(tile.own || (tile.body && tile.parts))) return;
    const now = Date.now();
    if ((acting || kept) && now >= (acting?.until ?? worksUntil)) ends();
    if (acting) {
      if (!tile.own) g.drawImage(tile.body, 0, 0, WIDE, HIGH);
      g.save();
      try {
        acting.act((now - acting.from) / 1000, g, pots);
      } catch (error) {
        acting = null;
        drawnAt = 0;
        emit({ e: "drew", text: error.message });
      }
      g.restore();
      return;
    }
    move(now);
    if (drawnAt && now - drawnAt < 1_000 && !Object.keys(STILL).some((key) => Math.abs(pose[key] - drawn[key]) > PIXEL[key])) return;
    if (!drawnAt && !tile.own) g.drawImage(tile.body, 0, 0, WIDE, HIGH);
    drawnAt = now;
    Object.assign(drawn, pose);
    if (tile.own) whole();
    else puppet();
  };
  const camera = () => {
    if (!canvas) {
      canvas = document.createElement("canvas");
      [canvas.width, canvas.height] = [WIDE, HIGH];
      g = canvas.getContext("2d");
      draw();
      setInterval(draw, FRAME);
    }
    // Without a rate it gives a picture whenever one is drawn, and at rest that is once a second.
    return canvas.captureStream();
  };
  // Pots says again and again that the bot works, so that this ends also when Pots does.
  const WORKS_FOR = 90_000;
  seat.thinks = (on) => {
    const now = Date.now();
    if (on && now >= worksUntil) {
      [acting, kept] = [null, acting];
      drawnAt = 0;
    }
    if (!on && !(acting?.until > now)) ends();
    worksUntil = on ? now + WORKS_FOR : 0;
  };

  const device = (kind, deviceId, label) => ({ kind, deviceId, groupId: "pots", label, toJSON: () => ({ kind, deviceId, groupId: "pots", label }), getCapabilities: () => ({}) });
  const media = MediaDevices.prototype;
  const display = media.getDisplayMedia;
  media.enumerateDevices = async () => [device("audioinput", "pots-mic", "Bot microphone"), device("videoinput", "pots-camera", "Bot picture"), device("audiooutput", "default", "Bot ears")];
  media.getUserMedia = async (wanted = {}) => {
    const tracks = [];
    if (wanted.audio) {
      audio();
      tracks.push(mic.stream.getAudioTracks()[0].clone());
    }
    if (wanted.video) tracks.push(camera().getVideoTracks()[0]);
    return new MediaStream(tracks);
  };
  const query = Permissions.prototype.query;
  Permissions.prototype.query = async function (what) {
    if (!["microphone", "camera"].includes(what?.name)) return query.call(this, what);
    return { state: "granted", name: what.name, onchange: null, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true };
  };

  // Where a screen is on show, Meet moves the people of the call into a window that floats over the desktop, on a Mac by
  // itself. The bot looks at the page, and the others see what lies on the screen, so the page has no such window.
  delete window.documentPictureInPicture;

  // What it presents: the page asks the browser for a tab or the screen, and the browser picks the one Pots names.
  // When it names none, or macOS wants a permission first, a person has to answer, and that can take minutes.
  const askedLong = () => window.potsSetup?.askedLong ?? 5_000;
  let shared, asked, wants, refused;
  seat.wants = (surface) => void ([wants, refused] = [surface, null]);
  seat.refused = () => refused;
  // On a Mac, Chrome refuses a page that is behind another tab in just these words, and says nothing of the tab. Pots
  // puts the page in front, and only then, because that takes the keyboard of whoever sits there.
  const BEHIND = "InvalidStateError: Invalid state";
  seat.again = () => asked?.again?.();
  media.getDisplayMedia = async function (wanted) {
    // Chrome closes its window with the question only when the frame that asked goes away.
    const frame = wants === "monitor" ? document.documentElement.appendChild(Object.assign(document.createElement("iframe"), { hidden: true })) : null;
    const mine = (asked = { since: Date.now() });
    const takenBack = new Promise((_, reject) => (mine.takeBack = () => reject(new DOMException("Permission denied", "NotAllowedError"))));
    const tell = (why) => Date.now() - mine.since > askedLong() && emit({ e: "chosen", ...(why ? { why } : {}) });
    const ask = async (controller) => {
      // The page of the call stays in front: Chrome draws a tab behind another too seldom for a picture of it. Meet asks
      // for this too, but only once it has the stream, and through this function that is too late.
      controller.setFocusBehavior("no-focus-change");
      return display.call(frame?.contentWindow.navigator.mediaDevices ?? this, { ...wanted, controller, ...(wants ? { video: { ...(typeof wanted?.video === "object" ? wanted.video : {}), displaySurface: wants } } : {}), audio: { suppressLocalAudioPlayback: true } });
    };
    const inFront = async (error) => {
      if (`${error.name}: ${error.message}` !== BEHIND) throw error;
      const again = new Promise((resolve) => (mine.again = resolve));
      emit({ e: "behind" });
      await again;
      mine.since = Date.now();
      return ask(new CaptureController());
    };
    let stream;
    try {
      stream = await Promise.race([ask(wanted?.controller ?? new CaptureController()).catch(inFront), takenBack]);
      tell();
    } catch (error) {
      refused = `${error.name}: ${error.message}`;
      frame?.remove();
      if (asked === mine) tell(`${error.name}: ${error.message}`);
      throw error;
    } finally {
      if (asked === mine) asked = undefined;
    }
    shared = stream;
    if (stream.getAudioTracks().length) hear(audio().createMediaStreamSource(new MediaStream(stream.getAudioTracks())));
    stream.getVideoTracks()[0]?.addEventListener("ended", () => {
      // The page hears of the end, too, and only while the frame of the track is there.
      setTimeout(() => frame?.remove(), 1_000);
      if (shared === stream) shared = undefined;
    });
    return stream;
  };
  seat.sharing = () => shared?.getVideoTracks()[0]?.readyState === "live";
  seat.asksFor = () => (asked ? Date.now() - asked.since : 0);
  // A tab of its own is there for Chrome to take, however long that takes a busy computer. For the screen, Chrome waits
  // for a person when it has not taken it by then.
  seat.asksPerson = () => wants !== "browser" && seat.asksFor() > 4_000;
  seat.unshare = () => {
    const was = seat.sharing() || asked !== undefined;
    const waits = asked;
    asked = undefined;
    waits?.takeBack();
    for (const track of shared?.getTracks() ?? []) {
      track.stop();
      track.dispatchEvent(new Event("ended"));
    }
    shared = undefined;
    return was;
  };

  // What the page would play goes to the recording and the meter, and not to the speakers of this computer.
  // A meter holds the newest 0.7 s, so a look that a busy computer makes late still finds what was loud before it.
  const SEEN = 32_768;
  const PIECE = 2_048;
  const LOUD = 0.012;
  const meters = new Map();
  const hear = (node) => {
    own.add(node);
    connect.call(node, mix);
  };
  const listen = (node) => {
    const c = node.context;
    let ear = meters.get(c);
    if (!ear) {
      const meter = c.createAnalyser();
      meter.fftSize = SEEN;
      meters.set(c, (ear = { meter, samples: new Float32Array(SEEN) }));
      if (c === audio()) connect.call(meter, room);
      else {
        const out = c.createMediaStreamDestination();
        connect.call(meter, out);
        connect.call(ctx.createMediaStreamSource(out.stream), room);
      }
    }
    connect.call(node, ear.meter);
  };
  AudioNode.prototype.connect = function (to, ...rest) {
    if (!(to instanceof AudioDestinationNode) || own.has(this)) return connect.call(this, to, ...rest);
    listen(this);
    return to;
  };
  const source = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "srcObject");
  const heard = new WeakSet();
  Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
    ...source,
    set(stream) {
      source.set.call(this, stream);
      if (!stream?.getAudioTracks?.().length || this.muted || heard.has(stream)) return;
      heard.add(stream);
      listen(audio().createMediaStreamSource(stream));
      this.volume = 0;
    },
  });
  // For how many ms it has been quiet, or null when nothing was loud in the time since the last look.
  seat.quietFor = (since) => {
    let quiet = null;
    for (const [{ sampleRate }, { meter, samples }] of meters) {
      meter.getFloatTimeDomainData(samples);
      const from = Math.max(0, SEEN - Math.max(PIECE, (since / 1000) * sampleRate));
      for (let end = SEEN; end - PIECE >= from; end -= PIECE) {
        let sum = 0;
        for (let i = end - PIECE; i < end; i++) sum += samples[i] ** 2;
        if (Math.sqrt(sum / PIECE) <= LOUD) continue;
        const ms = ((SEEN - end) / sampleRate) * 1000;
        quiet = quiet === null ? ms : Math.min(quiet, ms);
        break;
      }
    }
    return quiet;
  };

  // The last five minutes of what the others say, for a command of the bot that turns speech into text.
  const RATE = 16_000;
  const KEPT = 300 * RATE;
  let ring;
  const keepClips = () => {
    if (ring || !(window.potsSetup ?? {}).clips) return;
    ring = { samples: new Float32Array(KEPT), end: 0, at: 0 };
    const c = audio();
    const step = c.sampleRate / RATE;
    const tap = c.createScriptProcessor(4_096, 1, 1);
    connect.call(room, tap);
    connect.call(tap, none);
    tap.onaudioprocess = ({ inputBuffer }) => {
      const input = inputBuffer.getChannelData(0);
      for (let at = 0; at < input.length; at += step) ring.samples[ring.end++ % KEPT] = input[Math.floor(at)];
      ring.at = Date.now();
    };
  };
  seat.clip = (from, to) => {
    if (!ring) return null;
    const end = ring.end - Math.max(0, Math.round(((ring.at - to) / 1000) * RATE));
    const start = Math.max(0, ring.end - KEPT, end - Math.round(((to - from) / 1000) * RATE));
    if (end - start < RATE / 4) return null;
    const wav = new DataView(new ArrayBuffer(44 + 2 * (end - start)));
    const word = (at, text) => [...text].forEach((letter, i) => wav.setUint8(at + i, letter.charCodeAt(0)));
    word(0, "RIFF");
    wav.setUint32(4, wav.byteLength - 8, true);
    word(8, "WAVEfmt ");
    [16, 1 | (1 << 16), RATE, 2 * RATE, 2 | (16 << 16)].forEach((value, i) => wav.setUint32(16 + 4 * i, value, true));
    word(36, "data");
    wav.setUint32(40, 2 * (end - start), true);
    for (let i = start; i < end; i++) wav.setInt16(44 + 2 * (i - start), Math.max(-1, Math.min(1, ring.samples[i % KEPT])) * 32_767, true);
    return base64(new Uint8Array(wav.buffer));
  };

  // The sound of the call, ours too, in pieces of a second, each with its time, until Pots takes them.
  seat.record = (on) => {
    if (!on) {
      tape?.stop();
      tape = undefined;
      return;
    }
    if (tape) return;
    audio();
    tape = new MediaRecorder(mix.stream, { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 32_000 });
    const from = Date.now();
    tape.ondataavailable = async ({ data }) => {
      const line = { tape: from, at: Date.now(), data: "" };
      seat.sound.push(line);
      if (seat.sound.length > 3_600) seat.sound.shift();
      line.data = base64(new Uint8Array(await data.arrayBuffer()));
    };
    tape.start(1_000);
  };
  seat.takeSound = (after) => {
    seat.sound = seat.sound.filter((line) => line.at > after);
    return seat.sound.filter((line) => line.data).slice(0, 60);
  };

  // What it says waits for a gap. When none comes for long, the bot is told, and it waits on: only the bot can say it
  // at once, or drop it.
  const GAP = setup.gap ?? 500;
  const PATIENCE = setup.patience ?? 8_000;
  let queue = [];
  let stops = 0;
  const broken = new Map();
  const waited = new Set();
  let atOnce = new Set();
  // What a shown video says has no person. Its own video is not in the sound that is kept for the bot's second ear.
  const shown = new Map();
  const utterances = potsUtterances((event) => emit({ ...event, ...shown.get(event.who) }), setup.pauses);
  let me = "";
  const others = (within) => utterances.speaks(Date.now(), within, me) || Date.now() - loudAt < within;
  // An empty sound is one of words that the voice has no sound for.
  const decoded = async (sound) => (sound ? audio().decodeAudioData(Uint8Array.from(atob(sound), (c) => c.charCodeAt(0)).buffer) : audio().createBuffer(1, 2_400, 48_000));
  // Of words that it cannot read, a voice makes silence, or a noise of up to half a second. Nobody says 50 letters in a
  // second, and one of Chinese, Japanese or Korean takes longer than two others. So a sound that says its words is loud
  // for more pieces of 20 ms than they have letters.
  const says = (text, buffer) => {
    const sides = Array.from({ length: buffer.numberOfChannels }, (_, n) => buffer.getChannelData(n));
    const step = Math.round(buffer.sampleRate / 50);
    let loud = 0;
    for (let at = 0; at < buffer.length; at += step) if (sides.some((samples) => samples.subarray(at, at + step).some((sample) => Math.abs(sample) > 0.01))) loud++;
    const letters = text.match(/[\p{L}\p{N}]/gu) ?? [];
    return loud >= letters.reduce((sum, letter) => sum + (/[\u2e80-\uffef]/.test(letter) ? 2 : 1), 0);
  };
  seat.says = async (text, sound) => says(text, await decoded(sound));
  seat.say = async (id, piece, last, text, sound) => {
    const before = stops;
    const buffer = await decoded(sound);
    if (before !== stops) return false;
    if (speaking?.id !== id && !queue.some((x) => x.id === id) && piece > 0) return false;
    queue.push({ id, piece, last, text, buffer });
    return says(text, buffer) ? true : "silent";
  };
  const drop = (id) => {
    const gone = queue.filter((x) => id === undefined || x.id === id);
    queue = queue.filter((x) => !gone.includes(x));
    return gone;
  };
  seat.hurry = (ids) => void (atOnce = new Set(ids));
  const soFar = () => {
    const { node, text, buffer, started, said } = speaking;
    const part = node ? text.slice(0, Math.round(text.length * Math.min(1, (Date.now() - started) / 1000 / buffer.duration))) : "";
    return [...said, part].join("");
  };
  // The voice makes no more of this one: what is here is said, and then it ends as cut short.
  seat.breaks = (id, why) => void broken.set(id, why);
  seat.stop = (why = "stopped", only) => {
    if (only === undefined) stops++;
    const gone = drop(only);
    if (!speaking) {
      for (const id of new Set(gone.map((x) => x.id))) emit({ e: "unsaid", id, why });
      return gone.length > 0;
    }
    const { id, node } = speaking;
    const said = soFar();
    speaking = undefined;
    if (node) {
      node.onended = null;
      node.stop();
    }
    emit({ e: "cut", id, said, why, text: broken.get(id) });
    for (const other of new Set(gone.map((x) => x.id))) if (other !== id) emit({ e: "unsaid", id: other, why });
    return true;
  };
  const speak = () => {
    // What it is saying goes on before another message begins, also when its next piece came later.
    const next = speaking ? queue.find((x) => x.id === speaking.id) : queue[0];
    if (speaking?.node || !next) return;
    if (!speaking) {
      next.since ??= Date.now();
      if (!atOnce.has(next.id) && others(GAP)) {
        if (Date.now() - next.since > PATIENCE && !waited.has(next.id)) {
          waited.add(next.id);
          emit({ e: "waits", id: next.id, seconds: Math.round((Date.now() - next.since) / 1000) });
        }
        return;
      }
    }
    queue.shift();
    const node = audio().createBufferSource();
    own.add(node);
    node.buffer = next.buffer;
    connect.call(node, mic);
    connect.call(node, mix);
    if (!speaking) {
      utterances.between();
      emit({ e: "saying", id: next.id });
    }
    speaking = { ...next, node, started: Date.now(), said: speaking?.said ?? [] };
    node.onended = () => {
      const { id, last, said, text } = speaking;
      if (last) {
        speaking = undefined;
        emit({ e: "said", id });
      } else speaking = { id, said: [...said, text], waits: Date.now() };
    };
    node.start();
  };
  seat.speaking = () => speaking?.id ?? null;

  // A call where nothing is said or typed for long may be one that everybody forgot.
  const quietFor = () => window.potsSetup?.quiet ?? 20 * 60_000;
  let quietFrom = Date.now();
  let quietTimes = 1;
  const stirred = () => ([quietFrom, quietTimes] = [Date.now(), 1]);

  // What the script of the site tells.
  seat.caption = ({ name, mine, ...caption }) => {
    captioned = Date.now();
    stirred();
    if (name) shown.set(caption.who, { name, mine });
    if (caption.who !== me) utterances.caption(caption, Date.now());
  };
  seat.voice = (who) => {
    if (me && who !== me) utterances.voice(who, Date.now());
  };
  seat.typed = (message) => {
    stirred();
    utterances.between();
    emit({ e: "typed", ...message });
  };
  // Before the bot is in, the page announces its devices, not what happens in the call.
  seat.notice = (text, always) => (always || state === "in") && emit({ e: "notice", text });
  seat.asks = (text) => emit({ e: "asks", text });
  let toldUnread = false;
  seat.unread = (why) => {
    if (!toldUnread) emit({ e: "unread", text: why });
    toldUnread = true;
  };

  let state = "";
  let present = [];
  let alone = 0;
  let withOthers = false;
  let captioned = 0;
  let deaf = 0;
  let toldDeaf = false;
  // Sound is not speech, so it is worth telling only once: at first the captions may be in a wrong language, later they
  // may have broken.
  const DEAF_AT_FIRST = 8_000;
  const DEAF_LATER = 5 * 60_000;
  const nameOf = (p) => `${p.id}\n${p.name}`;
  const look = (seat.look = () => {
    const site = window.potsSite;
    if (!site) return;
    const next = site.state();
    if (next !== state) {
      state = next;
      emit({ e: "state", state, ...(state !== "in" && state !== "waiting" && site.says?.() ? { text: site.says() } : {}) });
      if (state !== "in") {
        seat.stop("left");
        seat.record(false);
      }
    }
    if (state !== "in") return;
    keepClips();
    const now = site.people();
    me = now.find((p) => p.me)?.id ?? me;
    if (now.length && (now.length !== present.length || now.some((p, i) => nameOf(p) !== nameOf(present[i])))) {
      const before = new Set(present.map((p) => p.id));
      const after = new Set(now.map((p) => p.id));
      emit({ e: "people", people: now, came: now.filter((p) => !p.me && !before.has(p.id)), went: present.filter((p) => !p.me && !after.has(p.id)) });
      present = now;
    }
    const company = now.some((p) => !p.me);
    if (company) [withOthers, alone] = [true, 0];
    else if (withOthers) {
      alone ||= Date.now();
      if (Date.now() - alone > 6_000) {
        withOthers = false;
        emit({ e: "alone" });
      }
    }
  });
  seat.now = () => ({
    state,
    doing: does(),
    people: present,
    saying: speaking ? { id: speaking.id, soFar: soFar() } : null,
    waiting: [...new Set(queue.map((x) => x.id))].filter((id) => id !== speaking?.id),
  });

  // What the others show, as the script of the site finds it: what someone presents, someone's camera. Once a second
  // each is drawn small and set against the second before. One that changed and then stood still shows something new,
  // and that goes in the log. A wake brings the newest picture of each that has changed since the bot last got one.
  // A pixel has changed when its red, green and blue together moved by OTHER; a page flip that keeps the red moves the
  // rest. A part has changed when SHARE of its pixels did: a page flip or a scroll, not a cursor or one word; a person
  // who holds something up to the camera, not one who talks.
  const SMALL = 160;
  const OTHER = 40;
  const SHARE = { presentation: 0.002, camera: 0.25 };
  const GONE = 10_000;
  const parts = new Map();
  const ownShow = (video) => {
    const labels = new Set((shared?.getVideoTracks() ?? []).map((track) => track.label));
    return video.srcObject?.getVideoTracks?.().some((track) => labels.has(track.label)) ?? false;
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
    for (const { id, kind, name, video } of state === "in" ? (window.potsSite?.parts?.() ?? []) : []) {
      if (!video.videoWidth || video.readyState < 2 || ownShow(video)) continue;
      const part = parts.get(id) ?? {};
      parts.set(id, Object.assign(part, { kind, name, video, gone: undefined }));
      found.add(id);
      const pixels = small(part);
      const before = part.last;
      part.last = pixels;
      if (!before) {
        part.scene = pixels;
        emit({ e: "shown", kind, name });
      } else if (changed(kind, pixels, before)) part.since ??= now;
      else {
        if (changed(kind, pixels, part.scene)) emit({ e: "shown", kind, name, ...(part.since ? { from: part.since } : {}) });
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

  let lookedAt = Date.now();
  setInterval(() => {
    const now = Date.now();
    const quiet = state === "in" ? seat.quietFor(now - lookedAt) : null;
    const loud = quiet !== null;
    lookedAt = now;
    if (loud) {
      loudAt = now - quiet;
      stirred();
      utterances.sound(loudAt);
    }
    utterances.tick(now);
    speak();
    if (speaking?.waits && (now - speaking.waits > 15_000 || broken.has(speaking.id))) seat.stop("voice", speaking.id);
    if (loud && now - captioned > 3_000) deaf += 50;
    else if (now - captioned <= 3_000) deaf = 0;
    if (!toldDeaf && deaf >= (captioned ? DEAF_LATER : DEAF_AT_FIRST)) {
      toldDeaf = true;
      emit({ e: "deaf" });
    }
    if (state !== "in") stirred();
    if (now - quietFrom > quietFor() * quietTimes) {
      emit({ e: "quiet", minutes: Math.round((now - quietFrom) / 60_000) });
      quietTimes *= 2;
    }
    if (now - seat.heardFrom > LEASH && state === "in") {
      seat.heardFrom = Infinity;
      emit({ e: "leash" });
      void window.potsSite?.leave();
    }
  }, 50);
  setInterval(look, 300);
  setInterval(lookAtParts, 1_000);
  void seat.dress();
})();
