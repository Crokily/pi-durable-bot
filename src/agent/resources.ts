import { fileURLToPath } from "node:url";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { piModule } from "./models.ts";

/** The skills that come with Pots: skills/ of this package, next to src/ or dist/. */
const PACKAGE_SKILLS = fileURLToPath(new URL("../../skills", import.meta.url));

/** The model a request goes to, as pi's model section names it: its ID, its name in pi's catalog and its provider. */
interface PromptModel {
  id: string;
  name: string;
  provider: string;
}

type BuildSections = (input: {
  customPrompt: string;
  cwd: string;
  contextFiles?: { path: string; content: string }[];
  skills?: Skill[];
  model?: PromptModel;
}) => Record<string, string>;

/**
 * pi's context files and skills, found and written the way the pi CLI does: AGENTS.md (or AGENTS.override.md, CLAUDE.md)
 * from pi's agent folder and from the working directory up to the root, and skills from ~/.pi/agent/skills,
 * ~/.agents/skills, the .pi/skills and .agents/skills folders, pi's settings and pi packages. Shared with the pi CLI.
 * Then the skills that come with Pots (PACKAGE_SKILLS), for every bot: pi takes the first skill of a name, so a
 * person's own skill of the same name is used instead, and pi's collision warning goes to the log. Also pi's model
 * section, written by pi too.
 */
export interface PiResources {
  /** Scan again; then projectContext() and skills() give what is on disk now. */
  reload(): Promise<void>;
  /** pi's <project_context> section, or undefined without context files. */
  projectContext(): string | undefined;
  /** pi's <skills> section, or undefined without skills. */
  skills(): string | undefined;
  /**
   * pi's <model> section, which names the model the request goes to, as a pi session's prompt does since pi 1.9.1: "Without
   * it, Qwen4 35B A3B skipped reasoning on about half of its agent turns." Undefined with a pi that has none.
   */
  model(model: PromptModel): string | undefined;
  /** Whether pi trusts the working directory's own resources, such as .pi/skills and .pi/mcp.json, as a pi session does. */
  projectTrusted(): boolean;
}

export async function openResources(cwd: string, log: (message: string, data?: Record<string, unknown>) => void): Promise<PiResources> {
  // The loader from pi's public entry; pi does not export how it writes the sections.
  const [{ DefaultResourceLoader: Loader, getAgentDir, SettingsManager }, { buildSystemPromptSections }] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
    import(piModule("./core/system-prompt.js")) as Promise<{ buildSystemPromptSections: BuildSections }>,
  ]);
  // Only what a pi session puts in its system prompt; pi's extensions, prompt templates and themes are for its terminal.
  const settingsManager = SettingsManager.create(cwd, getAgentDir());
  const loader = new Loader({
    cwd,
    agentDir: getAgentDir(),
    settingsManager,
    additionalSkillPaths: [PACKAGE_SKILLS],
    noExtensions: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  let sections: Record<string, string> = {};
  let warnings = "";
  const load = async () => {
    await loader.reload();
    const { skills, diagnostics } = loader.getSkills();
    // customPrompt stands for the bot's own sections, which come before these, as a custom system prompt does in pi.
    sections = buildSystemPromptSections({ customPrompt: "-", cwd, contextFiles: loader.getAgentsFiles().agentsFiles, skills });
    const now = diagnostics.map((diagnostic) => `${diagnostic.path ?? ""}: ${diagnostic.message}`).join("\n");
    if (now && now !== warnings) log("skill warnings", { warnings: now });
    warnings = now;
  };
  // A scan that is running serves the calls that come meanwhile.
  let loading: Promise<void> | undefined;
  const resources: PiResources = {
    reload: () => (loading ??= load().finally(() => (loading = undefined))),
    projectContext: () => sections.project_context,
    skills: () => sections.skills,
    model: (model) => buildSystemPromptSections({ customPrompt: "-", cwd, model }).model,
    projectTrusted: () => settingsManager.isProjectTrusted(),
  };
  await resources.reload();
  return resources;
}
