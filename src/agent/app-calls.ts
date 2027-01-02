import type { JsonValue } from "@earendil-works/chord/json";
import type { Context } from "@earendil-works/chord/context";
import {
  defineTask,
  type Harness,
  type JsonObject,
  NestedCallDoc,
  type NestedToolExecutionResult,
  type Task,
  type TaskId,
  type TaskRecord,
  type ToolRegistration,
  ToolTask,
} from "@earendil-works/pi-durable";

export const AN_APP = "an app on this computer";
const APP_CALL = "bot.app-call";
const TOOL = "tool";
const NOT_MADE = "not-made";
const BEFORE_THE_TOOL = new Set([NOT_MADE, "tool_unavailable", "invalid_arguments", "blocked"]);

type AppCallInput = { request: string; tool: string; arguments: JsonObject };
type AppCallState = { phase: "ask" } | { phase: "answer" };

export interface AppTool {
  name: string;
  description: string;
  inputSchema: object;
  outputSchema?: object;
}

export const appTool = (tool: ToolRegistration): AppTool => ({
  name: tool.name,
  description: tool.description,
  inputSchema: tool.parameters,
  ...(tool.structuredOutputSchema === undefined ? {} : { outputSchema: tool.structuredOutputSchema }),
});

export class AppCalls {
  readonly task: Task<AppCallInput, AppCallState, null, object>;
  readonly #answers = new Map<string, NestedToolExecutionResult | undefined>();

  constructor() {
    const answers = this.#answers;
    this.task = defineTask<AppCallInput, AppCallState, null>({
      name: APP_CALL,
      version: 1,
      initial: () => ({ phase: "ask" }),
      phases: {
        ask: (task, runtime, context) =>
          runtime.commit(async (tx) => {
            const nested = await tx.doc(NestedCallDoc, task.id, TOOL, null);
            const call = { type: "toolCall" as const, id: `app-${task.id}`, name: task.input.tool, arguments: task.input.arguments };
            const id = await tx.createTask(ToolTask, { kind: "nested", parent: task.id, parentCallId: call.id, key: TOOL, call }, { ownership: { kind: "task", taskId: task.id } });
            nested.kind = "nested";
            nested.taskId = id;
            return { status: "waiting", checkpoint: { phase: "answer" }, on: [id], policy: "allSettled" };
          }, context),
        answer: async (task, runtime, context) => {
          const { request } = task.input;
          if (answers.has(request)) answers.set(request, (await runtime.snapshot(NestedCallDoc, task.id, TOOL, context))?.result);
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
        },
      },
      abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    });
  }

  async call(harness: Harness, request: string, tool: string, args: JsonObject, context: Context): Promise<JsonValue> {
    this.#answers.set(request, undefined);
    try {
      const root = await harness.root(context);
      const id = await root.commit((tx) => tx.createTask(this.task, { request, tool, arguments: args }, { ownership: { kind: "conversation" }, background: true }), context);
      await harness.waitForTask(id, context);
      const answer = this.#answers.get(request);
      if (!answer) throw new Error(`${tool} ended without an answer`);
      return valueOf(tool, answer);
    } finally {
      this.#answers.delete(request);
    }
  }
}

function valueOf(tool: string, answer: NestedToolExecutionResult): JsonValue {
  const value = answer.structuredOutput;
  if (!answer.isError || (answer.structured && value !== undefined)) return value ?? null;
  const errors = answer.diagnostics.filter((each) => each.severity === "error");
  const error = new Error((typeof value === "string" && value) || errors.map((each) => each.message).join("\n") || `${tool} failed`);
  throw errors.some((each) => BEFORE_THE_TOOL.has(each.code ?? "")) ? new NotMade(error.message) : error;
}

export class NotMade extends Error {
  readonly controlCode = NOT_MADE;
}

export const notMade = (message: string) => ({ isError: true, diagnostics: [{ severity: "error" as const, code: NOT_MADE, message }] });

export const toldOfApp = (requestId: string, what: string, at: number) => ({
  type: "write" as const,
  requestId,
  entry: { kind: "bot.app", model: [{ role: "user" as const, content: `[${AN_APP} ${what}`, timestamp: at }] },
});

export async function calledByApp(api: { taskId: TaskId; getTask(id: TaskId, context: Context): Promise<TaskRecord<JsonValue, JsonValue, unknown> | undefined> }, context: Context): Promise<boolean> {
  const input = (await api.getTask(api.taskId, context))?.input as { kind?: unknown; parent?: TaskId } | undefined;
  return input?.kind === "nested" && input.parent !== undefined && (await api.getTask(input.parent, context))?.kind === APP_CALL;
}
