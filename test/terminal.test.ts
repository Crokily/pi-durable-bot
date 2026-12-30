import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserCommands, openBrowser, openWithFirst } from "../src/cli/ai.ts";
import { openLink } from "../src/cli/page-link.ts";
import { botPaths } from "../src/bot/definition.ts";
import { TEST_MS, WAIT_MS } from "./support/limits.ts";

const POTS = fileURLToPath(new URL("../src/cli/pots.ts", import.meta.url));
const FAKE_MODEL = new URL("./support/fake-model.ts", import.meta.url).href;
const MODELS = new URL("../src/agent/models.ts", import.meta.url).href;
const python = process.platform !== "win32" && spawnSync("python3", ["-c", "import pty"]).status === 0;

const DRIVER = `
import json, os, pty, re, select, sys, time, urllib.request
steps, wait = json.loads(sys.argv[1]), float(sys.argv[2])
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[3], sys.argv[3:])
screen = b""
mark = 0
ended = False
typed = []
def read_until(done, seconds):
    global screen, ended
    end = time.time() + seconds
    while not done() and not ended and time.time() < end:
        if select.select([fd], [], [], 0.1)[0]:
            try: chunk = os.read(fd, 65536)
            except OSError: chunk = b""
            screen += chunk
            ended = not chunk
    return done()
def fail(number, what):
    os.kill(pid, 9)
    shown = re.sub(r"\\x1b\\[[0-9;?]*[A-Za-z]|\\r", "", screen.decode(errors="replace"))
    for text in typed: shown = shown.replace(text, "<typed>")
    sys.exit(f"Step {number} of {len(steps)} {what}. The screen ends with:\\n{shown[-800:]}")
for number, step in enumerate(steps, 1):
    if isinstance(step, str):
        if not read_until(lambda: ended, wait): fail(number, f"waited {wait:g} s for the command to end")
        continue
    text, action = step
    if not read_until(lambda: text.encode() in screen[mark:], wait):
        fail(number, f"waited for {json.dumps(text, ensure_ascii=False)}, but " + ("the command ended" if ended else f"it did not come in {wait:g} s"))
    if action is None: continue
    time.sleep(0.3)
    mark = len(screen)
    if isinstance(action, dict) and "get" in action:
        try: urllib.request.urlopen(action["get"], timeout=5)
        except Exception: pass
    elif isinstance(action, dict):
        with open(action["file"], "a") as f: f.write(action["line"] + "\\n")
    else:
        echo = re.sub(r"\\x1b\\[[0-9;?]*[A-Za-z]|[\\x00-\\x1f\\x7f]", "", action)
        if len(echo) > 1: typed.append(echo)
        os.write(fd, action.encode())
read_until(lambda: False, 2)
def reaped(seconds):
    end = time.time() + seconds
    while not os.waitpid(pid, os.WNOHANG)[0]:
        if time.time() > end: return False
        time.sleep(0.05)
    return True
if reaped(2): screen += b"\\n<<exited>>"
else: os.kill(pid, 9)
sys.stdout.write(screen.decode(errors="replace"))
`;

type Action = string | { file: string; line: string } | { get: string };
type Step = [text: string, action: Action | null] | "the command ends";

let home: string;

afterEach(() => rmSync(home, { recursive: true, force: true }));

const env = () => ({ ...process.env, POTS_HOME: join(home, "pots"), PI_CODING_AGENT_DIR: join(home, "pi"), BROWSER: "true", DISPLAY: "" });

function inTerminal(args: string[], steps: Step[], more: Record<string, string> = {}): string {
  const result = spawnSync("python3", ["-c", DRIVER, JSON.stringify(steps), String(WAIT_MS / 1000), process.execPath, POTS, ...args], { env: { ...env(), ...more }, encoding: "utf8", timeout: TEST_MS });
  if (result.status !== 0) throw new Error(result.stderr || `python3 ended with ${result.error ?? result.signal}`);
  return result.stdout.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

const DOWN = "\x1b[B";
const UP = "\x1b[A";

async function fakeModel(): Promise<{ url: string; stop(): void }> {
  const server = spawn(process.execPath, ["--input-type=module", "-e", `const { startFakeModel } = await import(${JSON.stringify(FAKE_MODEL)}); console.log((await startFakeModel()).url);`], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const url = await new Promise<string>((resolve) => server.stdout.once("data", (data) => resolve(String(data).trim())));
  return { url, stop: () => server.kill() };
}

function fakeAt(url: string): void {
  mkdirSync(join(home, "pi"), { recursive: true });
  const fake = { baseUrl: url, api: "openai-completions", apiKey: "fake", models: [{ id: "coworker", contextWindow: 128_000 }] };
  writeFileSync(join(home, "pi", "models.json"), JSON.stringify({ providers: { fake } }));
}

function typesafeAt(url: string): void {
  mkdirSync(join(home, "pi"), { recursive: true });
  writeFileSync(join(home, "pi", "models.json"), JSON.stringify({ providers: { typesafe: { baseUrl: url } } }));
}

function downTo(provider: string): string {
  const script = `const { openModels } = await import(${JSON.stringify(MODELS)}); const models = await openModels(); console.log(JSON.stringify(models.getProviders().filter((item) => item.auth.apiKey?.login).map((item) => item.id)));`;
  const ids = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: env(), encoding: "utf8" })) as string[];
  expect(ids).toContain(provider);
  return DOWN.repeat(ids.indexOf(provider));
}

const auth = () => JSON.parse(readFileSync(join(home, "pi", "auth.json"), "utf8")) as Record<string, { type: string; key?: string }>;

describe.skipIf(!python)("pots in a terminal", { timeout: 90_000 }, () => {
  it("init moves through pi's own login prompt with the arrow keys", () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    const screen = inTerminal(
      ["init", "--no-service", "--no-chat"],
      [
        ["Continue?", "y"],
        ["Which AI do you pay for?", DOWN],
        ["Which AI do you pay for?", "\r"],
        ["login method", DOWN],
        ["login method", "\r"],
        ["Paste the code", "abc"],
      ],
    );
    expect(screen).not.toContain("^[[B");
    expect(screen).toMatch(/✔ Select Anthropic login method: …\s+Copy code login/);
    expect(screen).toContain("Paste the code Anthropic shows after you sign in: › abc");
  });

  it("init signs in with ChatGPT using pi's device ID", () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    const screen = inTerminal(
      ["init", "--no-service", "--no-chat"],
      [
        ["Continue?", "y"],
        ["Which AI do you pay for?", DOWN.repeat(3)],
        ["Which AI do you pay for?", "\r"],
        ["Which one?", UP],
        ["Which one?", "\r"],
        ["paste the final redirect URL", ""],
      ],
    );
    expect(screen).not.toContain("requires a device ID");
    expect(screen).toMatch(/Which one\? ›\s+❯ GitHub Copilot\s+(SuperGrok or X Premium)\s+Kimi Code/);
    expect(screen).toContain("ChatGPT, another way to sign in - Pots cannot make images with it");
    expect(screen).not.toContain("AI Ultra");
    const deviceId = (JSON.parse(readFileSync(join(home, "pi", "settings.json"), "utf8")) as { deviceId: string }).deviceId;
    expect(screen).toContain(`ext_agent_host_id=urn%3Auuid%3A${deviceId}`);
    expect(screen).toContain("Complete login in your browser, or paste the final redirect URL here:");
  });

  it("init says why a browser sign-in failed, and asks again", () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    const screen = inTerminal(
      ["init", "--no-service", "--no-chat"],
      [
        ["Continue?", "y"],
        ["Which AI do you pay for?", DOWN.repeat(3)],
        ["Which AI do you pay for?", "\r"],
        ["Which one?", UP],
        ["Which one?", "\r"],
        ["paste the final redirect URL", { get: "http://127.0.0.1:1455/auth/callback?error=access_denied" }],
        ["did not work", "\x03"],
        "the command ends",
      ],
    );
    expect(screen).toMatch(/The sign-in did not work: ChatGPT authorization failed: access_denied\s+\? Which AI do you pay for\?/);
    expect(screen).toContain("<<exited>>");
    expect(existsSync(join(home, "pots", "bots"))).toBe(false);
  });

  it("init adds a local server to pi's models.json, readable only by this user, and tries it", () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    mkdirSync(join(home, "pi"), { recursive: true });
    writeFileSync(join(home, "pi", "models.json"), JSON.stringify({ providers: {} }));
    chmodSync(join(home, "pi", "models.json"), 0o644);
    const screen = inTerminal(
      ["init", "--no-service", "--no-chat"],
      [
        ["Continue?", "y"],
        ["Which AI do you pay for?", DOWN.repeat(4)],
        ["Which AI do you pay for?", "\r"],
        ["A local or OpenAI-compatible server", DOWN],
        ["A local or OpenAI-compatible server", "\r"],
        ["Which server?", DOWN.repeat(3)],
        ["Which server?", "\r"],
        ["base URL", "\x7f".repeat(40) + "http://127.0.0.1:9/v1\r"],
        ["API key", "\r"],
        ["Type the model ID", "m\r"],
        ["context window", "\r"],
        ["Try again", "n"],
        ["It stays in", "\x03"],
        "the command ends",
      ],
    );
    const file = JSON.parse(readFileSync(join(home, "pi", "models.json"), "utf8")) as { providers: Record<string, { baseUrl: string; models: { id: string }[] }> };
    expect(file.providers.local).toMatchObject({ baseUrl: "http://127.0.0.1:9/v1", apiKey: "none", models: [{ id: "m" }] });
    expect(statSync(join(home, "pi", "models.json")).mode & 0o777).toBe(0o600);
    expect(screen).toContain("local/m does not answer:");
    expect(screen).toContain(`local/m does not answer. It stays in ${join(home, "pi", "models.json")}.`);
    expect(screen).toMatch(/It stays in [^\n]*\.\s+\? Which AI do you pay for\?/);
    expect(screen).toMatch(/❯ 127\.0\.0\.1:9 \(already set up\)\s+ChatGPT Plus or Pro/);
    expect(screen).toContain("<<exited>>");
    expect(existsSync(join(home, "pots", "bots"))).toBe(false);
  });

  it("init asks only for the AI, first the one that is set up already, and the name; the bot sets up the rest", async () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    const server = await fakeModel();
    try {
      fakeAt(server.url);
      const screen = inTerminal(
        ["init", "--no-service", "--no-chat"],
        [
          ["Continue?", "y"],
          ["Which AI do you pay for?", "\r"],
          ["Which model should it think with?", "\r"],
          ["What is its name?", "\x7f".repeat(4) + "   \r"],
          ["Give it a name.", "\x7f".repeat(3) + "Pots\r"],
          "the command ends",
        ],
      );
      expect(screen).toContain("Pots uses the account that you are logged in with");
      expect(screen).toMatch(/What is its name\? › {4}\s+› Give it a name\./);
      expect(screen).toMatch(/1 {2}Connect an AI\s+\? Which AI do you pay for\? ›\s+❯ fake \(already set up\)/);
      expect(screen).toMatch(/✔ Which AI do you pay for\? …\s+fake \(already set up\)/);
      expect(screen).toMatch(/2 {2}Give it a name\s+\? What is its name\?/);
      expect(screen).not.toContain("Group messages");
      expect(screen).toContain(`Created ${join(home, "pots", "bots", "pots")}`);
      expect(screen).toContain("<<exited>>");
      expect(JSON.parse(readFileSync(join(home, "pots", "bots", "pots", "bot.json"), "utf8"))).toMatchObject({ model: "fake/coworker", judge: "off" });
      const wake = readFileSync(join(home, "pots", "bots", "pots", "first-wake.md"), "utf8");
      expect(wake).toContain("This computer is set to English");
      expect(wake).toContain("set up your judge");
    } finally {
      server.stop();
    }
  });

  it("init offers a subscription's sign-in also when its provider is set up with a key", () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    const screen = inTerminal(
      ["init", "--no-service", "--no-chat"],
      [
        ["Continue?", "y"],
        ["Which AI do you pay for?", "\x03"],
        "the command ends",
      ],
      { ANTHROPIC_API_KEY: "sk-ant-not-a-real-key" },
    );
    expect(screen).toMatch(/❯ Anthropic \(already set up\)\s+ChatGPT Plus or Pro\s+Claude Pro or Max/);
  });

  it("init speaks the language of the computer, and the bot greets in it", async () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    const server = await fakeModel();
    try {
      fakeAt(server.url);
      const screen = inTerminal(
        ["init", "--no-service", "--no-chat"],
        [
          ["继续吗？", "y"],
          ["用哪家的 AI？", "\r"],
          ["用哪个模型？", "\r"],
          ["叫它什么？", "\r"],
          "the command ends",
        ],
        { LC_ALL: "zh_CN.UTF-8" },
      );
      expect(screen).toContain("Pots：一个住在你电脑上的 AI 同事。");
      expect(screen).toContain("Pots 会用你现在登录的电脑账户");
      expect(screen).toMatch(/继续吗？ … 是/);
      expect(screen).toMatch(/1 {2}接上 AI\s+\? 用哪家的 AI？选你已经付费的那家就行 ›\s+❯ fake（已设置）\s+ChatGPT Plus \/ Pro\s+Claude Pro \/ Max/);
      expect(screen).toContain("2  起个名字");
      expect(screen).toContain(`已创建 ${join(home, "pots", "bots", "pots")}`);
      expect(readFileSync(join(home, "pots", "bots", "pots", "first-wake.md"), "utf8")).toContain("This computer is set to Simplified Chinese");
    } finally {
      server.stop();
    }
  });

  it("login adds a model and a judge in one run, refuses an empty key, tries each, and lists them at Done", async () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    const server = await fakeModel();
    try {
      typesafeAt(server.url);
      const typesafe = downTo("typesafe");
      const screen = inTerminal(
        ["login"],
        [
          ["Which AI do you pay for?", DOWN.repeat(4)],
          ["Which AI do you pay for?", "\r"],
          ["A local or OpenAI-compatible server", DOWN],
          ["A local or OpenAI-compatible server", "\r"],
          ["Which server?", DOWN.repeat(3)],
          ["Which server?", "\r"],
          ["base URL", "\x7f".repeat(40) + `${server.url}\r`],
          ["API key", "\r"],
          ["Type the model ID", "coworker\r"],
          ["context window", "\r"],
          ["What next?", DOWN.repeat(4)],
          ["What next?", "\r"],
          ["A local or OpenAI-compatible server", "\r"],
          ["Which provider?", typesafe],
          ["Which provider?", "\r"],
          ["Enter TypeSafe API key", "\r"],
          ["cannot be empty", "good-key\r"],
          ["Ready as a decision model", UP],
          ["Show the models you can use now, and stop", "\r"],
          "the command ends",
        ],
      );
      expect(screen).not.toContain("already set up");
      expect(screen).toContain("Ready: local/coworker. A new bot can think with it: pots init --model local/coworker");
      expect(screen).toContain("It cannot be empty. Paste it, or press Ctrl+C to go back.");
      expect(screen).toContain("Trying typesafe/jev-latest…");
      expect(screen).toContain("Ready as a decision model: typesafe/jev-latest. A new bot can use it: pots init --judge typesafe/jev-latest");
      expect(screen).toMatch(/Done\s+Models \(for --model\):\s+local\/coworker\s+Judges \(for --judge\):\s+typesafe\/jev-latest\s+<<exited>>/);
      expect(auth().typesafe).toEqual({ type: "api_key", key: "good-key" });
      const listed = spawnSync(process.execPath, [POTS, "login", "--list"], { env: env(), encoding: "utf8" });
      expect(listed.stdout).toBe("Models (for --model):\n  local/coworker\nJudges (for --judge):\n  typesafe/jev-latest\n");
    } finally {
      server.stop();
    }
  });

  it("login takes a local server's key without showing it", async () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    const server = await fakeModel();
    try {
      const screen = inTerminal(
        ["login"],
        [
          ["Which AI do you pay for?", DOWN.repeat(4)],
          ["Which AI do you pay for?", "\r"],
          ["A local or OpenAI-compatible server", DOWN],
          ["A local or OpenAI-compatible server", "\r"],
          ["Which server?", DOWN.repeat(3)],
          ["Which server?", "\r"],
          ["base URL", "\x7f".repeat(40) + `${server.url}\r`],
          ["API key", "sk-local-secret\r"],
          ["Type the model ID", "coworker\r"],
          ["context window", "\r"],
          ["What next?", UP],
          ["Show the models you can use now, and stop", "\r"],
          "the command ends",
        ],
      );
      expect(screen).toContain("Ready: local/coworker.");
      expect(screen).not.toContain("sk-local-secret");
      const file = JSON.parse(readFileSync(join(home, "pi", "models.json"), "utf8")) as { providers: Record<string, { apiKey: string }> };
      expect(file.providers.local!.apiKey).toBe("sk-local-secret");
    } finally {
      server.stop();
    }
  });

  it("login keeps the key pi has when the person leaves the key prompt empty and cancels", async () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    const server = await fakeModel();
    try {
      typesafeAt(server.url);
      writeFileSync(join(home, "pi", "auth.json"), JSON.stringify({ typesafe: { type: "api_key", key: "good-key" } }));
      const typesafe = downTo("typesafe");
      const screen = inTerminal(
        ["login"],
        [
          ["Which AI do you pay for?", DOWN.repeat(4)],
          ["Which AI do you pay for?", "\r"],
          ["A local or OpenAI-compatible server", "\r"],
          ["Which provider?", typesafe],
          ["Which provider?", "\r"],
          ["Enter TypeSafe API key", "\r"],
          ["cannot be empty", "\x03"],
          ["Cancelled.", UP],
          ["Show the models you can use now, and stop", "\r"],
          "the command ends",
        ],
      );
      expect(screen).toMatch(/Cancelled\.\s+\? What next\?/);
      expect(screen).toMatch(/Judges \(for --judge\):\s+typesafe\/jev-latest\s+<<exited>>/);
      expect(auth().typesafe).toEqual({ type: "api_key", key: "good-key" });
    } finally {
      server.stop();
    }
  });

  it("login says why a judge cannot be used with its key, and goes back to the menu", async () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    const server = await fakeModel();
    try {
      typesafeAt(server.url);
      const typesafe = downTo("typesafe");
      const screen = inTerminal(
        ["login"],
        [
          ["Which AI do you pay for?", DOWN.repeat(4)],
          ["Which AI do you pay for?", "\r"],
          ["A local or OpenAI-compatible server", "\r"],
          ["Which provider?", typesafe],
          ["Which provider?", "\r"],
          ["Enter TypeSafe API key", "wrong-key\r"],
          ["cannot be the decision model", UP],
          ["Show the models you can use now, and stop", "\r"],
          "the command ends",
        ],
      );
      expect(screen).toMatch(/typesafe\/jev-latest cannot be the decision model: System One API error \(401\): .*Please check your API key.*\s+\? What next\?/);
      expect(screen).toContain("<<exited>>");
    } finally {
      server.stop();
    }
  });

  it("chat takes a secret apart from what the person was typing, and forgets it", () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    execFileSync(process.execPath, [POTS, "bot", "new", "Tester", "--model", "fake/x"], { env: env() });
    const platform = join(home, "pots", "bots", "tester", "terminal", "platform.jsonl");
    mkdirSync(dirname(platform), { recursive: true });
    const person = userInfo().username.toLowerCase().replace(/[^\w-]+/g, "-") || "you";
    const request = { id: "m-ask", type: "message", at: Date.now(), place: `dm-${person}`, person: "bot", text: "Your Slack token, please", secret: { file: "slack.env", keys: ["SLACK_BOT_TOKEN"] } };
    const screen = inTerminal(
      ["chat"],
      [
        ["press Ctrl+C", "half a sen"],
        ["half a sen", { file: platform, line: JSON.stringify(request) }],
        ["SLACK_BOT_TOKEN: ", "xoxb-wrong"],
        ["", "\x15xoxb-right\r"],
        ["wrote SLACK_BOT_TOKEN", "tence\x19\r"],
      ],
    );
    expect(readFileSync(join(home, "pots", "secrets", "slack.env"), "utf8")).toBe("SLACK_BOT_TOKEN=xoxb-right\n");
    expect(screen).not.toContain("xoxb");
    const said = readFileSync(platform, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { person: string; text: string })
      .filter((line) => line.person !== "bot")
      .map((line) => line.text);
    expect(said).toEqual(["(pots chat: wrote SLACK_BOT_TOKEN to " + join(home, "pots", "secrets", "slack.env") + ")", "half a sentence"]);
  });

  it("chat shows what the person sends from the chat page, and lets go of a secret answered there", () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    execFileSync(process.execPath, [POTS, "bot", "new", "Tester", "--model", "fake/x"], { env: env() });
    const platform = join(home, "pots", "bots", "tester", "terminal", "platform.jsonl");
    mkdirSync(dirname(platform), { recursive: true });
    const person = userInfo().username.toLowerCase().replace(/[^\w-]+/g, "-") || "you";
    const line = (fields: Record<string, unknown>) => JSON.stringify({ type: "message", at: Date.now(), place: `dm-${person}`, person, ...fields });
    const request = line({ id: "m-ask", person: "bot", text: "Your Slack token, please", secret: { file: "slack.env", keys: ["SLACK_BOT_TOKEN"] } });
    const screen = inTerminal(
      ["chat"],
      [
        ["press Ctrl+C", "half a sen"],
        ["half a sen", { file: platform, line: request }],
        ["SLACK_BOT_TOKEN: ", { file: platform, line: line({ id: "m-page", text: "sent from the page" }) }],
        ["sent from the page", { file: platform, line: line({ id: "m-ask-answer", text: "(the chat page: wrote SLACK_BOT_TOKEN)", answers: "m-ask", saved: ["SLACK_BOT_TOKEN"], skipped: [] }) }],
        ["answered on the chat page", null],
        ["half a sen", "tence\r"],
        ["tence", null],
      ],
    );
    expect(screen).toContain("you: sent from the page");
    expect(screen).toContain("SLACK_BOT_TOKEN saved");
    const said = readFileSync(platform, "utf8")
      .trim()
      .split("\n")
      .map((each) => JSON.parse(each) as { id: string; text: string })
      .filter((each) => !["m-ask", "m-page", "m-ask-answer"].includes(each.id))
      .map((each) => each.text);
    expect(said).toEqual(["half a sentence"]);
  });

  it("chat shows that the bot works in its prompt, under each new line, for as long as it works", async () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    execFileSync(process.execPath, [POTS, "bot", "new", "Tester", "--model", "fake/x"], { env: env() });
    const bot = join(home, "pots", "bots", "tester");
    const platform = join(bot, "terminal", "platform.jsonl");
    mkdirSync(dirname(platform), { recursive: true });
    const person = userInfo().username.toLowerCase().replace(/[^\w-]+/g, "-") || "you";
    const said = (id: string, text: string) => JSON.stringify({ id, type: "message", at: Date.now(), place: `dm-${person}`, person: "bot", text });
    const busy = join(home, "busy");
    writeFileSync(busy, "idle\n");
    const script = `const { createServer } = await import("node:http"); const { readFileSync } = await import("node:fs");
      createServer((request, response) => response.end(JSON.stringify({ ok: true, result: { busy: readFileSync(${JSON.stringify(busy)}, "utf8").trim().split("\\n").at(-1) === "busy" } })))
        .on("error", (error) => { console.error(error); process.exit(1); })
        .listen(${JSON.stringify(botPaths(bot).socket)}, () => console.log("listening"));`;
    const server = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise((resolve, reject) => {
        server.stdout.once("data", resolve);
        server.once("exit", () => reject(new Error("the control endpoint did not start")));
      });
      const screen = inTerminal(
        ["chat"],
        [
          ["press Ctrl+C", { file: busy, line: "busy" }],
          ["Tester is working…", { file: platform, line: said("m-1", "halfway there") }],
          ["Tester is working…", "more please\r"],
          ["Tester is working…", { file: busy, line: "idle" }],
          ["> ", { file: platform, line: said("m-2", "all done") }],
          ["all done", null],
        ],
      );
      expect(screen).toMatch(/Tester: halfway there[^]*Tester is working… > /);
      expect(screen).toMatch(/more please[^]*Tester is working… > /);
      const end = screen.slice(screen.lastIndexOf("Tester: all done"));
      expect(end).toContain("> ");
      expect(end).not.toContain("working");
    } finally {
      server.kill();
    }
  });

  it("chat --link offers a link on the local network only when there is one, and answers in the computer's language", async () => {
    home = mkdtempSync(join(tmpdir(), "pots-terminal-"));
    const pots = join(home, "pots");
    const bot = join(pots, "bots", "pal");
    mkdirSync(bot, { recursive: true });
    writeFileSync(join(bot, "bot.json"), "{}");
    const gateway = async (lan?: string) => {
      const script = join(home, "pots.mjs");
      writeFileSync(
        script,
        `import { createServer } from "node:http";
const answer = (request, body) => {
  if (request.url === "/setup/address") return { ok: true, result: { via: "quick-tunnel", address: "https://made.trycloudflare.com"${lan ? `, lan: ${JSON.stringify(lan)}` : ""} } };
  if (JSON.parse(body).lan) return { ok: true, result: { url: "http://${lan ?? "nowhere"}:7000/c/token/", via: "lan" } };
  return { ok: false, error: "the Quick Tunnel did not start", code: "address" };
};
let listening = 0;
for (const socket of ${JSON.stringify([join(pots, "gateway.sock"), botPaths(bot).socket])}) {
  createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk)).on("end", () => response.end(JSON.stringify(answer(request, body || "{}"))));
  }).listen(socket, () => ++listening === 2 && console.log("listening"));
}
`,
      );
      for (const socket of [join(pots, "gateway.sock"), botPaths(bot).socket]) rmSync(socket, { force: true });
      const server = spawn(process.execPath, [script, "start"], { stdio: ["ignore", "pipe", "inherit"] });
      await new Promise((resolve, reject) => {
        server.stdout.once("data", resolve);
        server.once("exit", () => reject(new Error("the fake gateway did not start")));
      });
      writeFileSync(join(pots, "gateway.pid"), `${server.pid}\n`);
      return server;
    };

    const without = await gateway();
    try {
      const screen = inTerminal(["chat", "--link"], ["the command ends"], { LC_ALL: "en_US.UTF-8" });
      expect(screen).toContain("ERROR\r\n  the Quick Tunnel did not start");
      expect(screen).not.toContain("Use a link on this network instead");
    } finally {
      without.kill();
    }

    const withLan = await gateway("192.168.1.5");
    try {
      const screen = inTerminal(
        ["chat", "--link"],
        [
          ["改用这个网络里的链接吗？", "y"],
          "the command ends",
        ],
        { LC_ALL: "zh_CN.UTF-8" },
      );
      expect(screen).toContain("Pots 没法生成给其他设备用的链接：the Quick Tunnel did not start");
      expect(screen).toMatch(/改用这个网络里的链接吗？（普通 HTTP，只在你信任的网络里用） … 是/);
      expect(screen).toContain("  http://192.168.1.5:7000/c/token/");
    } finally {
      withLan.kill();
    }
  });
});

describe.runIf(process.platform === "darwin")("pots opens a page on macOS", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("with the first command in $BROWSER that starts, and its arguments", async () => {
    home = mkdtempSync(join(tmpdir(), "pots-browser-"));
    const opened = join(home, "opened");
    const recorder = (name: string) => {
      writeFileSync(join(home, name), `#!/bin/sh\necho ${name} "$@" >> "${opened}"\n`, { mode: 0o755 });
      return join(home, name);
    };
    recorder("open");
    vi.stubEnv("PATH", `${home}:${process.env.PATH}`);
    vi.stubEnv("BROWSER", `${join(home, "missing")}:${recorder("browser")} --new-window`);
    const url = "https://auth.example.com/authorize?a=1&b=2";
    openBrowser(url);
    await vi.waitFor(() => expect(readFileSync(opened, "utf8")).toBe(`browser --new-window ${url}\n`));
  });
});

describe.runIf(process.platform !== "win32")("pots opens a page link", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("in the browser through a file that sends it on, so the link's token is not in the process list", async () => {
    home = mkdtempSync(join(tmpdir(), "pots-browser-"));
    const opened = join(home, "opened");
    for (const name of ["open", "xdg-open"]) writeFileSync(join(home, name), `#!/bin/sh\necho "$@" >> "${opened}"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${home}:${process.env.PATH}`);
    vi.stubEnv("BROWSER", "");
    const token = "AbCdEfGhIjKlMnOpQrStUvWx";
    const url = `https://example.trycloudflare.com/i/${token}/`;
    const file = openLink(url, home);
    await vi.waitFor(() => expect(readFileSync(opened, "utf8")).toBe(`${pathToFileURL(file).href}\n`));
    expect(readFileSync(opened, "utf8")).not.toContain(token);
    expect(readFileSync(file, "utf8")).toContain(`url=${url}"`);
  });
});

describe("the commands that open a page", () => {
  const url = "https://auth.example.com/authorize?a=1&b=2";
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pots-browser-"));
  });

  it("are the system's opener without $BROWSER, and the person's own commands with it", () => {
    expect(browserCommands(url, {}, "linux")).toEqual({ commands: [{ command: "xdg-open", args: [url] }], own: false });
    expect(browserCommands(url, { BROWSER: "firefox" }, "linux")).toEqual({ commands: [{ command: "xdg-open", args: [url] }], own: false });
    expect(browserCommands(url, { ComSpec: "C:\\Windows\\system32\\cmd.exe" }, "win32")).toEqual({
      commands: [{ command: "C:\\Windows\\system32\\cmd.exe", args: ["/d", "/s", "/c", `"start "" "${url}""`], verbatim: true }],
      own: false,
    });
    expect(browserCommands(url, { BROWSER: "/missing:browser --new-window" }, "darwin")).toEqual({
      commands: [
        { command: "/missing", args: [url] },
        { command: "browser", args: ["--new-window", url] },
      ],
      own: true,
    });
    expect(browserCommands(url, { BROWSER: "C:\\Tools\\browser.exe" }, "win32")).toEqual({ commands: [{ command: "C:\\Tools\\browser.exe", args: [url] }], own: true });
  });

  it("run a .cmd or .bat file of $BROWSER on Windows through cmd.exe, with each word quoted for it, found first", () => {
    const tools = join(home, "My Tools");
    mkdirSync(tools);
    writeFileSync(join(tools, "open.CMD"), "");
    writeFileSync(join(tools, "open.bat"), "");
    expect(browserCommands(url, { BROWSER: join(tools, "open.CMD"), ComSpec: "C:\\Windows\\system32\\cmd.exe" }, "win32")).toEqual({
      commands: [{ command: "C:\\Windows\\system32\\cmd.exe", args: ["/d", "/s", "/c", `""${join(tools, "open.CMD")}" "${url}""`], verbatim: true }],
      own: true,
    });
    expect(browserCommands(url, { BROWSER: "open.bat", PATH: `${join(home, "none")};${tools}` }, "win32").commands[0]).toMatchObject({ command: "cmd.exe", args: ["/d", "/s", "/c", `""${join(tools, "open.bat")}" "${url}""`] });
  });

  it("say that a .cmd or .bat file of $BROWSER is not there, and start nothing", () => {
    const missing = join(home, "missing.cmd");
    const { commands } = browserCommands(url, { BROWSER: missing, PATH: home }, "win32");
    expect(commands).toEqual([{ command: missing, args: [url], missing }]);
    const reasons: string[] = [];
    openWithFirst(commands, (reason) => reasons.push(reason));
    expect(reasons).toEqual([`${missing} was not found`]);
    expect(browserCommands(url, { BROWSER: "missing.bat", PATH: home }, "win32").commands[0]!.missing).toBe("missing.bat");
  });

  it.runIf(process.platform === "win32")("give a .cmd file of $BROWSER the whole URL, & and all, on Windows", async () => {
    const opened = join(home, "opened");
    const browser = join(home, "My Tools", "open.cmd");
    mkdirSync(dirname(browser));
    writeFileSync(browser, `@echo off\r\n>"${opened}" echo %1\r\n`);
    const reasons: string[] = [];
    openWithFirst(browserCommands(url, { ...process.env, BROWSER: browser }, "win32").commands, (reason) => reasons.push(reason));
    await vi.waitFor(() => expect(readFileSync(opened, "utf8").trim()).toBe(`"${url}"`));
    expect(reasons).toEqual([]);
  });

  it.runIf(process.platform !== "win32")("go on to the next when Node refuses one at once, and say why when none starts", async () => {
    const opened = join(home, "opened");
    writeFileSync(join(home, "browser"), `#!/bin/sh\necho "$@" >> "${opened}"\n`, { mode: 0o755 });
    const refused = { command: join(home, "browser"), args: ["a\0b"] };
    const reasons: string[] = [];
    openWithFirst([refused, { command: join(home, "browser"), args: [url] }], (reason) => reasons.push(reason));
    await vi.waitFor(() => expect(readFileSync(opened, "utf8")).toBe(`${url}\n`));
    openWithFirst([refused], (reason) => reasons.push(reason));
    openWithFirst([{ command: join(home, "missing"), args: [url] }], (reason) => reasons.push(reason));
    await vi.waitFor(() => expect(reasons).toHaveLength(2));
    expect(reasons[0]).toMatch(/null bytes/);
    expect(reasons[1]).toMatch(/ENOENT/);
  });
});
