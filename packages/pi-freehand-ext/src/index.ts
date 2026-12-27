import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext, ExtensionFactory, SessionEntry, SessionProjection } from "@earendil-works/pi-coding-agent";
import { parseSessionId, resolveLiveSocketDir, type SessionOwnerKind } from "../../protocol/src/index.ts";
import { bashOnly } from "./provider.ts";
import { CallTrace } from "./calltrace.ts";
import { startBridge } from "./bridge.ts";
import {
  buildFreehandSystemPrompt, capture, hash, identity, parseTranscript, sameDraftJSON, sdkMessages,
  recoveredTail, stitch, tail, TurnTelemetry, validateAndNormalizeTranscript, type Anchor, type Transcript, type ViewMessage,
} from "./transcript.ts";

export interface ShePiExtensionOptions {
  readonly transcriptPath?: string;
  readonly runtimeDir?: string;
  readonly traceDir?: string;
  readonly enableTrace?: boolean;
  readonly enableBridge?: boolean;
  readonly ownerKind?: SessionOwnerKind;
}

export interface ShePiContextView {
  revision: string;
  messages: AgentMessage[];
}

export interface ShePiContextRequest {
  sessionId: string;
  accept: (view: ShePiContextView | null) => void;
}

export const shePiReadContextChannel = "she-pi.read-context.v1";

const overrideType = "she_pi_transcript_override";
const cursorType = "she_pi_draft_cursor";
const publishedType = "she_pi_draft_published";

interface Publication extends Anchor {
  written: string;
  consumed?: string;
  prompt?: string;
}

function publicationEntry(e: SessionEntry) {
  return e.type === "custom" && (e.customType === cursorType || e.customType === overrideType);
}

function savedDraft(branch: SessionEntry[]) {
  return branch.findLast(entry => entry.type === "compaction" ||
    (entry.type === "custom" && entry.customType === overrideType));
}

function visible(message: ViewMessage) {
  return message.role !== "system";
}

// A native edit can move the last visible row or replace it with identical
// bytes. Only the projected marker identifies which side owns that row.
function projectedCut(projection: SessionProjection, isCut: (entry: SessionEntry) => boolean) {
  const index = projection.entries.findLastIndex(e => isCut(e.sourceEntry));
  if (index < 0) throw new Error("Missing draft boundary");
  return capture(projection.entries.slice(0, index).flatMap(e => e.messages).filter(visible));
}

function isOverride(e: SessionEntry) {
  return e.type === "custom" && e.customType === overrideType;
}

// Ordinary appends cannot change either cut. Walk only the entries since
// the last publication, rebuilding the projection after a native edit.
function editedSincePublish(sm: ExtensionContext["sessionManager"]) {
  let entry = sm.getLeafEntry();
  while (entry) {
    if (entry.type === "custom" && entry.customType === publishedType) return false;
    if (entry.type === "context_edit") return true;
    entry = entry.parentId ? sm.getEntry(entry.parentId) : undefined;
  }
  return true;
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

const ownerChannel = "she-pi.freehand-ext.start";

function toolText(result: { content?: { text?: string }[] }): string {
  return result.content?.map(block => block.text ?? "").join("") ?? "";
}

export function createShePiExtension(options: ShePiExtensionOptions = {}): ExtensionFactory {
  return (pi) => {
    // Pi can discover factories multiple times before binding one set. Only
    // a started instance may claim a session. Pi unsubscribes on invalidation.
    let owner: ExtensionContext["sessionManager"] | undefined;
    pi.events?.on(ownerChannel, data => {
      const query = data as { manager: ExtensionContext["sessionManager"]; options: ShePiExtensionOptions; claimed: boolean };
      if (owner === query.manager) query.claimed = true;
      query.options = { ...options, ...query.options };
    });
    let ready = false;
    let trace: CallTrace | undefined;
    let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
    let transcriptPath: string;
    let published: Publication | undefined;
    let override: Transcript | undefined;
    let cursor: Anchor = capture([]);
    let invalidOverride = false;
    let legacyFile: string | undefined;
    let measurement: { prompt: string; response: string } | undefined;
    let telemetry = new TurnTelemetry();
    let messages: ViewMessage[] = [];
    let contextBoundary: { sessionId: string; count: number; leaf: string | null; revision: string; overrideId?: string } | undefined;
    const toolOutput = new Map<string, string>();

    function reload(ctx: ExtensionContext, reopening = false) {
      published = undefined;
      invalidOverride = false;
      legacyFile = undefined;
      toolOutput.clear();
      const sm = ctx.sessionManager;
      const branch = sm.getBranch();
      // Forced prompts are not journaled by Pi. Match the receipt to the
      // request, not to a later attempt that might have failed.
      const measured = branch.findLastIndex(e => e.type === "context_edit" || e.type === "compaction" || e.type === "branch_summary" ||
        (e.type === "message" && (e.message.role === "system" || (e.message.role === "assistant" &&
          e.message.stopReason !== "error" && e.message.stopReason !== "aborted" && e.message.usage.totalTokens > 0))));
      const response = branch[measured];
      const request = measured < 0 ? undefined : branch.slice(0, measured).findLast(publicationEntry);
      const prompt = request?.type === "custom" ? (request.data as Publication).prompt : undefined;
      measurement = prompt && response?.type === "message" && response.message.role === "assistant"
        ? { prompt, response: identity(response.message) } : undefined;
      const saved = savedDraft(branch);
      try {
        contextBoundary = {
          sessionId: sm.getSessionId(), count: sm.getEntries().length, leaf: branch.at(-1)?.id ?? null, revision: randomUUID(),
          overrideId: saved?.type === "custom" ? saved.id : undefined,
        };
      } catch { contextBoundary = undefined; }
      const projection = sm.buildSessionProjection();
      const raw = projection.messages.filter(visible);
      override = undefined;
      if (saved?.type === "custom") {
        const anchor = projectedCut(projection, isOverride);
        try {
          const rows = validateAndNormalizeTranscript((saved.data as Transcript).messages, ctx.cwd, "saved");
          override = { ...anchor, messages: rows };
        } catch {
          invalidOverride = true;
          override = { ...anchor, messages: [] };
        }
      }
      try {
        messages = stitch(raw, override);
      } catch {
        // Pi can stop between omission of a truncated call and its result.
        messages = [];
        invalidOverride = true;
      }
      cursor = capture(raw);
      if (!reopening) return;
      if (invalidOverride) {
        // Neither a branch change nor a publication proves which rows a
        // broken draft contains. Only accept an explicit full replacement.
        if (fs.lstatSync(transcriptPath, { throwIfNoEntry: false })) legacyFile = diskSnapshot().generation;
        ctx.ui.notify(`Invalid saved draft or tool result. Replace the entire view through session open in ${transcriptPath}, including any results to keep.`, "error");
        return;
      }
      if (!branch.length && !sm.getSessionFile()) return;

      // A draft file belongs to a session, not a single branch of its journal.
      const history = sm.getEntries();
      const edit = history.findLastIndex(publicationEntry);
      const entry = history[edit];
      const point = entry?.type === "custom" ? entry.data as Publication : undefined;
      const local = branch.findLastIndex(publicationEntry);
      const reset = entry?.id !== branch[local]?.id ||
        branch.findLastIndex(e => e.type === "compaction" || e.type === "branch_summary") > local;
      if (!reset && !point?.written) return;
      const receipt = history[edit + 1];
      const complete = receipt?.type === "custom" && receipt.parentId === entry?.id &&
        receipt.customType === publishedType && receipt.data === point?.written;
      const disk = fs.lstatSync(transcriptPath, { throwIfNoEntry: false }) ? diskSnapshot() : undefined;
      if (!reset && complete && entry && point && disk) {
        cursor = projectedCut(projection, publicationEntry);
        published = point;
        return;
      }
      if (disk && point?.written && disk.digest !== point.written && disk.generation !== point.consumed) {
        throw new Error("Unresolved draft conflict. Move transcript.json aside and reload before reapplying edits.");
      }
      publish(cursor, disk?.generation);
    }

    function diskSnapshot() {
      const stat = fs.lstatSync(transcriptPath, { bigint: true });
      if (!stat.isFile()) throw new Error("Expected a transcript file");
      const bytes = fs.readFileSync(transcriptPath);
      const digest = hash(bytes);
      const generation = hash(`${stat.dev}:${stat.ino}:${stat.mtimeNs}:${digest}`);
      return { bytes, digest, generation };
    }

    function readDraft() {
      if (!published && !invalidOverride) return;
      const disk = diskSnapshot();
      if (invalidOverride && disk.generation === legacyFile) throw new Error("Unconfirmed legacy draft");
      const changed = invalidOverride || disk.digest !== published?.written;
      return { ...disk, changed };
    }

    function publish(next: Anchor, consumed?: string, edited?: Transcript["messages"], prompt?: string) {
      ready = false;
      const view = edited ?? messages;
      const text = JSON.stringify(view, null, 2);
      const point: Publication = { syncedRawCount: next.syncedRawCount, fingerprint: next.fingerprint,
        timestamp: next.timestamp, written: hash(text), consumed, prompt };
      const temp = `${transcriptPath}.${randomUUID()}`;
      try {
        fs.writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
        // A crash can leave the journal one rename ahead of the file.
        if (edited) {
          const draft = { ...point, messages: edited };
          pi.appendEntry(overrideType, draft);
          if (contextBoundary) {
            try {
              contextBoundary.overrideId = owner?.getLeafId() ?? undefined;
              contextBoundary.revision = randomUUID();
            } catch { contextBoundary = undefined; }
          }
          override = draft;
          invalidOverride = false;
        } else {
          pi.appendEntry(cursorType, point);
        }
        cursor = published = point;
        fs.renameSync(temp, transcriptPath);
        pi.appendEntry(publishedType, point.written);
        ready = true;
      } catch (error) {
        fs.rmSync(temp, { force: true });
        throw error;
      }
      if (edited) {
        const beforeLen = messages.length;
        messages = edited.slice();
        trace?.edit("adopted", beforeLen, messages.length);
        bridge?.emit({ kind: "context_edited", status: "adopted", beforeLen, afterLen: messages.length, messages });
      }
    }

    function pendingDraft() {
      if (!ready || invalidOverride) return true;
      try { return readDraft()?.changed ?? false; } catch { return true; }
    }

    function readContextView(sm: ExtensionContext["sessionManager"]): ShePiContextView | null {
      const boundary = contextBoundary;
      if (!ready || invalidOverride || !boundary || boundary.sessionId !== sm.getSessionId()) return null;
      const journal = sm.getEntries();
      if (journal.length < boundary.count) return null;
      let leaf = boundary.leaf;
      let nativeEdit: string | undefined;
      const suffix = journal.slice(boundary.count);
      for (const entry of suffix) {
        if (entry.parentId !== leaf || entry.type === "compaction" || entry.type === "branch_summary") return null;
        leaf = entry.id;
        if (entry.type === "context_edit") nativeEdit = entry.id;
      }
      const latestOverride = suffix.findLast(isOverride);
      if (leaf !== sm.getLeafId() || (latestOverride && latestOverride.id !== boundary.overrideId)) return null;

      // Pi appends messages after notifying message_end handlers. Its
      // journal projection also applies native context edits.
      const projection = sm.buildSessionProjection();
      const draft = override && { ...projectedCut(projection, e => e.id === boundary.overrideId), messages: override.messages };
      const snapshot = structuredClone(sdkMessages(stitch(projection.messages.filter(visible), draft), undefined, draft)
        .filter(message => message.role !== "bashExecution" || !message.excludeFromContext));
      const revision = nativeEdit ? hash(`${boundary.revision}:${nativeEdit}`) : boundary.revision;
      if (pendingDraft() || (!published && fs.lstatSync(transcriptPath, { throwIfNoEntry: false }))) return null;
      return { revision, messages: snapshot };
    }

    pi.events?.on(shePiReadContextChannel, data => {
      const request = data as Partial<ShePiContextRequest> | undefined;
      if (!owner || typeof request?.accept !== "function") return;
      let view: ShePiContextView | null;
      try {
        if (request.sessionId !== owner.getSessionId()) return;
        view = readContextView(owner);
      } catch { view = null; }
      request.accept(view);
    });

    pi.on("cache_warming_decision", () => {
      if (owner && pendingDraft()) return { action: "stop" };
    });

    function resync(ctx: ExtensionContext) {
      if (!owner) return;
      ready = false;
      const beforeLen = messages.length;
      const prior = readDraft();
      reload(ctx);
      if (invalidOverride) throw new Error("Cannot publish invalid branch draft");
      publish(cursor, prior?.generation);
      bridge?.emit({ kind: "context_edited", status: "adopted", beforeLen, afterLen: messages.length, messages: messages.filter(visible) });
    }
    pi.on("session_before_tree", ({ preparation }, ctx) => {
      if (!owner) return;
      if (pendingDraft()) return { cancel: true };
      const target = savedDraft(ctx.sessionManager.getBranch(preparation.targetId));
      if (target?.type === "custom") {
        try {
          validateAndNormalizeTranscript((target.data as Transcript).messages, ctx.cwd, "saved");
        } catch {
          ctx.ui.notify("Cannot switch to a branch with an invalid draft.", "warning");
          return { cancel: true };
        }
      }
      if (preparation.userWantsSummary && ctx.sessionManager.getBranch().some(e =>
        e.type === "custom" && e.customType === overrideType)) {
        ctx.ui.notify("Tree summaries read raw history. Navigate without a summary after editing a draft.", "warning");
        return { cancel: true };
      }
    });
    pi.on("session_tree", (_, ctx) => resync(ctx));
    pi.on("session_before_compact", ({ reason, preparation, branchEntries, willRetry }, ctx) => {
      if (!owner) return;
      if (pendingDraft()) return { cancel: true };
      if (!override) return;
      // Pi catches hook exceptions and otherwise continues with raw history.
      try {
        const projection = ctx.sessionManager.buildSessionProjection();
        const raw = projection.messages.filter(visible);
        const cutNow = projectedCut(projection, isOverride);
        if (cutNow.syncedRawCount !== override.syncedRawCount) return { cancel: true };
        const suffix = tail(raw, override);
        const effective = [...override.messages, ...recoveredTail(suffix)];
        const tokens = Math.ceil(JSON.stringify(effective).length / 4);
        if (reason === "threshold" && tokens < (ctx.model?.contextWindow ?? 0) - preparation.settings.reserveTokens) {
          return { cancel: true };
        }
        // Only retain raw turns known to follow the edit. Pi will project the
        // summary followed by this untouched suffix, including any retry prompt.
        const cut = suffix.findLastIndex(m => m.role === "user");
        const first = suffix[cut];
        const kept = first && projection.entries.findLast(e => e.messages.includes(first))?.sourceEntry;
        const boundary = cut < 0
          ? sameTurnCut(projection, branchEntries, override, preparation.firstKeptEntryId, willRetry)
          : kept && { id: kept.id, cut };
        if (!boundary) return { cancel: true };
        preparation.firstKeptEntryId = boundary.id;
        preparation.messagesToSummarize = sdkMessages([...override.messages, ...recoveredTail(suffix.slice(0, boundary.cut))], undefined, override);
        preparation.tokensBefore = tokens;
        preparation.previousSummary = undefined;
        preparation.turnPrefixMessages = [];
        preparation.isSplitTurn = false;
        preparation.fileOps = { read: new Set(), written: new Set(), edited: new Set() };
      } catch {
        return { cancel: true };
      }
    });
    pi.on("session_compact", (_, ctx) => resync(ctx));

    function status(ctx: ExtensionContext, isStreaming = !ctx.isIdle(), model = ctx.model, thinkingLevel = pi.getThinkingLevel()) {
      bridge?.emit({ kind: "status", isStreaming, model: model ? `${model.provider}/${model.id}` : "", thinkingLevel });
    }

    pi.on("model_select", ({ model }, ctx) => {
      if (!owner) return;
      pi.setActiveTools(["bash"]);
      status(ctx, !ctx.isIdle(), model);
    });
    pi.on("thinking_level_select", ({ level }, ctx) => {
      if (!owner) return;
      pi.setActiveTools(["bash"]);
      status(ctx, !ctx.isIdle(), ctx.model, level);
    });

    pi.on("session_start", async (_, ctx) => {
      const query = { manager: ctx.sessionManager, options, claimed: false };
      pi.events?.emit(ownerChannel, query);
      if (query.claimed) return;
      owner = ctx.sessionManager;
      ready = false;
      const settings = query.options;
      telemetry = new TurnTelemetry();
      pi.setActiveTools(["bash"]);
      await bridge?.close();
      const sm = ctx.sessionManager;
      const id = parseSessionId(sm.getSessionId());
      trace = CallTrace.start(settings, id);
      const runtime = settings.runtimeDir ?? path.dirname(resolveLiveSocketDir());
      transcriptPath = settings.transcriptPath ?? path.join(runtime, "sessions", id, "transcript.json");
      fs.mkdirSync(path.dirname(transcriptPath), { recursive: true, mode: 0o700 });
      reload(ctx, true);
      ready = true;

      bridge = undefined;
      const isolated = process.argv.includes("-p") || process.argv.includes("--print") || !sm.getSessionFile();
      if (!(settings.enableBridge ?? (process.env.SHE_PI_ENABLE_BRIDGE === "1" || !isolated))) return;
      bridge = await startBridge({
        runtimeDir: settings.runtimeDir,
        getSession: () => ({
          id, cwd: ctx.cwd, name: sm.getSessionName() ?? id,
          ownerKind: settings.ownerKind ?? "tui-attached",
          sessionFile: sm.getSessionFile() ?? "", transcriptPath,
          model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "", thinkingLevel: pi.getThinkingLevel(),
          isStreaming: !ctx.isIdle(), updatedAt: Date.now(), pid: process.pid,
        }),
        getMessages: () => messages.filter(visible),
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
    });

    pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
      if (!owner) return;
      if (ctx.model?.api === "pi-virtual") {
        ctx.ui.notify("Virtual routers can read unedited Pi history before the draft check. Use a trusted router or a physical model.", "warning");
      }
      pi.setActiveTools(["bash"]);
      systemPromptOptions.customPrompt = buildFreehandSystemPrompt(transcriptPath);
      systemPromptOptions.selectedTools = ["bash"];
    });

    pi.on("context", ({ messages: raw }, ctx) => {
      if (!owner) return;
      try {
        if (!ready) throw new Error("Unresolved draft publication");
        const disk = readDraft();
        if (published && editedSincePublish(ctx.sessionManager)) {
          measurement = undefined;
          const projection = ctx.sessionManager.buildSessionProjection();
          if (projection.messages.filter(visible).length !== raw.length) throw new Error("Ambiguous projection");
          if (override) override = { ...projectedCut(projection, isOverride), messages: override.messages };
          cursor = projectedCut(projection, publicationEntry);
        }
        if (!invalidOverride) messages = stitch(raw, override);
        let edited: Transcript["messages"] | undefined;
        if (disk?.changed) {
          const rows = parseTranscript(new TextDecoder("utf-8", { fatal: true }).decode(disk.bytes)).concat(recoveredTail(tail(raw, cursor)));
          const normalized = validateAndNormalizeTranscript(rows, ctx.cwd);
          if (invalidOverride || !sameDraftJSON(normalized, messages)) edited = normalized;
        }
        const prompt = hash(ctx.getSystemPrompt());
        publish(capture(raw), disk?.generation, edited, prompt);
        const match = ctx.model && measurement?.prompt === prompt
          ? { model: ctx.model, response: measurement.response } : undefined;
        const wire = sdkMessages(messages, match, override);
        return { messages: telemetry.render(wire, ctx.model?.contextWindow) };
      } catch {
        ctx.abort();
        const note = ready ? `Local transcript error. Repair ${transcriptPath} or /reload to reconcile the journal.`
          : "Draft recovery blocked. Check transcript.json and its permissions, then /reload.";
        const length = messages.length;
        trace?.edit("rejected", length, length, note);
        bridge?.emit({ kind: "context_edited", beforeLen: length, afterLen: length, status: "rejected", note });
        ctx.ui.notify(note, "error");
        return { messages: [] };
      }
    });

    pi.on("before_provider_request", ({ payload }, ctx) => {
      if (!owner) return;
      const outgoing = bashOnly(payload, ctx?.model?.api);
      trace?.request(outgoing);
      if (outgoing !== payload) return outgoing;
    });
    pi.on("after_provider_response", ({ status, headers }) => {
      if (owner) trace?.response(status, headers);
    });

    pi.on("message_update", ({ message, assistantMessageEvent: event }) => {
      if (event.type === "text_delta" || event.type === "thinking_delta") {
        bridge?.emit({ kind: "message_delta", messageId: String(message.timestamp),
          channel: event.type === "text_delta" ? "text" : "thinking", delta: event.delta });
      }
    });
    pi.on("message_end", ({ message }) => {
      if (!owner) return;
      if (message.role === "system") {
        measurement = undefined;
        return;
      }
      if (message.role === "assistant") {
        trace?.finish(message);
        if (message.errorMessage === undefined && message.stopReason !== "error" && message.stopReason !== "aborted") {
          if (message.usage.totalTokens > 0) {
            measurement = published?.prompt ? { prompt: published.prompt, response: identity(message) } : undefined;
          }
          telemetry.record(message.usage);
        }
      }
      messages.push(message);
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
      if (!bridge) return;
      const text = toolText(result);
      bridge?.emit({ kind: "tool_end", toolCallId, isError, exitCode: result.details?.exitCode ?? null,
        totalLines: result.details?.truncation?.totalLines ?? (text ? text.trimEnd().split("\n").length : 0),
        preview: text.slice(0, 500) });
    });
    pi.on("agent_start", (_, ctx) => status(ctx, true));
    pi.on("agent_end", (_, ctx) => status(ctx, false));
    pi.on("session_shutdown", async () => {
      owner = undefined;
      trace = undefined;
      await bridge?.close();
      bridge = undefined;
    });
  };
}

export default createShePiExtension();
