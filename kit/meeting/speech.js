// What the bot says in a call: its messages in order, each in pieces of a sentence or so, as its voice makes them. A message
// waits for a pause of the others, is said, and is held while someone else speaks; then it goes on by itself.
// It takes times and gives events, and asks for sound with play and hush, so a test can run it without any.
globalThis.potsSpeech = (emit, { play, hush, begins }, { gap = 1_000, stops = 500, breath = 300, wordless = 2_000, away = 30_000, patience = 8_000, late = 15_000 } = {}) => {
  const WAITS = { is: "waits" };
  // Each { id, pieces, whole }; whole when its last piece is there. The first one is the one that is said or held.
  let messages = [];
  // One of:
  //   { is: "waits" }
  //   { is: "says", at, from, began, waits, since }: the piece `at`, from that ms of it on, since `began`; without `began`
  //     the voice still makes that piece, since `waits`. It has spoken on without a hold since `since`
  //   { is: "holds", at, from, since, heard, wake, sign }: goes on there. It has held since `since`, and `heard` is what
  //     people heard of it. A wake that told the bot of it owns it: `wake` is "told" until the bot has that wake, and
  //     "works" until it is done. `sign` is when Pots last showed that this still goes on
  let speech = WAITS;
  const atOnce = new Set();
  // The words that went out to Pots and wait there to be judged, each with its time, and when the last ones went out. They
  // are no part of the state: they can go out just before their voice stops what is said.
  const open = new Map();
  let gaveAt = -Infinity;
  // How long someone has spoken. A gap as between two words does not begin it anew, and does not count.
  const spoken = { ms: 0, at: -Infinity };
  const count = ({ since, at }) => {
    if (since === undefined) return;
    if (since - spoken.at > breath) spoken.ms = 0;
    spoken.ms += at - Math.max(since, spoken.at);
    spoken.at = at;
  };

  const soFar = (t) => {
    if (speech.is === "holds") return speech.heard;
    const { pieces } = messages[0];
    const { text, seconds } = pieces[speech.at] ?? {};
    const part = speech.began === undefined ? "" : text.slice(0, Math.round(text.length * Math.min(1, (speech.from + t - speech.began) / 1000 / seconds)));
    return [...pieces.slice(0, speech.at).map((piece) => piece.text), part].join("");
  };

  const stop = (t, why, only) => {
    const gone = messages.filter(({ id }) => only === undefined || id === only);
    const cut = speech.is !== "waits" && gone.includes(messages[0]) ? messages[0] : undefined;
    const said = cut && soFar(t);
    if (cut) {
      if (speech.began !== undefined) hush();
      speech = WAITS;
    }
    messages = messages.filter((message) => !gone.includes(message));
    if (cut) emit({ e: "cut", id: cut.id, said, why, text: cut.broken });
    for (const { id } of gone) if (id !== cut?.id) emit({ e: "unsaid", id, why });
    return gone.length > 0;
  };

  // It goes on from the beginning of the piece, so that people hear a whole sentence, but only once: a piece that is held
  // again goes on from where it was, and so it comes to its end however often someone speaks.
  const hold = (t) => {
    const [message] = messages;
    const heard = soFar(t);
    let { from } = speech;
    if (speech.began !== undefined) {
      hush();
      const piece = message.pieces[speech.at];
      from = piece.repeats ? from + t - speech.began : 0;
      piece.repeats = true;
    }
    message.free = undefined;
    atOnce.delete(message.id);
    speech = { is: "holds", at: speech.at, from, since: t, heard };
  };

  const sayNext = (t) => {
    const piece = messages[0].pieces[speech.at];
    if (!piece) return;
    speech = { ...speech, began: t };
    if (!messages[0].begun && !piece.silent) {
      messages[0].begun = true;
      emit({ e: "saying", id: messages[0].id });
    }
    play(piece.sound, speech.from);
  };

  const says = (t, at, from) => {
    begins();
    speech = { is: "says", at, from, waits: t, since: t };
    sayNext(t);
  };

  // Whether someone speaks into its words. New words count too: a voice can be too low to be found.
  // Meet writes the last words of a sentence late, and those are no reason to stop when it has only just begun.
  const spokenInto = ({ voice, words }) => {
    if (!messages[0].onlyWords && voice.since !== undefined && spoken.ms >= stops) return true;
    return words > speech.since && (voice.at > speech.since || words - speech.since >= wordless);
  };

  // When someone last spoke. Words come soon after their voice, so words that come long after one are of a voice that was
  // too low to be found.
  const spoke = ({ voice, words }) => (words - voice.at >= wordless ? words : voice.at);

  // Whether what is held waits for Pots: for whom the words were, or that the bot is done with the wake that told it.
  // When Pots is away, that ends by itself.
  const waitsForPots = (t, works) => {
    for (const [words, at] of open) if (t - at >= away) open.delete(words);
    if (speech.wake === "works" && works) speech.sign = t;
    return open.size > 0 || (speech.wake !== undefined && t - speech.sign < away);
  };

  return {
    // What the room is like now: `voice` is since when someone speaks, if someone does, and when someone was last heard;
    // `words` when new words of someone were last seen; `writes` that such words have not gone out to Pots yet; `works`
    // that the bot works.
    tick: (t, room) => {
      count(room.voice);
      const [message] = messages;
      if (!message) return;
      const hurries = atOnce.has(message.id);
      if (speech.is === "says") {
        if (spokenInto(room)) return hold(t);
        if (speech.began !== undefined) return;
        sayNext(t);
        if (speech.began === undefined && (message.broken !== undefined || t - speech.waits > late)) stop(t, "voice", message.id);
        return;
      }
      const held = speech.is === "holds";
      if (held && !hurries) {
        if (waitsForPots(t, room.works)) return void (message.free = undefined);
        if (t - speech.since < wordless) return;
      }
      message.free ??= t;
      const pause = t - spoke(room);
      if (hurries ? pause < breath : pause < gap || (held && room.writes)) {
        if (t - message.free <= patience || message.told) return;
        message.told = true;
        return emit({ e: "waits", id: message.id, seconds: Math.round((t - message.free) / 1000), ...(held ? { said: speech.heard } : {}), ...(hurries ? { atOnce: true } : {}) });
      }
      // A voice without words can be its own, out of someone's loudspeaker, and would stop it again and again. What the
      // bot asked to say at once stops for a voice all the same: when that was its own, it goes on later by itself.
      if (hurries) message.onlyWords = false;
      else if (held && gaveAt < speech.since) message.onlyWords = true;
      const { at = 0, from = 0 } = speech;
      says(t, at, from);
    },
    add: (id, first, last, piece) => {
      let message = messages.find((each) => each.id === id);
      if (!message && !first) return false;
      if (!message) messages.push((message = { id, pieces: [], whole: false }));
      message.pieces.push(piece);
      message.whole = last;
      return true;
    },
    // The sound of the piece has come to its end.
    ended: (t) => {
      const [{ id, whole, pieces }] = messages;
      if (!whole || speech.at + 1 < pieces.length) return void (speech = { is: "says", at: speech.at + 1, from: 0, waits: t, since: speech.since });
      messages.shift();
      speech = WAITS;
      emit({ e: "said", id });
    },
    stop,
    // The voice makes no more of this one: what is here is said, and then it ends as cut short.
    breaks: (id, why) => {
      const message = messages.find((each) => each.id === id);
      if (message) message.broken = why;
    },
    // These begin in the next gap between words, without waiting for a pause or for Pots: the bot asked for it. Who
    // speaks into them holds them as anything else. When no gap comes for long, the bot is told again.
    hurry: (ids) => {
      for (const id of ids) atOnce.add(id);
      for (const message of messages) if (ids.includes(message.id)) message.free = message.told = undefined;
    },
    // Words of someone went out to Pots.
    gave: (words, t) => {
      open.set(words, t);
      gaveAt = t;
    },
    // A wake tells the bot that it paused in this. From now on that wake owns it, until the bot is done with the wake,
    // stops this, or says something else.
    told: (t) => {
      if (speech.is === "holds") Object.assign(speech, { wake: "told", sign: t });
    },
    // Pots knows for whom these words are, each as they were at that time. When they woke the bot, it has that wake now.
    decided: (all, woke) => {
      for (const [words, t] of all) if (open.get(words) <= t) open.delete(words);
      if (woke && speech.wake) speech.wake = "works";
    },
    // The bot is done with all wakes that it has.
    done: () => {
      if (speech.wake === "works") speech.wake = undefined;
    },
    // The bot says something else, now that it knows what was said into its words.
    instead: (t) => speech.wake !== undefined && stop(t, "stopped"),
    now: (t) => {
      const saying = speech.is === "waits" ? null : { id: messages[0].id, soFar: soFar(t), ...(speech.is === "holds" ? { held: true } : {}) };
      return { saying, waiting: messages.slice(saying ? 1 : 0).map(({ id }) => id) };
    },
  };
};
