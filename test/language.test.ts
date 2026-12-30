import { describe, expect, it } from "vitest";
import { firstWake, withLogoutNote } from "../src/bot/new-bot.ts";
import { languageOf, systemLanguage } from "../src/core/language.ts";
import { WORDS } from "../src/cli/words.ts";
import { SETUP_WORDS } from "../src/pages/setup-words.ts";

describe("the language of the computer", () => {
  it("is English, Chinese or Brazilian Portuguese, and English for any other", () => {
    expect(["zh-Hans-CN", "zh_CN.UTF-8", "zh-TW", "ZH"].map(languageOf)).toEqual(["zh", "zh", "zh", "zh"]);
    expect(["pt-BR", "pt_BR.UTF-8", "pt-PT", "pt"].map(languageOf)).toEqual(["pt", "pt", "pt", "pt"]);
    expect(["en-AU", "en_US.UTF-8", "de-DE", "C", "C.UTF-8", "POSIX", "", undefined].map(languageOf)).toEqual(["en", "en", "en", "en", "en", "en", "en", "en"]);
  });

  it("comes from LC_ALL or LC_MESSAGES first, then from LANG on Linux", () => {
    expect(systemLanguage({ LC_ALL: "pt_BR.UTF-8", LC_MESSAGES: "zh_CN.UTF-8", LANG: "en_US.UTF-8" }, "linux")).toBe("pt_BR.UTF-8");
    expect(systemLanguage({ LC_MESSAGES: "zh_CN.UTF-8", LANG: "en_US.UTF-8" }, "linux")).toBe("zh_CN.UTF-8");
    expect(systemLanguage({ LC_ALL: " ", LANG: "zh_CN.UTF-8" }, "linux")).toBe("zh_CN.UTF-8");
    expect(systemLanguage({}, "linux")).toBeUndefined();
    expect(languageOf(systemLanguage({ LC_MESSAGES: "C" }, "darwin"))).toBe("en");
    expect(languageOf(systemLanguage({ LC_ALL: "zh_CN.UTF-8" }, "win32"))).toBe("zh");
  });

  it.runIf(process.platform === "darwin")("comes from macOS's first preferred language", () => {
    const tag = systemLanguage({}, "darwin");
    expect(tag).toMatch(/^[a-z]{2,3}([-_][A-Za-z0-9]+)*$/);
  });

  it.runIf(process.platform === "win32")("comes from Windows' display language", () => {
    expect(systemLanguage({}, "win32")).toMatch(/^[a-z]{2,3}(-[A-Za-z0-9]+)*$/);
  });
});

describe("what Pots says to people", () => {
  it("has every line in every language", () => {
    const keys = Object.keys(WORDS.en).sort();
    for (const [language, words] of Object.entries(WORDS)) {
      expect(Object.keys(words).sort(), language).toEqual(keys);
      for (const [key, value] of Object.entries(words)) {
        const text = typeof value === "function" ? (key === "otherBots" ? words.otherBots(["ada", "bob"]) : (value as (...args: string[]) => string)("A", "B")) : value;
        expect(String(text).trim(), `${language}.${key}`).not.toBe("");
      }
    }
  });

  it("has every line of the setup, login and chat pages in every language, with the same fields", () => {
    const fields = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    for (const [language, words] of Object.entries(SETUP_WORDS)) {
      expect(Object.keys(words).sort(), language).toEqual(Object.keys(SETUP_WORDS.en).sort());
      for (const key of Object.keys(words) as (keyof typeof words)[]) {
        expect(words[key].trim(), `${language}.${key}`).not.toBe("");
        expect(fields(words[key]), `${language}.${key}`).toEqual(fields(SETUP_WORDS.en[key]));
      }
    }
  });

  it("gives the command that keeps Pots on after a logout, in every language, and says only then that the terminal can be closed", () => {
    const close = { en: "You can close this terminal", zh: "可以关掉这个终端", pt: "Você pode fechar este terminal" };
    for (const [language, words] of Object.entries(WORDS)) {
      const promise = close[language as keyof typeof close];
      expect(words.stopsAtLogout("sudo loginctl enable-linger mia"), language).toMatch(/SSH.*\n {2}sudo loginctl enable-linger mia$/s);
      expect(words.pageWaitingOpen + words.stopsAtLogout("x"), language).not.toContain(promise);
      expect(words.staysOn, language).toContain(promise);
      expect(words.pageWaiting, language).toContain(promise);
    }
  });

  it("says who runs the bot, the account the person is logged in with", () => {
    expect(WORDS.en.permission("mia")).toContain("Pots uses the account that you are logged in with (mia).");
    expect(WORDS.zh.permission("mia")).toContain("Pots 会用你现在登录的电脑账户（mia）");
    expect(WORDS.pt.permission("mia")).toContain("(mia)");
  });
});

describe("a new bot's first start", () => {
  const person = { person: "mia", command: "pots init" } as const;

  it("greets in the computer's language and asks in it what the person wants once the setup is done", () => {
    const wake = firstWake({ id: "pots" }, person, [], { language: "zh" });
    expect(wake).toContain("This computer is set to Simplified Chinese: talk to mia in it until they write in another language.");
    expect(wake).toContain('When the setup is done, ask mia in the chat app: "我们简单聊聊吧：你希望我帮你做些什么？" Then do it');
    expect(firstWake({ id: "pots" }, person, [], { language: "pt" })).toContain("Vamos conversar um pouco: o que você quer que eu faça por você?");
  });

  it("knows, when the setup page made it, that the person waits on the page, in the language they chose there", () => {
    const wake = firstWake({ id: "pots" }, { ...person, page: "local" }, [], { language: "pt" });
    expect(wake).toMatch(/mia just created you with pots init on this computer and is waiting on the setup page in this computer's browser, on its screen: your terminal channel terminal:@\S+ \(pots chat shows the same chat in a terminal\)\./);
    expect(wake).toContain("They set you up in Brazilian Portuguese: talk to mia in it until they write in another language.");
    expect(wake).toContain("which step waits on them, and that pots chat --browser (or pots chat) brings them back.");
    expect(wake).toContain("help them do it now, step by step: they are at the computer now, and may not be later.");
    expect(wake).not.toContain("This computer is set to");
  });

  it("knows whether the setup page is on this computer's screen or on another device", () => {
    const phone = firstWake({ id: "pots" }, { ...person, page: "public" }, [], { language: "en" });
    expect(phone).toMatch(/is waiting on the setup page, which pots init gave them as a link for another device, such as their phone: your terminal channel terminal:@\S+ /);
    expect(phone).toContain("which step waits on them, and that pots chat --link (or pots chat) brings them back.");
    expect(phone).toContain("help them do it now, step by step. If there is no desktop");
    const lan = firstWake({ id: "pots" }, { ...person, page: "lan" }, [], { language: "en" });
    expect(lan).toContain("which pots init gave them as a link for another device, such as their phone, on this local network: your terminal channel");
  });

  it("asks for the command that keeps Pots on after a logout, only where Pots stops then", () => {
    const wake = firstWake({ id: "pots" }, person, [], { language: "en" });
    expect(withLogoutNote(wake, "sudo loginctl enable-linger mia")).toContain("turns it on, once, with: sudo loginctl enable-linger mia. Ask for it in your hello");
    expect(withLogoutNote(wake, undefined)).not.toMatch(/linger|logs out/);
  });

  it("finishes the setup first, in two steps, and keeps what is left of it in notes.md", () => {
    const wake = firstWake({ id: "pots" }, person, [], { language: "en" });
    expect(wake).toContain("First finish your setup with mia, before other work. It has 2 steps: screen access, then the chat app.");
    expect(wake).toContain("Keep in notes.md one line for each step that is left and for each thing they asked for on the way, and read it when they come back after a break.");
    expect(wake).toContain("that mia chose an app is their consent, so you allow and approve what it asks of them.");
    expect(wake).toContain("remind them once in your terminal channel: which step waits on them, and that pots chat brings them back. When they come back, go on from that step.");
    expect(wake).toContain("did not say yet what you are for: you learn it after the setup.");
    const order = ["1. Screen access.", "2. The chat app.", "set up your judge", "When the setup is done"].map((text) => wake.indexOf(text));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("sets up a decision model in the chat app's step, Jev recommended but not alone, free Jev on OpenCode by default", () => {
    const wake = firstWake({ id: "pots" }, person, [], { language: "en" });
    expect(wake).toContain("Call it a decision model and recommend Jev; Google and OpenAI have decision models too.");
    expect(wake).toContain("if pots login --list shows a judge");
    expect(wake).toContain("opencode/jev-1.13-free");
    expect(wake).toContain("The key ends after 90 days by default");
    expect(wake).toContain("use main");
  });

  it("from another bot: no language of its own, and its reminders go through that bot", () => {
    const wake = firstWake({ id: "helper" }, { bot: "coworker", name: "Coworker" }, [], { language: "zh" });
    expect(wake).not.toContain("This computer is set to");
    expect(wake).toContain("remind them once, through Coworker: which step waits on them.");
    expect(wake).toContain("ask that person in the chat app what they want you to do for them. Then do it");
  });
});
