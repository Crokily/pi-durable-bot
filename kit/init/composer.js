import { W, alertBox, button, facts, fill, h, icon, keepDraft, reason, say, spinner } from "./ui.js";

// crypto.randomUUID isn't available over a plain HTTP LAN connection.
const makeId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");

// The server's limits for one message, from the page's facts.
const limits = { text: 20000, files: 10, fileBytes: 10 * 1024 * 1024, ...facts.limits };

export function composer(api, stopped, scroll) {
  const queue = new Map();
  const files = h("div.attachments");
  const error = alertBox();
  const picker = h("input", {
    type: "file",
    multiple: true,
    hidden: true,
    onchange() {
      attach(picker.files);
      picker.value = "";
    },
  });
  const pick = button(icon("attach"), () => picker.click(), "round");
  pick.setAttribute("aria-label", W.attach);
  pick.title = W.attach;
  const send = h("button.round.primary", { type: "submit", "aria-label": W.send, title: W.send }, icon("send"));
  const label = fill(W.compose, facts);
  const text = h("textarea", {
    rows: 1,
    placeholder: label,
    "aria-label": label,
    "aria-describedby": "hint",
    oninput: update,
    onkeydown(e) {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (!send.disabled) form.requestSubmit();
      }
    },
    onpaste(e) {
      if (e.clipboardData.files.length) {
        e.preventDefault();
        attach(e.clipboardData.files);
      }
    },
  });
  const form = h(
    "form.composer",
    { "aria-label": label, onsubmit: submit },
    error,
    files,
    picker,
    h("div.compose", {}, pick, text, send),
    h("small", { id: "hint" }, W.hint),
  );
  let previous;
  let sending = false;
  const message = () => ({ text: text.value.trim(), files: [...queue.values()].map((entry) => entry.id) });
  // Uploads belong to this chat link. Restore their references, never the bytes.
  const draft = keepDraft(text, "message", () => ({
    files: [...queue.values()].filter((entry) => entry.id).map(({ id, name }) => ({ id, name })),
    retry: previous?.body === JSON.stringify(message()) ? previous.id : undefined,
  }));
  function update() {
    text.style.height = "auto";
    text.style.height = Math.max(44, text.scrollHeight) + "px";
    send.disabled = sending || (!text.value.trim() && !queue.size) || [...queue.values()].some((entry) => !entry.id);
  }

  function attach(list) {
    if (sending) return;
    error.replaceChildren();
    for (const file of list) {
      if (queue.size >= limits.files) {
        error.textContent = fill(W.tooMany, { n: limits.files });
        break;
      }
      if (file.size > limits.fileBytes) {
        error.textContent = fill(W.tooBig, { file: file.name });
        continue;
      }
      const key = makeId();
      const status = h("span");
      const remove = button(
        icon("close"),
        () => {
          api.cancel(key);
          queue.delete(key);
          row.remove();
          update();
          text.focus();
        },
        "round",
      );
      remove.setAttribute("aria-label", fill(W.remove, { file: file.name }));
      const box = alertBox();
      const row = h("div.file", {}, status, h("span.grow", {}, file.name), remove, box);
      const entry = { remove, name: file.name };
      queue.set(key, entry);
      files.append(row);
      if (file.id) {
        entry.id = file.id;
        status.append(icon("check"));
        continue;
      }
      async function upload() {
        box.replaceChildren();
        status.replaceChildren(spinner());
        say(fill(W.uploading, { file: file.name }));
        const result = await api.upload(file, key);
        if (stopped(result) || !queue.has(key)) return;
        say("");
        status.replaceChildren();
        if (result.ok && result.file?.id) {
          entry.id = result.file.id;
          status.append(icon("check"));
        } else box.replaceChildren(reason(result), button(W.retry, upload, "quiet"));
        update();
      }
      upload();
    }
    update();
  }

  async function submit(e) {
    e.preventDefault();
    if (send.disabled) return;
    const { text: value, files: ids } = message();
    const body = JSON.stringify({ text: value, files: ids });
    if (value.length > limits.text || new Blob([body]).size > 65536 - 64) return (error.textContent = W.tooLarge);
    // A lost POST reply may still have written the message. Reuse its ID on retry.
    if (previous?.body !== body) previous = { id: makeId(), body };
    error.replaceChildren();
    sending = pick.disabled = send.disabled = text.readOnly = true;
    queue.forEach((entry) => (entry.remove.disabled = true));
    send.replaceChildren(spinner());
    say(W.sending);
    text.focus();
    const result = await api.send(previous.id, value, ids);
    if (stopped(result)) return;
    say("");
    sending = pick.disabled = text.readOnly = false;
    send.replaceChildren(icon("send"));
    queue.forEach((entry) => (entry.remove.disabled = false));
    if (result.ok) {
      previous = null;
      queue.clear();
      files.replaceChildren();
      text.value = "";
      scroll();
    } else {
      const message = result.code === "offline" ? W.lostSend : reason(result);
      error.replaceChildren(
        message,
        button(W.retry, () => form.requestSubmit(), "quiet"),
      );
    }
    update();
  }
  if (draft) {
    attach(draft.files);
    if (draft.retry) previous = { id: draft.retry, body: JSON.stringify(message()) };
    requestAnimationFrame(update);
  } else update();
  return form;
}
