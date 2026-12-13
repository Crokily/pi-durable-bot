import { W, facts, h, icon } from "./ui.js";

const languages = [
  { code: "en", lang: "en", name: "English" },
  { code: "zh", lang: "zh-CN", name: "中文" },
  { code: "pt", lang: "pt-BR", name: "Português" },
];

export function languageMenu() {
  const current = languages.findIndex(({ code }) => code === facts.lang);
  const trigger = h(
    "button.quiet",
    {
      type: "button",
      "aria-label": W.language,
      "aria-describedby": "current-language",
      "aria-haspopup": "menu",
      "aria-controls": "languages",
      "aria-expanded": "false",
      onclick: () => (menu.hidden ? open(current) : close()),
    },
    icon("globe"),
    h("span", { id: "current-language" }, languages[current].name),
    icon("next"),
    icon("close"),
  );
  const items = languages.map(({ code, lang, name }, i) =>
    h(
      "button.quiet",
      {
        type: "button",
        role: "menuitemradio",
        lang,
        tabindex: -1,
        "aria-checked": String(i === current),
        onclick() {
          close();
          if (i === current) return;
          const secure = location.protocol === "https:" ? "; Secure" : "";
          document.cookie = `pots_lang=${code}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
          location.reload();
        },
      },
      name,
      i === current && icon("check"),
    ),
  );
  const menu = h("div", { id: "languages", role: "menu", "aria-label": W.language, hidden: true }, items);
  const root = h("div.language", {}, trigger, menu);

  function open(index) {
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    items[index].focus();
  }
  function close(restoreFocus = true) {
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }

  root.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    const index = items.indexOf(event.target);
    const last = items.length - 1;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowRight":
        open(index === last ? 0 : index + 1);
        break;
      case "ArrowUp":
      case "ArrowLeft":
        open(index <= 0 ? last : index - 1);
        break;
      case "Home":
        open(0);
        break;
      case "End":
        open(last);
        break;
      case "Escape":
        if (menu.hidden) return;
        close();
        break;
      case "Tab":
        if (!menu.hidden) close();
        return;
      default:
        return;
    }
    event.preventDefault();
  });
  function dismiss(event) {
    if (!menu.hidden && !root.contains(event.target)) close(false);
  }
  document.addEventListener("pointerdown", dismiss);
  document.addEventListener("focusin", dismiss);
  return root;
}
