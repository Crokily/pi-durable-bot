/*
 * Pots page kit: sends the answers of a page's forms to Pots, all at once or part by part, keeps what a person filled
 * in until it is sent, shows data from JSON files as text, reloads a page that opts in when it changes, and gives a
 * page that has a light and a dark look a switch between them. No build step, no dependencies, and no look of its own
 * beyond a plain one for the parts it adds, which the page's CSS overrides.
 *
 * Every page of a Pots host shares one browser origin, so what one page keeps in the browser every other page can read.
 * The kit keeps two things there: the reader's light or dark choice, which is not private, and the draft of each form,
 * encrypted with a key made from the page's link, which other pages do not know. A draft goes when its form is sent.
 *
 *   <script src="../../__pots/kit/pots.js" defer></script>
 *
 * The pages skill (skills/pages/SKILL.md) explains the attributes. In short:
 *   <form data-pots>                    a form whose answers go to Pots; data-pots-done="…" is the text after success
 *   data-pots-question="<id>"           a question: its fields' values are its answer
 *   data-pots-text="…"                  the question's text, when its legend, heading or label is not the text
 *   data-pots-comment                   a text field that is a comment on its question, not its answer
 *   data-pots-status                    where the form shows how sending goes (made after the submit button if absent)
 *   .pots-partial                       made at the end of a form of two or more questions: stays in view while the
 *                                       form does, and sends the questions answered or changed since the last send,
 *                                       as a partial answer; each question whose answer Pots has gets data-pots-sent
 *   <body data-pots-refresh="5">        check every 5 seconds whether the page changed, and reload it (a .pots-banner
 *                                       with a Reload button instead, when the person has started to fill a form)
 *   data-pots-source="data.json"        fill the elements inside from that JSON file, as text:
 *     data-pots-fill="a.b"              this element's text is that value
 *     data-pots-list="items"            repeat this element's first child for each item of that list
 *
 * window.PotsKit has submit(answers) for pages that build their answers themselves, and the plain functions below,
 * which the tests run in Node.
 */
(function (root) {
  "use strict";

  /** The most Pots takes in one submission. */
  var MAX_BYTES = 64 * 1024;
  /** Waits between tries after a failed send, in ms; the last one repeats. */
  var RETRY_DELAYS = [1000, 2000, 4000, 8000, 15000, 30000];
  /** Waits between tries to read the page's version when it loads, in ms; then the kit gives up. */
  // No retries: a version read seconds later can belong to a page that changed after this one loaded.
  var VERSION_DELAYS = [];

  // ---- Plain functions: no DOM ----

  /** The page's own base, "/p/<token>/", from a URL path; also behind a path prefix. null when the path has none. */
  function pageBase(pathname) {
    var match = /^(.*?\/p\/[^/]+\/)/.exec(String(pathname || ""));
    return match ? match[1] : null;
  }

  /** One submission ID: 128 random bits as 32 hex characters. */
  function newSubmissionId(getRandomValues) {
    var bytes = new Uint8Array(16);
    getRandomValues(bytes);
    var out = "";
    for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    return out;
  }

  /** Text as a person reads it: runs of white space as one space, no space at the ends. */
  function clean(text) {
    return String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  }

  /** The bytes of a string in UTF-8. */
  function utf8Length(text) {
    var length = 0;
    for (var i = 0; i < text.length; i++) {
      var code = text.charCodeAt(i);
      if (code < 0x80) length += 1;
      else if (code < 0x800) length += 2;
      else if (code >= 0xd800 && code < 0xdc00 && i + 1 < text.length) {
        length += 4;
        i++;
      } else length += 3;
    }
    return length;
  }

  /**
   * The value of one group of fields, all of one kind:
   *   radio:    the chosen {value, label}, or null
   *   checkbox: the chosen [{value, label}, …]
   *   select:   the chosen {value, label}, or null; with multiple, a list
   *   text:     the text (one field), or the texts joined by line breaks
   */
  function groupValue(fields) {
    var first = fields[0];
    var chosen = function (field) {
      return { value: field.value, label: field.label };
    };
    if (first.kind === "radio") {
      for (var i = 0; i < fields.length; i++) if (fields[i].checked) return chosen(fields[i]);
      return null;
    }
    if (first.kind === "checkbox") return fields.filter(function (field) { return field.checked; }).map(chosen);
    if (first.kind === "select") return first.multiple ? first.selected.slice() : first.selected[0] || null;
    return fields.map(function (field) { return field.value; }).join("\n");
  }

  /** Fields by key, in the order the keys first come. */
  function groupBy(fields) {
    var keys = [];
    var groups = {};
    fields.forEach(function (field) {
      if (!Object.prototype.hasOwnProperty.call(groups, field.key)) {
        groups[field.key] = [];
        keys.push(field.key);
      }
      groups[field.key].push(field);
    });
    return keys.map(function (key) { return { key: key, fields: groups[key] }; });
  }

  /**
   * The answer of a question from its fields ({kind, key, value, label, checked, multiple, selected, comment}):
   * one kind of field gives that kind's value (all radios of one name, all checkboxes, one select or one text field);
   * several give an object with one value per field name. Comment fields go to "comment" instead, when not empty.
   */
  function questionAnswer(question) {
    var out = { question: question.text };
    var main = question.fields.filter(function (field) { return !field.comment; });
    var comments = question.fields.filter(function (field) { return field.comment; });
    if (main.length > 0) {
      var groups = groupBy(main);
      var kinds = main.map(function (field) { return field.kind; });
      var oneKind = kinds.every(function (kind) { return kind === kinds[0]; });
      if (oneKind && (kinds[0] === "checkbox" || groups.length === 1)) out.answer = groupValue(main);
      else {
        out.answer = {};
        groups.forEach(function (group) {
          out.answer[group.key] = groupValue(group.fields);
        });
      }
    }
    var comment = comments
      .map(function (field) { return field.value.trim(); })
      .filter(function (text) { return text !== ""; })
      .join("\n");
    if (comment !== "") out.comment = comment;
    return out;
  }

  /** The questions' IDs, in order; a repeated ID gets "-2", "-3" so no answer is lost. */
  function uniqueIds(questions) {
    var taken = {};
    return questions.map(function (question) {
      var id = question.id;
      for (var n = 2; Object.prototype.hasOwnProperty.call(taken, id); n++) id = question.id + "-" + n;
      taken[id] = true;
      return id;
    });
  }

  /** All answers of a form, by question ID. */
  function answersFrom(questions) {
    var answers = {};
    var ids = uniqueIds(questions);
    questions.forEach(function (question, i) {
      answers[ids[i]] = questionAnswer(question);
    });
    return answers;
  }

  /**
   * Whether a question's answer ({answer, comment}) has anything in it: a choice (not one whose value is empty, such
   * as a menu's "Choose…"), a text that is not only spaces, a comment.
   */
  function answered(entry) {
    var has = function (value) {
      if (value == null) return false;
      if (typeof value === "string") return value.trim() !== "";
      if (Array.isArray(value)) return value.some(has);
      if (typeof value === "object") {
        if ("value" in value && "label" in value) return String(value.value) !== "";
        for (var key in value) if (Object.prototype.hasOwnProperty.call(value, key) && has(value[key])) return true;
        return false;
      }
      return true;
    };
    return !!entry && (has(entry.answer) || has(entry.comment));
  }

  /** What a question says, to compare with what was sent of it: its answer and its comment, not its text. */
  function fingerprint(entry) {
    return JSON.stringify([entry && entry.answer !== undefined ? entry.answer : null, (entry && entry.comment) || ""]);
  }

  /**
   * What a partial send takes of a form's answers: each question that does not say what was sent of it (sent: {id:
   * fingerprint}), when it was sent before, so an answer taken back goes too, or the person filled it now (filled: {id:
   * true}; without it, each answered question).
   * {answers, ids}
   */
  function unsent(answers, sent, filled) {
    var out = {};
    var ids = [];
    Object.keys(answers).forEach(function (id) {
      var was = sent && Object.prototype.hasOwnProperty.call(sent, id) ? sent[id] : undefined;
      var now = filled ? filled[id] === true : answered(answers[id]);
      if (fingerprint(answers[id]) === was || (was === undefined && !now)) return;
      out[id] = answers[id];
      ids.push(id);
    });
    return { answers: out, ids: ids };
  }

  /** Whether a failed answer is worth another try: no answer, a timeout, too many requests, or a server error. */
  function retryable(status) {
    return status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
  }

  /**
   * The page's version as Pots sent it with this HTML file: the description of its "pots-version" Server-Timing entry,
   * which the browser keeps with the page's own load (performance.getEntriesByType("navigation")). null when there is
   * none: a browser without Server-Timing, or a page that changed while Pots sent it.
   */
  function servedVersion(entries) {
    var navigation = entries && entries[0];
    var timings = (navigation && navigation.serverTiming) || [];
    for (var i = 0; i < timings.length; i++) {
      if (timings[i] && timings[i].name === "pots-version" && timings[i].description) return String(timings[i].description);
    }
    return null;
  }

  /**
   * When the HTML file came without its version: the page's version from __pots/info, read once, when the kit starts.
   * Answers carry the version of the page the person sees, so a version read later, after the page may have changed,
   * would be wrong. A network failure or a
   * server error is not tried again (VERSION_DELAYS is empty: a later read could see a newer page); it rejects with
   * {status} (0 when there was no answer).
   *
   * io: {fetch(url, init) → Promise<Response>, sleep(ms) → Promise}
   */
  function readVersion(base, io) {
    var attempt = 0;
    var once = function () {
      return io
        .fetch(base + "__pots/info", { cache: "no-store", credentials: "same-origin" })
        .then(function (response) {
          if (!response.ok) throw { status: response.status };
          return response.json();
        })
        .then(function (info) {
          if (!info || info.version == null) throw { status: 0 };
          return String(info.version);
        })
        .then(null, function (error) {
          var failed = error && typeof error.status === "number" ? error.status : 0;
          if (retryable(failed) && attempt < VERSION_DELAYS.length) return io.sleep(VERSION_DELAYS[attempt++]).then(once);
          throw { status: failed };
        });
    };
    return once();
  }

  /**
   * Sends one submission to Pots until it is taken. The same submission ID goes with every try, so Pots wakes the bot
   * once, also when an answer came through and only Pots' reply was lost. A network failure, a timeout, 429 or a
   * server error is tried again after a wait; 400, 404 and the others end it.
   *
   * io.version() gives the version the page was loaded at, the same every time. When it could not be read, nothing is
   * sent ("no-version", or "gone" for a revoked link): a version read now could belong to a newer page.
   *
   * io: {fetch(url, init) → Promise<Response>, sleep(ms) → Promise, randomId() → string,
   *      version() → Promise<string>, onStatus(state, detail)}
   * options: {partial: true} for a part of the answers, which Pots tells the bot is a part.
   * Resolves {ok: true} or {ok: false, status, message}.
   */
  function deliver(base, answers, io, options) {
    var partial = !!(options && options.partial);
    var submission = io.randomId();
    var attempt = 0;
    var status = io.onStatus || function () {};
    var wait = function () {
      var delay = RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)];
      attempt++;
      status("retrying", { attempt: attempt, delay: delay });
      return io.sleep(delay);
    };
    var once = function () {
      status("sending", { attempt: attempt });
      return io
        .version()
        .then(
          function (version) {
            var payload = { submission: submission, version: version };
            if (partial) payload.partial = true;
            payload.answers = answers;
            var body = JSON.stringify(payload);
            if (utf8Length(body) > MAX_BYTES) return { final: true, status: 413, message: "too-large", bytes: utf8Length(body) };
            return io
              .fetch(base + "__pots/submit", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: body,
                cache: "no-store",
                credentials: "same-origin",
              })
              .then(function (response) {
                if (response.ok) return { final: true, ok: true };
                return response.text().then(
                  function (text) { return { final: !retryable(response.status), status: response.status, message: text }; },
                  function () { return { final: !retryable(response.status), status: response.status, message: "" }; },
                );
              })
              .then(null, function () {
                // No answer at all: tried again.
                return { final: false, status: 0, message: "network" };
              });
          },
          function (error) {
            // The version of the page as loaded is not known: never sent with a later one.
            var failed = error && typeof error.status === "number" ? error.status : 0;
            return { final: true, status: failed, message: failed === 404 ? "gone" : "no-version" };
          },
        )
        .then(function (result) {
          if (result.final) {
            if (result.ok) {
              status("done", { submission: submission });
              return { ok: true, submission: submission };
            }
            status("failed", result);
            return { ok: false, status: result.status, message: result.message, bytes: result.bytes };
          }
          return wait().then(once);
        });
    };
    return once();
  }

  // ---- In a browser ----

  var api = {
    MAX_BYTES: MAX_BYTES,
    RETRY_DELAYS: RETRY_DELAYS,
    pageBase: pageBase,
    newSubmissionId: newSubmissionId,
    clean: clean,
    utf8Length: utf8Length,
    questionAnswer: questionAnswer,
    answersFrom: answersFrom,
    answered: answered,
    fingerprint: fingerprint,
    unsent: unsent,
    retryable: retryable,
    servedVersion: servedVersion,
    readVersion: readVersion,
    deliver: deliver,
  };
  root.PotsKit = api;
  if (typeof document === "undefined" || typeof window === "undefined") return;

  /** The page's link path, "/p/<token>/": the key of its drafts comes from it. null for a page not under a link. */
  var linked = pageBase(location.pathname);
  var base = linked || new URL("./", location.href).pathname;
  /**
   * The version of the page as it was loaded: the one Pots sent with the HTML file, or else read once, as soon as the
   * kit runs, and kept, also when it failed. A later read could see a newer page than the one on screen.
   */
  var loaded = null;
  function loadVersion() {
    if (!loaded) {
      var served = null;
      try {
        served = servedVersion(performance.getEntriesByType("navigation"));
      } catch (error) {}
      loaded = served ? Promise.resolve(served) : readVersion(base, { fetch: function (url, init) { return fetch(url, init); }, sleep: sleep });
      loaded.then(null, function () {});
    }
    return loaded;
  }

  /** A wait that ends early when the browser is back online. */
  function sleep(ms) {
    return new Promise(function (resolve) {
      var done = function () {
        clearTimeout(timer);
        window.removeEventListener("online", done);
        resolve();
      };
      var timer = setTimeout(done, ms);
      window.addEventListener("online", done);
    });
  }

  function randomId() {
    return newSubmissionId(function (bytes) {
      return crypto.getRandomValues(bytes);
    });
  }

  /**
   * Sends answers built by the page itself: {"<id>": {"question": "…", "answer": …}, …}. options: {partial: true} when
   * they are a part and more may follow; onStatus(state, detail) to follow the send.
   */
  api.submit = function (answers, options) {
    return deliver(
      base,
      answers,
      {
        fetch: function (url, init) { return fetch(url, init); },
        sleep: sleep,
        randomId: randomId,
        version: loadVersion,
        onStatus: (options && options.onStatus) || null,
      },
      { partial: !!(options && options.partial) },
    );
  };
  api.version = loadVersion;

  // ---- Forms ----

  var SKIPPED = { submit: 1, button: 1, reset: 1, image: 1, file: 1 };

  /** The text of an element without the text of the fields and buttons in it. */
  function ownText(element) {
    var copy = element.cloneNode(true);
    var inner = copy.querySelectorAll("input, select, textarea, button, script, style, template, [data-pots-status]");
    for (var i = 0; i < inner.length; i++) inner[i].remove();
    return clean(copy.textContent);
  }

  function labelOf(field) {
    if (field.hasAttribute("data-pots-label")) return clean(field.getAttribute("data-pots-label"));
    if (field.labels && field.labels.length > 0) return ownText(field.labels[0]);
    return clean(field.getAttribute("aria-label") || field.value || field.name);
  }

  function questionOf(element) {
    return element.closest("[data-pots-question]");
  }

  function describeField(field) {
    var type = (field.type || "").toLowerCase();
    var key = field.name || field.id || "field";
    var comment = field.hasAttribute("data-pots-comment");
    if (field.tagName === "SELECT")
      return {
        kind: "select",
        key: key,
        multiple: field.multiple,
        comment: false,
        selected: Array.prototype.map.call(field.selectedOptions, function (option) {
          return { value: option.value, label: clean(option.textContent) };
        }),
      };
    if (type === "radio" || type === "checkbox")
      return { kind: type, key: key, value: field.value, label: labelOf(field), checked: field.checked, comment: false };
    return { kind: "text", key: key, value: field.value, comment: comment };
  }

  /** A question's text: data-pots-text, else its first data-pots-label, legend or heading, else its own text. */
  function questionText(question, fields) {
    if (question.hasAttribute("data-pots-text")) return clean(question.getAttribute("data-pots-text"));
    var marks = question.querySelectorAll("[data-pots-label], legend, h1, h2, h3, h4, h5, h6");
    for (var i = 0; i < marks.length; i++) if (questionOf(marks[i]) === question) return ownText(marks[i]);
    if (question.tagName === "LABEL") return ownText(question);
    if (fields.length === 1 && fields[0].labels && fields[0].labels.length > 0) return ownText(fields[0].labels[0]);
    return ownText(question) || question.getAttribute("data-pots-question");
  }

  /** The questions of a form, with their fields; fields outside any question are a question each, by name. */
  function describeForm(form) {
    var fields = Array.prototype.filter.call(form.elements, function (field) {
      return /^(INPUT|SELECT|TEXTAREA)$/.test(field.tagName) && !SKIPPED[(field.type || "").toLowerCase()];
    });
    var questions = [];
    var byElement = new Map();
    var loose = new Map();
    fields.forEach(function (field) {
      var element = questionOf(field);
      if (element && form.contains(element)) {
        if (!byElement.has(element)) {
          var question = { id: element.getAttribute("data-pots-question") || element.id || "question", element: element, fields: [], dom: [] };
          byElement.set(element, question);
          questions.push(question);
        }
        byElement.get(element).fields.push(describeField(field));
        byElement.get(element).dom.push(field);
      } else {
        var key = field.name || field.id || "field";
        if (!loose.has(key)) {
          var single = { id: key, element: null, fields: [], dom: [] };
          loose.set(key, single);
          questions.push(single);
        }
        loose.get(key).fields.push(describeField(field));
        loose.get(key).dom.push(field);
      }
    });
    return questions.map(function (question) {
      var text = question.element
        ? questionText(question.element, question.dom)
        : question.dom[0].hasAttribute("data-pots-text")
          ? clean(question.dom[0].getAttribute("data-pots-text"))
          : question.dom[0].labels && question.dom[0].labels.length > 0 && question.fields[0].kind !== "radio" && question.fields[0].kind !== "checkbox"
            ? ownText(question.dom[0].labels[0])
            : question.id;
      var changed = question.dom.some(function (field) { return fromDefault(field); });
      return { id: question.id, text: text, fields: question.fields, element: question.element, changed: changed };
    });
  }

  api.collect = function (form) {
    return answersFrom(describeForm(form));
  };

  var MESSAGES = {
    sending: "Sending…",
    retrying: "No connection to Pots. Trying again…",
    done: "Sent. Thank you.",
    gone: "This link no longer works. Ask for a new one.",
    tooLarge: "Your answers are too long to send. Shorten them and send again.",
    noVersion: "This page could not reach Pots when it opened. Copy what you wrote, reload the page, and send again.",
    noVersionKept: "This page could not reach Pots when it opened. Reload the page and send again: what you filled stays.",
    failed: "Pots did not take the answers",
  };

  /** The words of the partial send's bar and marks, in Chinese on a Chinese page. */
  var WORDS = /^zh/i.test(document.documentElement.lang || "")
    ? {
        label: "先发一部分答案",
        send: "先发已填的",
        sent: "✓ 已发送",
        count: function (filled, total, sent) { return "已填 " + filled + "/" + total + (sent ? " · 已发 " + sent : ""); },
        sending: "发送中…",
        retrying: "连不上 Pots，正在重试…",
        gone: "这个链接已失效，请要一个新的。",
        noVersion: "页面打开时连不上 Pots。请复制你写的内容，重新加载页面再发。",
        noVersionKept: "页面打开时连不上 Pots。请重新加载页面再发，已填的会保留。",
        tooLarge: "内容太长，发不出去。请改短再发。",
        failed: "没发出去",
      }
    : {
        label: "Send part of the answers",
        send: "Send what's filled",
        sent: "✓ Sent",
        count: function (filled, total, sent) { return filled + "/" + total + " filled" + (sent ? " · " + sent + " sent" : ""); },
        sending: MESSAGES.sending,
        retrying: MESSAGES.retrying,
        gone: MESSAGES.gone,
        noVersion: MESSAGES.noVersion,
        noVersionKept: MESSAGES.noVersionKept,
        tooLarge: MESSAGES.tooLarge,
        failed: "Not sent",
      };

  function statusElement(form) {
    var element = form.querySelector("[data-pots-status]");
    if (element) return element;
    element = document.createElement("p");
    element.setAttribute("data-pots-status", "");
    var button = form.querySelector('button[type="submit"], button:not([type]), input[type="submit"]');
    if (button && button.parentNode) button.parentNode.insertBefore(element, button.nextSibling);
    else form.appendChild(element);
    return element;
  }

  function show(form, state, text) {
    var element = statusElement(form);
    element.setAttribute("role", "status");
    element.setAttribute("aria-live", "polite");
    element.setAttribute("data-state", state);
    element.textContent = text;
  }

  function setDisabled(form, disabled) {
    Array.prototype.forEach.call(form.elements, function (field) {
      field.disabled = disabled;
    });
  }

  var busy = false;
  var dirty = false;

  function onSubmit(event) {
    var form = event.target;
    if (!form.matches || !form.matches("form[data-pots]")) return;
    event.preventDefault();
    if (form.getAttribute("data-pots-state") === "sending" || form.getAttribute("data-pots-state") === "done") return;
    var answers = api.collect(form);
    var kept = !!formState(form).place;
    form.setAttribute("data-pots-state", "sending");
    busy = true;
    setDisabled(form, true);
    update(form);
    api
      .submit(answers, {
        onStatus: function (state, detail) {
          // A new try keeps "trying again" on screen, so the text does not flicker.
          if (state === "sending" && !(detail && detail.attempt > 0)) show(form, "sending", MESSAGES.sending);
          else if (state === "retrying") show(form, "retrying", MESSAGES.retrying);
        },
      })
      .then(function (result) {
        busy = false;
        if (result.ok) {
          form.setAttribute("data-pots-state", "done");
          show(form, "done", form.getAttribute("data-pots-done") || MESSAGES.done);
          forget(form);
          return;
        }
        form.removeAttribute("data-pots-state");
        if (result.status === 404) {
          form.setAttribute("data-pots-state", "gone");
          show(form, "failed", MESSAGES.gone);
          forget(form);
          return;
        }
        // The answers stay on screen, so the person can send them again or copy them.
        setDisabled(form, false);
        update(form);
        if (result.message === "no-version") show(form, "failed", kept ? MESSAGES.noVersionKept : MESSAGES.noVersion);
        else if (result.message === "too-large") show(form, "failed", MESSAGES.tooLarge);
        else show(form, "failed", MESSAGES.failed + " (" + result.status + ")" + (result.message ? ": " + clean(result.message).slice(0, 200) : "."));
      });
  }

  // ---- Drafts and partial sends ----

  /** The kit's state of each form[data-pots]. */
  var states = new Map();
  /** Set while a draft is put back, so the events it sends are not the person's changes. */
  var restoring = false;
  /** The questions the person clicked or typed in, also to keep an answer the page had chosen for them. */
  var worked = new WeakSet();
  var DRAFT_PREFIX = "pots-draft:";
  /** A draft not changed for this many days goes, also when its page is never opened again. */
  var DRAFT_DAYS = 30;

  function formState(form) {
    var state = states.get(form);
    if (!state) {
      // place: where the draft is kept and its key; sent: {question ID: fingerprint} of what Pots has; note: what the
      // bar says about a partial send until the next change, "" for how much is filled and sent.
      state = { place: null, ready: false, touched: false, sent: {}, bar: null, note: "", sending: false, writing: false, again: false, written: null, timer: 0 };
      states.set(form, state);
    }
    return state;
  }

  /** Whether a form is done with: all of it sent, or its link taken back. */
  function ended(form) {
    var state = form.getAttribute("data-pots-state");
    return state === "done" || state === "gone";
  }

  function storage() {
    try {
      return window.localStorage || null;
    } catch (e) {
      return null;
    }
  }

  function utf8(text) {
    return new TextEncoder().encode(text);
  }

  function toHex(buffer) {
    var bytes = new Uint8Array(buffer);
    var out = "";
    for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    return out;
  }

  function toBase64(bytes) {
    var text = "";
    for (var i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
    return btoa(text);
  }

  function fromBase64(text) {
    var raw = atob(text);
    var bytes = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
  }

  /**
   * Where a form keeps its draft and the draft's key (AES-GCM), both made from the page's link, which other pages of
   * the host do not know, the page's own file under the link (one link serves every HTML file of its folder), and the
   * form. null when the page is not under a link, or the browser cannot keep or encrypt a draft (Web Crypto needs HTTPS
   * or this computer): then nothing is kept.
   */
  function draftPlace(form, index) {
    var subtle = window.crypto && crypto.subtle;
    if (!linked || !subtle || !storage()) return Promise.resolve(null);
    // One file has one name, however the browser encoded it: each part of the path decoded and encoded the same way.
    var file = location.pathname
      .slice(linked.length)
      .split("/")
      .map(function (part) {
        try {
          return encodeURIComponent(decodeURIComponent(part));
        } catch (error) {
          return part;
        }
      })
      .join("/")
      .replace(/(^|\/)index\.html$/, "$1");
    var label = linked + "\n" + file + "\n" + (form.getAttribute("id") || form.getAttribute("name") || "#" + index);
    return Promise.all([subtle.digest("SHA-256", utf8("pots-draft-name\n" + label)), subtle.digest("SHA-256", utf8("pots-draft-key\n" + label))])
      .then(function (digests) {
        return subtle.importKey("raw", digests[1], { name: "AES-GCM" }, false, ["encrypt", "decrypt"]).then(function (key) {
          return { item: DRAFT_PREFIX + toHex(digests[0]).slice(0, 32), key: key };
        });
      })
      .then(null, function () { return null; });
  }

  function readDraft(place) {
    return Promise.resolve()
      .then(function () {
        var kept = JSON.parse(storage().getItem(place.item) || "null");
        if (!kept) return null;
        return crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(kept.iv) }, place.key, fromBase64(kept.data)).then(function (plain) {
          var draft = JSON.parse(new TextDecoder().decode(plain));
          return draft && typeof draft === "object" ? draft : null;
        });
      })
      .then(null, function () { return null; });
  }

  /** A draft, encrypted, as the browser keeps it; null when it could not be encrypted. */
  function sealDraft(place, draft) {
    var iv = crypto.getRandomValues(new Uint8Array(12));
    return crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, place.key, utf8(JSON.stringify(draft))).then(
      function (data) { return JSON.stringify({ at: Date.now(), iv: toBase64(iv), data: toBase64(new Uint8Array(data)) }); },
      function () { return null; },
    );
  }

  /** The drafts of every page of the host that did not change for DRAFT_DAYS. */
  function sweepDrafts() {
    var store = storage();
    if (!store) return;
    try {
      var old = [];
      for (var i = 0; i < store.length; i++) {
        var item = store.key(i);
        if (!item || item.indexOf(DRAFT_PREFIX) !== 0) continue;
        var at = 0;
        try {
          at = Number(JSON.parse(store.getItem(item)).at) || 0;
        } catch (e) {}
        if (!(Date.now() - at < DRAFT_DAYS * 86400000)) old.push(item);
      }
      old.forEach(function (item) { store.removeItem(item); });
    } catch (e) {}
  }

  /**
   * The fields a draft keeps, each with a key that finds it again after a reload: its name, a choice's value too, and
   * its place among fields of the same key. Not passwords, files or hidden fields: the page sets those.
   */
  function draftFields(form) {
    var seen = {};
    var out = [];
    Array.prototype.forEach.call(form.elements, function (field) {
      var type = (field.type || "").toLowerCase();
      if (!/^(INPUT|SELECT|TEXTAREA)$/.test(field.tagName) || SKIPPED[type] || type === "password" || type === "hidden") return;
      var check = type === "radio" || type === "checkbox";
      var key = (field.name || field.id || "") + (check ? "=" + field.value : "");
      seen[key] = (seen[key] || 0) + 1;
      out.push({ field: field, check: check, key: seen[key] > 1 ? key + "#" + seen[key] : key });
    });
    return out;
  }

  /** A field's value now, or as the page's HTML set it. */
  function fieldValue(entry, initial) {
    var field = entry.field;
    if (entry.check) return initial ? field.defaultChecked : field.checked;
    if (field.tagName !== "SELECT") return initial ? field.defaultValue : field.value;
    var options = Array.prototype.slice.call(field.options);
    var chosen = options.filter(function (option) { return initial ? option.defaultSelected : option.selected; });
    // A menu with no choice marked in the HTML shows its first one that can be chosen.
    if (initial && chosen.length === 0 && !field.multiple && field.size <= 1) chosen = options.filter(function (option) { return !option.disabled; }).slice(0, 1);
    return chosen.map(function (option) { return option.value; });
  }

  /** Whether a field's value is not the one in the page's HTML. */
  function fromDefault(field) {
    var type = (field.type || "").toLowerCase();
    var entry = { field: field, check: type === "radio" || type === "checkbox" };
    return JSON.stringify(fieldValue(entry, false)) !== JSON.stringify(fieldValue(entry, true));
  }

  /** What the person changed in a form: each field whose value is not the one in the page's HTML. */
  function changes(form) {
    var fields = {};
    draftFields(form).forEach(function (entry) {
      if (fromDefault(entry.field)) fields[entry.key] = fieldValue(entry, false);
    });
    return fields;
  }

  /** Puts a draft's values back, and tells the page's own scripts as typing would. */
  function restore(form, fields) {
    draftFields(form).forEach(function (entry) {
      if (!Object.prototype.hasOwnProperty.call(fields, entry.key)) return;
      var value = fields[entry.key];
      var field = entry.field;
      if (JSON.stringify(fieldValue(entry, false)) === JSON.stringify(value)) return;
      if (entry.check) {
        if (typeof value !== "boolean") return;
        field.checked = value;
      } else if (field.tagName === "SELECT") {
        if (!Array.isArray(value)) return;
        Array.prototype.forEach.call(field.options, function (option) {
          option.selected = value.indexOf(option.value) >= 0;
        });
      } else if (typeof value === "string") field.value = value;
      else return;
      // A comment kept in a closed <details> is shown again.
      if (value === true || (typeof value === "string" && value !== "") || (Array.isArray(value) && value.length > 0))
        for (var fold = field.closest("details"); fold; fold = fold.parentElement && fold.parentElement.closest("details")) fold.open = true;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  /** Keeps the form's draft: what the person changed and what was sent. One write at a time; the last one wins. */
  function save(form) {
    var state = formState(form);
    if (!state.place || !state.ready || ended(form)) return;
    if (state.writing) {
      state.again = true;
      return;
    }
    var draft = { fields: changes(form), sent: state.sent };
    var text = JSON.stringify(draft);
    if (text === state.written) return;
    var place = state.place;
    if (Object.keys(draft.fields).length === 0 && Object.keys(draft.sent).length === 0) {
      try {
        storage().removeItem(place.item);
      } catch (e) {}
      state.written = text;
      return;
    }
    state.writing = true;
    sealDraft(place, draft).then(function (record) {
      state.writing = false;
      // A form sent meanwhile keeps no draft.
      if (record && !ended(form)) {
        try {
          storage().setItem(place.item, record);
          state.written = text;
        } catch (e) {}
      }
      if (state.again) {
        state.again = false;
        save(form);
      }
    });
  }

  /** All of a form is sent, or its link is gone: its draft and its marks go. */
  function forget(form) {
    var state = formState(form);
    state.sent = {};
    if (state.place) {
      try {
        storage().removeItem(state.place.item);
      } catch (e) {}
    }
    update(form);
  }

  /**
   * A form's questions, with the IDs their answers go under, their elements and their answers, and whether the person
   * filled them: an answer that is only the page's own (a box checked in its HTML) is not one, unless they were at it.
   */
  function questionsOf(form) {
    var questions = describeForm(form);
    var ids = uniqueIds(questions);
    return questions.map(function (question, i) {
      var answer = questionAnswer(question);
      var filled = answered(answer) && (question.changed || (question.element !== null && worked.has(question.element)));
      return { id: ids[i], element: question.element, answer: answer, filled: filled };
    });
  }

  /** The answers of a form's questions, and the questions the person filled. */
  function answersOf(questions) {
    var out = { answers: {}, filled: {} };
    questions.forEach(function (question) {
      out.answers[question.id] = question.answer;
      if (question.filled) out.filled[question.id] = true;
    });
    return out;
  }

  /** Brings a form's bar and the marks of its questions up to date. */
  function update(form) {
    var state = formState(form);
    clearTimeout(state.timer);
    state.timer = 0;
    var questions = questionsOf(form);
    var now = answersOf(questions);
    var filled = 0;
    var sent = 0;
    questions.forEach(function (question) {
      var mark = answered(question.answer) && !ended(form) && state.sent[question.id] === fingerprint(question.answer);
      if (question.filled || mark) filled++;
      if (mark) sent++;
      if (!question.element) return;
      if (mark) question.element.setAttribute("data-pots-sent", WORDS.sent);
      else question.element.removeAttribute("data-pots-sent");
    });
    if (!state.bar && questions.length >= 2 && !ended(form)) makeBar(form, state);
    if (!state.bar) return;
    // One line: how a send goes, while it goes or when it failed; else how much is filled and sent.
    var text = state.note || WORDS.count(filled, questions.length, sent);
    if (state.text.textContent !== text) state.text.textContent = text;
    state.button.disabled = state.sending || ended(form) || form.getAttribute("data-pots-state") === "sending" || unsent(now.answers, state.sent, now.filled).ids.length === 0;
    state.wanted = form.getAttribute("data-pots-state") !== "done" && (filled > 0 || sent > 0 || state.note !== "");
    showBar(form, state);
  }

  /** Brings a form's bar up to date soon: once for a burst of typing. */
  function later(form) {
    var state = formState(form);
    if (!state.timer) state.timer = setTimeout(function () { update(form); }, 150);
  }

  /** The partial send's bar, at the end of the form: in view while the form is, with a plain look the page can change. */
  function makeBar(form, state) {
    partLook();
    var bar = document.createElement("div");
    bar.className = "pots-partial";
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", WORDS.label);
    bar.hidden = true;
    var text = document.createElement("span");
    text.className = "pots-partial-status";
    text.setAttribute("role", "status");
    text.setAttribute("aria-live", "polite");
    var button = document.createElement("button");
    button.type = "button";
    button.textContent = WORDS.send;
    button.addEventListener("click", function () { sendPart(form); });
    bar.appendChild(text);
    bar.appendChild(button);
    form.appendChild(bar);
    state.bar = bar;
    state.text = text;
    state.button = button;
    placeBar(state);
  }

  /**
   * Whether position: sticky keeps the bar in view: not when the nearest box around it that clips its content does not
   * scroll, as when a page sets overflow-x: hidden on both html and body.
   */
  function stickyFollows(element) {
    var html = document.documentElement;
    var open = function (style) { return /^(visible|clip)$/.test(style.overflowX) && /^(visible|clip)$/.test(style.overflowY); };
    for (var box = element.parentElement; box && box !== html; box = box.parentElement) {
      var style = getComputedStyle(box);
      if (open(style)) continue;
      // The body's overflow is the window's, unless html has its own.
      if (box === document.body && open(getComputedStyle(html))) continue;
      return /^(auto|scroll)$/.test(style.overflowY) && box.scrollHeight > box.clientHeight;
    }
    return true;
  }

  /** Sticky where it follows the screen; else fixed to the screen's bottom while the form crosses it. */
  function placeBar(state) {
    state.fixed = !stickyFollows(state.bar);
    if (state.fixed) state.bar.setAttribute("data-pots-fixed", "");
    else state.bar.removeAttribute("data-pots-fixed");
  }

  function showBar(form, state) {
    var on = !!state.wanted;
    if (on && state.fixed) {
      var box = form.getBoundingClientRect();
      on = box.top < innerHeight && box.bottom > innerHeight;
    }
    if (state.bar.hidden === on) state.bar.hidden = !on;
  }

  /** Sends the questions answered or changed since the last send, as a part: the form stays open for the rest. */
  function sendPart(form) {
    var state = formState(form);
    if (state.sending || ended(form) || form.getAttribute("data-pots-state") === "sending") return;
    var now = answersOf(questionsOf(form));
    var part = unsent(now.answers, state.sent, now.filled);
    if (part.ids.length === 0) return;
    state.sending = true;
    state.note = WORDS.sending;
    update(form);
    api
      .submit(part.answers, {
        partial: true,
        onStatus: function (status) {
          if (status !== "retrying") return;
          state.note = WORDS.retrying;
          update(form);
        },
      })
      .then(function (result) {
        state.sending = false;
        if (result.ok) {
          part.ids.forEach(function (id) {
            state.sent[id] = fingerprint(part.answers[id]);
          });
          state.note = "";
          save(form);
        } else if (result.status === 404) {
          form.setAttribute("data-pots-state", "gone");
          show(form, "failed", MESSAGES.gone);
          state.note = WORDS.gone;
          forget(form);
        } else if (result.message === "no-version") state.note = state.place ? WORDS.noVersionKept : WORDS.noVersion;
        else if (result.message === "too-large") state.note = WORDS.tooLarge;
        else state.note = WORDS.failed + " (" + result.status + ")";
        update(form);
      });
  }

  /** Starts a form: its bar, and its draft put back. */
  function setUp(form, index) {
    var state = formState(form);
    update(form);
    draftPlace(form, index)
      .then(function (place) {
        state.place = place;
        return place ? readDraft(place) : null;
      })
      .then(function (draft) {
        if (draft) {
          if (draft.sent && typeof draft.sent === "object") {
            for (var id in draft.sent) if (!Object.prototype.hasOwnProperty.call(state.sent, id)) state.sent[id] = String(draft.sent[id]);
          }
          // What the person typed before the draft was read wins over it.
          if (!state.touched && draft.fields && typeof draft.fields === "object") {
            restoring = true;
            try {
              restore(form, draft.fields);
            } finally {
              restoring = false;
            }
          }
        }
        state.ready = true;
        update(form);
        if (state.touched) save(form);
      });
  }

  /** The person changed a field of a form: keep it, and bring the bar up to date. */
  function changed(event) {
    var form = event.target && event.target.closest && event.target.closest("form[data-pots]");
    if (!form || restoring) return;
    var question = questionOf(event.target);
    if (question) worked.add(question);
    var state = formState(form);
    state.touched = true;
    if (!state.sending && !ended(form)) state.note = "";
    save(form);
    later(form);
  }

  function saveAll() {
    states.forEach(function (state, form) {
      save(form);
    });
  }

  /** The bars that are fixed to the screen show only while their form crosses its bottom. */
  var looking = 0;
  var resized = false;
  function lookAgain(event) {
    if (event && event.type === "resize") resized = true;
    if (looking) return;
    looking = requestAnimationFrame(function () {
      var again = resized;
      looking = 0;
      resized = false;
      states.forEach(function (state, form) {
        if (!state.bar) return;
        if (again) placeBar(state);
        showBar(form, state);
      });
    });
  }

  // ---- Data shown as text ----

  function valueAt(data, path) {
    if (!path) return data;
    return String(path)
      .split(".")
      .reduce(function (value, key) {
        return value == null ? undefined : value[key];
      }, data);
  }

  function asText(value) {
    if (value == null) return "";
    return typeof value === "object" ? JSON.stringify(value) : String(value);
  }

  /** Fills data-pots-fill and data-pots-list inside an element from data, with textContent only. */
  function fill(container, data) {
    var lists = container.querySelectorAll("[data-pots-list]");
    for (var i = 0; i < lists.length; i++) {
      var list = lists[i];
      // A list inside another list is filled with the items of the outer one.
      var outer = list.parentElement && list.parentElement.closest("[data-pots-list]");
      if (outer && container.contains(outer)) continue;
      if (!list._potsTemplate) {
        var first = list.firstElementChild;
        if (!first) continue;
        list._potsTemplate = first.cloneNode(true);
      }
      var items = valueAt(data, list.getAttribute("data-pots-list"));
      while (list.firstChild) list.removeChild(list.firstChild);
      (Array.isArray(items) ? items : []).forEach(function (item) {
        var copy = list._potsTemplate.cloneNode(true);
        fill(copy, item);
        if (copy.hasAttribute("data-pots-fill")) copy.textContent = asText(valueAt(item, copy.getAttribute("data-pots-fill")));
        list.appendChild(copy);
      });
    }
    var fields = container.querySelectorAll("[data-pots-fill]");
    for (var j = 0; j < fields.length; j++) {
      var owner = fields[j].closest("[data-pots-list]");
      if (owner && owner !== container && container.contains(owner)) continue;
      fields[j].textContent = asText(valueAt(data, fields[j].getAttribute("data-pots-fill")));
    }
  }
  api.fill = fill;

  function loadSources() {
    var sources = document.querySelectorAll("[data-pots-source]");
    Array.prototype.forEach.call(sources, function (container) {
      fetch(new URL(container.getAttribute("data-pots-source"), location.href).href, { cache: "no-store", credentials: "same-origin" })
        .then(function (response) {
          if (!response.ok) throw new Error(String(response.status));
          return response.json();
        })
        .then(function (data) {
          fill(container, data);
          container.removeAttribute("data-pots-error");
        })
        .then(null, function () {
          container.setAttribute("data-pots-error", "");
        });
    });
  }

  // ---- Reload when the page changes ----

  function banner() {
    if (document.querySelector(".pots-banner")) return;
    var bar = document.createElement("div");
    bar.className = "pots-banner";
    bar.setAttribute("role", "status");
    var text = document.createElement("span");
    text.textContent = "This page has changed.";
    var button = document.createElement("button");
    button.type = "button";
    button.textContent = "Reload";
    button.addEventListener("click", function () {
      location.reload();
    });
    bar.appendChild(text);
    bar.appendChild(button);
    document.body.insertBefore(bar, document.body.firstChild);
  }

  function watch(seconds) {
    var every = Math.max(2, seconds) * 1000;
    var tick = function () {
      if (document.visibilityState === "hidden") return;
      // A page whose version could not be read when it loaded counts as changed: a reload gives it one.
      var seen = loadVersion().then(null, function () { return null; });
      Promise.all([seen, fetch(base + "__pots/info", { cache: "no-store", credentials: "same-origin" }).then(function (response) { return response.json(); })])
        .then(function (both) {
          if (String(both[1].version) === both[0]) return;
          if (busy || dirty) banner();
          else location.reload();
        })
        .then(null, function () {});
    };
    setInterval(tick, every);
    document.addEventListener("visibilitychange", tick);
  }

  // Light or dark: the reader's choice, from a switch at the page's top corner. It is kept in the browser for every
  // page of this host, as it is not private; a choice that is the system's own is forgotten, so the page follows the
  // system again. A page gets the switch when it has a light and a dark look: pots.css, or CSS of its own with
  // color-scheme: light dark. The choice sets data-pots-theme and color-scheme on <html>, so the page's light-dark()
  // colours follow it. pots-ui.js has the same switch; the first of the two makes it.
  function themeSwitch() {
    if (root.PotsTheme) return;
    var html = document.documentElement, KEY = "pots-theme", button = null;
    var system = window.matchMedia ? matchMedia("(prefers-color-scheme: dark)") : { matches: false };
    var read = function () {
      try {
        var v = localStorage.getItem(KEY);
        return v === "light" || v === "dark" ? v : null;
      } catch (e) {
        return null;
      }
    };
    var shown = function () { return read() || (system.matches ? "dark" : "light"); };
    var kitLook = function () { return !!getComputedStyle(html).getPropertyValue("--pots-bg"); };
    // A colour scheme the page set in <html style>, kept when the reader's choice goes.
    var own = html.style.colorScheme;
    // Whether the page itself has both looks, apart from the reader's choice. A page with only one keeps its colour
    // scheme: dark on a page that set only dark text would hide the text.
    var both = function () {
      if (kitLook()) return true;
      var attribute = html.getAttribute("data-pots-theme"), inline = html.style.colorScheme;
      html.removeAttribute("data-pots-theme");
      html.style.colorScheme = own;
      var scheme = getComputedStyle(html).colorScheme || "";
      if (attribute) html.setAttribute("data-pots-theme", attribute);
      html.style.colorScheme = inline;
      return /\blight\b/.test(scheme) && /\bdark\b/.test(scheme);
    };
    var apply = function () {
      var v = read();
      if (v) html.setAttribute("data-pots-theme", v);
      else html.removeAttribute("data-pots-theme");
      html.style.colorScheme = v && both() ? v : own;
      if (!button) return;
      var dark = shown() === "dark";
      button.setAttribute("aria-pressed", String(dark));
      if (!button.ownIcons) button.setAttribute("data-icon", dark ? "sun" : "moon");
      else if (button.firstChild !== button.ownIcons[dark ? 1 : 0]) {
        while (button.firstChild) button.removeChild(button.firstChild);
        button.appendChild(button.ownIcons[dark ? 1 : 0]);
      }
    };
    var set = function (v) {
      try {
        if (v === (system.matches ? "dark" : "light")) localStorage.removeItem(KEY);
        else localStorage.setItem(KEY, v);
      } catch (e) {}
      apply();
    };
    apply();
    root.PotsTheme = {
      get: shown,
      set: set,
      // The button, once the body is there, and only on a page that has both looks. On a page without pots.css it
      // draws its own icons and has a plain look that the page's own CSS for .pots-theme overrides.
      button: function () {
        if (button || !document.body || !both()) return;
        var zh = /^zh/i.test(html.lang || "");
        button = document.createElement("button");
        button.className = "pots-theme";
        button.type = "button";
        button.setAttribute("aria-label", zh ? "深色模式" : "Dark mode");
        button.title = zh ? "切换浅色或深色" : "Switch light or dark";
        if (!kitLook()) {
          button.ownIcons = [themeIcon("moon"), themeIcon("sun")];
          themeLook();
        }
        button.addEventListener("click", function () { set(shown() === "dark" ? "light" : "dark"); });
        document.body.insertBefore(button, document.body.firstChild);
        apply();
      },
    };
    if (system.addEventListener) system.addEventListener("change", apply);
    window.addEventListener("storage", function (event) { if (event.key === KEY) apply(); });
  }

  /** The switch's icon on a page without pots.css: the kit's moon or sun, drawn with the button's text colour. */
  function themeIcon(name) {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    var attributes = { viewBox: "0 0 24 24", width: "18", height: "18", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" };
    for (var key in attributes) svg.setAttribute(key, attributes[key]);
    var shapes = name === "sun"
      ? [["circle", { cx: "12", cy: "12", r: "4" }], ["path", { d: "M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" }]]
      : [["path", { d: "M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" }]];
    shapes.forEach(function (shape) {
      var element = document.createElementNS(ns, shape[0]);
      for (var attribute in shape[1]) element.setAttribute(attribute, shape[1][attribute]);
      svg.appendChild(element);
    });
    return svg;
  }

  /**
   * The switch's plain look on a page without pots.css: at the top corner, in the page's text colour. Every rule is in
   * :where(), so any rule of the page's own for .pots-theme, or for its buttons, wins.
   */
  function themeLook() {
    addLook(
      ":where(.pots-theme){position:absolute;top:8px;inset-inline-end:8px;z-index:10;display:grid;place-items:center;" +
        "width:32px;height:32px;margin:0;padding:0;border:0;border-radius:6px;background:transparent;color:inherit;" +
        "opacity:.6;cursor:pointer}:where(.pots-theme:hover,.pots-theme:focus-visible){opacity:1}" +
        "@media print{:where(.pots-theme){display:none}}",
    );
  }

  /**
   * The plain look of the partial send's bar and of a question's mark when Pots has its answer: the bar floats at the
   * bottom of the screen, at the end of the line. Every rule is in :where(), so any rule of the page's own for
   * .pots-partial, its buttons or [data-pots-sent] wins; only a hidden bar stays hidden.
   */
  var partLooked = false;
  function partLook() {
    if (partLooked) return;
    partLooked = true;
    addLook(
      ":where(.pots-partial){position:sticky;bottom:max(12px,env(safe-area-inset-bottom,0px));z-index:5;grid-column:1/-1;display:flex;" +
        "flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:4px 12px;box-sizing:border-box;width:fit-content;" +
        "max-width:100%;margin-block:16px 4px;margin-inline:auto 0;padding:6px 6px 6px 14px;" +
        "border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:10px;" +
        "background:var(--pots-bg,Canvas);color:var(--pots-text,CanvasText);box-shadow:0 4px 18px rgb(0 0 0/.14);" +
        "font-size:15px;line-height:1.4}" +
        ":where(.pots-partial[hidden]){display:none!important}" +
        ":where(.pots-partial[data-pots-fixed]){position:fixed;inset-inline-end:12px;margin:0}" +
        ":where(.pots-partial button){margin:0;padding:6px 14px;border:0;border-radius:7px;" +
        "background:var(--pots-accent,CanvasText);color:var(--pots-bg,Canvas);font:inherit;font-weight:600;cursor:pointer}" +
        ":where(.pots-partial button:disabled){opacity:.45;cursor:default}" +
        ":where([data-pots-question][data-pots-sent])::after{content:attr(data-pots-sent);display:block;margin-top:6px;" +
        "font-size:.875em;font-weight:normal;color:light-dark(#2e7d4f,#7cc99a)}" +
        "@media print{:where(.pots-partial){display:none}}",
    );
  }

  /** Adds CSS of the kit's own to the page, after the page's own. */
  function addLook(rules) {
    try {
      var sheet = new CSSStyleSheet();
      sheet.replaceSync(rules);
      document.adoptedStyleSheets = document.adoptedStyleSheets.concat([sheet]);
    } catch (e) {
      var style = document.createElement("style");
      style.textContent = rules;
      document.head.appendChild(style);
    }
  }

  function start() {
    try {
      root.PotsTheme.button();
    } catch (e) {}
    document.addEventListener("submit", onSubmit);
    document.addEventListener("input", function (event) {
      if (event.target && event.target.closest && event.target.closest("form")) dirty = true;
    });
    document.addEventListener("change", function (event) {
      if (event.target && event.target.closest && event.target.closest("form")) dirty = true;
    });
    // Drafts and partial sends. A click can change fields through the page's own script, which sends no event.
    document.addEventListener("input", changed);
    document.addEventListener("change", changed);
    document.addEventListener("click", function (event) {
      var form = event.target && event.target.closest && event.target.closest("form[data-pots]");
      if (!form || !states.has(form)) return;
      var question = questionOf(event.target);
      if (question) worked.add(question);
      setTimeout(function () {
        save(form);
        later(form);
      }, 0);
    });
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") saveAll();
    });
    window.addEventListener("pagehide", saveAll);
    window.addEventListener("scroll", lookAgain, { passive: true });
    window.addEventListener("resize", lookAgain);
    if (linked) sweepDrafts();
    Array.prototype.forEach.call(document.querySelectorAll("form[data-pots]"), setUp);
    var refresh = document.body.getAttribute("data-pots-refresh");
    loadSources();
    if (refresh !== null) watch(Number(refresh) || 5);
  }

  // At once, before the page is shown when the script is not deferred, so the reader's choice does not flash.
  try {
    themeSwitch();
  } catch (e) {}
  // The version of the page on screen, for answers sent later: now, not when the document is ready, which can be later.
  loadVersion();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})(typeof globalThis !== "undefined" ? globalThis : this);
