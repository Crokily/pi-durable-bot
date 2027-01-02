// Everything that knows Google Meet, in its page: what is said, typed and shown there, who is there, and the page's
// buttons as actions. Pots opens the page with ?hl=en, so its words are English for every account. A bot may keep its
// own copy in its folder (meeting/meet.google.com.js); docs/meetings.md says what a script for a site must do.
(() => {
  if (window.top !== window) return;
  const seat = window.potsSeat;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (what, ms = 5_000, step = 60) => {
    for (const end = Date.now() + ms; ; await wait(step)) {
      const value = what();
      if (value || Date.now() > end) return value || null;
    }
  };
  const seen = (e) => e.getBoundingClientRect().width > 0;
  const icons = (e) => [...e.querySelectorAll("i")].map((i) => i.textContent.trim());
  const words = (e) => [(e.getAttribute("aria-label") || "").trim(), (e.innerText || "").replace(/\s+/g, " ").trim()];
  const PRESSED = "button,[role=button],[role=menuitem],[role=option],[role=switch],li";
  const find = (label, among = PRESSED, root = document) => [...root.querySelectorAll(among)].find((e) => seen(e) && !e.disabled && words(e).some((text) => label.test(text)));
  const icon = (...names) => [...document.querySelectorAll("button")].find((b) => seen(b) && icons(b).some((name) => names.includes(name)));
  const text = () => document.body?.innerText ?? "";
  const page = () => text().replace(/\n+/g, " | ").slice(0, 500);
  const escaped = (label) => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const device = (path) => (path || "").split("/").pop();
  const presents = (tile) => icons(tile).includes("open_in_full") || /\bpresentation\b/i.test(tile.innerText);

  // What the others show: each presentation, and the camera of each other person, with the video of it. Each tile is
  // taken as it is now, and the name of what someone presents is only in the labels of its buttons.
  const owner = (tile) => [...tile.querySelectorAll("[aria-label]")].map((e) => /^More options for (.+)$/.exec(e.getAttribute("aria-label"))?.[1]).find(Boolean) ?? "";
  const parts = () => {
    const people = window.potsSite.people();
    const mine = people.find((person) => person.me)?.id;
    const found = new Map();
    for (const video of document.querySelectorAll("video")) {
      if (!seen(video) || !video.videoWidth) continue;
      const nearest = video.closest("[data-participant-id]");
      let shown = nearest;
      while (shown && !presents(shown)) shown = shown.parentElement?.closest("[data-participant-id]");
      const tile = shown ?? nearest;
      const id = tile && device(tile.getAttribute("data-participant-id"));
      if (!id || id === mine || (found.get(id)?.video.videoWidth ?? 0) >= video.videoWidth) continue;
      found.set(id, { id, kind: shown ? "presentation" : "camera", name: (shown ? "" : people.find((person) => person.id === id)?.name) || owner(tile), video });
    }
    return [...found.values()];
  };
  // Pots runs this again when it comes back to a call it is in, also a newer Pots: what only reads the page is new then,
  // and what the page was given when the bot came in stays.
  if (window.potsSite) return void (window.potsSite.parts = parts);

  // ---- What is said: the captions as they come over the page's data channel.
  const fields = (bytes) => {
    const out = [];
    let at = 0;
    const number = () => {
      let shift = 0n;
      let value = 0n;
      let byte;
      do {
        byte = bytes[at++];
        value |= BigInt(byte & 127) << shift;
        shift += 7n;
      } while (byte & 128);
      return Number(value);
    };
    while (at < bytes.length) {
      const key = number();
      const [field, wire] = [key >> 3, key & 7];
      if (wire === 0) out.push([field, number()]);
      else if (wire === 2) {
        const size = number();
        out.push([field, bytes.subarray(at, (at += size))]);
      } else if (wire === 5) at += 4;
      else if (wire === 1) at += 8;
      else throw new Error(`unknown wire type ${wire}`);
    }
    return out;
  };
  const field = (message, number) => message?.find(([n]) => n === number)?.[1];
  const inner = (message, number) => {
    const bytes = field(message, number);
    return bytes instanceof Uint8Array ? fields(bytes) : undefined;
  };
  const string = (bytes) => (bytes instanceof Uint8Array ? new TextDecoder().decode(bytes) : undefined);
  const unzipped = async (bytes) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  // A message has the caption in field 1. From about 300 bytes on, some 70 Chinese characters, it has the same thing
  // zipped in field 2.
  const captionIn = async (bytes) => {
    const message = fields(bytes);
    const zipped = field(message, 2);
    return inner(zipped instanceof Uint8Array ? fields(await unzipped(zipped)) : inner(message, 1), 1);
  };
  let reading = Promise.resolve();
  // Meet also sends the language and its settings here, in up to 28 bytes.
  const WITHOUT_WORDS = 64;
  const captions = (channel) => {
    if (channel.label !== "captions_v2") return;
    channel.addEventListener("message", ({ data }) => {
      reading = reading
        .then(async () => {
          const bytes = new Uint8Array(data instanceof Blob ? await data.arrayBuffer() : (data.buffer ?? data));
          const caption = await captionIn(bytes);
          const body = inner(caption, 3);
          const said = string(field(body, 3));
          const who = device(string(field(body, 6)));
          // Meet writes captions of a video that someone shows, too.
          const shown = presentations.has(who) && (seat.sharing() ? { mine: true, name: "What you present" } : { name: "What someone presents" });
          if (said !== undefined) seat.caption({ id: field(caption, 1), who, text: said, ...shown });
          else if (bytes.length > WITHOUT_WORDS) seat.unread(`${bytes.length} bytes without words`);
        })
        .catch((error) => seat.unread(String(error)));
    });
  };
  const Peer = window.RTCPeerConnection;
  if (Peer) {
    const create = Peer.prototype.createDataChannel;
    Peer.prototype.createDataChannel = function (...args) {
      const channel = create.apply(this, args);
      captions(channel);
      return channel;
    };
    window.RTCPeerConnection = new Proxy(Peer, {
      construct(target, args, as) {
        const peer = Reflect.construct(target, args, as);
        peer.addEventListener("datachannel", (event) => captions(event.channel));
        return peer;
      },
    });
  }

  // ---- Who speaks: the bars in a person's tile change their class while that person makes sound.
  const speaking = (changes) => {
    for (const { target } of changes) {
      if (target.tagName !== "DIV" || target.childNodes.length) continue;
      const tile = target.closest("[data-participant-id]");
      if (tile) seat.voice(device(tile.getAttribute("data-participant-id")));
    }
  };

  // ---- What the page says for people who do not see it, and the chat.
  // What was sent, or announced before the panel with the chat was open: such a row has no author and is no news.
  const had = [];
  const isHad = (text) => had.some((sent) => sent.at > Date.now() - 600_000 && flat(text).startsWith(flat(sent.text)));
  const told = new Map();
  const typed = new Map();
  const authors = [];
  const flat = (value) => value.replace(/\s+/g, "");
  const announced = (changes) => {
    for (const { target } of changes) {
      const region = (target.nodeType === 1 ? target : target.parentElement)?.closest?.("[data-mdc-dom-announce],[aria-live]");
      // A list of messages or a menu that says its changes is no announcement, and a window is told as a window.
      if (!region || region.closest('[aria-label="Captions"],[role=dialog],[role=alertdialog]') || region.querySelector("[data-message-id],[role=menuitem],[role=option]")) continue;
      const line = withButtons(region);
      if (!line || Date.now() - (told.get(line) ?? 0) < 4_000) continue;
      told.set(line, Date.now());
      const chat = /^(.{1,80}?) says in chat: ([\s\S]*)$/.exec(line);
      if (chat) authors.push({ name: chat[1], text: chat[2].trim(), at: Date.now() });
      else seat.notice(line);
    }
  };
  const chatText = (row) => {
    const copy = row.cloneNode(true);
    for (const e of copy.querySelectorAll("button,[role=button],[role=tooltip],i")) e.remove();
    for (const e of copy.querySelectorAll("br,div,p,li")) e.append("\n");
    return copy.textContent.replace(/[ \t]*\n\s*/g, "\n").trim();
  };
  const buttonsIn = (e) => [...new Set([...e.querySelectorAll("button,[role=button]")].filter(seen).map((b) => words(b)[0] || chatText(b).replace(/\s+/g, " ")).filter(Boolean))];
  const withButtons = (e) => {
    const says = chatText(e).replace(/\s+/g, " ");
    return says && [says.length > 1_000 ? `${says.slice(0, 1_000)}…` : says, ...(buttonsIn(e).length ? [`(its buttons: ${buttonsIn(e).join(", ")})`] : [])].join(" ");
  };
  const chat = () => {
    const now = Date.now();
    for (const row of document.querySelectorAll("[data-message-id]")) {
      const id = row.getAttribute("data-message-id");
      if (!typed.has(id)) typed.set(id, { text: chatText(row), at: now, done: false });
    }
    for (const [id, message] of typed) {
      if (message.done) continue;
      const from = authors.findIndex((a) => flat(a.text) === flat(message.text) || flat(message.text).startsWith(flat(a.text)));
      if (from < 0 && now - message.at < 1_500) continue;
      message.done = true;
      const [author] = from < 0 ? [] : authors.splice(from, 1);
      if (author || !isHad(message.text)) seat.typed({ id: device(id), name: author?.name, text: author?.text ?? message.text });
    }
    for (const author of [...authors]) {
      if (now - author.at < 2_500) continue;
      authors.splice(authors.indexOf(author), 1);
      had.push({ text: author.text, at: now });
      seat.typed({ id: `a${author.at}`, name: author.name, text: author.text });
    }
  };

  // ---- Windows of Meet. Of some there is only one thing to do with them; every other one is the bot's.
  const ANSWERS = [
    [/call ends in|call will end/i, /^(Got it|Dismiss|OK|Close)/i],
    [/being recorded|recorded|taking notes|transcri|Gemini/i, /^(Join now|Got it|OK|Accept|Continue|I agree)/i],
    [/needs permission to screen share/i, /^OK/i],
  ];
  const PASSED = /^(Got it|Dismiss|Close|OK)$/i;
  // While an action of the bot runs, a window is most often one that it opened. One that is still there after it is told.
  let opens = 0;
  const opening = (action) => async (...given) => {
    opens++;
    try {
      return await action(...given);
    } finally {
      opens--;
    }
  };
  const dialogs = () => {
    for (const box of document.querySelectorAll("[role=dialog],[role=alertdialog]")) {
      const choices = buttonsIn(box);
      if (!seen(box)) box.potsTold = undefined;
      if (!seen(box) || box.potsTold === choices.join() || opens || closesSoon(box)) continue;
      box.potsTold = choices.join();
      const says = withButtons(box);
      if (!says) continue;
      const answer = ANSWERS.find(([asks]) => asks.test(says))?.[1] ?? (choices.length && choices.every((choice) => PASSED.test(choice)) ? PASSED : undefined);
      const button = answer && find(answer, "button,[role=button]", box);
      if (!button) {
        seat.asks(says);
        continue;
      }
      seat.notice(`${says} "${words(button)[0] || chatText(button)}" was pressed`, true);
      button.click();
    }
  };

  const watch = () => {
    new MutationObserver(speaking).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ["class"] });
    new MutationObserver(announced).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  };
  if (document.documentElement) watch();
  else addEventListener("DOMContentLoaded", watch);
  setInterval(() => {
    if (document.body) chat();
  }, 250);
  setInterval(() => {
    if (document.body) dialogs();
  }, 1_000);

  // ---- The page as facts and actions. An action answers when the page shows that it worked, or says what is there.
  const WAITING = /wait until a meeting host|asking to be let in|let you in soon|asking to join/i;
  const REFUSED = /can.t join this (video )?call|not allowed to join|denied your request|no one responded to your request/i;
  const REMOVED = /you.ve been removed|removed you from the (call|meeting)/i;
  let wasIn = false;
  let mine = "";
  const state = () => {
    if (!document.body) return "out";
    if (icon("call_end")) {
      // Someone in the call can say or type the words of the waiting room, which has no people.
      if (!inside() && WAITING.test(text())) return "waiting";
      wasIn = true;
      return "in";
    }
    if (WAITING.test(text())) return "waiting";
    if (REMOVED.test(text())) return "removed";
    if (REFUSED.test(text())) return "refused";
    // For a moment, a new layout has no buttons.
    return wasIn && document.querySelector("[data-participant-id]") ? "in" : "out";
  };
  // Meet folds tiles into "2 others" when it lacks room, so a person whose tile is gone has left only when the number on
  // the People button says so.
  const known = new Map();
  const inside = () => {
    const button = [...document.querySelectorAll("button,[role=button]")].find((b) => /^People/i.test(b.getAttribute("aria-label") || document.getElementById(b.getAttribute("aria-labelledby"))?.textContent || ""));
    return Number(/\d+/.exec(button?.innerText ?? "")?.[0] ?? 0);
  };
  const presentations = new Set();
  const people = () => {
    const now = Date.now();
    const tiles = new Map();
    for (const tile of document.querySelectorAll("[data-participant-id]")) {
      const id = device(tile.getAttribute("data-participant-id"));
      const marks = icons(tile);
      const lines = tile.innerText.split("\n").map((line) => line.trim()).filter((line) => line && !marks.includes(line));
      if (marks.includes("visual_effects")) mine = id;
      if (presents(tile)) presentations.add(id);
      tiles.set(id, tiles.get(id) || lines[0] || "");
    }
    for (const id of presentations) known.delete(id);
    for (const [id, name] of tiles) if (!presentations.has(id)) known.set(id, { name: name || known.get(id)?.name || "", since: known.get(id)?.since ?? now, at: now });
    const total = inside() - [...tiles.keys()].filter((id) => presentations.has(id)).length;
    for (const [id, { at }] of [...known].sort(([, a], [, b]) => a.at - b.at)) if (at < now && known.size > total) known.delete(id);
    return [...known].filter(([, { name, since }]) => name || now - since > 5_000).map(([id, { name }]) => ({ id, name, me: id === mine }));
  };
  const buttons = () => [
    ...new Set(
      [...document.querySelectorAll("button,[role=menuitem],[role=option],[role=switch]")]
        .filter(seen)
        .map((b) => (words(b)[0] || b.innerText.split("\n").map((line) => line.trim()).filter((line) => line && !icons(b).includes(line)).join(" ")).slice(0, 60))
        .filter(Boolean),
    ),
  ];
  const missing = (what) => ({ done: false, why: `the page has no ${what} now`, buttons: buttons() });

  const join = async () => {
    let pressed = false;
    for (const end = Date.now() + 45_000; Date.now() < end; await wait(120)) {
      const now = state();
      if (now === "in" || now === "refused" || (pressed && now === "waiting")) return { state: now, ...(now === "refused" ? { page: page() } : {}) };
      find(/^(Got it|Not now|Dismiss|No thanks)$/i)?.click();
      if (pressed) continue;
      const guest = find(/^Continue as (a )?guest/i);
      if (guest) {
        guest.click();
        await until(() => !find(/^Continue as (a )?guest/i), 3_000);
        continue;
      }
      const box = [...document.querySelectorAll("input")].find((e) => seen(e) && /^(text|)$/.test(e.getAttribute("type") ?? "") && !e.readOnly);
      if (box && !box.value) {
        box.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(box, seat.name);
        box.dispatchEvent(new Event("input", { bubbles: true }));
        await wait(200);
      }
      const go = find(/^(Join now|Ask to join|Switch here|Join anyway)$/i);
      if (!go) continue;
      go.click();
      pressed = true;
    }
    return { state: "out", page: page(), buttons: buttons() };
  };

  const leave = async () => {
    const end = icon("call_end");
    if (!end) return { done: true };
    end.click();
    await until(() => find(/^Just leave the call/i) || !icon("call_end"), 1_500);
    find(/^Just leave the call/i)?.click();
    return { done: (await until(() => !icon("call_end"), 5_000)) !== null };
  };

  const toggle = async (off, on, wanted) => {
    const now = find(off) ? true : find(on) ? false : undefined;
    if (now === undefined) return missing("such button");
    if (now !== wanted) (now ? find(off) : find(on)).click();
    return { done: (await until(() => find(wanted ? off : on), 3_000)) !== null };
  };

  const share = async () => {
    if (seat.sharing()) return { done: true };
    const button = () => icon("computer_arrow_up", "present_to_all") ?? find(/^(Share screen|Present now)/i);
    if (!(await until(button, 3_000))) return missing("button to present");
    // Just after another presentation ended, a press can do nothing.
    let pressed = 0;
    const began = Date.now();
    await until(() => {
      if (seat.sharing() || seat.refused() || seat.asksPerson()) return true;
      if (seat.asksFor()) return;
      if (Date.now() - began > 9_000) return true;
      const tab = find(/^(present_to_all )?(A tab|Share a tab|Tab)$/i, "[role=menuitem],li");
      if (tab) tab.click();
      else if (Date.now() - pressed > 2_500) {
        pressed = Date.now();
        button()?.click();
      }
    }, 30_000);
    if (seat.sharing()) return { done: true };
    const why = seat.refused() ? `Chrome shows nothing: ${seat.refused()}` : seat.asksFor() ? "Chrome has not answered for 30 s" : "Meet did not start to present";
    return { done: false, why, page: page(), buttons: buttons() };
  };

  const admit = async (name) => {
    const rows = () => [...document.querySelectorAll("button,[role=button]")].filter((b) => seen(b) && !b.disabled && words(b).some((label) => /^Admit\b(?! all)/i.test(label)));
    if (!rows().length) {
      find(/guests? waiting|View all/i)?.click();
      await until(() => rows().length, 3_000);
    }
    const whose = (button) => {
      for (let e = button.parentElement, up = 0; e && up < 6; e = e.parentElement, up++) {
        const rest = chatText(e).split("\n")[0];
        if (rest) return rest;
      }
      return "";
    };
    const waiting = rows();
    // "Ann" is not Anna: a part of a name must be whole words of it, and of one person only.
    const named = (label) => waiting.filter((b) => [whose(b), ...words(b).map((text) => text.replace(/^Admit\s+/i, ""))].some((text) => label.test(text)));
    const exact = name ? named(new RegExp(`^${escaped(name)}$`, "iu")) : waiting;
    const hits = exact.length ? exact : named(new RegExp(`(^|[^\\p{L}\\p{N}])${escaped(name)}($|[^\\p{L}\\p{N}])`, "iu"));
    const [hit] = hits.length === 1 ? hits : [];
    if (!hit) return { done: false, why: waiting.length ? "say which one" : "nobody waits", waiting: waiting.map(whose) };
    const who = whose(hit);
    hit.click();
    await until(() => !hit.isConnected || !seen(hit), 3_000);
    return { done: true, admitted: who };
  };

  // While the page still loads, the window with the choice of language can come late, or come again after it was closed.
  let settled = Infinity;
  const LATE = 15_000;
  const LANGUAGE = '[role=combobox][aria-label="Meeting language"]';
  const languageBox = () => [...document.querySelectorAll(LANGUAGE)].find(seen);
  // The window can stand at another of its pages, where the choice of language is there and not seen.
  const closesSoon = (box) => Date.now() < settled + LATE && box.querySelector(LANGUAGE) !== null;
  setInterval(() => {
    if (Date.now() > settled && Date.now() < settled + LATE && languageBox()) find(/^Close dialog/i)?.click();
  }, 500);
  const captionsIn = async (language) => {
    settled = Infinity;
    try {
      return await setCaptions(language);
    } finally {
      settled = Date.now();
    }
  };
  const setCaptions = async (language) => {
    const on = () => document.querySelector('[role=region][aria-label="Captions"]');
    if (!on()) {
      const button = await until(() => {
        const turnOn = find(/^Turn on captions/i);
        const menu = find(/^Captions and translation/i);
        if (!turnOn && menu?.getAttribute("aria-expanded") !== "true") menu?.click();
        return turnOn;
      }, 8_000, 700);
      if (!button) return missing("button for captions");
      button.click();
      if (!(await until(on, 6_000))) return { done: false, why: "the captions did not come on", page: page() };
    }
    if (!language) return { done: true };
    const box = languageBox;
    if (!box()) {
      (await until(() => find(/^Open caption settings/i)))?.click();
      if (!(await until(box, 6_000))) return { done: false, why: "captions are on; the page has no choice of language now", page: page() };
    }
    const names = (value) => value.toLowerCase().replace(/ beta$/, "").match(/[a-z]+/g) ?? [];
    const wanted = names(language);
    const fits = (value) => wanted.every((word) => names(value).includes(word));
    const now = () => box()?.innerText.replace(/^\s*language\s*/i, "").replace(/\s+/g, " ").trim() ?? "";
    const close = () =>
      until(
        () => {
          const button = find(/^Close dialog/i);
          button?.click();
          return !button;
        },
        4_000,
        250,
      );
    if (!fits(now())) {
      box().click();
      const options = () => [...document.querySelectorAll("[role=option]")].filter(seen);
      await until(() => options().length > 5, 4_000);
      const name = (e) => e.innerText.replace(/\s+/g, " ").trim();
      const hits = options().filter((e) => fits(name(e)));
      const hit = hits.length > 1 ? hits.find((e) => names(name(e)).length === wanted.length) : hits[0];
      if (!hit) {
        const offered = (hits.length ? hits : options()).map(name);
        document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await close();
        return { done: false, why: "captions are on; no one language fits", languages: offered };
      }
      hit.click();
      await until(() => fits(now()), 4_000);
      await wait(300);
      find(/^(Got it|Change|Confirm|OK)$/i, "[role=dialog] button,[role=alertdialog] button")?.click();
    }
    const chosen = now();
    await close();
    return { done: true, language: chosen };
  };

  const react = async (emoji) => {
    const offered = () => [...document.querySelectorAll("[data-emoji]")].filter(seen);
    if (!offered().length) {
      (icon("mood") ?? find(/^Send a reaction/i))?.click();
      await until(() => offered().length, 2_500);
    }
    const hit = offered().find((e) => e.getAttribute("data-emoji") === emoji);
    if (!hit) return { done: false, why: "Meet does not offer it", offered: offered().map((e) => e.getAttribute("data-emoji")) };
    (hit.closest("button") ?? hit).click();
    return { done: true };
  };

  const press = async (label) => {
    const wanted = label.trim();
    const button = icon(wanted) ?? find(new RegExp(`^${escaped(wanted)}`, "i")) ?? find(new RegExp(escaped(wanted), "i"));
    if (!button) return missing(`button "${wanted}"`);
    const pressed = words(button).find(Boolean);
    button.click();
    await wait(350);
    return { done: true, pressed, buttons: buttons() };
  };

  // Text goes in as a person types it, from outside the page: Pots types after chatBox, and then asks to send.
  const typingBox = () => [...document.querySelectorAll('textarea,[contenteditable=true],[role=textbox]')].find((e) => seen(e) && !e.closest('[aria-label="Captions"]'));
  const inBox = () => typingBox()?.value ?? typingBox()?.innerText ?? "";
  const chatBox = async () => {
    if (!typingBox()) {
      (icon("chat", "chat_bubble") ?? find(/^Chat with everyone/i))?.click();
      await until(typingBox, 3_000);
    }
    const box = typingBox();
    if (!box) return missing("box to type in");
    // The host can turn the chat off: then the box is there, and takes nothing.
    if (!(await until(() => !box.disabled, 10_000))) return missing(`chat that takes a message (its box says: "${box.placeholder}")`);
    box.focus();
    box.select?.();
    return { done: true, ...(box.maxLength > 0 ? { most: box.maxLength } : {}) };
  };
  const sendChat = async () => {
    const before = new Set([...document.querySelectorAll("[data-message-id]")].map((e) => e.getAttribute("data-message-id")));
    const button = await until(() => icon("send") ?? find(/^Send a message/i, "button"), 1_500);
    if (!button) return missing("button to send");
    // Just after it came in, Meet lets nothing be sent for some seconds, and a press does nothing.
    const text = inBox();
    if (!text.trim()) return missing("text in the box to type in");
    had.push({ text, at: Date.now() });
    // Someone else's message can come at the same moment, so the new one must have these words.
    const fresh = () =>
      [...document.querySelectorAll("[data-message-id]")].find((e) => !before.has(e.getAttribute("data-message-id")) && flat(chatText(e)).startsWith(flat(text).slice(0, 40)))?.getAttribute("data-message-id");
    let id = null;
    for (const end = Date.now() + 20_000; !id && Date.now() < end; id = await until(fresh, 1_500)) {
      if (inBox().trim()) (icon("send") ?? button).click();
      else if (Date.now() > end - 15_000) break;
    }
    if (!id && inBox().trim()) return { done: false, why: "the text is still in the box, unsent", page: page(), buttons: buttons() };
    return { done: true, id: id && device(id) };
  };

  window.potsSite = {
    state,
    people,
    parts,
    title: () => document.title.replace(/^Meet\s*[-–—]\s*/, "").trim(),
    join,
    leave,
    share,
    microphone: (on) => toggle(/^Turn off microphone/i, /^Turn on microphone/i, on),
    camera: (on) => toggle(/^Turn off camera/i, /^Turn on camera/i, on),
    hand: (up) => toggle(/^Lower hand/i, /^Raise hand/i, up),
    muted: () => !!find(/^Turn on microphone/i),
    says: () => {
      const lines = text().split("\n").filter((line) => REFUSED.test(line) || REMOVED.test(line));
      return (lines.length ? lines : [document.querySelector("h1")?.innerText ?? ""]).join(" ").replace(/\s+/g, " ").trim();
    },
    admit: opening(admit),
    captions: opening(captionsIn),
    react: opening(react),
    press: opening(press),
    buttons,
    chatBox: opening(chatBox),
    sendChat: opening(sendChat),
  };
})();
