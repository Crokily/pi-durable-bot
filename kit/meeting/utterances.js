// Cuts captions into messages. A caption grows and is corrected while its speaker talks; what is new goes out as soon as
// the room is quiet and the text has settled, or the text alone has stood still for longer. New words are a message, or
// an edit while the same speaker goes on; when Meet corrects words that went out, they go out again, corrected.
// It takes times and gives events, so a recording of a call can be run through it again.
globalThis.potsUtterances = (emit, { quiet = 500, settled = 300, unheard = 2_000, together = 12_000, apart = 1_500, lost = 800 } = {}) => {
  const captions = new Map();
  const voices = new Map();
  const wrote = new Map();
  const gave = new Map();
  let last;
  let back = false;
  let count = 0;
  let soundAt;
  let captionAt = 0;
  let lostTo = 0;
  const start = /^[\s。．.…，,、？?！!；;：:]+/u;
  const digit = /\p{Nd}/u;
  const counts = (text, at) => !/[\s。．.…，,、？?！!；;：:]/u.test(text[at]) || (digit.test(text[at - 1] ?? "") && digit.test(text[at + 1] ?? ""));
  const bare = (text) => text.split("").filter((_, at) => counts(text, at)).join("").toLowerCase();
  const common = (a, b) => {
    let at = 0;
    while (at < a.length && a[at] === b[at]) at++;
    return at;
  };
  // Where in the text its nth letter is: punctuation comes and goes in what Meet wrote before.
  const letter = (text, n) => {
    let at = 0;
    for (; at < text.length; at++) if (counts(text, at) && n-- === 0) break;
    return at;
  };

  const voice = (who, at) => {
    const v = voices.get(who) ?? { from: at, at };
    if (at - v.at > 1_200) v.from = at;
    v.at = at;
    voices.set(who, v);
  };

  const sound = (at) => void (soundAt = at);

  // It says whether the caption has new words at its end, and not only others in the place of those before.
  const caption = ({ id, who, text }, at) => {
    let c = captions.get(id);
    if (!c) {
      const v = voices.get(who);
      // When he goes on speaking in a new caption, the sound of the one before is not a part of it.
      c = { id, who, text: "", changed: at, from: Math.max(v && at - v.at < 2_000 ? v.from : at - 600, (wrote.get(who) ?? 0) - 600), given: "", parts: [], open: false };
      captions.set(id, c);
      if (captions.size > 200) captions.delete(captions.keys().next().value);
    }
    c.who = who || c.who;
    const [was, is] = [bare(c.text), bare(text)];
    if (was !== is) {
      captionAt = at;
      wrote.set(c.who, at);
      c.changed = at;
      if (was.length <= bare(c.given).length) c.began = at;
      c.open = true;
    }
    c.text = text;
    return is.length > was.length && is.startsWith(was);
  };

  const over = (c, now) => {
    const still = now - c.changed;
    return still >= unheard || (soundAt !== undefined && still >= settled && now - soundAt >= quiet);
  };

  const tick = (now) => {
    // Someone spoke and nobody's words came. The marks of who speaks also light up for others, so the longest one counts.
    for (const [who, v] of [...voices].sort(([, a], [, b]) => b.at - b.from - (a.at - a.from))) {
      if (v.told === v.from || now - v.at < unheard) continue;
      if ([...voices.values()].some((other) => now - other.at < unheard && other.from < v.at)) continue;
      v.told = v.from;
      if (v.at - v.from < lost || captionAt >= v.from || lostTo > v.from || !(soundAt >= v.from)) continue;
      lostTo = v.at;
      const alone = ![...voices].some(([other, o]) => other !== who && o.at > v.from && o.from < v.at);
      emit({ e: "lost", ...(alone ? { who } : {}), from: v.from, to: v.at, at: now });
    }
    for (const c of captions.values()) {
      if (!c.open || !over(c, now)) continue;
      c.open = false;
      const [was, is] = [bare(c.given), bare(c.text)];
      c.given = c.text;
      if (was === is) continue;
      const v = voices.get(c.who);
      const heard = Math.max(c.changed, Math.min(soundAt ?? 0, c.changed + unheard));
      const same = common(was, is);
      const after = common([...was.slice(same)].reverse(), [...is.slice(same)].reverse());
      // Each message of this caption begins at a letter, which moves when a correction before it is longer or shorter.
      for (const part of c.parts) if (part.start > same) part.start = after && part.start >= was.length - after ? part.start + is.length - was.length : Math.min(part.start, is.length);
      const before = c.parts.at(-1);
      const goesOn = before && last === before && (back ? c.began - before.at < apart : now - before.at < together);
      // Meet often corrects the last letter as it writes the next words. While the bot stands back, those are a new message
      // all the same, from the corrected letter on.
      const lastLetters = back && before && is.length > was.length && same > before.start && was.length - same <= 2;
      if (!before || (!goesOn && (same === was.length || lastLetters))) c.parts.push((last = { id: ++count, start: same, text: "", at: now, heard, from: before ? Math.max(before.heard, v?.from ?? c.changed) : c.from }));
      else if (is.length > was.length) Object.assign(before, { at: now, heard });
      c.parts.forEach((part, at) => {
        const text = c.text.slice(letter(c.text, part.start), at + 1 < c.parts.length ? letter(c.text, c.parts[at + 1].start) : undefined).replace(start, "").trim();
        if (bare(text) === bare(part.text)) return;
        const e = part.out ? "edit" : "message";
        gave.set(c.who, now);
        Object.assign(part, { text, out: true });
        emit({ e, id: part.id, who: c.who, text, from: part.from, to: part.heard, at: now });
      });
    }
  };

  // A message of another kind (typed, or our own speech) came between: what follows is a new message.
  const between = () => void (last = undefined);
  // While the bot stands back, words that begin some time after the last ones went out are a new message. Else what
  // somebody says to the bot again would be the end of a long message for others, and nobody could tell which words are
  // new. What comes at once is of the same message: it can be the rest of a name, which Meet writes late.
  const standsBack = (on) => {
    if (on) between();
    back = on;
  };
  // Whether someone of these has words that have not gone out yet.
  const writes = (counts) => [...captions.values()].some((c) => c.open && counts(c.who));
  // Whether someone spoke and it is not clear yet that Meet writes no words for it.
  const waits = (now) => [...voices.values()].some((v) => v.told !== v.from && now - v.at < unheard && v.at - v.from >= lost && captionAt < v.from);
  // When words of theirs last went out, and when Meet last marked them as the one who speaks.
  const lastOf = (who) => ({ gave: gave.get(who) ?? -Infinity, marked: voices.get(who)?.at ?? -Infinity });
  return { voice, sound, caption, tick, between, standsBack, writes, waits, lastOf };
};
