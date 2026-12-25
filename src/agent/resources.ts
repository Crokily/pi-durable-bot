import { fileURLToPath } from "node:url";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { throughLink } from "../core/builds.ts";
import { piModule } from "./models.ts";

const PACKAGE_SKILLS = throughLink(fileURLToPath(new URL("../../skills", import.meta.url)));
const UNUSED_CUSTOM_PROMPT = "-";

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

export interface PiResources {
  reload(): Promise<void>;
  projectContext(): string | undefined;
  skills(): string | undefined;
  model(model: PromptModel): string | undefined;
  projectTrusted(): boolean;
}

export async function openResources(cwd: string, log: (message: string, data?: Record<string, unknown>) => void): Promise<PiResources> {
  const [{ DefaultResourceLoader: Loader, getAgentDir, SettingsManager }, { buildSystemPromptSections }] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
    import(piModule("./core/system-prompt.js")) as Promise<{ buildSystemPromptSections: BuildSections }>,
  ]);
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
    sections = buildSystemPromptSections({ customPrompt: UNUSED_CUSTOM_PROMPT, cwd, contextFiles: loader.getAgentsFiles().agentsFiles, skills });
    const now = diagnostics.map((diagnostic) => `${diagnostic.path ?? ""}: ${diagnostic.message}`).join("\n");
    if (now && now !== warnings) log("skill warnings", { warnings: now });
    warnings = now;
  };
  let loading: Promise<void> | undefined;
  const resources: PiResources = {
    reload: () => (loading ??= load().finally(() => (loading = undefined))),
    projectContext: () => sections.project_context,
    skills: () => sections.skills,
    model: (model) => buildSystemPromptSections({ customPrompt: UNUSED_CUSTOM_PROMPT, cwd, model }).model,
    projectTrusted: () => settingsManager.isProjectTrusted(),
  };
  await resources.reload();
  return resources;
}
