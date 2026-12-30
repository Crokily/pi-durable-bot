import { stat } from "node:fs/promises";
import { sep } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type ToolExecutionResult, type ToolPark } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { Sql } from "../core/sql.ts";

const DAY = 86_400_000;

type ResolveReadToolPath = (env: ExecutionEnv, path: string, context: Context) => Promise<{ absolutePath: string }>;

// The path rules of pi's file tools, a module that pi-durable's package does not export: https://github.com/earendil-works/pi/blob/v1.11.0/packages/durable/src/tools/path-utils.ts
const readPath = async (path: string, cwd: string): Promise<string | undefined> => {
  const { resolveReadToolPath } = (await import(new URL("./path-utils.js", import.meta.resolve("@earendil-works/pi-durable/tools")).href)) as { resolveReadToolPath: ResolveReadToolPath };
  return resolveReadToolPath(new NodeExecutionEnv({ cwd }), path, BACKGROUND_CONTEXT).then(
    (found) => found.absolutePath,
    () => undefined,
  );
};

function ageNote(days: number): string {
  return `<system-reminder>This memory is ${days} days old. Memories are point-in-time observations, not live state — claims about people, places, files or plans may be outdated. Verify against what is true now before asserting as fact.</system-reminder>\n`;
}

export async function withAgeNote<Result extends ToolExecutionResult | ToolPark>(
  result: Result,
  path: string,
  folders: readonly string[],
  cwd: string,
): Promise<Result> {
  const [first, ...rest] = result.output ?? [];
  if (folders.length === 0 || first?.type !== "text") return result;
  const file = await readPath(path, cwd);
  if (!file || !folders.some((folder) => file.startsWith(folder.endsWith(sep) ? folder : folder + sep))) return result;
  const changed = (await stat(file).catch(() => undefined))?.mtimeMs;
  const days = changed === undefined ? 0 : Math.floor((Date.now() - changed) / DAY);
  return days < 2 ? result : { ...result, output: [{ ...first, text: ageNote(days) + first.text }, ...rest] };
}

async function deleteConversation(sql: Sql, id: number): Promise<void> {
  const documents =
    "SELECT id FROM pi_documents WHERE (scope_kind = 'conversation' AND owner_id = ?) OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM pi_tasks WHERE conversation_id = ?))";
  await sql.transaction(async (tx) => {
    await tx.run(`DELETE FROM pi_document_revisions WHERE document_id IN (${documents})`, id, id);
    await tx.run(`DELETE FROM pi_record_ids WHERE id IN (${documents})`, id, id);
    await tx.run(`DELETE FROM pi_documents WHERE id IN (${documents})`, id, id);
    for (const table of ["pi_entries", "pi_submissions", "pi_tasks"]) {
      await tx.run(`DELETE FROM pi_record_ids WHERE id IN (SELECT id FROM ${table} WHERE conversation_id = ?)`, id);
      await tx.run(`DELETE FROM ${table} WHERE conversation_id = ?`, id);
    }
    await tx.run("DELETE FROM pi_record_ids WHERE id = ?", id);
    await tx.run("DELETE FROM pi_conversations WHERE id = ?", id);
  });
}

export async function deleteLeftForks(sql: Sql): Promise<number> {
  const forks = await sql.all<{ id: number }>(
    "SELECT id FROM pi_conversations WHERE id != ? AND owner_conversation_id IS NULL AND owner_task_id IS NULL AND json_extract(record, '$.parent.conversationId') = ?",
    ROOT_CONVERSATION_ID,
    ROOT_CONVERSATION_ID,
  );
  for (const fork of forks) await deleteConversation(sql, fork.id);
  return forks.length;
}
