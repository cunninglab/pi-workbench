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
  return isDeepStrictEqual(JSON.parse(JSON.stringify(edited)), JSON.parse(JSON.stringify(current.map(draftMessage))));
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

export function parseTranscript(text: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("transcript.json could not be parsed");
  }
  if (!Array.isArray(parsed)) throw new Error("Transcript must be a JSON array");
  return parsed;
}

export class TurnTelemetry {
  private readonly started = Date.now();
  private turns = 0;
  private lastInput?: number;
  private input = 0;
  private output = 0;
  private cache = 0;
  private cost = 0;
  // Most rows on resume have never been decorated in this run. Timestamp
  // is only an index. Check full identity even for simultaneous messages.
  private lines = new Map<number, Map<string, string>>();

  record(usage: Usage) {
    this.turns++;
    this.lastInput = usage.input + usage.cacheRead + usage.cacheWrite;
    this.input += usage.input;
    this.output += usage.output;
    this.cache += usage.cacheRead;
    this.cost += usage.cost.total;
  }

  // Decorate provider copies only. Replay earlier lines verbatim for prompt caching.
  render(messages: AgentMessage[], contextWindow?: number): AgentMessage[] {
    const last = messages.at(-1);
    if (last && (last.role === "user" || last.role === "toolResult")) {
      const lines = this.lines.get(last.timestamp) ?? new Map<string, string>();
      this.lines.set(last.timestamp, lines);
      const key = identity(last);
      if (!lines.has(key)) {
        const previousInput = this.lastInput === undefined ? "unavailable" : `${this.lastInput} tok`;
        const window = contextWindow ? `${contextWindow} tok` : "unavailable";
        const elapsed = Math.floor((Date.now() - this.started) / 1000);
        lines.set(key, `[turn ${this.turns + 1} | last request input ${previousInput} | current model window ${window}` +
          ` | total in/out/cache ${this.input}/${this.output}/${this.cache} $${this.cost.toFixed(4)} | elapsed ${elapsed}s]`);
      }
    }
    return messages.map((m): AgentMessage => {
      if (m.role !== "user" && m.role !== "toolResult") return m;
      const line = this.lines.get(m.timestamp)?.get(identity(m));
      if (!line) return m;
      if (typeof m.content === "string") return { ...m, role: "user", content: m.content + "\n" + line };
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
  if (typeof value !== "string") throw new Error("image_file requires a path");
  const file = path.resolve(cwd, value);
  const mimeType = imageTypes.get(path.extname(file).toLowerCase());
  if (!mimeType) throw new Error("Unsupported image_file extension");
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 15 * 1024 * 1024) {
    throw new Error("image_file requires a regular file of at most 15MB");
  }
  const bytes = fs.readFileSync(file);
  const header = bytes.toString("latin1", 0, 12);
  const matches = (mimeType === "image/png" && header.startsWith("\x89PNG\r\n\x1a\n")) ||
    (mimeType === "image/jpeg" && header.startsWith("\xff\xd8\xff")) ||
    (mimeType === "image/webp" && bytes.length >= 12 && header.startsWith("RIFF") && header.slice(8, 12) === "WEBP") ||
    (mimeType === "image/gif" && /^GIF8[79]a/.test(header));
  if (!matches) throw new Error(`image_file does not match ${mimeType}`);
  return { type: "image", mimeType, data: bytes.toString("base64") };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const draftRoles = new Set(["user", "assistant", "toolResult", "custom", "bashExecution", "branchSummary", "compactionSummary"]);

export function validateAndNormalizeTranscript(rawItems: unknown, cwd: string, source: "disk" | "saved" = "disk"): DraftMessage[] {
  if (!Array.isArray(rawItems)) throw new Error("Transcript must be a JSON array");
  const pending = new Map<string, string>();
  const messages = rawItems.map((item: unknown, index) => {
    if (!record(item) || typeof item.role !== "string" || !draftRoles.has(item.role)) {
      throw new Error(`Invalid role at message ${index}`);
    }
    if (pending.size && item.role !== "toolResult") throw new Error(`Interrupted tool sequence at message ${index}`);
    if (item.role === "toolResult" && (typeof item.toolCallId !== "string" ||
        pending.get(item.toolCallId) !== item.toolName || !pending.delete(item.toolCallId))) {
      throw new Error(`unpaired toolResult at message ${index}`);
    }
    if (((item.role === "branchSummary" || item.role === "compactionSummary") && typeof item.summary !== "string") ||
        (item.role === "bashExecution" && (typeof item.command !== "string" || typeof item.output !== "string"))) {
      throw new Error(`Invalid ${item.role} at message ${index}`);
    }
    const userContent = item.role === "user" || item.role === "custom";
    if (!Array.isArray(item.content)) {
      if (item.role === "assistant" || item.role === "toolResult" ||
          (userContent && typeof item.content !== "string")) {
        throw new Error(`Invalid content at message ${index}`);
      }
      return item;
    }
    const content = item.content.map((block: unknown) => {
      if (!record(block) || typeof block.type !== "string") {
        throw new Error(`Invalid content block at message ${index}`);
      }
      if (item.role === "assistant" && block.type !== "text" && block.type !== "thinking" && block.type !== "toolCall") {
        throw new Error(`Invalid assistant block at message ${index}`);
      }
      if ((userContent || item.role === "toolResult") &&
          block.type !== "text" && block.type !== "image" && block.type !== "image_file") {
        throw new Error(`Invalid content block at message ${index}`);
      }
      if (block.type === "image" && (typeof block.mimeType !== "string" || typeof block.data !== "string")) {
        throw new Error(`Invalid image at message ${index}`);
      }
      if ((block.type === "text" && typeof block.text !== "string") ||
          (block.type === "thinking" && typeof block.thinking !== "string")) {
        throw new Error(`Invalid text at message ${index}`);
      }
      // Provider signatures are opaque strings. Never commit a value of a
      // different type that an adapter cannot consume on the next request.
      if ((block.type === "thinking" && block.thinkingSignature !== undefined && typeof block.thinkingSignature !== "string") ||
          (block.type === "text" && block.textSignature !== undefined && typeof block.textSignature !== "string") ||
          (block.type === "toolCall" && block.thoughtSignature !== undefined && typeof block.thoughtSignature !== "string")) {
        throw new Error(`Invalid signature at message ${index}`);
      }
      if (block.type === "image_file") {
        if (source === "saved") throw new Error("Saved image must already be expanded");
        return readImage(block.path, cwd);
      }
      if (block.type === "toolCall") {
        if (item.role !== "assistant" || item.stopReason === "error" || item.stopReason === "aborted" ||
            !record(block.arguments) || typeof block.name !== "string" || !block.name || typeof block.id !== "string" ||
            !block.id.trim() || pending.has(block.id)) {
          throw new Error(`unpaired or duplicate toolCall at message ${index}`);
        }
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
  if (pending.size) throw new Error(`unpaired toolCall: ${[...pending.keys()].join(", ")}`);
  return messages as DraftMessage[];
}

export function buildFreehandSystemPrompt(transcriptPath: string): string {
  return `You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.

Tool: bash.

Your editable context is stored in ${transcriptPath}. The framework writes it after every turn as a JSON message array. Keep tool calls paired with their results. You can edit it to remove, shorten or reorganize anything; if the file changes, your version is what gets sent next. Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work. To view an image, add it as { "type": "image_file", "path": "..." } in a user message’s content array in ${transcriptPath}; you will see it on the next turn.

The framework appends a line with the turn number, the last successful request's reported input tokens, the current model window, cumulative usage and cost, and elapsed time. Last request input excludes changes and new content for the upcoming request. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.`;
}
