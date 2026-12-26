import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext, ExtensionFactory, SessionEntry, SessionProjection } from "@earendil-works/pi-coding-agent";
import { parseSessionId, resolveLiveSocketDir, type SessionOwnerKind } from "../../protocol/src/index.ts";
import { CallTrace } from "./calltrace.ts";
import { startBridge } from "./bridge.ts";
import {
  buildFreehandSystemPrompt, capture, hash, identity, parseTranscript, stitch, tail, TurnTelemetry,
  validateAndNormalizeTranscript, type Anchor, type Transcript,
} from "./transcript.ts";

export interface ShePiExtensionOptions {
  readonly transcriptPath?: string;
  readonly runtimeDir?: string;
  readonly traceDir?: string;
  readonly enableTrace?: boolean;
  readonly enableBridge?: boolean;
  readonly ownerKind?: SessionOwnerKind;
}

const overrideType = "she_pi_transcript_override";

function visible(message: AgentMessage) {
  return message.role !== "system";
}

function completeAssistantSuffix(messages: AgentMessage[], willRetry: boolean) {
  if (willRetry && messages.at(-1)?.role !== "toolResult") return false;
  const pending = new Map<string, string>();
  const seen = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      if (pending.size || message.stopReason === "error" || message.stopReason === "aborted") return false;
      for (const block of message.content) {
        if (block.type !== "toolCall") continue;
        if (seen.has(block.id)) return false;
        seen.add(block.id);
        pending.set(block.id, block.name);
      }
    } else if (message.role === "toolResult") {
      if (pending.get(message.toolCallId) !== message.toolName) return false;
      pending.delete(message.toolCallId);
    } else {
      return false;
    }
  }
  return pending.size === 0;
}

function sameTurnCut(projection: SessionProjection, branch: SessionEntry[], override: Transcript, nativeId: string, willRetry: boolean) {
  const saved = branch.findLast(entry => entry.type === "custom" && entry.customType === overrideType);
  const savedIndex = projection.entries.findIndex(e => e.sourceEntry.id === saved?.id);
  if (savedIndex < 0 || !override.fingerprint) return;
  const before = projection.entries.slice(0, savedIndex).flatMap(e => e.messages).filter(visible);
  const anchor = before.at(-1);
  if (!anchor || before.length !== override.syncedRawCount || identity(anchor) !== override.fingerprint) return;

  const after = projection.entries.slice(savedIndex + 1);
  const native = after.findIndex(e => e.sourceEntry.id === nativeId);
  const lastAssistant = after.findLastIndex(e => e.messages.some(m => m.role === "assistant"));
  for (const index of new Set([native, lastAssistant])) {
    const first = after[index];
    if (!first || first.messages[0]?.role !== "assistant") continue;
    const kept = after.slice(index);
    const entries = branch.slice(branch.findIndex(e => e.id === first.sourceEntry.id));
    if (entries.length !== kept.length || kept.some((e, i) => e.sourceEntry.id !== entries[i]?.id)) continue;
    const omittedIds = new Set(entries.flatMap(e => e.type === "context_edit" && e.replacement === null ? [e.targetId] : []));
    if (kept.some(({ sourceEntry: entry, messages }) => entry.type === "message" && visible(entry.message) &&
      (messages.length ? messages[0] !== entry.message : !omittedIds.has(entry.id)))) continue;
    if (!completeAssistantSuffix(kept.flatMap(e => e.messages).filter(visible), willRetry)) continue;
    return {
      id: first.sourceEntry.id,
      cut: after.slice(0, index).flatMap(e => e.messages).filter(visible).length,
    };
  }
}

const ownerChannel = "she-pi.freehand-ext.session-owner";
const ownerKey = Symbol.for(ownerChannel);

interface SessionOwner {
  options: ShePiExtensionOptions;
  start(ctx: ExtensionContext): Promise<void>;
}
type Manager = ExtensionContext["sessionManager"] & { [ownerKey]?: SessionOwner };

function toolText(result: { content?: { text?: string }[] }): string {
  return result.content?.map(block => block.text ?? "").join("") ?? "";
}

export function createShePiExtension(options: ShePiExtensionOptions = {}): ExtensionFactory {
  return (pi) => {
    // Pi loads file extensions before inline factories. Its synchronous, loader-local
    // event bus lets the later factory configure the first without adding more hooks.
    const registration = { options, claimed: false };
    pi.events?.emit(ownerChannel, registration);
    if (registration.claimed) return;
    pi.events?.on(ownerChannel, data => {
      const other = data as typeof registration;
      if (!other || typeof other !== "object") return;
      registration.options = { ...other.options, ...registration.options };
      other.claimed = true;
    });
    const owner: SessionOwner = { options: registration.options, start };
    let active = false;
    let trace: CallTrace | undefined;
    let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
    let transcriptPath: string;
    let lastWrittenHash: string | undefined;
    let override: Transcript | undefined;
    let cursor: Anchor = capture([]);
    let lastGoodOverride: Transcript | undefined;
    let lastGoodMessages: AgentMessage[] = [];
    let lastGoodCursor: Anchor = cursor;
    let editPending = false;
    let beforeEdit: AgentMessage[] = [];
    let diagnostic: string | undefined;
    let telemetry = new TurnTelemetry();
    let messages: AgentMessage[] = [];
    const toolOutput = new Map<string, string>();

    function reload(ctx: ExtensionContext) {
      lastWrittenHash = undefined;
      toolOutput.clear();
      const sm = ctx.sessionManager;
      const saved = sm.getBranch().findLast(entry => entry.type === "compaction" ||
        (entry.type === "custom" && entry.customType === overrideType));
      override = saved?.type === "custom" ? saved.data as Transcript : undefined;
      const projection = sm.buildSessionProjection();
      const raw = projection.messages.filter(visible);
      if (saved?.type === "custom" && override && !override.fingerprint) {
        // M1 stored the edit at the request boundary. Recover its anchor from
        // the preceding projected entries, never from the new request's length.
        const index = projection.entries.findIndex(e => e.sourceEntry.id === saved.id);
        const prefix = projection.entries.slice(0, Math.max(0, index)).flatMap(e => e.messages).filter(visible);
        override = { ...capture(prefix), messages: override.messages };
      }
      lastGoodOverride = override;
      messages = lastGoodMessages = stitch(raw, override);
      cursor = lastGoodCursor = capture(raw);
      editPending = false;
      beforeEdit = [];
      diagnostic = undefined;
    }

    function writeTranscript() {
      const text = JSON.stringify(messages, null, 2);
      fs.writeFileSync(transcriptPath, text, { mode: 0o600 });
      lastWrittenHash = hash(text);
    }

    function finishEdit(error?: string) {
      if (!editPending) return;
      editPending = false;
      if (error !== undefined) {
        diagnostic = `[harness] the API rejected your edited transcript (${error}); restored last good transcript.`;
        override = lastGoodOverride;
        messages = lastGoodMessages;
        cursor = lastGoodCursor;
        writeTranscript();
      } else {
        pi.appendEntry(overrideType, override);
      }
      const status = error === undefined ? "adopted" : "rejected";
      trace?.edit(status, beforeEdit.length, messages.length, error === undefined ? undefined : "Provider rejected edit");
      bridge?.emit({ kind: "context_edited", status,
        beforeLen: beforeEdit.length, afterLen: messages.length, messages: messages.filter(visible), note: diagnostic });
      beforeEdit = [];
    }

    function resync(ctx: ExtensionContext) {
      if (!active) return;
      const beforeLen = messages.length;
      reload(ctx);
      writeTranscript();
      bridge?.emit({ kind: "context_edited", status: "adopted", beforeLen, afterLen: messages.length, messages: messages.filter(visible) });
    }
    pi.on("session_tree", (_, ctx) => resync(ctx));
    pi.on("session_before_compact", ({ reason, preparation, branchEntries, willRetry }, ctx) => {
      if (!active || !override) return;
      if (editPending) return { cancel: true };
      const projection = ctx.sessionManager.buildSessionProjection();
      const raw = projection.messages.filter(visible);
      const effective = stitch(raw, override);
      const tokens = Math.ceil(JSON.stringify(effective).length / 4);
      if (reason === "threshold" && tokens < (ctx.model?.contextWindow ?? 0) - preparation.settings.reserveTokens) {
        return { cancel: true };
      }
      // Only retain raw turns known to follow the edit. Pi will project the
      // summary followed by this untouched suffix, including any retry prompt.
      const suffix = tail(raw, override);
      const cut = suffix.findLastIndex(m => m.role === "user");
      const first = suffix[cut];
      const kept = first && branchEntries.findLast(e => e.type === "message" && identity(e.message) === identity(first));
      const boundary = cut < 0
        ? sameTurnCut(projection, branchEntries, override, preparation.firstKeptEntryId, willRetry)
        : kept && { id: kept.id, cut };
      if (!boundary) return { cancel: true };
      preparation.firstKeptEntryId = boundary.id;
      preparation.messagesToSummarize = override.messages.concat(suffix.slice(0, boundary.cut));
      preparation.tokensBefore = tokens;
      preparation.previousSummary = undefined;
      preparation.turnPrefixMessages = [];
      preparation.isSplitTurn = false;
      preparation.fileOps = { read: new Set(), written: new Set(), edited: new Set() };
    });
    pi.on("session_compact", (_, ctx) => resync(ctx));

    function status(ctx: ExtensionContext, isStreaming = !ctx.isIdle(), model = ctx.model, thinkingLevel = pi.getThinkingLevel()) {
      bridge?.emit({ kind: "status", isStreaming, model: model ? `${model.provider}/${model.id}` : "", thinkingLevel });
    }

    pi.on("model_select", ({ model }, ctx) => {
      if (!active) return;
      pi.setActiveTools(["bash"]);
      status(ctx, !ctx.isIdle(), model);
    });
    pi.on("thinking_level_select", ({ level }, ctx) => {
      if (!active) return;
      pi.setActiveTools(["bash"]);
      status(ctx, !ctx.isIdle(), ctx.model, level);
    });

    pi.on("session_start", async (_, ctx) => {
      const sm: Manager = ctx.sessionManager;
      const current = sm[ownerKey];
      if (current && current !== owner) {
        if (Object.keys(registration.options).length) {
          current.options = { ...current.options, ...registration.options };
          await current.start(ctx);
        }
        return;
      }
      sm[ownerKey] = owner;
      active = true;
      owner.options = registration.options;
      await start(ctx);
    });

    async function start(ctx: ExtensionContext) {
      const options = owner.options;
      telemetry = new TurnTelemetry();
      pi.setActiveTools(["bash"]);
      await bridge?.close();
      const sm = ctx.sessionManager;
      const id = parseSessionId(sm.getSessionId());
      trace = CallTrace.start(options, id);
      const runtime = options.runtimeDir ?? path.dirname(resolveLiveSocketDir());
      transcriptPath = options.transcriptPath ?? path.join(runtime, "sessions", id, "transcript.json");
      fs.mkdirSync(path.dirname(transcriptPath), { recursive: true, mode: 0o700 });
      reload(ctx);

      bridge = undefined;
      const isolated = process.argv.includes("-p") || process.argv.includes("--print") || !sm.getSessionFile();
      if (!(options.enableBridge ?? (process.env.SHE_PI_ENABLE_BRIDGE === "1" || !isolated))) return;
      bridge = await startBridge({
        runtimeDir: options.runtimeDir,
        getSession: () => ({
          id, cwd: ctx.cwd, name: sm.getSessionName() ?? id,
          ownerKind: options.ownerKind ?? "tui-attached",
          sessionFile: sm.getSessionFile() ?? "", transcriptPath,
          model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "", thinkingLevel: pi.getThinkingLevel(),
          isStreaming: !ctx.isIdle(), updatedAt: Date.now(), pid: process.pid,
        }),
        getMessages: () => (editPending ? beforeEdit : messages).filter(visible),
        onPrompt(text, images, deliverAs) {
          const content = images.length
            ? (text ? [{ type: "text" as const, text }, ...images] : images)
            : text;
          pi.sendUserMessage(content,
            { deliverAs: deliverAs ?? (ctx.isIdle() ? undefined : "steer") });
        },
        onAbort: () => ctx.abort(),
        async onSetModel(provider, modelId) {
          const model = ctx.modelRegistry.find(provider, modelId);
          if (!model || !await pi.setModel(model)) throw new Error(`Cannot select model ${provider}/${modelId}`);
          status(ctx);
        },
        onSetThinkingLevel(level) {
          pi.setThinkingLevel(level);
          status(ctx);
        },
      });
    }

    pi.on("before_agent_start", ({ systemPromptOptions }) => {
      if (!active) return;
      pi.setActiveTools(["bash"]);
      systemPromptOptions.customPrompt = buildFreehandSystemPrompt(transcriptPath);
      systemPromptOptions.selectedTools = ["bash"];
    });

    // Read before writing. A bash edit can arrive before the turn ends.
    pi.on("context", ({ messages: raw }, ctx) => {
      if (!active) return;
      const previous = cursor;
      messages = stitch(raw, override);
      cursor = capture(raw);
      let note = diagnostic;
      diagnostic = undefined;
      const disk = lastWrittenHash && fs.existsSync(transcriptPath)
        ? fs.readFileSync(transcriptPath, "utf8") : undefined;
      if (disk !== undefined && hash(disk) !== lastWrittenHash) {
        const beforeLen = messages.length;
        try {
          const edited = validateAndNormalizeTranscript(parseTranscript(disk).concat(tail(raw, previous)), ctx.cwd);
          beforeEdit = messages;
          messages = edited;
          override = { ...cursor, messages };
          editPending = true;
        } catch (error) {
          note = `Transcript edit rejected. ${error instanceof Error ? error.message : String(error)}`;
          trace?.edit("rejected", beforeLen, messages.length, note);
          bridge?.emit({ kind: "context_edited", beforeLen, afterLen: messages.length, status: "rejected", note });
        }
      }
      writeTranscript();

      const wire = telemetry.render(messages, ctx.model?.contextWindow);
      if (note) wire.push({ role: "user", content: note, timestamp: Date.now() });
      return { messages: wire };
    });

    pi.on("before_provider_request", ({ payload }) => {
      if (!active) return;
      let outgoing = payload;
      if (payload && typeof payload === "object") {
        const record = payload as Record<string, unknown>;
        if (Array.isArray(record.tools)) {
          const tools = record.tools.filter(tool => (tool?.function?.name ?? tool?.name) === "bash");
          if (tools.length !== record.tools.length) outgoing = { ...record, tools };
        }
        if (Array.isArray(record.input)) {
          let changed = false;
          const input = record.input.map(item => {
            if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "additional_tools") return item;
            const rec = item as { tools?: unknown };
            if (!Array.isArray(rec.tools)) return item;
            const tools = rec.tools.filter(tool => (tool?.function?.name ?? tool?.name) === "bash");
            if (tools.length === rec.tools.length) return item;
            changed = true;
            return { ...item, tools };
          });
          if (changed) outgoing = { ...(outgoing as Record<string, unknown>), input };
        }
      }
      trace?.request(outgoing);
      if (outgoing !== payload) return outgoing;
    });
    pi.on("after_provider_response", ({ status, headers }) => {
      if (active) trace?.response(status, headers);
    });

    pi.on("message_update", ({ message, assistantMessageEvent: event }) => {
      if (event.type === "text_delta" || event.type === "thinking_delta") {
        bridge?.emit({ kind: "message_delta", messageId: String(message.timestamp),
          channel: event.type === "text_delta" ? "text" : "thinking", delta: event.delta });
      }
    });
    function complete(message: Extract<AgentMessage, { role: "assistant" }>) {
      trace?.finish(message);
      if (message.errorMessage !== undefined || message.stopReason === "error" || message.stopReason === "aborted") {
        finishEdit(message.errorMessage || message.stopReason);
        return;
      }
      finishEdit();
      lastGoodOverride = override;
      lastGoodMessages = messages;
      lastGoodCursor = cursor;
      telemetry.record(message.usage);
    }

    pi.on("message_end", ({ message }) => {
      if (!active || !visible(message)) return;
      if (message.role === "assistant") complete(message);
      messages = [...messages, message];
      if (!bridge) return;
      const content = "content" in message ? message.content : [];
      bridge.emit({ kind: "message_sealed", messageId: String(message.timestamp),
        role: message.role, timestamp: message.timestamp,
        toolName: "toolName" in message ? message.toolName : undefined,
        toolCallId: "toolCallId" in message ? message.toolCallId : undefined,
        content: typeof content === "string" ? [{ type: "text", text: content }] : content });
    });
    pi.on("tool_execution_start", ({ toolCallId, toolName, args }) => {
      bridge?.emit({ kind: "tool_start", toolCallId, toolName, command: args.command ?? "" });
    });
    pi.on("tool_execution_update", ({ toolCallId, partialResult }) => {
      if (!bridge) return;
      const output = toolText(partialResult);
      const previous = toolOutput.get(toolCallId) ?? "";
      toolOutput.set(toolCallId, output);
      const chunk = output.startsWith(previous) ? output.slice(previous.length) : output;
      if (chunk) bridge.emit({ kind: "tool_delta", toolCallId, chunk });
    });
    pi.on("tool_execution_end", ({ toolCallId, isError, result }) => {
      toolOutput.delete(toolCallId);
      const text = toolText(result);
      bridge?.emit({ kind: "tool_end", toolCallId, isError, exitCode: result.details?.exitCode ?? null,
        totalLines: result.details?.truncation?.totalLines ?? (text ? text.trimEnd().split("\n").length : 0),
        preview: text.slice(0, 500) });
    });
    pi.on("agent_start", (_, ctx) => status(ctx, true));
    pi.on("agent_end", (event, ctx) => {
      if (editPending) {
        const last = event.messages.at(-1);
        if (last?.role === "assistant") complete(last);
        else finishEdit("interrupted");
      }
      status(ctx, false);
    });
    pi.on("session_shutdown", async (_, ctx) => {
      const sm: Manager = ctx.sessionManager;
      if (sm[ownerKey] === owner) delete sm[ownerKey];
      active = false;
      trace = undefined;
      await bridge?.close();
      bridge = undefined;
    });
  };
}

export default createShePiExtension();
