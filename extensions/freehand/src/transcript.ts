import { hash as digest } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, ImageContent, Model } from "@earendil-works/pi-ai";
import { containsTelemetryReading } from "./tail.ts";

export interface Anchor {
  syncedRawCount: number;
  fingerprint?: string;
  timestamp?: number;
}

type Assistant = Extract<AgentMessage, { role: "assistant" }>;
type DraftMessage = Exclude<AgentMessage, Assistant> | (Omit<Assistant, "usage"> & { usage?: never });
export type ViewMessage = DraftMessage | AgentMessage;

export interface Transcript extends Anchor {
  messages: DraftMessage[];
}

export function identity(message: AgentMessage) {
  return hash(JSON.stringify(message));
}

export function capture(raw: AgentMessage[]): Anchor {
  const last = raw.at(-1);
  return { syncedRawCount: raw.length, fingerprint: last && identity(last), timestamp: last?.timestamp };
}

export function tail(raw: AgentMessage[], anchor: Anchor) {
  const index = anchor.syncedRawCount - 1;
  if (!anchor.syncedRawCount) return raw;
  if (!raw[index] || identity(raw[index]) !== anchor.fingerprint) {
    throw new Error("Draft boundary changed. Reload to reconcile with the Pi journal.");
  }
  return raw.slice(index + 1);
}

// Pi 1.12 synthesizes missing results during provider conversion. A recovered native
// tail needs the same pairing before draft validation, without claiming Bash failed.
export function recoveredTail(rows: AgentMessage[]): AgentMessage[] {
  const result: AgentMessage[] = [];
  const pending = new Map<string, { name: string; timestamp: number }>();
  function finishCalls() {
    for (const [toolCallId, { name, timestamp }] of pending) {
      result.push({ role: "toolResult", toolCallId, toolName: name, isError: true, timestamp,
        content: [{ type: "text", text: "Runtime: no result recorded; outcome unknown. Verify before retrying." }] });
    }
    pending.clear();
  }
  for (const row of rows) {
    if (row.role === "assistant" && (row.stopReason === "error" || row.stopReason === "aborted")) continue;
    if (row.role === "toolResult") {
      if (pending.get(row.toolCallId)?.name !== row.toolName || !pending.delete(row.toolCallId)) {
        throw new Error("Unpaired native tool result");
      }
    } else if (pending.size) finishCalls();
    result.push(row);
    if (row.role === "assistant") {
      for (const block of row.content) {
        if (block.type === "toolCall") pending.set(block.id, { name: block.name, timestamp: row.timestamp });
      }
    }
  }
  if (pending.size) finishCalls();
  return result;
}

export function stitch(raw: AgentMessage[], override?: Transcript): ViewMessage[] {
  return override ? [...override.messages, ...recoveredTail(tail(raw, override))] : recoveredTail(raw);
}

function draftMessage(message: ViewMessage): DraftMessage {
  if (message.role !== "assistant") return message;
  const { usage, ...draft } = message;
  return draft;
}

export function unchangedDraftPrefix(edited: readonly DraftMessage[], current: readonly ViewMessage[]) {
  const previous = JSON.parse(JSON.stringify(current.map(draftMessage)));
  const limit = Math.min(edited.length, previous.length);
  let index = 0;
  while (index < limit && isDeepStrictEqual(edited[index], previous[index])) index++;
  return index;
}

export function sdkMessages(messages: ViewMessage[], match?: { model: Model<Api>; response: string }, edited?: Transcript): AgentMessage[] {
  // Only the measured response has a known prompt. An older receipt from the
  // requested model may describe a different prompt, even on the same branch.
  const latest = match && messages.findLast(m => m.role === "assistant" && m.usage && m.usage.totalTokens > 0);
  const currentTurn = messages.findLastIndex(m => m.role !== "assistant" && m.role !== "toolResult");
  return messages.flatMap<AgentMessage>((message, i) => {
    // Pi compares timestamps across the prefix. Draft times cannot veto later measurements.
    let m = edited && i < edited.messages.length &&
      (!Number.isFinite(message.timestamp) || message.timestamp > (edited.timestamp ?? 0))
      ? { ...message, timestamp: 0 } : message;
    if (m.role !== "assistant") return m;
    if (i < currentTurn || m.stopReason !== "toolUse") {
      const content = m.content.filter(block => block.type !== "thinking" || !containsTelemetryReading(block.thinking));
      if (content.length < m.content.length) {
        if (!content.length) return [];
        m = { ...m, content };
      }
    }
    if (match && m === latest && m.usage && m.provider === match.model.provider && m.model === match.model.id &&
        m.api === match.model.api && identity(m) === match.response) return m;
    // Pi 1.12 skips all-zero usage when selecting a measured prefix.
    return { ...m, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  });
}

export function canonicalJSON(value: unknown): string {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
      : item);
}

export function hash(text: string | Buffer): string {
  return digest("sha256", text);
}

export class DraftError extends Error {
  correction?: { bytes: string; removed: number; patch: string; preview: string };
}

export function validateCandidate(rows: unknown[], cwd: string, decode: (rows: unknown[]) => unknown[], revision: string) {
  try {
    validatePairs(rows);
    return validateAndNormalizeTranscript(decode(rows), cwd);
  } catch (error) {
    if (error instanceof MissingResults) {
      error.correction = removeUnmatchedCalls(rows, cwd, decode, revision);
    }
    throw error;
  }
}

class MissingResults extends DraftError {}

function removeUnmatchedCalls(rows: unknown[], cwd: string, decode: (rows: unknown[]) => unknown[], revision: string) {
  let removed = 0;
  const proposed: unknown[] = [];
  const paths: string[] = [];
  const preview: string[] = [];
  for (const [index, row] of rows.entries()) {
    if (!record(row) || row.role !== "assistant" || !Array.isArray(row.content)) {
      proposed.push(row);
      continue;
    }
    const results = new Map<unknown, number>();
    for (let i = index + 1; i < rows.length; i++) {
      const next = rows[i];
      if (!record(next) || next.role !== "toolResult") break;
      results.set(next.toolCallId, i);
    }
    const start = paths.length;
    const content = row.content.filter((block, position) => {
      if (!record(block) || block.type !== "toolCall" || results.has(block.id)) return true;
      paths.push(`/${index}/content/${position}`);
      return false;
    });
    const omitted = row.content.length - content.length;
    if (omitted) {
      if (row.content.length > 128 || paths.length > 128) return undefined;
      const types = row.content.map((b, i) => {
        if (!record(b)) return "invalid";
        if (b.type !== "toolCall") return b.type === "text" || b.type === "thinking" ? b.type : "invalid";
        const result = results.get(b.id);
        return `${i}:toolCall -> ${result === undefined ? "missing" : "result " + result}`;
      });
      preview.push(`${index} assistant [${types.join(", ")}] -> ${content.length ? content.length + " blocks" : "empty, remove row"}`);
    }
    removed += omitted;
    if (content.length || !omitted) proposed.push({ ...row, content });
    else paths.splice(start, omitted, `/${index}`);
  }
  if (!removed) return undefined;
  try {
    validateAndNormalizeTranscript(decode(proposed), cwd);
    const patch = JSON.stringify(paths.reverse().map(path => ({ op: "remove", path: "/messages" + path })));
    const bytes = JSON.stringify(proposed);
    if (!isDeepStrictEqual(JSON.parse(bytes), proposed) || preview.join("\n").length > 4096) return undefined;
    return { bytes: JSON.stringify({ base_rev: revision, messages: proposed }), removed, patch, preview: preview.join("\n") };
  } catch (error) {
    if (!(error instanceof DraftError)) throw error;
    return undefined;
  }
}

const imageTypes = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".webp", "image/webp"], [".gif", "image/gif"],
]);

function readImage(value: unknown, cwd: string): ImageContent {
  if (typeof value !== "string" || !value.trim()) throw new DraftError("image_file requires a path");
  const file = path.resolve(cwd, value);
  const mimeType = imageTypes.get(path.extname(file).toLowerCase());
  if (!mimeType) throw new DraftError("Unsupported image_file extension");
  let stat: fs.Stats;
  let bytes: Buffer;
  try {
    stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 15 * 1024 * 1024) {
      throw new DraftError("image_file requires a regular file of at most 15MB");
    }
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (error instanceof DraftError) throw error;
    throw new DraftError("image_file could not be read");
  }
  const header = bytes.toString("latin1", 0, 12);
  const matches = (mimeType === "image/png" && header.startsWith("\x89PNG\r\n\x1a\n")) ||
    (mimeType === "image/jpeg" && header.startsWith("\xff\xd8\xff")) ||
    (mimeType === "image/webp" && bytes.length >= 12 && header.startsWith("RIFF") && header.slice(8, 12) === "WEBP") ||
    (mimeType === "image/gif" && /^GIF8[79]a/.test(header));
  if (!matches) throw new DraftError(`image_file does not match ${mimeType}`);
  return { type: "image", mimeType, data: bytes.toString("base64") };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const draftRoles = new Set(["user", "assistant", "toolResult", "custom", "bashExecution", "branchSummary", "compactionSummary"]);

function validatePairs(rawItems: unknown[]) {
  const pending = new Map<string, string>();
  let callIndex = -1;
  function missing(index: number) {
    return new MissingResults(`Tool sequence at assistant index ${callIndex} has ${pending.size} missing result(s) before index ${index}`);
  }
  for (const [index, item] of rawItems.entries()) {
    if (!record(item) || typeof item.role !== "string" || !draftRoles.has(item.role)) {
      throw new DraftError(`Invalid role at index ${index}`);
    }
    if (pending.size && item.role !== "toolResult") throw missing(index);
    if (item.role === "toolResult" && (typeof item.toolCallId !== "string" ||
        (item.isError !== undefined && typeof item.isError !== "boolean") ||
        pending.get(item.toolCallId) !== item.toolName || !pending.delete(item.toolCallId))) {
      throw new DraftError(`unpaired toolResult at index ${index}`);
    }
    if (item.role !== "assistant" || !Array.isArray(item.content)) continue;
    for (const block of item.content) {
      if (!record(block) || block.type !== "toolCall") continue;
      if (typeof block.name !== "string" || !block.name || typeof block.id !== "string" || !block.id.trim() || pending.has(block.id)) {
        throw new DraftError(`unpaired or duplicate toolCall at index ${index}`);
      }
      callIndex = index;
      pending.set(block.id, block.name);
    }
  }
  if (pending.size) throw missing(rawItems.length);
}

export function validateAndNormalizeTranscript(rawItems: unknown, cwd: string, source: "disk" | "saved" = "disk"): DraftMessage[] {
  if (!Array.isArray(rawItems)) throw new DraftError("Transcript must be a JSON array");
  validatePairs(rawItems);
  const messages = rawItems.map((item: Record<string, unknown>, index) => {
    if (((item.role === "branchSummary" || item.role === "compactionSummary") && typeof item.summary !== "string") ||
        (item.role === "bashExecution" && (typeof item.command !== "string" || typeof item.output !== "string"))) {
      throw new DraftError(`Invalid ${item.role} at index ${index}`);
    }
    const userContent = item.role === "user" || item.role === "custom";
    if (!Array.isArray(item.content)) {
      if (item.role === "assistant" || item.role === "toolResult" ||
          (userContent && typeof item.content !== "string")) {
        throw new DraftError(`Invalid content at index ${index}`);
      }
      return item;
    }
    const content = item.content.map((block: unknown) => {
      if (!record(block) || typeof block.type !== "string") {
        throw new DraftError(`Invalid content block at index ${index}`);
      }
      if (item.role === "assistant" && block.type !== "text" && block.type !== "thinking" && block.type !== "toolCall") {
        throw new DraftError(`Invalid assistant block at index ${index}`);
      }
      if ((userContent || item.role === "toolResult") &&
          block.type !== "text" && block.type !== "image" && block.type !== "image_file") {
        throw new DraftError(`Invalid content block at index ${index}`);
      }
      if (block.type === "image" && (typeof block.mimeType !== "string" || typeof block.data !== "string")) {
        throw new DraftError(`Invalid image at index ${index}`);
      }
      if ((block.type === "text" && typeof block.text !== "string") ||
          (block.type === "thinking" && typeof block.thinking !== "string")) {
        throw new DraftError(`Invalid text at index ${index}`);
      }
      // Provider signatures are opaque strings. Never commit a value of a
      // different type that an adapter cannot consume on the next request.
      if ((block.type === "thinking" && block.thinkingSignature !== undefined && typeof block.thinkingSignature !== "string") ||
          (block.type === "text" && block.textSignature !== undefined && typeof block.textSignature !== "string") ||
          (block.type === "toolCall" && block.thoughtSignature !== undefined && typeof block.thoughtSignature !== "string")) {
        throw new DraftError(`Invalid signature at index ${index}`);
      }
      if (block.type === "image_file") {
        if (source === "saved") throw new DraftError("Saved image must already be expanded");
        return readImage(block.path, cwd);
      }
      if (block.type === "toolCall" && (item.role !== "assistant" || item.stopReason === "error" ||
          item.stopReason === "aborted" || !record(block.arguments))) {
        throw new DraftError(`Invalid toolCall at index ${index}`);
      }
      return block;
    });
    if (item.role === "assistant") {
      const { usage, ...draft } = item;
      return { ...draft, content };
    }
    return { ...item, content };
  });
  return messages as DraftMessage[];
}

export type FreehandPromptMode = "bash" | "readonly" | "none";

export function buildFreehandSystemPrompt(transcriptPath: string, mode: FreehandPromptMode = "bash", sessionMetadata = false, compact = false): string {
  const intro = compact
    ? "You are a coding agent. Respect the user's constraints."
    : "You are a coding agent. Choose how to complete the task accurately and efficiently within the user's constraints.";
  const telemetry = compact
    ? "Exclude metadata from tool output. Turn gives ~free/window, hit%, cost, last input, in/out/cached, elapsed. Environment gives cwd, Git, background count, age."
    : "Exclude turn and Freehand environment metadata from quoted output. Partial totals omit gaps. Est means estimated.";
  if (mode === "none") return `${intro}

No tools are available. You cannot open files or run commands. Answer from the supplied material. If a required check is impossible, say what remains unverified.

${telemetry}`;
  const finish = "Pi executes the tools you call and returns their results. A reply without tool calls ends the task. Before finishing, verify the result against the request, including boundary cases. Match the requested reply format exactly.";
  const common = [intro, telemetry, finish].join("\n\n");
  if (mode === "readonly") return common;
  const host = sessionMetadata
    ? "\n\nPi Bash session metadata: PI_SESSION_ID, PI_PROVIDER, PI_MODEL, PI_REASONING_LEVEL."
    : "";
  return `${common}${host}

Freehand publishes a JSON object with base_rev and a messages array. Edit only messages. Keep base_rev unchanged. Reuse only $ref handles from this draft. When replacing signed text, remove the text block’s $ref. Each new text must fit in 4096 UTF-8 bytes. Read the latest file before editing. You may shorten or reorganize the messages. Protocol rejection keeps unchanged message groups and new inputs. Replaced or deleted groups stay out. Before the next model request Freehand validates your edits and adds new messages, including Bash results. Keep each assistant's toolCall blocks paired with immediately following toolResult rows. Match id and name to toolResult.toolCallId and toolResult.toolName. Trim both sides together. Never replay a command because its result is missing.
To view an image next turn, add { "type": "image_file", "path": "..." } to a user message's content array. Relative image paths resolve from the session working directory.

Your editable context is stored in ${JSON.stringify(transcriptPath)}.`;
}
