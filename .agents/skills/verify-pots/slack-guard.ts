// Loaded into every Node process of a run (NODE_OPTIONS --import, lib.ts): the Slack calls that Pots makes with Slack's
// SDK (https, through axios) change only the run's test channel. A post anywhere else, a DM with a person (also one the
// bot would open), or any call with a person's token becomes Slack's own api.test, which answers with the error it is
// given: the text and the token never leave this computer. Reads go through.
import { readFileSync } from "node:fs";
import type { ClientRequest } from "node:http";
import https from "node:https";
import { join } from "node:path";

const run = process.env.POTS_VERIFY_RUN;
const READS = /\.(history|replies|info|list|members|test|get\w*)$/;

/** The test channel of the run, written by slack app-create; none: every channel is refused. */
function testChannel(): string | undefined {
  try {
    return (JSON.parse(readFileSync(join(run!, "slack.json"), "utf8")) as { channel: string }).channel;
  } catch {
    return undefined;
  }
}

/** Why a call is refused, as a Slack error code; undefined: it may go. */
function refusal(method: string, body: string, type: string, authorization: string): string | undefined {
  let params: Record<string, unknown>;
  try {
    params = type.includes("json") ? (JSON.parse(body || "{}") as Record<string, unknown>) : Object.fromEntries(new URLSearchParams(body));
  } catch {
    params = {};
  }
  if (!/^(xoxb|xapp)-/.test(authorization.replace(/^Bearer /, "") || String(params.token ?? ""))) return "verify_pots_never_acts_as_a_person";
  if (READS.test(method)) return undefined;
  if (type.includes("multipart")) return "verify_pots_cannot_read_which_channel_this_changes";
  const channels = [params.channel, params.channel_id, ...String(params.channels ?? "").split(",")].filter(Boolean);
  if (method === "conversations.open" || channels.some((channel) => channel !== testChannel())) return "verify_pots_posts_only_in_its_test_channel";
  return undefined;
}

function guard(request: ClientRequest): ClientRequest {
  const method = /^\/api\/([\w.]+)/.exec(request.path)?.[1];
  if (!method || !/(^|\.)slack\.com$/.test(request.host)) return request;
  const chunks: Buffer[] = [];
  const add = (chunk: unknown) => {
    if (typeof chunk === "string" || chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk as Uint8Array));
  };
  const end = request.end.bind(request) as (body: Buffer) => ClientRequest;
  request.write = ((chunk: unknown, ...rest: unknown[]) => {
    add(chunk);
    (rest.findLast((arg) => typeof arg === "function") as (() => void) | undefined)?.();
    return true;
  }) as typeof request.write;
  request.end = ((chunk?: unknown) => {
    add(chunk);
    const body = Buffer.concat(chunks);
    const error = refusal(method, body.toString("utf8"), String(request.getHeader("content-type") ?? ""), String(request.getHeader("authorization") ?? ""));
    if (!error) return end(body);
    const answer = Buffer.from(`error=${error}`);
    request.path = "/api/api.test";
    request.removeHeader("authorization");
    request.setHeader("content-type", "application/x-www-form-urlencoded");
    request.setHeader("content-length", answer.length);
    return end(answer);
  }) as typeof request.end;
  return request;
}

if (run) {
  const inner = https.request as (...args: unknown[]) => ClientRequest;
  https.request = ((...args: unknown[]) => guard(inner(...args))) as typeof https.request;
}
