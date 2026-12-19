import type { Context } from "@earendil-works/chord/context";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { PromptInput, ToolRegistration } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";

const MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
let sandbox: CodemodeSandbox | undefined;

export interface Codemode {
  tools: readonly ToolRegistration[];
  section(input?: PromptInput, context?: Context): Promise<string | undefined>;
}

export function createCodemode(): Codemode {
  const extension = createCodemodeExtension({
    get sandbox() {
      return (sandbox ??= new CodemodeSandbox({ memoryLimitBytes: MEMORY_LIMIT_BYTES }));
    },
  });
  const section = extension.sections![0]!;
  return {
    tools: extension.tools!,
    section: async (input, context) => {
      if (!input || !context) return undefined;
      const text = await section.render(input, context);
      return text === undefined ? undefined : `<${section.key}>\n${text}\n</${section.key}>`;
    },
  };
}
