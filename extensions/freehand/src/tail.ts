import type { Api, Usage } from "@earendil-works/pi-ai";
import type { EnvironmentSampler } from "./environment.ts";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function countCacheReads(usage: Record<string, unknown>): number | null {
  const details = usage.prompt_tokens_details;
  const count = (record(details) ? details.cached_tokens : undefined) ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens;
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : null;
}

export function containsTelemetryReading(text: string): boolean {
  return text.includes("[Freehand environment |") ||
    /\[turn \d+ \| last request input [^|\r\n]+ \| current model window /.test(text) ||
    /\[turn \d+ (?:\d+|\?)\/(?:\d+|\?) (?:\d+(?:\.\d+)?%|\?) (?:\?|(?:(?:partial|est) )*<?\$\d+\.\d{4})(?=[ \]])/.test(text);
}

const messagesCounters = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"] as const;

export class TurnTelemetry {
  private readonly started = Date.now();
  private turns = 0;
  private lastInput?: number;
  private tokenSamples = 0;
  private input = 0n;
  private output = 0n;
  private hits: bigint | undefined = 0n;
  private costSamples = 0;
  private cost = 0;
  private estimated = false;
  private reported = new Map<string | undefined, { input: number; output: number; hits: number | null } | "incomplete">();
  private messagesUsage?: { id?: string; fields: Set<string> };

  startTurn() {
    this.reported.clear();
    this.messagesUsage = undefined;
  }

  observeChatChunk(chunk: unknown) {
    if (!record(chunk)) return;
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
    const usage = chunk.usage ?? (record(choice) ? choice.usage : undefined);
    if (!record(usage)) return;
    const { prompt_tokens: input, completion_tokens: output, total_tokens: total } = usage;
    const id = typeof chunk.id === "string" ? chunk.id : undefined;
    this.reported.set(id, typeof input === "number" && typeof output === "number" &&
      (total === undefined || total === input + output) ? { input, output, hits: countCacheReads(usage) } : "incomplete");
  }

  observeMessagesChunk(chunk: unknown) {
    if (!record(chunk)) return;
    let usage: unknown;
    if (chunk.type === "message_start") {
      const message = record(chunk.message) ? chunk.message : undefined;
      this.messagesUsage = { id: typeof message?.id === "string" ? message.id : undefined, fields: new Set() };
      usage = message?.usage;
    } else if (chunk.type === "message_delta") {
      usage = chunk.usage;
    } else return;

    const { fields } = this.messagesUsage ??= { fields: new Set() };
    if (!record(usage)) return;
    // Pi maps absent cache counters to zero. Only a raw counter establishes coverage.
    for (const key of messagesCounters) {
      const value = usage[key];
      if (value == null) continue;
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) fields.add(key);
      else fields.delete(key);
    }
  }

  record(usage?: Usage | null, responseId?: string) {
    this.turns++;
    this.lastInput = undefined;
    const reported = this.reported.get(responseId) ?? this.reported.get(undefined);
    const messages = this.messagesUsage;
    this.startTurn();
    if (!usage) return;

    const { input, output, cacheRead, cacheWrite, totalTokens, cost } = usage;
    const inputTokens = [input, cacheRead, cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0)
      ? input + cacheRead + cacheWrite : 0;
    const consistent = reported === undefined ? output > 0 || messages !== undefined :
      reported !== "incomplete" && reported.input === inputTokens && reported.output === output;
    const usable = consistent && inputTokens > 0 && Number.isSafeInteger(output) && output >= 0 &&
      Number.isSafeInteger(totalTokens) && totalTokens === inputTokens + output;
    const matching = messages !== undefined && (messages.id === undefined || responseId === undefined || messages.id === responseId);
    const measured = usable && (!messages || matching && messages.fields.size === messagesCounters.length);
    if (measured) {
      this.lastInput = inputTokens;
      this.tokenSamples++;
      this.input += BigInt(inputTokens);
      this.output += BigInt(output);
      const hits = typeof reported === "object" ? reported.hits : cacheRead;
      this.hits = this.hits === undefined || hits === null || hits > inputTokens ? undefined : this.hits + BigInt(hits);
    }

    const total = cost?.total;
    const fromProvider = cost?.totalFromProvider === true;
    const canEstimate = measured || usable && matching && messages.fields.has("input_tokens") && messages.fields.has("output_tokens");
    if (typeof total === "number" && Number.isFinite(total) &&
        (fromProvider ? total >= 0 : canEstimate && total > 0)) {
      this.costSamples++;
      this.cost += total;
      this.estimated ||= !fromProvider;
    }
  }

  render(contextWindow?: number, projectedTokens?: number, compact = false): string {
    const previousInput = this.lastInput === undefined ? (this.turns ? "unknown" : "unavailable") : `${this.lastInput} tok`;
    const window = contextWindow ? `${contextWindow} tok` : "unavailable";
    const tokens = this.turns && !this.tokenSamples ? "unknown" :
      `${this.tokenSamples < this.turns ? "partial " : ""}${this.input}/${this.output}/${this.hits ?? "unknown"}`;
    let cost = "unknown";
    if (this.costSamples && Number.isFinite(this.cost)) {
      const partial = this.costSamples < this.turns ? "partial " : "";
      const estimated = this.estimated ? "est " : "";
      const amount = this.cost.toFixed(4);
      cost = partial + estimated + (this.cost > 0 && amount === "0.0000" ? "<$0.0001" : `$${amount}`);
    }
    const elapsed = Math.floor((Date.now() - this.started) / 1000);
    const hitRate = this.input && this.hits !== undefined
      ? `${this.tokenSamples < this.turns ? "partial " : ""}${Number(this.hits * 10_000n / this.input) / 100}%` : "unknown";
    const free = contextWindow && projectedTokens !== undefined && Number.isFinite(projectedTokens) && projectedTokens >= 0
      ? Math.max(0, contextWindow - Math.ceil(projectedTokens)) : undefined;
    if (compact) {
      const totals = this.turns ? ` ${this.lastInput ?? "?"} ${tokens} ${elapsed}s` : "";
      return `[turn ${this.turns + 1} ${free ?? "?"}/${contextWindow || "?"} ${hitRate === "unknown" ? "?" : hitRate} ${cost === "unknown" ? "?" : cost}${totals}]`;
    }
    const headroom = free === undefined ? "unavailable" : `${free} tok`;
    return `[turn ${this.turns + 1} | last request input ${previousInput} | current model window ${window}` +
      ` | run in/out/hit ${tokens} | cost ${cost} | elapsed ${elapsed}s | cache hit rate ${hitRate}` +
      ` | estimated context headroom ${headroom}]`;
  }
}

function annotate(items: unknown[], field: string, type: string, text: string): unknown[] {
  const last = items.at(-1);
  if (!record(last)) return items;
  const original = last[field];
  const note = "\n\n" + text;
  if (typeof original === "string") return items.with(-1, { ...last, [field]: original + note });
  if (Array.isArray(original)) return items.with(-1, { ...last, [field]: [...original, { type, text: note }] });
  return items;
}

function appendBlock(items: unknown[], field: string, block: object): unknown[] {
  const last: unknown = items.at(-1);
  if (!record(last) || last.role !== "user") return [...items, { role: "user", [field]: [block] }];
  const existing = last[field];
  const blocks = Array.isArray(existing) ? existing :
    typeof existing === "string" ? [{ type: "text", text: existing }] : [];
  return [...items.slice(0, -1), { ...last, [field]: [...blocks, block] }];
}

/** Extend the converted request. The SDK's explicit cache markers stay on the preceding content. */
export function appendEphemeralTail(payload: unknown, api: Api, text: string): unknown {
  if (!record(payload)) return payload;
  switch (api) {
    case "anthropic-messages":
      return Array.isArray(payload.messages) ? {
        ...payload, messages: appendBlock(payload.messages, "content", { type: "text", text }),
      } : payload;
    case "bedrock-converse-stream":
      return Array.isArray(payload.messages) ? {
        ...payload, messages: appendBlock(payload.messages, "content", { text }),
      } : payload;
    case "google-generative-ai":
    case "google-vertex":
      return Array.isArray(payload.contents) ? {
        ...payload, contents: appendBlock(payload.contents, "parts", { text }),
      } : payload;
    case "google-interactions": {
      if (!Array.isArray(payload.input)) return payload;
      const last: unknown = payload.input.at(-1);
      if (record(last) && last.type === "function_result") {
        return { ...payload, input: annotate(payload.input, "result", "text", text) };
      }
      return { ...payload, input: [...payload.input, { type: "user_input", content: [{ type: "text", text }] }] };
    }
    case "openai-responses":
    case "azure-openai-responses":
    case "openai-codex-responses": {
      if (!Array.isArray(payload.input)) return payload;
      const last: unknown = payload.input.at(-1);
      if (record(last) && (last.type === "function_call_output" || last.type === "custom_tool_call_output")) {
        return { ...payload, input: annotate(payload.input, "output", "input_text", text) };
      }
      return { ...payload, input: [...payload.input, { role: "user", content: [{ type: "input_text", text }] }] };
    }
    case "openai-completions":
    case "mistral-conversations": {
      if (!Array.isArray(payload.messages)) return payload;
      const last: unknown = payload.messages.at(-1);
      if (record(last) && (last.role === "tool" || last.role === "user") && !last.cache_control) {
        return { ...payload, messages: annotate(payload.messages, "content", "text", text) };
      }
      return { ...payload, messages: [...payload.messages, { role: "user", content: text }] };
    }
    case "pi-messages":
      if (!record(payload.context) || !Array.isArray(payload.context.messages)) return payload;
      return {
        ...payload, context: {
          ...payload.context, messages: payload.context.messages.at(-1)?.role === "toolResult"
            ? annotate(payload.context.messages, "content", "text", text)
            : [...payload.context.messages, { role: "user", content: text, timestamp: Date.now() }],
        },
      };
    default:
      return payload;
  }
}

export function estimatePayload(payload: unknown): number | undefined {
  try {
    const text = JSON.stringify(payload, (key, value) => {
      if (typeof value === "string" && (value.startsWith("data:image/") || key === "data" && value.length > 4096)) {
        return " ".repeat(4800);
      }
      return value;
    });
    return Math.ceil(text.length / 4);
  } catch {
    return undefined;
  }
}

function containsCwdSection(content: unknown, cwd: string, textBlockType: string): boolean {
  if (!cwd || /[\r\n]/.test(cwd)) return false;
  const section = `\n<cwd>\n${cwd}\n</cwd>\n`;
  const matches = (text: unknown) => typeof text === "string" && `\n${text}\n`.includes(section);
  return matches(content) || Array.isArray(content) &&
    content.some(block => record(block) && block.type === textBlockType && matches(block.text));
}

type TailModel = { api: Api; provider: string; id?: string };

function compactChatTail(model?: TailModel): boolean {
  return model?.api === "openai-completions" && model.provider === "zai-coding-cn";
}

function compactMessagesTail(model?: TailModel): boolean {
  return model?.api === "anthropic-messages" && model.provider === "minimax-cn" &&
    model.id === "DeepSeek-Flash";
}

function supportsInstructionsTail(model?: TailModel): boolean {
  return model?.api === "openai-responses" && model.provider === "openai" &&
    (model.id === "gpt-6.2-sol" || model.id === "gpt-6.3-astra");
}

export function compactTailFor(model?: TailModel): boolean {
  return compactChatTail(model) || compactMessagesTail(model) || supportsInstructionsTail(model);
}

export function appendTelemetryTail(payload: unknown, model: TailModel & { contextWindow: number },
  telemetry: TurnTelemetry, environment: EnvironmentSampler, cwd: string): unknown {
  const projectedTokens = estimatePayload(payload);
  const render = (compact: boolean, cwdLabel?: string) =>
    telemetry.render(model.contextWindow, projectedTokens, compact) + "\n" + environment.render(cwd, cwdLabel);
  if (supportsInstructionsTail(model) && record(payload) && payload.instructions === undefined && Array.isArray(payload.input)) {
    // Pi can put tool declarations ahead of its first developer message.
    const first: unknown = payload.input.find(item =>
      !record(item) || item.role !== "developer" || item.type !== "additional_tools");
    if (record(first) && (first.role === "system" || first.role === "developer") &&
        (first.type === undefined || first.type === "message") &&
        containsCwdSection(first.content, cwd, "input_text")) {
      // These Responses models place instructions after input, beyond cache breakpoints.
      // The tail carries only bounded readings and a reference to the existing cwd section.
      return { ...payload, instructions: render(true, "<cwd>") };
    }
  }
  if (compactChatTail(model)) {
    const first: unknown = record(payload) && Array.isArray(payload.messages) ? payload.messages[0] : undefined;
    const cwdLabel = record(first) && first.role === "system" && containsCwdSection(first.content, cwd, "text")
      ? "<cwd>" : JSON.stringify(cwd);
    return appendEphemeralTail(payload, model.api, render(true, cwdLabel));
  }
  if (compactMessagesTail(model)) {
    const system = record(payload) ? payload.system : undefined;
    const cwdLabel = containsCwdSection(system, cwd, "text") ? "<cwd>" : JSON.stringify(cwd);
    return appendEphemeralTail(payload, model.api, render(true, cwdLabel));
  }
  return appendEphemeralTail(payload, model.api, render(false));
}
