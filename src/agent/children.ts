import type { Context } from "@earendil-works/chord/context";
import { type AssistantMessage, type ModelThinkingLevel, StringEnum } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type Conversation,
  type ConversationId,
  type Cursor,
  InboxDoc,
  configure,
  defineDoc,
  defineExtension,
  defineSignal,
  defineTask,
  defineTool,
  type EntryId,
  type Extension,
  type InboxState,
  type JsonObject,
  LiveDoc,
  type LiveState,
  type ModelRef,
  ROOT_CONVERSATION_ID,
  type SubmissionId,
  type SubmissionRecord,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { arr, bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { AN_APP, calledByApp, notMade, toldOfApp } from "./app-calls.ts";

export type ChildRecord = {
  id: string;
  title: string;
  conversationId: ConversationId;
  place?: string;
  at?: string;
  routine?: string;
  tidy?: true;
  parent?: string;
  model?: string;
  thinking: ModelThinkingLevel;
  startedAt: number;
  since?: number;
  endedAt?: number;
  stoppedAt?: number;
  stoppedByApp?: true;
  stopFinished?: boolean;
  reporters: string[];
  reported: EntryId[];
  result?: { failed?: string };
  waiters?: string[];
  told?: string[];
  notices?: SubmissionId[];
};

export type ChildrenState = {
  next: number;
  children: Record<string, ChildRecord>;
  live: Record<string, string>;
};

export const Children = defineDoc<ChildrenState>({
  checkpointWhen: () => false,
  kind: "bot.children",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ next: 1, children: {}, live: {} }),
});

export interface ChildInfo {
  id: string;
  title: string;
  conversationId: string;
  place?: string;
  at?: string;
  routine?: string;
  tidy?: true;
  parent?: string;
  model?: string;
  thinking: ModelThinkingLevel;
  startedAt: number;
  since?: number;
  endedAt?: number;
  stoppedAt?: number;
  failed?: string;
  activity?: ChildActivity;
}

export interface ChildActivity {
  calls: ChildCall[];
  model?: { retry?: { at: number; error: string } };
  compacting?: true;
  waiting: number;
}

export interface ChildCall {
  task: string;
  tool: string;
  since?: number;
  command?: string;
  output?: { line?: string; at?: number };
  inner?: ChildCall;
}

export interface CallTask {
  startedAt?: number;
  arguments?: JsonObject;
}

export function childActivity(
  live: Readonly<LiveState> | undefined,
  inbox: Readonly<InboxState> | undefined,
  tasks: ReadonlyMap<string, CallTask>,
  outputs: ReadonlyMap<string, number | undefined>,
): ChildActivity {
  const call = (slot: { taskId: TaskId; name: string; output?: string }, args: JsonObject | undefined): ChildCall => {
    const key = String(slot.taskId);
    const task = tasks.get(key);
    const command = commandOf(args ?? task?.arguments);
    const line = slot.output === undefined ? undefined : lastLine(slot.output);
    const at = outputs.get(key);
    const output = outputs.has(key) || line !== undefined ? { ...(line === undefined ? {} : { line }), ...(at === undefined ? {} : { at }) } : undefined;
    return {
      task: key,
      tool: slot.name,
      ...(task?.startedAt === undefined ? {} : { since: task.startedAt }),
      ...(command === undefined ? {} : { command }),
      ...(output === undefined ? {} : { output }),
    };
  };
  const nested = (live?.nestedTools ?? []).filter((slot) => slot.status !== "done");
  const calls = (live?.tools ?? []).flatMap((slot) => {
    if (slot.taskId === undefined || slot.status === "done") return [];
    const inner = nested.findLast((each) => each.callId.startsWith(`${slot.callId}/`));
    return [{ ...call({ ...slot, taskId: slot.taskId }, undefined), ...(inner ? { inner: call(inner, inner.arguments) } : {}) }];
  });
  const generation = live?.generation;
  return {
    calls,
    ...(calls.length === 0 && generation ? { model: generation.retry ? { retry: { at: generation.retry.at, error: generation.retry.error } } : {} } : {}),
    ...(live?.compactions?.some((compaction) => compaction.blocking) ? { compacting: true as const } : {}),
    waiting: (inbox?.items ?? []).filter((item) => item.mode !== "write").length,
  };
}

const RESULT_BYTES = 40_000;
const RESULT_LINES = 1_500;

const SHOWN_CHARS = 150;

function clip(text: string): string | undefined {
  const line = text.replace(/\s+/g, " ").trim();
  if (line === "") return undefined;
  return line.length <= SHOWN_CHARS ? line : `${line.slice(0, SHOWN_CHARS - 1)}…`;
}

function commandOf(args: JsonObject | undefined): string | undefined {
  if (args === undefined) return undefined;
  const text = typeof args.command === "string" ? args.command : typeof args.code === "string" ? args.code : JSON.stringify(args);
  return clip(text);
}

function lastLine(output: string): string | undefined {
  const lines = output
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .split(/\r?\n/)
    .map((line) => clip((line.split("\r").findLast((part) => part.trim() !== "") ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")));
  return lines.findLast((line) => line !== undefined);
}

export function childInfo(record: Readonly<ChildRecord>): ChildInfo {
  return {
    id: record.id,
    title: record.title,
    conversationId: String(record.conversationId),
    ...(record.place === undefined ? {} : { place: record.place }),
    ...(record.at === undefined ? {} : { at: record.at }),
    ...(record.routine === undefined ? {} : { routine: record.routine }),
    ...(record.tidy ? { tidy: record.tidy } : {}),
    ...(record.parent === undefined ? {} : { parent: record.parent }),
    ...(record.model === undefined ? {} : { model: record.model }),
    thinking: record.thinking,
    startedAt: record.startedAt,
    ...(record.since === undefined ? {} : { since: record.since }),
    ...(record.endedAt === undefined ? {} : { endedAt: record.endedAt }),
    ...(record.stoppedAt === undefined ? {} : { stoppedAt: record.stoppedAt }),
    ...(record.result?.failed === undefined ? {} : { failed: record.result.failed }),
  };
}

type End = { answer?: number; failed?: string; stopped?: boolean };

const ChildEnded = defineSignal({ name: "bot.child-ended", version: 1, schema: obj({ answer: opt(num()), failed: opt(str()), stopped: opt(bool()) }) });

export const WaitInterrupted = defineSignal({ name: "bot.wait-interrupted", version: 1, schema: obj({}) });
export const PERSON_CAME = "person";

export function personWaits(inbox: Readonly<InboxState> | undefined): boolean {
  return (inbox?.items ?? []).some((item) => item.mode !== "write" && (item.entry?.data as { person?: unknown } | undefined)?.person === true);
}

function endOf(record: Readonly<ChildRecord>): End {
  const failed = record.result?.failed;
  const answer = record.reported.at(-1);
  return { ...(failed !== undefined ? { failed } : answer !== undefined ? { answer: Number(answer) } : {}), ...(record.stoppedAt === undefined ? {} : { stopped: true }) };
}

function endedInfo(record: Readonly<ChildRecord>, end: End): ChildInfo {
  const { since: _since, failed: _failed, stoppedAt: _stoppedAt, ...info } = childInfo(record);
  return { ...info, ...(end.failed === undefined ? {} : { failed: end.failed }), ...(end.stopped && record.stoppedAt !== undefined ? { stoppedAt: record.stoppedAt } : {}) };
}

// pi-durable's tx.signal reads the task, so it throws after the commit's first table write: https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/types.ts#L1085-L1086
export async function endWaits(tx: Tx, records: readonly ChildRecord[]): Promise<void> {
  const deliveries = records.flatMap((record) => [...new Set(record.waiters ?? [])].map((task) => tx.signal(Number(task) as TaskId, ChildEnded, record.id, endOf(record))));
  for (const record of records) delete record.waiters;
  await Promise.all(deliveries);
}

type Notice = { requestId: string; entry: { kind: string; model: { role: "user"; content: string; timestamp: number }[] } };

// A busy conversation takes a write at the next boundary. Admission cannot read tables after tx.signal. See https://github.com/earendil-works/pi/blob/v1.12.0/packages/durable/src/harness/submissions.ts
async function writeNotice(tx: Tx, { requestId, entry }: Notice, reader?: ChildRecord): Promise<void> {
  const conversationId = reader?.conversationId ?? ROOT_CONVERSATION_ID;
  const write = { type: "write" as const, conversationId, requestId };
  if ((await tx.doc(LiveDoc, conversationId)).run) {
    const { id } = await tx.createSubmission({ ...write, status: "queued" });
    (await tx.doc(InboxDoc, conversationId)).items.push({ id, mode: "write", entry });
    if (reader) reader.notices = [...(reader.notices ?? []), id];
  } else {
    const placed = await tx.appendEntry(conversationId, entry);
    await tx.createSubmission({ ...write, status: "done", entry: placed.id });
  }
}

export async function finishChild(tx: Tx, state: ChildrenState, child: ChildRecord, left: string | undefined, now: number): Promise<void> {
  const unread: Notice[] = [];
  for (const id of child.notices ?? []) {
    const write = await tx.submission(id);
    if (write?.type !== "write" || !write.requestId) continue;
    const answer = child.reported.at(-1);
    if (answer && write.entry && write.entry < answer) continue;
    const entry = write.entry
      ? await tx.entry(write.entry)
      : (await tx.doc(InboxDoc, child.conversationId)).items.find((item) => item.id === id)?.entry;
    if (entry && "model" in entry) unread.push({ requestId: write.requestId, entry: { kind: "bot.child-left", model: entry.model as Notice["entry"]["model"] } });
  }
  delete child.notices;
  await endWaits(tx, [child]);
  const above = (record: ChildRecord) => (record.parent === undefined ? undefined : state.children[record.parent]);
  let starter = above(child);
  while (starter && !isWorking(starter)) starter = above(starter);
  const reader = starter && (await tx.doc(LiveDoc, starter.conversationId)).run ? starter : undefined;
  for (const notice of unread) await writeNotice(tx, notice, reader);
  if (child.stoppedByApp) await writeNotice(tx, toldOfApp(`app-stop:${child.id}`, `stopped your child ${child.id} "${child.title}"]`, now));
  if (left === undefined) return;
  const stopped = child.stoppedAt !== undefined;
  const requestId = stopped ? `child-stop-left:${child.id}` : `child-left:${child.reporters.at(-1)}`;
  const content = `[your child ${child.id} "${child.title}" ${stopped ? "was stopped" : "ended"}]\n${left}`;
  await writeNotice(tx, { requestId, entry: { kind: "bot.child-left", model: [{ role: "user", content, timestamp: now }] } }, reader);
}

export function keepAnswer(record: ChildRecord, answer: EntryId): void {
  if (record.reported.includes(answer)) return;
  record.reported.push(answer);
  record.result = {};
}

export function shownChildren(listed: readonly ChildInfo[], limit = 20): ChildInfo[] {
  const byId = new Map(listed.map((child) => [child.id, child]));
  const shown = new Set([...listed.filter(isWorking), ...listed.filter((child) => !isWorking(child)).slice(-limit)].map((child) => child.id));
  for (const id of [...shown]) {
    for (let up = byId.get(id)?.parent; up !== undefined && byId.has(up) && !shown.has(up); up = byId.get(up)?.parent) shown.add(up);
  }
  return listed.filter((child) => shown.has(child.id));
}

export const isWorking = (child: Readonly<ChildRecord> | ChildInfo) => child.since !== undefined && child.stoppedAt === undefined;

export function descendants(state: Readonly<ChildrenState>, id: string): string[] {
  const found: string[] = [];
  const queue = [id];
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const child of Object.values(state.children)) {
      if (child.parent === parent) {
        found.push(child.id);
        queue.push(child.id);
      }
    }
  }
  return found;
}

export interface ChildFailure {
  reporter: string;
  child: ChildInfo;
  reason: string;
  last?: string;
}

export const DEFAULT_CHILD_THINKING = "xhigh" satisfies ModelThinkingLevel;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ModelThinkingLevel[];

export interface ChildrenHost {
  mainModel(): ModelRef;
  childModel(model: string): Promise<{ model: ModelRef } | { refused: string }>;
  tryHeld?(model: ModelRef): Promise<void>;
  held?(model: ModelRef): string | undefined;
  max(): number;
  place(): string | undefined;
  at(place: string): string | undefined;
  extensions(): { add: readonly Extension[]; remove: readonly Extension[] };
  last(conversationId: ConversationId, context: Context): Promise<string | undefined>;
  failed(failure: ChildFailure, context: Context): Promise<string>;
  withdraw(submission: string, conversationId?: ConversationId): Promise<void>;
  stop(id: string, byApp: boolean): Promise<string>;
  leftBy(child: string): Promise<string | undefined>;
  activity(conversationId: ConversationId): Promise<ChildActivity | undefined>;
  interrupt(child: ChildInfo): Promise<string>;
  settled(conversationId: string): void;
  saveResult(name: string, text: string): Promise<string>;
  beforeStart?(starter: string): Promise<void>;
  beforeKeep?(child: string, signal: AbortSignal): Promise<void>;
  beforeFailed?(reporter: string): void;
  afterFailed?(reporter: string): void;
}

interface ChildStart {
  title: string;
  brief: string;
  from: string;
  parent?: string;
  place?: string;
  at?: string;
  routine?: string;
  tidy?: true;
  chosen?: string;
  model: ModelRef | { refused: string };
  thinking: ModelThinkingLevel;
  tellMain?(tx: Tx, id: string): Promise<void>;
}

type ChildStarted = { id: string } | { full: ChildInfo[] } | { working: string } | { stopped: string } | { held: string } | { refused: string };

export interface ChildrenTools {
  extension: Extension;
  start(tx: Tx, start: ChildStart, now: number): Promise<ChildStarted>;
}

export function age(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3_600) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3_600).toFixed(1)} h`;
}

export function describeChild(child: ChildInfo, now = Date.now(), options: { thinking?: boolean } = {}): string {
  const state =
    child.stoppedAt !== undefined
      ? `stopped ${age(now - child.stoppedAt)} ago`
      : child.since !== undefined
        ? `working, for ${age(now - child.since)}`
        : `${child.failed === undefined ? "ended" : `failed (${clip(child.failed) ?? "no reason"})`} ${age(now - (child.endedAt ?? child.startedAt))} ago, waits for a message`;
  const line = `${child.id} "${child.title}": ${state}${child.parent ? `, started by ${child.parent}` : ""}${child.place ? `, for ${child.place}` : ""}${options.thinking ? `${child.model ? `, model ${child.model}` : ""}, thinking ${child.thinking}` : ""}`;
  if (child.activity === undefined || child.since === undefined || child.stoppedAt !== undefined) return line;
  return [line, ...describeActivity(child.activity, now).map((each) => `  ${each}`)].join("\n");
}

export function describeActivity(activity: ChildActivity, now = Date.now()): string[] {
  const lines: string[] = [];
  const call = (each: ChildCall) => `${each.tool}${each.since === undefined ? "" : ` for ${age(now - each.since)}`}${each.command === undefined ? "" : `: ${each.command}`}`;
  for (const each of activity.calls) {
    lines.push(`In ${call(each)}`);
    if (each.inner) lines.push(`Its script is in ${call(each.inner)}`);
    const output = (each.inner ?? each).output;
    if (output?.line !== undefined) lines.push(`Last output${output.at === undefined ? "" : ` ${age(now - output.at)} ago`}: ${output.line}`);
    else if (output) lines.push("No output yet.");
  }
  const retry = activity.model?.retry;
  if (retry) lines.push(`Its model's last request failed (${clip(retry.error) ?? "no error text"}); it tries again in ${age(retry.at - now)}.`);
  else if (activity.model) lines.push("Its model is answering.");
  if (activity.compacting) lines.push("It is compacting its context.");
  if (activity.waiting > 0) {
    const messages = activity.waiting === 1 ? "1 message from you waits" : `${activity.waiting} messages from you wait`;
    lines.push(
      activity.calls.length > 0
        ? `${messages} until its current tool calls end.`
        : `${messages} until it answers, or until the tool calls of its next step end.`,
    );
  }
  return lines;
}

function textOf(message: AssistantMessage | undefined): string {
  return (message?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

export async function lastStep(conversation: Pick<Conversation, "entries"> | undefined, context: Context): Promise<string | undefined> {
  let message: AssistantMessage | undefined;
  let cursor: Cursor | undefined;
  for (let pages = 0; conversation && !message && pages < 20; pages++) {
    const page = await conversation.entries({}, 50, cursor, context);
    message = page.items
      .flatMap((entry) => (AssistantEntry.is(entry) ? [entry.model?.[0] as AssistantMessage | undefined] : []))
      .find((each) => each && each.content.length > 0 && each.stopReason !== "error" && each.stopReason !== "aborted");
    if (page.next === undefined) break;
    cursor = page.next;
  }
  if (!message) return undefined;
  const calls = message.content.flatMap((part) => (part.type === "toolCall" ? [`${part.name}${commandOf(part.arguments as JsonObject) ? `: ${commandOf(part.arguments as JsonObject)}` : ""}`] : []));
  if (calls.length > 0) return `called ${calls.join("; ")}`;
  const said = clip(textOf(message));
  return said === undefined ? undefined : `wrote: ${said}`;
}

async function childResult(tx: Tx, record: Readonly<ChildRecord>): Promise<string | undefined> {
  if (record.result?.failed !== undefined) return `It could not answer: ${record.result.failed}`;
  const answer = record.reported.at(-1);
  if (answer === undefined) return undefined;
  return textOf((await tx.entry(AssistantEntry, answer))?.model?.[0] as AssistantMessage | undefined).trim() || "(empty)";
}

export interface Tidied {
  id: string;
  startedAt: number;
  endedAt: number;
  text: string;
}

export async function lastTidied(tx: Tx): Promise<Tidied | undefined> {
  const state = await tx.doc(Children, ROOT_CONVERSATION_ID);
  const record = Object.values(state.children).findLast((child) => child.tidy && child.reported.length > 0 && child.endedAt !== undefined);
  if (!record) return undefined;
  const answer = await tx.entry(AssistantEntry, record.reported[0]!);
  return { id: record.id, startedAt: record.startedAt, endedAt: record.endedAt!, text: textOf(answer?.model?.[0] as AssistantMessage | undefined).trim() || "(empty)" };
}

export function childrenExtension(host: ChildrenHost): ChildrenTools {
  const Anchor = defineTask<null, { phase: "done" }, null>({
    name: "bot.child-anchor",
    version: 1,
    initial: () => ({ phase: "done" }),
    phases: {
      done: (_anchor, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context),
    },
    abort: (_anchor, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  type ReporterInput = { child: string; conversationId: ConversationId; message: string; about?: string };
  type ReporterState = { phase: "deliver" } | { phase: "report"; end?: { status: "answered" | "failed"; text: string } };

  const finish = async (tx: Tx, state: ChildrenState, reporter: string, now: number, left?: string) => {
    const id = state.live[reporter];
    delete state.live[reporter];
    const child = id === undefined ? undefined : state.children[id];
    if (!child || Object.values(state.live).includes(child.id)) return;
    if (child.stoppedAt !== undefined) return;
    child.endedAt = now;
    delete child.since;
    await finishChild(tx, state, child, left, now);
  };

  const background = { ownership: { kind: "conversation" }, background: true, conversationId: ROOT_CONVERSATION_ID } as const;

  const deliver = async (tx: Tx, state: ChildrenState, record: ChildRecord, message: string, now: number, about?: string) => {
    const reporter = String(await tx.createTask(Reporter, { child: record.id, conversationId: record.conversationId, message, ...(about === undefined ? {} : { about }) }, background));
    record.reporters.push(reporter);
    record.since ??= now;
    state.live[reporter] = record.id;
    return reporter;
  };

  const Reporter = defineTask<ReporterInput, ReporterState, null>({
    name: "bot.child-reporter",
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (reporter, runtime, context) => {
        const { conversationId, message } = reporter.input;
        let given: SubmissionRecord | undefined;
        await runtime.commit(async (tx) => {
          given = await tx.submissionByRequest(conversationId, `child:${reporter.id}`);
        }, context);
        const state = await runtime.snapshot(Children, runtime.conversationId, context);
        const stopped = (id: string | undefined) => id !== undefined && state?.children[id]?.stoppedAt !== undefined;
        if (stopped(reporter.input.child) || stopped(reporter.input.about)) {
          if (given === undefined) {
            await runtime.commit(() => ({ status: "running", checkpoint: { phase: "report" } }), context);
            return;
          }
          if (given.status === "queued") await host.withdraw(String(given.id), conversationId);
        }
        const child = (await runtime.conversation(conversationId, context))!;
        const submission = await child.submit(
          { type: "input", content: message, whenBusy: "steer", requestId: `child:${reporter.id}`, entry: { kind: "bot.brief" } },
          context,
        );
        const settled = await submission.wait(context);
        host.settled(String(conversationId));
        await host.beforeKeep?.(reporter.input.child, runtime.signal);
        await runtime.commit(async (tx) => {
          const next = { status: "running" as const, checkpoint: { phase: "report" as const } };
          const state = await tx.doc(Children, runtime.conversationId);
          const record = state.children[reporter.input.child];
          if (!record) return next;
          if (settled.status === "unanswered") {
            if (settled.reason === "aborted" || record.stoppedAt !== undefined) return next;
            const detail = settled.detail === undefined ? "" : `: ${typeof settled.detail === "string" ? settled.detail : JSON.stringify(settled.detail)}`;
            const failed = `${settled.reason}${detail}`;
            record.result = { failed };
            const run = (await tx.doc(LiveDoc, conversationId)).runFailure;
            const first = run?.inputs.includes(submission.id) ? await tx.submission(run.inputs[0]!) : undefined;
            if (first && first.id !== submission.id && first.requestId?.startsWith("child:")) return next;
            return { ...next, checkpoint: { phase: "report" as const, end: { status: "failed" as const, text: failed } } };
          }
          if (settled.type === "input") keepAnswer(record, settled.answer);
          return next;
        }, context);
      },
      report: async (reporter, runtime, context) => {
        const end = reporter.state.checkpoint.end;
        let parent: { id: string; message: string } | undefined;
        if (end?.status === "failed") {
          const read = () => runtime.snapshot(Children, runtime.conversationId, context);
          const state = await read();
          const before = state?.children[reporter.input.child];
          const started = before?.parent === undefined ? undefined : state?.children[before.parent];
          const to = before && before.stoppedAt === undefined && !before.tidy ? await runtime.memo("failure-to", started && isWorking(started) ? started.id : "main", context) : undefined;
          if (to === "main") {
            host.beforeFailed?.(String(reporter.id));
            const submission = await host.failed({ reporter: String(reporter.id), child: childInfo(before!), reason: end.text }, context);
            host.afterFailed?.(String(reporter.id));
            if ((await read())?.children[reporter.input.child]?.stoppedAt !== undefined) await host.withdraw(submission);
          } else if (to !== undefined) {
            const last = await host.last(reporter.input.conversationId, context);
            const message = [`[your child ${before!.id} "${before!.title}" failed: ${end.text}]`, ...(last === undefined ? [] : [`Last, it ${last}`])].join("\n");
            parent = { id: to, message };
          }
        }
        const left = await host.leftBy(reporter.input.child);
        await runtime.commit(async (tx) => {
          const state = await tx.doc(Children, runtime.conversationId);
          const record = state.children[reporter.input.child];
          if (end && record && (end.status === "answered" || record.stoppedAt === undefined)) record.result = end.status === "failed" ? { failed: end.text } : {};
          await finish(tx, state, String(reporter.id), runtime.now(), left);
          const to = parent === undefined ? undefined : state.children[parent.id];
          if (to && to.stoppedAt === undefined && record && record.stoppedAt === undefined) {
            record.told = [...(record.told ?? []), await deliver(tx, state, to, parent!.message, runtime.now(), record.id)];
          }
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, context);
      },
    },
    abort: (reporter, runtime, context) =>
      runtime.commit(async (tx) => {
        const state = await tx.doc(Children, runtime.conversationId);
        const record = state.children[reporter.input.child];
        const submission = await tx.submissionByRequest(reporter.input.conversationId, `child:${reporter.id}`);
        if (record && submission?.type === "input" && submission.status === "done") keepAnswer(record, submission.answer);
        await finish(tx, state, String(reporter.id), runtime.now());
        return { status: "terminal", outcome: { status: "aborted" } };
      }, context),
  });

  const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
  const atCap = (state: Readonly<ChildrenState>) => {
    const working = Object.values(state.children).filter(isWorking);
    return working.length < host.max() ? undefined : working.map(childInfo);
  };
  const withActivity = async (child: ChildInfo): Promise<ChildInfo> => {
    if (!isWorking(child)) return child;
    const activity = await host.activity(Number(child.conversationId) as ConversationId);
    return activity === undefined ? child : { ...child, activity };
  };
  const capText = async (not: string, working: readonly ChildInfo[], at: number) =>
    `${not}: ${working.length} children work now, as many as the cap (settings.maxChildren in bot.json). They are:\n` +
    (await Promise.all(working.map(withActivity))).map((child) => describeChild(child, at)).join("\n");
  const fitted = async (head: string, body: string, name: string, what: string) => {
    if (Buffer.byteLength(head + body) <= RESULT_BYTES && `${head}\n${body}`.split("\n").length <= RESULT_LINES) return `${head}\n${body}`;
    const file = await host.saveResult(name, body);
    return `${head}\n${what} ${body.length} characters; all of it is in ${file}. Its start:\n${body.split("\n").slice(0, 100).join("\n").slice(0, 4_000)}`;
  };
  const resultText = async (tx: Tx, child: Readonly<ChildRecord>, at: number) => {
    const result = await childResult(tx, child);
    const now = describeChild(childInfo(child), at);
    if (result === undefined) return `${now}\nNo final message yet.`;
    return fitted(`${now}\nIts last final message:`, result, child.id, "It is");
  };
  const endText = async (tx: Tx, end: End) => {
    if (end.failed !== undefined) return `It could not answer: ${end.failed}`;
    if (end.answer === undefined) return end.stopped ? "It was stopped before it gave a final message." : "No final message.";
    const answer = textOf((await tx.entry(AssistantEntry, end.answer as EntryId))?.model?.[0] as AssistantMessage | undefined).trim() || "(empty)";
    return `${end.stopped ? "It was stopped. Its last final message" : "Its final message"}:\n${answer}`;
  };
  const unwait = (state: ChildrenState, task: TaskId) => {
    for (const child of Object.values(state.children)) {
      if (!child.waiters?.includes(String(task))) continue;
      child.waiters = child.waiters.filter((each) => each !== String(task));
      if (child.waiters.length === 0) delete child.waiters;
    }
  };

  const start = async (tx: Tx, input: ChildStart, now: number): Promise<ChildStarted> => {
    const state = await tx.doc(Children, ROOT_CONVERSATION_ID);
    const single = input.routine !== undefined || input.tidy;
    const earlier = single && Object.values(state.children).find((child) => child.routine === input.routine && child.tidy === input.tidy && isWorking(child));
    if (earlier) return { working: earlier.id };
    if (input.parent !== undefined && state.children[input.parent]?.stoppedAt !== undefined) return { stopped: input.parent };
    const { model } = input;
    if ("refused" in model) return model;
    const held = host.held?.(model);
    if (held !== undefined) return { held };
    const full = atCap(state);
    if (full !== undefined) return { full };
    const id = `c${state.next++}`;
    await input.tellMain?.(tx, id);
    const anchor = await tx.createTask(Anchor, null, background);
    const conversation = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
    await configure(tx, conversation.id, { extensions: host.extensions(), model, thinkingLevel: input.thinking });
    const message = `[brief from ${input.from}; you are child ${id}]\n${input.brief}`;
    const reporter = await tx.createTask(Reporter, { child: id, conversationId: conversation.id, message }, background);
    state.children[id] = {
      id,
      title: input.title,
      conversationId: conversation.id,
      ...(input.place ? { place: input.place } : {}),
      ...(input.place && input.at ? { at: input.at } : {}),
      ...(input.routine === undefined ? {} : { routine: input.routine }),
      ...(input.tidy ? { tidy: input.tidy } : {}),
      ...(input.parent === undefined ? {} : { parent: input.parent }),
      ...(input.chosen === undefined ? {} : { model: input.chosen }),
      thinking: input.thinking,
      startedAt: now,
      since: now,
      reporters: [String(reporter)],
      reported: [],
    };
    state.live[String(reporter)] = id;
    return { id };
  };

  const tree = (children: readonly ChildInfo[], at: number): string => {
    const shown = new Set(children.map((child) => child.id));
    const lines: string[] = [];
    const add = (child: ChildInfo, depth: number) => {
      lines.push(...describeChild(child, at, { thinking: true }).split("\n").map((line) => `${"  ".repeat(depth)}${line}`));
      for (const each of children) if (each.parent === child.id) add(each, depth + 1);
    };
    for (const child of children) if (child.parent === undefined || !shown.has(child.parent)) add(child, 0);
    return lines.join("\n");
  };

  type Waiting = { until?: number; ended: Record<string, End> };

  const task = defineTool({
    name: "task",
    description:
      "Children: agents that work in the background, so you stay free to talk. action start: a new child with a short title and a brief " +
      "(place: the address of the place or thread it works for, where people see you typing until it ends if the app can show it there, by default the place you work on; model: \"provider/modelId\", which it keeps, by default yours; " +
      "thinking: its thinking level, which it keeps, by default xhigh); it starts with an empty conversation and the brief, and has this tool too. " +
      "list: your children and the children they started, and what each one that works does now. result: a child's last final message (child: its ID). " +
      "wait: waits until all the children listed in children have ended, or any one of them (any: true), or until seconds have passed, " +
      "then says which of these ended it and gives, for each child that ended, how it ended and its final message then; while you wait you do nothing else, until a message from a person comes for you. " +
      "send: a message to a child; a child that waits starts on it " +
      "at once, and one that works takes it when its current tool calls end. interrupt: ends the tool calls a child is in, such as a command " +
      "that hangs; the child goes on, sees that they were aborted, and takes the messages that wait for it. " +
      "stop: stops a child, what it runs and the children it started. A child's end wakes no one. A child that fails tells the child that started it " +
      "while that one works, and else wakes the main agent, once. Any child can wake the main agent with pots wake. " +
      "All children share the cap settings.maxChildren.",
    parameters: obj(
      {
        action: StringEnum(["start", "list", "result", "wait", "send", "interrupt", "stop"] as const),
        title: opt(str()),
        brief: opt(str()),
        place: opt(str()),
        model: opt(str()),
        thinking: opt(StringEnum(THINKING_LEVELS)),
        child: opt(str()),
        children: opt(arr(str())),
        any: opt(bool()),
        seconds: opt(num()),
        message: opt(str()),
      },
      { open: true },
    ),
    replay: "unsafe",
    cancel: async (args, api, call) => {
      if (args.action !== "wait") return;
      await api.commit(async (tx) => unwait(await tx.doc(Children, ROOT_CONVERSATION_ID), api.taskId), call);
    },
    execute: async (args, api, call) => {
      const state = (await api.snapshot(Children, ROOT_CONVERSATION_ID, call)) ?? { next: 1, children: {}, live: {} };
      const caller = Object.values(state.children).find((child) => child.conversationId === api.conversationId);
      const app = caller === undefined && (await calledByApp(api, call));
      const from = caller ? `child ${caller.id}` : app ? AN_APP : "the main agent";
      const refused = (value: string) => ({ ...text(value), ...(app ? notMade(value) : {}) });
      const root = app ? await api.conversation(ROOT_CONVERSATION_ID, call) : undefined;
      const tellMain = async (tx: Tx, what: string) => {
        await root?.admit(tx, toldOfApp(`app:${api.taskId}`, what, api.now()));
      };
      const mine = (child: Readonly<ChildRecord> | ChildInfo) => caller === undefined || child.parent === caller.id;
      const all = Object.values(state.children).map(childInfo);
      if (args.action === "list") {
        const below = caller === undefined ? undefined : new Set(descendants(state, caller.id));
        const listed = all.filter((child) => below === undefined || below.has(child.id));
        if (listed.length === 0) return text("No children.");
        return text(tree(await Promise.all(shownChildren(listed).map(withActivity)), api.now()));
      }
      if (args.action === "start") {
        if (!args.title?.trim() || !args.brief?.trim()) return refused("start needs a title and a brief.");
        const place = args.place?.trim() || (caller ? caller.place : app ? undefined : host.place());
        const at = !place ? undefined : caller ? (caller.place === place ? caller.at : undefined) : app ? undefined : host.at(place);
        const chosen = args.model?.trim() || caller?.model;
        const found = chosen === undefined ? { model: host.mainModel() } : await host.childModel(chosen);
        if ("refused" in found) return refused(`Not started: ${found.refused}`);
        const { model } = found;
        const thinkingLevel = args.thinking ?? DEFAULT_CHILD_THINKING;
        const title = args.title!.trim();
        if (caller) await host.beforeStart?.(caller.id);
        await host.tryHeld?.(model);
        const started = await api.commit(
          (tx) =>
            start(
              tx,
              {
                title,
                brief: args.brief!,
                from,
                ...(caller ? { parent: caller.id } : {}),
                ...(place ? { place } : {}),
                ...(at ? { at } : {}),
                ...(chosen === undefined ? {} : { chosen }),
                model,
                thinking: thinkingLevel,
                tellMain: (tx, id) => tellMain(tx, `started your child ${id} "${title}" with this brief]\n${args.brief}`),
              },
              api.now(),
            ),
          call,
        );
        if ("stopped" in started) return refused("Not started: you were stopped.");
        if ("held" in started) return refused(`Not started: ${started.held}`);
        if (!("id" in started)) return refused("full" in started ? await capText("Not started", started.full, api.now()) : "Not started.");
        return text(
          `Started ${started.id} ("${title}")${place ? ` for ${place}` : ""}, model ${model.provider}/${model.modelId}${args.model?.trim() ? "" : " (yours)"}, ` +
            `thinking ${thinkingLevel}.`,
        );
      }
      if (args.action === "wait") {
        const ids = [...new Set(args.children ?? [])];
        if (ids.length === 0) return refused("wait needs children: the IDs of the children to wait for.");
        const unknown = ids.filter((id) => !Object.hasOwn(state.children, id) || !mine(state.children[id]!));
        if (unknown.length > 0) return refused(`No child ${unknown.join(", ")} of yours.`);
        const before = api.checkpoint as Waiting | undefined;
        const until = before ? before.until : args.seconds === undefined ? undefined : api.now() + args.seconds * 1_000;
        const ended: Record<string, End> = { ...before?.ended };
        if (before === undefined) {
          Object.assign(
            ended,
            await api.commit(async (tx) => {
              const state = await tx.doc(Children, ROOT_CONVERSATION_ID);
              const now: Record<string, End> = {};
              for (const id of ids) {
                const record = state.children[id]!;
                if (isWorking(record)) record.waiters = [...(record.waiters ?? []), String(api.taskId)];
                else now[id] = endOf(record);
              }
              return now;
            }, call),
          );
        } else {
          for (const id of ids) {
            if (Object.hasOwn(ended, id)) continue;
            const signal = await api.readSignal(ChildEnded, id, call);
            if (signal && "value" in signal) ended[id] = signal.value;
          }
        }
        const done = ids.filter((id) => Object.hasOwn(ended, id));
        const left = ids.filter((id) => !Object.hasOwn(ended, id));
        const answerable = caller === undefined && api.conversationId === ROOT_CONVERSATION_ID && ((await api.getTask(api.taskId, call))?.input as { kind?: unknown } | undefined)?.kind === "model";
        const person =
          answerable && left.length > 0 && (personWaits(await api.snapshot(InboxDoc, ROOT_CONVERSATION_ID, call)) || (await api.readSignal(WaitInterrupted, PERSON_CAME, call))?.kind === "value");
        const over =
          left.length === 0
            ? "all"
            : args.any === true && done.length > 0
              ? "any"
              : person
                ? "person"
                : api.wake?.reason === "expired" || api.wake?.reason === "time"
                  ? "time"
                  : undefined;
        if (over === undefined) {
          const waiting: Waiting = { ...(until === undefined ? {} : { until }), ended };
          const signals = [...left.map((id) => ChildEnded.key(id)), ...(answerable ? [WaitInterrupted.key(PERSON_CAME)] : [])];
          return { kind: "sleep", checkpoint: waiting, signals, ...(until === undefined ? {} : { until }) };
        }
        const results = await api.commit(async (tx) => {
          const state = await tx.doc(Children, ROOT_CONVERSATION_ID);
          const texts = await Promise.all(done.map(async (id) => `${describeChild(endedInfo(state.children[id]!, ended[id]!), api.now())}\n${await endText(tx, ended[id]!)}`));
          unwait(state, api.taskId);
          return texts;
        }, call);
        const works = left.length === 1 ? "still works" : "still work";
        const head =
          over === "all"
            ? `All of them ended: ${done.join(", ")}.`
            : over === "any"
              ? `${done.length === 1 ? "One of them ended" : "Some of them ended"}: ${done.join(", ")}; ${left.join(", ")} ${works}.`
              : over === "person"
                ? `The wait ended: a message from a person came for you. ${left.join(", ")} ${works} (not stopped).${done.length > 0 ? ` Ended: ${done.join(", ")}.` : ""}`
                : `The time is up; ${left.join(", ")} ${works}.${done.length > 0 ? ` Ended: ${done.join(", ")}.` : ""}`;
        if (done.length === 0) return text(head);
        return text(await fitted(head, `\n${results.join("\n\n")}`, `wait-${api.taskId}`, "Together, their final messages are"));
      }
      if (!args.child) return refused(`${args.action} needs a child ID.`);
      const child = Object.hasOwn(state.children, args.child) && mine(state.children[args.child]!) ? state.children[args.child] : undefined;
      if (!child) return refused(`No child ${args.child}${caller ? " of yours" : ""}.`);
      if (args.action === "stop") return text(await host.stop(child.id, app));
      if (args.action === "result") return text(await api.commit((tx) => resultText(tx, child, api.now()), call));
      if (child.stoppedAt !== undefined) return refused(`${child.id} was stopped; start a new child.`);
      if (args.action === "interrupt") {
        if (child.since === undefined) return text(`${child.id} is in no tool call: it waits for a message.`);
        const interrupted = await host.interrupt(childInfo(child));
        if (app) await api.commit((tx) => tellMain(tx, `asked for an interrupt of your child ${child.id} "${child.title}"]\n${interrupted}`), call);
        return text(interrupted);
      }
      if (!args.message?.trim()) return refused("send needs a message.");
      type Sent = { refused: string } | { full: ChildInfo[] } | { busy: boolean; info: ChildInfo };
      const sent = await api.commit(async (tx): Promise<Sent> => {
        const state = await tx.doc(Children, ROOT_CONVERSATION_ID);
        const record = state.children[child.id]!;
        if (record.stoppedAt !== undefined) return { refused: `${child.id} was stopped; start a new child.` };
        const busy = record.since !== undefined;
        if (!busy) {
          const full = atCap(state);
          if (full !== undefined) return { full };
        }
        await tellMain(tx, `sent your child ${record.id} "${record.title}" this message]\n${args.message}`);
        await deliver(tx, state, record, `[message from ${from}]\n${args.message}`, api.now());
        return { busy, info: childInfo(record) };
      }, call);
      if ("refused" in sent) return refused(sent.refused);
      if ("full" in sent) return refused(await capText("Not sent", sent.full, api.now()));
      if (!sent.busy) return text(`Sent to ${child.id}.`);
      const busy = await withActivity(sent.info);
      const activity = busy.activity && { ...busy.activity, waiting: 0 };
      const when = activity && activity.calls.length === 0 ? "when it answers, or when the tool calls of its next step end" : "when its current tool calls end";
      return text(`Sent to ${child.id}; it takes the message ${when}.\n${describeChild({ ...busy, ...(activity ? { activity } : {}) }, api.now())}`);
    },
  });

  return { extension: defineExtension({ name: "tasks", tasks: [Anchor, Reporter], tools: [task] }), start };
}

export function failureRequestId(reporter: string | TaskId): string {
  return `child-end:${String(reporter)}`;
}
