import { W, alertBox, button, facts, field, fill, h, icon, notice, reason, say, time } from "./ui.js";
import { markdown } from "./markdown.js";

function askSecret(api, ask, card, stopped, settled) {
  const fields = new Map();
  const error = alertBox();
  const save = h("button.btn.primary", { type: "submit" }, W.save);
  const skip = button(W.skip, () => answer(true), "quiet");
  const form = h(
    "form.panel.secret",
    {
      autocomplete: "off",
      onsubmit(e) {
        e.preventDefault();
        answer(false);
      },
    },
    h("strong", {}, icon("lock"), fill(W.secret, facts)),
  );
  for (const key of ask.keys) {
    const input = field({ type: "password" });
    fields.set(key, input);
    form.append(h("label", {}, h("code", {}, key), input));
  }
  const note = fill(ask.keys.length > 1 ? W.secretNoteMany : W.secretNote, { name: facts.name, path: ask.path || "~/.pots/secrets/" + ask.file });
  form.append(notice(...fields.values()) || "", error, h("div.actions", {}, save, skip), h("p.fine", {}, note));
  card.replaceChildren(form);

  async function answer(skipping) {
    if (save.disabled) return;
    if (!skipping && ![...fields.values()].some((input) => input.value.trim())) {
      error.textContent = W.empty;
      return fields.values().next().value.focus();
    }
    error.replaceChildren();
    save.disabled = skip.disabled = true;
    const request = api.secret(ask.message, skipping ? {} : Object.fromEntries([...fields].map(([key, input]) => [key, input.value])));
    for (const input of fields.values()) {
      input.value = "";
      input.disabled = true;
    }
    const result = await request;
    if (!result || !card.isConnected) return;
    if (result.http === 409 && result.code === "ended") return settled(ask.message, W.answeredElsewhere);
    if (stopped(result)) return;
    if (result.ok) settled(ask.message, receipt(result));
    else {
      save.disabled = skip.disabled = false;
      for (const input of fields.values()) input.disabled = false;
      error.textContent = reason(result);
      fields.values().next().value.focus();
    }
  }
}

// What an answer to a request for secrets did, the same line for the page's own answer, after a reload, and for an
// answer from pots chat.
function receipt(answer) {
  const lines = [];
  if (answer.saved?.length) lines.push(fill(W.saved, { keys: answer.saved.join(", ") }));
  if (answer.skipped?.length) lines.push(fill(W.skipped, { keys: answer.skipped.join(", ") }));
  return lines.join(" · ") || W.answeredElsewhere;
}

// Keep the actual message and form nodes across polls. Even an old request
// outside the initial window can appear in the server's open list.
export function thread(api, log, stopped) {
  const messages = new Map();
  const receipts = new Map();
  const seen = new Set();

  function settled(id, text) {
    if (receipts.get(id) === text) return;
    receipts.set(id, text);
    const entry = messages.get(id);
    if (entry && !entry.deleted) {
      // The form may hold the focus: it goes to the next open question, or to the message box.
      const focused = entry.card.contains(document.activeElement);
      entry.card.replaceChildren(h("p.receipt", {}, icon("lock"), text));
      if (entry.open) say(text);
      entry.open = false;
      if (focused) (log.querySelector("form.secret input:not([disabled])") || document.querySelector(".composer textarea"))?.focus();
    }
  }

  function create(line) {
    const mine = line.from === "you";
    const body = h("div.body");
    const meta = h("small.meta", {}, time(line.at));
    const reactions = h("div.reactions");
    const bubble = h("div.bubble", {}, body, meta);
    const card = h("div.card");
    const node = h(mine ? "article.me" : "article.bot", { "aria-label": mine ? W.you : facts.name }, bubble, reactions, card);
    if (mine) body.textContent = line.text || "";
    else body.append(markdown(line.text || ""));
    for (const file of line.files || []) body.append(h("span.attached", {}, icon("attach"), file.name));
    log.append(node);
    const entry = { node, body, meta, reactions, card, emojis: new Set(line.reactions || []), ask: line.secret };
    messages.set(line.id, entry);
    // A message of the first state comes as it is now.
    if (line.deleted) remove(entry);
    else {
      if (line.edited) meta.textContent = W.edited + " · " + time(line.edited);
      showReactions(entry);
    }
    if (receipts.has(line.id)) {
      const text = receipts.get(line.id);
      receipts.delete(line.id);
      settled(line.id, text);
    }
    return entry;
  }

  function remove(entry) {
    entry.deleted = true;
    entry.body.textContent = W.deleted;
    entry.node.classList.add("deleted");
    entry.reactions.replaceChildren();
    entry.card.replaceChildren();
  }

  function showReactions(entry) {
    entry.reactions.replaceChildren(...[...entry.emojis].map((emoji) => h("span", {}, emoji)));
  }

  return (lines, open) => {
    let newBot = 0;
    for (const line of lines) {
      if (seen.has(line.id)) continue;
      seen.add(line.id);
      if (line.type === "message") {
        if (line.answers) settled(line.answers, receipt(line));
        else if (!messages.has(line.id)) {
          create(line);
          if (line.from === "bot") newBot++;
        }
        continue;
      }
      const entry = messages.get(line.message);
      if (!entry || entry.deleted) continue;
      const { body, meta, node, emojis } = entry;
      if (line.type === "edit") {
        if (node.classList.contains("me")) body.textContent = line.text || "";
        else body.replaceChildren(markdown(line.text || ""));
        meta.textContent = W.edited + " · " + time(line.at);
      } else if (line.type === "delete") remove(entry);
      else if (line.emoji) {
        if (line.type === "reaction_added") emojis.add(line.emoji);
        if (line.type === "reaction_removed") emojis.delete(line.emoji);
        showReactions(entry);
      }
    }

    const pending = new Set();
    for (const ask of open) {
      pending.add(ask.message);
      const entry = messages.get(ask.message) || create({ ...ask, id: ask.message, from: "bot", secret: ask });
      if (entry.open || entry.deleted || receipts.has(ask.message)) continue;
      askSecret(api, ask, entry.card, stopped, settled);
      entry.open = true;
    }
    for (const [id, entry] of messages) {
      if (entry.ask && !pending.has(id) && !entry.deleted && !receipts.has(id)) settled(id, W.answeredElsewhere);
    }
    return newBot;
  };
}
