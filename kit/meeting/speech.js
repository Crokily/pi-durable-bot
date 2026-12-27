// What the bot says in a call: its messages in order, each in pieces of a clause or so, as its voice makes them. A message
// waits for a pause of the others, is said, and is held while someone else speaks; then it goes on by itself.
// It takes times and gives events, and asks for sound with play and hush, so a test can run it without any.
globalThis.potsSpeech = (emit, { play, hush, begins }, { gap = 1_000, stops = 500, wordless = 2_000, undecided = 10_000, patience = 8_000, late = 15_000 } = {}) => {
  const WAITS = { is: "waits" };
  // Each { id, pieces, whole }; whole when its last piece is there. The first one is the one that is said or held.
  let messages = [];
  // One of:
  //   { is: "waits" }
  //   { is: "says", at, from, began, waits, since }: the piece `at`, from that ms of it on, since `began`; without `began`
  //     the voice still makes that piece, since `waits`. It has spoken on without a hold since `since`
  //   { is: "holds", at, from, since, heard, undecided, gave, woke }: goes on there. `heard` is what people heard of it,
  //     `undecided` the words that went out to Pots since then and wait there to be judged, each with its time, `gave` the
  //     time of the last ones, and `woke` that some of them woke the bot, which is not done yet
  let speech = WAITS;
  const atOnce = new Set();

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

  // It goes on from the beginning of the clause, so that people hear a whole one, but only once: a clause that is held
  // again goes on from where it was, and so it comes to its end however often someone speaks.
  const hold = (t, since) => {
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
    speech = { is: "holds", at: speech.at, from, since, heard, undecided: new Map(), gave: undefined, woke: false };
  };

  const sayNext = (t) => {
    const piece = messages[0].pieces[speech.at];
    if (!piece) return;
    speech = { ...speech, began: t };
    play(piece.sound, speech.from);
  };

  const says = (t, at, from) => {
    begins();
    speech = { is: "says", at, from, waits: t, since: t };
    sayNext(t);
  };

  // Since when someone speaks into its words, if someone does. New words count too: a voice can be too low to be found.
  // Meet writes the last words of a sentence late, and those are no reason to stop when it has only just begun.
  const spokenInto = ({ voice, words }) => {
    if (!messages[0].onlyWords && voice.since !== undefined && voice.at - voice.since >= stops) return voice.since;
    return words > speech.since && (voice.at > speech.since || words - speech.since >= wordless) ? words : undefined;
  };

  // When someone last spoke. Words come soon after their voice, so words that come long after one are of a voice that was
  // too low to be found.
  const spoke = ({ voice, words }) => (words - voice.at >= wordless ? words : voice.at);

  // Whether it can go on, apart from the pause that it needs for that, too.
  const free = (t, { voice, words, writes, works }) => {
    const { since, undecided: open, gave, woke } = speech;
    if (woke && works) return false;
    const quiet = t - Math.max(since, voice.at, words);
    if (writes) return quiet >= undecided;
    if (gave === undefined) return quiet >= wordless;
    return open.size === 0 || t - gave >= undecided;
  };

  return {
    // What the room is like now: `voice` is since when someone speaks, if someone does, and when someone was last heard;
    // `words` when new words of someone were last seen; `writes` that such words have not gone out to Pots yet; `works`
    // that the bot works.
    tick: (t, room) => {
      const [message] = messages;
      if (!message) return;
      const hurries = atOnce.has(message.id);
      if (speech.is === "says") {
        const since = hurries ? undefined : spokenInto(room);
        if (since !== undefined) return hold(t, since);
        if (speech.began !== undefined) return;
        sayNext(t);
        if (speech.began === undefined && (message.broken !== undefined || t - speech.waits > late)) stop(t, "voice", message.id);
        return;
      }
      const held = speech.is === "holds";
      if (held && !hurries && !free(t, room)) return;
      message.free ??= t;
      if (!hurries && t - spoke(room) < gap) {
        if (t - message.free <= patience || message.told) return;
        message.told = true;
        return emit({ e: "waits", id: message.id, seconds: Math.round((t - message.free) / 1000), ...(held ? { said: speech.heard } : {}) });
      }
      if (!held) {
        emit({ e: "saying", id: message.id });
        return says(t, 0, 0);
      }
      // A voice without words can be its own, out of someone's loudspeaker, and would stop it again and again.
      if (speech.gave === undefined) message.onlyWords = true;
      says(t, speech.at, speech.from);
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
    // These are said now, and nobody's voice or words hold them: the bot asked for it.
    hurry: (ids) => ids.forEach((id) => atOnce.add(id)),
    // Words of someone went out to Pots.
    gave: (words, t) => {
      if (speech.is !== "holds") return;
      speech.undecided.set(words, t);
      speech.gave = t;
    },
    // Pots knows for whom these words are, each as they were at that time: they woke the bot, or were not for it.
    decided: (all, woke) => {
      if (speech.is !== "holds") return;
      for (const [words, t] of all) {
        if (!(speech.undecided.get(words) <= t)) continue;
        speech.undecided.delete(words);
        if (woke) speech.woke = true;
      }
    },
    // The bot is done with all that woke it.
    done: () => {
      if (speech.is === "holds") speech.woke = false;
    },
    // The bot says something else, now that it knows what was said into its words.
    instead: (t) => speech.is === "holds" && speech.woke && stop(t, "stopped"),
    now: (t) => {
      const saying = speech.is === "waits" ? null : { id: messages[0].id, soFar: soFar(t), ...(speech.is === "holds" ? { held: true } : {}) };
      return { saying, waiting: messages.slice(saying ? 1 : 0).map(({ id }) => id) };
    },
  };
};
