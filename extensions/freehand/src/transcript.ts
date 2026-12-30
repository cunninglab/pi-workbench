import { hash as digest } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, ImageContent, Model, Usage } from "@earendil-works/pi-ai";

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

export function sameDraftJSON(edited: DraftMessage[], current: ViewMessage[]) {
  return isDeepStrictEqual(edited, JSON.parse(JSON.stringify(current.map(draftMessage))));
}

export function sdkMessages(messages: ViewMessage[], match?: { model: Model<Api>; response: string }, edited?: Transcript): AgentMessage[] {
  // Only the measured response has a known prompt. An older receipt from the
  // requested model may describe a different prompt, even on the same branch.
  const latest = match && messages.findLast(m => m.role === "assistant" && m.usage && m.usage.totalTokens > 0);
  return messages.map((message, i): AgentMessage => {
    // Pi compares timestamps across the prefix. Draft times cannot veto later measurements.
    const m = edited && i < edited.messages.length &&
      (!Number.isFinite(message.timestamp) || message.timestamp > (edited.timestamp ?? 0))
      ? { ...message, timestamp: 0 } : message;
    if (m.role !== "assistant") return m;
    if (match && m === latest && m.usage && m.provider === match.model.provider && m.model === match.model.id &&
        m.api === match.model.api && identity(m) === match.response) return m;
    // Pi 1.12 skips all-zero usage when selecting a measured prefix.
    return { ...m, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  });
}

export function hash(text: string | Buffer): string {
  return digest("sha256", text);
}

export class DraftError extends Error {
  correction?: { bytes: string; removed: number; patch: string; preview: string };
}

export function readCandidate(bytes: Buffer, cwd: string) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new DraftError("Invalid UTF-8");
  }
  const rows = parseTranscript(text);
  try {
    return validateAndNormalizeTranscript(rows, cwd);
  } catch (error) {
    if (error instanceof MissingResults) error.correction = removeUnmatchedCalls(rows, cwd);
    throw error;
  }
}

class MissingResults extends DraftError {}

function removeUnmatchedCalls(rows: unknown[], cwd: string) {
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
  try {
    validateAndNormalizeTranscript(proposed, cwd);
    const patch = JSON.stringify(paths.reverse().map(path => ({ op: "remove", path })));
    const bytes = JSON.stringify(proposed);
    if (!isDeepStrictEqual(JSON.parse(bytes), proposed) || preview.join("\n").length > 4096) return undefined;
    return { bytes, removed, patch, preview: preview.join("\n") };
  } catch (error) {
    if (!(error instanceof DraftError)) throw error;
    return undefined;
  }
}

function parseTranscript(text: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DraftError("transcript.json could not be parsed");
  }
  if (!Array.isArray(parsed)) throw new DraftError("Transcript must be a JSON array");
  return parsed;
}

function isTurnInput(m: AgentMessage) {
  return m.role === "user" || m.role === "toolResult" || m.role === "custom";
}

export class TurnTelemetry {
  private readonly started = Date.now();
  private turns = 0;
  private lastInput?: number;
  private tokenSamples = 0;
  private input = 0n;
  private output = 0n;
  private hits = 0n;
  private costSamples = 0;
  private cost = 0;
  private estimated = false;
  private reported = new Map<string | undefined, { input: number; output: number } | "incomplete">();
  // Most rows on resume have never been decorated in this run. Timestamp
  // is only an index. Check full identity even for simultaneous messages.
  private lines = new Map<number, Map<string, string>>();

  startTurn() {
    this.reported.clear();
  }

  observeChatChunk(chunk: unknown) {
    if (!record(chunk)) return;
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
    const usage = chunk.usage ?? (record(choice) ? choice.usage : undefined);
    if (!record(usage)) return;
    const { prompt_tokens: input, completion_tokens: output, total_tokens: total } = usage;
    const id = typeof chunk.id === "string" ? chunk.id : undefined;
    this.reported.set(id, typeof input === "number" && typeof output === "number" &&
      (total === undefined || total === input + output) ? { input, output } : "incomplete");
  }

  record(usage?: Usage | null, responseId?: string) {
    this.turns++;
    this.lastInput = undefined;
    const reported = this.reported.get(responseId) ?? this.reported.get(undefined);
    this.reported.clear();
    if (!usage) return;

    const { input, output, cacheRead, cacheWrite, totalTokens, cost } = usage;
    const inputTokens = [input, cacheRead, cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0)
      ? input + cacheRead + cacheWrite : 0;
    const consistent = reported === undefined ? output > 0 :
      reported !== "incomplete" && reported.input === inputTokens && reported.output === output;
    const measured = consistent && inputTokens > 0 && Number.isSafeInteger(output) && output >= 0 &&
      Number.isSafeInteger(totalTokens) && totalTokens === inputTokens + output;
    if (measured) {
      this.lastInput = inputTokens;
      this.tokenSamples++;
      this.input += BigInt(inputTokens);
      this.output += BigInt(output);
      this.hits += BigInt(cacheRead);
    }

    const total = cost?.total;
    const fromProvider = cost?.totalFromProvider === true;
    if (typeof total === "number" && Number.isFinite(total) &&
        (fromProvider ? total >= 0 : measured && total > 0)) {
      this.costSamples++;
      this.cost += total;
      this.estimated ||= !fromProvider;
    }
  }

  // Decorate provider copies only. Replay earlier lines verbatim for prompt caching.
  render(messages: AgentMessage[], contextWindow?: number): AgentMessage[] {
    const last = messages.at(-1);
    let lastKey: string | undefined;
    if (last && isTurnInput(last)) {
      const lines = this.lines.get(last.timestamp) ?? new Map<string, string>();
      this.lines.set(last.timestamp, lines);
      const key = lastKey = identity(last);
      if (!lines.has(key)) {
        const previousInput = this.lastInput === undefined ? (this.turns ? "unknown" : "unavailable") : `${this.lastInput} tok`;
        const window = contextWindow ? `${contextWindow} tok` : "unavailable";
        const tokens = this.turns && !this.tokenSamples ? "unknown" :
          `${this.tokenSamples < this.turns ? "partial " : ""}${this.input}/${this.output}/${this.hits}`;
        let cost = "unknown";
        if (this.costSamples && Number.isFinite(this.cost)) {
          const partial = this.costSamples < this.turns ? "partial " : "";
          const estimated = this.estimated ? "est " : "";
          const amount = this.cost.toFixed(4);
          cost = partial + estimated + (this.cost > 0 && amount === "0.0000" ? "<$0.0001" : `$${amount}`);
        }
        const elapsed = Math.floor((Date.now() - this.started) / 1000);
        lines.set(key, `[turn ${this.turns + 1} | last request input ${previousInput} | current model window ${window}` +
          ` | run in/out/hit ${tokens} | cost ${cost} | elapsed ${elapsed}s]`);
      }
    }
    return messages.map((m): AgentMessage => {
      if (!isTurnInput(m)) return m;
      const line = this.lines.get(m.timestamp)?.get(m === last && lastKey ? lastKey : identity(m));
      if (!line) return m;
      if (typeof m.content === "string") {
        const content = m.content + "\n" + line;
        return m.role === "custom" ? { ...m, content } : { ...m, role: "user", content };
      }
      const content = [...m.content];
      const end = content.at(-1);
      if (end?.type === "text") content[content.length - 1] = { ...end, text: end.text + "\n" + line };
      else content.push({ type: "text", text: line });
      return { ...m, content };
    });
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

export function validateAndNormalizeTranscript(rawItems: unknown, cwd: string, source: "disk" | "saved" = "disk"): DraftMessage[] {
  if (!Array.isArray(rawItems)) throw new DraftError("Transcript must be a JSON array");
  const pending = new Map<string, string>();
  let callIndex = -1;
  function missing(index: number) {
    return new MissingResults(`Tool sequence at assistant index ${callIndex} has ${pending.size} missing result(s) before index ${index}`);
  }
  const messages = rawItems.map((item: unknown, index) => {
    if (!record(item) || typeof item.role !== "string" || !draftRoles.has(item.role)) {
      throw new DraftError(`Invalid role at index ${index}`);
    }
    if (pending.size && item.role !== "toolResult") throw missing(index);
    if (item.role === "toolResult" && (typeof item.toolCallId !== "string" ||
        (item.isError !== undefined && typeof item.isError !== "boolean") ||
        pending.get(item.toolCallId) !== item.toolName || !pending.delete(item.toolCallId))) {
      throw new DraftError(`unpaired toolResult at index ${index}`);
    }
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
      if (block.type === "toolCall") {
        if (item.role !== "assistant" || item.stopReason === "error" || item.stopReason === "aborted" ||
            !record(block.arguments) || typeof block.name !== "string" || !block.name || typeof block.id !== "string" ||
            !block.id.trim() || pending.has(block.id)) {
          throw new DraftError(`unpaired or duplicate toolCall at index ${index}`);
        }
        callIndex = index;
        pending.set(block.id, block.name);
      }
      return block;
    });
    if (item.role === "assistant") {
      const { usage, ...draft } = item;
      return { ...draft, content };
    }
    return { ...item, content };
  });
  if (pending.size) throw missing(rawItems.length);
  return messages as DraftMessage[];
}

export type FreehandPromptMode = "bash" | "readonly" | "none";

export function buildFreehandSystemPrompt(transcriptPath: string, mode: FreehandPromptMode = "bash"): string {
  const telemetry = "Turn lines count successful replies since start or reload. Last request input refers to the previous successful request and excludes pending edits and new content. Input includes cache reads (hits) and writes. Partial totals omit missing values. Cost marked est includes a catalog estimate.";
  if (mode === "none") {
    return `You are a coding agent. You run inside a minimal framework that sends this conversation to you and receives your reply. Your goal is to complete the task as efficiently and accurately as possible, giving it your best effort.

${telemetry}`;
  }
  const intro = "You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.";
  const finish = `${telemetry} When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.`;
  if (mode === "readonly") return `${intro}\n\n${finish}`;
  return `${intro}

Your editable context is stored in ${transcriptPath}. The framework writes it after every turn as a JSON message array. Keep each assistant’s toolCall blocks paired with immediately following toolResult rows by id and name. When trimming, remove both sides together. Never replay a command because its result is missing. You can edit it to remove, shorten or reorganize anything; if the file changes, your version is what gets sent next. Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work. To view an image, add it as { "type": "image_file", "path": "..." } in a user message’s content array in ${transcriptPath}; you will see it on the next turn.

${finish}`;
}
