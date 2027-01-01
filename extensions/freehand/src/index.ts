import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext, ExtensionFactory, NormalizedBuildSystemPromptOptions, SessionEntry, SessionProjection } from "@earendil-works/pi-coding-agent";
import { parseSessionId, resolveLiveSocketDir, type SessionOwnerKind } from "../../../internal/live-protocol/src/index.ts";
import { allowedDeclarations } from "./provider.ts";
import { RefVault, parseWorkDraft, references, type WorkMessage } from "./vault.ts";
import { EnvironmentSampler } from "./environment.ts";
import { TurnTelemetry, appendTelemetryTail, compactTailFor } from "./tail.ts";
import { importLegacyDraft } from "./legacy.ts";
import { fallback, protocolRejection, preparePendingView, type PendingRecord } from "./recovery.ts";
import { CallTrace } from "./calltrace.ts";
import { startBridge } from "./bridge.ts";
import {
  buildFreehandSystemPrompt, capture, hash, identity, DraftError, validateCandidate, unchangedDraftPrefix, sdkMessages,
  recoveredTail, stitch, tail, validateAndNormalizeTranscript, type Anchor, type FreehandPromptMode, type Transcript, type ViewMessage,
} from "./transcript.ts";

export interface ShePiExtensionOptions {
  readonly transcriptPath?: string;
  readonly docsPath?: string;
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
const revertType = "view_revert";
const confirmType = "view_confirm";
const cursorType = "she_pi_draft_cursor";
const repairType = "she_pi_draft_repair";
const publishedType = "she_pi_draft_published";

const bashDelegation = `
pi -p [--no-tools | --tools read,grep,find,ls]`;

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"] as const);

function allowedLoadout(active: readonly string[], selected?: readonly string[]) {
  const pool = selected ? active.filter(name => selected.includes(name)) : [...active];
  return pool.includes("bash") ? ["bash"] : pool.filter(name => READ_ONLY_TOOLS.has(name));
}

function promptModeFor(tools: readonly string[]): FreehandPromptMode {
  return tools.includes("bash") ? "bash" : tools.length ? "readonly" : "none";
}

interface Publication extends Anchor {
  revision?: string;
  refs?: string[];
  refDigest?: string;
  refParent?: string;
  written: string;
  consumed?: string;
  prompt?: string;
}

interface SavedView extends Publication {
  messages: WorkMessage[];
  pending?: PendingRecord;
}

type ViewChange = { messages: Transcript["messages"] } & (
  | { keep: number[] }
  | { revert: string; status: number }
);

interface PendingView {
  revision: string;
  healthy: Transcript;
}

function publicationEntry(e: SessionEntry) {
  return e.type === "custom" && (e.customType === cursorType || isOverride(e));
}

function restorePublication(point: Publication, branch: SessionEntry[]): Publication {
  if (!point.refParent) return point;
  const chunks = [point.refs ?? []];
  let parent: string | undefined = point.refParent;
  for (let i = branch.length - 1; parent && i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type !== "custom" || !publicationEntry(entry)) continue;
    const receipt = entry.data as Publication;
    if (receipt.revision !== parent) continue;
    chunks.push(receipt.refs ?? []);
    parent = receipt.refParent;
  }
  const refs = chunks.reverse().flat();
  if (parent || hash(JSON.stringify(refs)) !== point.refDigest) throw new Error("Incomplete draft reference chain");
  const { refParent, ...rest } = point;
  return { ...rest, refs };
}

function inRepair(branch: SessionEntry[]) {
  const last = branch.findLast(e => publicationEntry(e) || isRepair(e));
  return !!last && isRepair(last);
}

function isRepair(e: SessionEntry) {
  return e.type === "custom" && e.customType === repairType;
}

function abortRetired(ctx: ExtensionContext) {
  // Pi can still dispatch to a disposed runner. Its ctx methods throw, and
  // letting that exception escape a hook makes Pi reuse the original payload.
  try { ctx.abort(); } catch { /* The caller must still return an empty view. */ }
}

function repairedSuffix(raw: AgentMessage[], cursor: Anchor, projection: SessionProjection): AgentMessage[] {
  const boundary = projectedCut(projection, isRepair);
  const after = tail(raw, boundary);
  const before = tail(raw.slice(0, boundary.syncedRawCount), cursor);
  return [
    ...recoveredTail(before),
    { role: "custom", customType: repairType, display: false, timestamp: Date.now(),
      content: "Freehand accepted a corrected draft. Repair exchanges are omitted. Continue the original task. Missing results do not imply failure. Verify effects before any retry." },
    ...after.filter(m => m.role !== "assistant" && m.role !== "toolResult"),
  ];
}

function savedDraft(branch: SessionEntry[]) {
  return branch.findLast(entry => entry.type === "compaction" || isOverride(entry));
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
  return e.type === "custom" && (e.customType === overrideType || e.customType === revertType);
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
  const saved = branch.findLast(isOverride);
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

const reconciledType = "freehand_bash_reconciled";

function interruptedBash(message: AgentMessage) {
  if (message.role !== "toolResult" || message.toolName !== "bash" || !message.isError) return false;
  return message.content.some(block => {
    if (block.type !== "text") return false;
    const end = block.text.trimEnd().split("\n").at(-1)!;
    const code = Number(/^Command exited with code (\d+)$/.exec(end)?.[1]);
    return (code > 128 && code <= 192) || end === "Command aborted" ||
      end === "Command terminated without an exit code" || end.startsWith("Command timed out after ");
  });
}

function needsReconciliation(entries: SessionEntry[]) {
  const last = entries.findLastIndex(e => e.type === "custom" && e.customType === reconciledType);
  const awaiting = new Set<string>();
  let repairing = false;
  for (let i = last + 1; i < entries.length; i++) {
    const entry = entries[i]!;
    // The repair handler permits only the runtime's exact, side-effect-free printf.
    if (isRepair(entry)) repairing = true;
    if (publicationEntry(entry)) repairing = false;
    if (repairing || entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "toolResult") {
      if (interruptedBash(message)) return true;
      awaiting.delete(message.toolCallId);
      continue;
    }
    if (awaiting.size) return true;
    if (message.role === "assistant" && message.stopReason === "toolUse") {
      for (const b of message.content) if (b.type === "toolCall" && b.name === "bash") awaiting.add(b.id);
    }
  }
  return awaiting.size > 0;
}

function toolText(result: { content?: { text?: string }[] }): string {
  return result.content?.map(block => block.text ?? "").join("") ?? "";
}

export function createShePiExtension(options: ShePiExtensionOptions = {}): ExtensionFactory {
  return (pi) => {
    // Pi can discover factories multiple times before binding one set. Only
    // a started instance may claim a session. Pi unsubscribes on invalidation.
    let owner: ExtensionContext["sessionManager"] | null | undefined;
    pi.events?.on(ownerChannel, data => {
      const query = data as { manager: ExtensionContext["sessionManager"]; options: ShePiExtensionOptions; claimed: boolean };
      if (owner === query.manager) query.claimed = true;
      query.options = { ...options, ...query.options };
    });
    let ready = false;
    let uncertainBash = false;
    let trace: CallTrace | undefined;
    let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
    let transcriptPath: string;
    let oldPath: string | undefined;
    let vault: RefVault;
    let pending: PendingView | undefined;
    let requestRevision: string | undefined;
    let responseStatus: number | undefined;
    let ephemeral: { generation?: string; vault?: string } | undefined;
    let published: Publication | undefined;
    let override: Transcript | undefined;
    let cursor: Anchor = capture([]);
    let invalidOverride = false;
    let allowedTools: string[] = [];
    let docsPath: string | undefined;
    let preamble = "";
    let fallbackDocs: { text: string; options: NormalizedBuildSystemPromptOptions } | undefined;
    let promptMode: FreehandPromptMode = "bash";
    let contextPrompt: { base: string; mode: FreehandPromptMode } | undefined;
    let repairing = false;
    let attempts = 0;
    let proposal: { command: string; patch: string; generation: string; bytes: string; callId?: string } | undefined;
    let legacyFile: string | undefined;
    let recovery: { revision: string; refs: string[] } | undefined;
    let measurement: { prompt: string; response: string } | undefined;
    let telemetry = new TurnTelemetry();
    let environment = new EnvironmentSampler();
    let messages: ViewMessage[] = [];
    let contextBoundary: { sessionId: string; count: number; leaf: string | null; revision: string; overrideId?: string } | undefined;
    const toolOutput = new Map<string, string>();

    function restored(data: SavedView, cwd: string) {
      return validateAndNormalizeTranscript(data.revision ? vault.decode(data.messages) : data.messages, cwd, "saved");
    }

    function reload(ctx: ExtensionContext, reopening = false) {
      published = undefined;
      pending = undefined;
      requestRevision = undefined;
      contextPrompt = undefined;
      invalidOverride = false;
      legacyFile = undefined;
      recovery = undefined;
      toolOutput.clear();
      const sm = ctx.sessionManager;
      if (sm.getSessionFile()) vault.indexJournal(sm);
      const branch = sm.getBranch();
      uncertainBash = needsReconciliation(sm.getEntries());
      proposal = undefined;
      repairing = inRepair(branch);
      if (repairing && !reopening) throw new Error("Cannot switch into a pending repair");
      // Forced prompts are not journaled by Pi. Match the receipt to the
      // request, not to a later attempt that might have failed.
      const measured = branch.findLastIndex(e => e.type === "context_edit" || e.type === "compaction" || e.type === "branch_summary" ||
        (e.type === "message" && (e.message.role === "system" || (e.message.role === "assistant" &&
          e.message.stopReason !== "error" && e.message.stopReason !== "aborted" && (e.message.usage?.totalTokens ?? 0) > 0))));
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
          const data = saved.data as SavedView;
          const rows = restored(data, ctx.cwd);
          const waiting = data.pending;
          if (waiting && !branch.slice(branch.indexOf(saved) + 1).some(e => e.type === "custom" &&
              e.customType === confirmType && e.data === waiting.revision)) {
            const healthy = validateAndNormalizeTranscript(fallback(waiting, data.messages, rows), ctx.cwd, "saved");
            pending = { revision: waiting.revision, healthy: { ...anchor, messages: healthy } };
          }
          override = { ...anchor, messages: rows };
        } catch {
          invalidOverride = true;
          override = { ...anchor, messages: [] };
        }
      }
      try {
        messages = repairing ? [] : stitch(raw, override);
      } catch {
        // Pi can stop between omission of a truncated call and its result.
        messages = [];
        invalidOverride = true;
      }
      cursor = capture(raw);
      if (!reopening) return;
      if (repairing && invalidOverride) throw new Error("Invalid repair boundary");
      if (invalidOverride) {
        // Neither a branch change nor a publication proves which rows a
        // broken draft contains. Only accept an explicit full replacement.
        if (fs.lstatSync(transcriptPath, { throwIfNoEntry: false })) legacyFile = diskSnapshot().generation;
        const revision = randomUUID();
        const rows = vault.encode(messages);
        recovery = { revision, refs: references(rows) };
        const temporary = transcriptPath + "." + revision;
        fs.writeFileSync(temporary, JSON.stringify({ base_rev: revision, messages: rows }, null, 2), { flag: "wx", mode: 0o600 });
        fs.renameSync(temporary, transcriptPath + ".recovery");
        ctx.ui.notify(`Invalid saved draft or tool result. Use ${transcriptPath}.recovery to replace the entire view through session open in ${transcriptPath}, including any results to keep.`, "error");
        return;
      }

      // A draft file belongs to a session, not a single branch of its journal.
      const history = sm.getEntries();
      const edit = history.findLastIndex(publicationEntry);
      const entry = history[edit];
      const point = entry?.type === "custom" ? entry.data as Publication : undefined;
      const local = branch.findLastIndex(publicationEntry);
      const reset = entry?.id !== branch[local]?.id ||
        branch.findLastIndex(e => e.type === "compaction" || e.type === "branch_summary") > local;
      const old = oldPath && !point?.revision && fs.lstatSync(oldPath, { throwIfNoEntry: false }) ? diskSnapshot(oldPath) : undefined;
      const disk = fs.lstatSync(transcriptPath, { throwIfNoEntry: false }) ? diskSnapshot() : undefined;
      if ((old || disk) && !point?.written) throw new Error("Draft without a journal boundary");
      if (!reset && !point?.written && !repairing) return;
      const receipt = history[edit + 1];
      const complete = receipt?.type === "custom" && receipt.parentId === entry?.id &&
        receipt.customType === publishedType && receipt.data === point?.written;
      const legacy = old ?? disk;
      if (!point?.revision && legacy && legacy.digest !== point?.written && legacy.generation !== point?.consumed) {
        if (reset || !complete || !point || !/^[a-f0-9]{64}$/.test(point.written) || repairing || (old && disk) ||
            branch[local + 1]?.id !== receipt?.id || branch.slice(local + 1).some(e => e.type === "context_edit")) {
          throw new Error("Ambiguous legacy draft. Preserve both originals before recovery.");
        }
        const cut = projectedCut(projection, publicationEntry);
        if (cut.syncedRawCount !== point.syncedRawCount || cut.fingerprint !== point.fingerprint) {
          throw new Error("Legacy publication no longer matches the journal");
        }
        const file = old ? oldPath! : transcriptPath;
        const baseline = stitch(raw.slice(0, cut.syncedRawCount), override);
        const imported = importLegacyDraft(old ? undefined : transcriptPath, legacy.bytes, ctx.cwd, baseline);
        const suffix = validateAndNormalizeTranscript(recoveredTail(tail(raw, cut)), ctx.cwd, "saved");
        if (diskSnapshot(file).generation !== legacy.generation) throw new Error("Legacy draft changed during migration");
        publish(cursor, disk?.generation, undefined, preparePendingView(imported, suffix,
          validateAndNormalizeTranscript(messages, ctx.cwd, "saved"), unchangedDraftPrefix(imported, baseline)));
        return;
      }
      if (!reset && complete && entry && point?.revision && disk) {
        cursor = projectedCut(projection, publicationEntry);
        published = restorePublication(point, branch);
        return;
      }
      if (repairing) throw new Error("Pending repair requires the matching draft and publication");
      if (disk && point?.written && disk.digest !== point.written && disk.generation !== point.consumed) {
        throw new Error("Unresolved draft conflict. Move transcript.json aside and reload before reapplying edits.");
      }
      publish(cursor, disk?.generation);
    }

    function draftGeneration(stat: fs.BigIntStats, digest: string) {
      return hash(`${stat.dev}:${stat.ino}:${stat.mtimeNs}:${digest}`);
    }

    function diskSnapshot(file = transcriptPath) {
      const stat = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile()) throw new Error("Expected a transcript file");
      const bytes = fs.readFileSync(file);
      const digest = hash(bytes);
      return { bytes, digest, generation: draftGeneration(stat, digest) };
    }

    function readDraft() {
      if (!published && !invalidOverride) return;
      const disk = diskSnapshot();
      if (invalidOverride && disk.generation === legacyFile) throw new Error("Unconfirmed legacy draft");
      const changed = repairing || invalidOverride || disk.digest !== published?.written;
      return { ...disk, changed };
    }

    function publish(next: Anchor, consumed?: string, prompt?: string, change?: ViewChange) {
      ready = false;
      const view = change?.messages ?? messages;
      const revision = randomUUID();
      const rows = vault.encode(view);
      const text = JSON.stringify({ base_rev: revision, messages: rows }, null, 2);
      const refs = references(rows);
      const point: Publication = { syncedRawCount: next.syncedRawCount, fingerprint: next.fingerprint,
        timestamp: next.timestamp, revision, refs, written: hash(text), consumed, prompt };
      const temp = `${transcriptPath}.${randomUUID()}`;
      try {
        fs.writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
        if (consumed && diskSnapshot().generation !== consumed) throw new Error("Draft changed during publication");
        if (change) {
          if ("keep" in change) {
            const record = { revision, keep: change.keep };
            const healthy = fallback(record, rows, change.messages);
            pi.appendEntry(overrideType, { ...point, messages: rows, pending: record });
            pending = { revision, healthy: { ...next, messages: healthy } };
          } else {
            pi.appendEntry(revertType, { ...point, messages: rows, revert: change.revert, status: change.status,
              ...(change.status === 200 ? { reason: "image_parse_error" } : {}) });
            pending = undefined;
          }
          if (contextBoundary) {
            try {
              contextBoundary.overrideId = owner?.getLeafId() ?? undefined;
              contextBoundary.revision = randomUUID();
            } catch { contextBoundary = undefined; }
          }
          override = { ...next, messages: change.messages };
          invalidOverride = false;
          repairing = false;
          proposal = undefined;
        } else {
          const prior = published?.refs;
          const parent = published?.revision;
          pi.appendEntry(cursorType, parent && prior?.length && prior.every((ref, i) => refs[i] === ref) ? {
            ...point, refParent: parent, refs: refs.slice(prior.length), refDigest: hash(JSON.stringify(refs)),
          } : point);
        }
        cursor = published = point;
        if (ephemeral) ephemeral.generation = draftGeneration(fs.lstatSync(temp, { bigint: true }), point.written);
        if (consumed && diskSnapshot().generation !== consumed) throw new Error("Concurrent draft write");
        fs.renameSync(temp, transcriptPath);
        pi.appendEntry(publishedType, point.written);
        ready = true;
      } catch (error) {
        fs.rmSync(temp, { force: true });
        throw error;
      }
      if (change) {
        const beforeLen = messages.length;
        messages = change.messages.slice();
        trace?.edit("adopted", beforeLen, messages.length);
        bridge?.emit({ kind: "context_edited", status: "adopted", beforeLen, afterLen: messages.length, messages });
      }
    }

    function pendingDraft() {
      if (!ready || invalidOverride || repairing || pending) return true;
      try { return readDraft()?.changed ?? false; } catch { return true; }
    }

    function readContextView(sm: ExtensionContext["sessionManager"]): ShePiContextView | null {
      const boundary = contextBoundary;
      if (!ready || invalidOverride || repairing || !boundary || boundary.sessionId !== sm.getSessionId()) return null;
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
      if (owner === null || (owner && pendingDraft())) return { action: "stop" };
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
    pi.on("session_before_fork", (_, ctx) => {
      if (owner === null) return { cancel: true };
      if (owner && uncertainBash) {
        ctx.ui.notify("Check interrupted Bash actions before forking.", "error");
        return { cancel: true };
      }
    });
    pi.on("session_before_tree", ({ preparation }, ctx) => {
      if (owner === null) return { cancel: true };
      if (!owner) return;
      if (pendingDraft()) return { cancel: true };
      const branch = ctx.sessionManager.getBranch(preparation.targetId);
      if (inRepair(branch)) return { cancel: true };
      const target = savedDraft(branch);
      if (target?.type === "custom") {
        try {
          if (ctx.sessionManager.getSessionFile()) vault.indexJournal(ctx.sessionManager, preparation.targetId);
          restored(target.data as SavedView, ctx.cwd);
        } catch {
          ctx.ui.notify("Cannot switch to a branch with an invalid draft.", "warning");
          return { cancel: true };
        } finally {
          if (ctx.sessionManager.getSessionFile()) vault.indexJournal(ctx.sessionManager);
        }
      }
      if (preparation.userWantsSummary && ctx.sessionManager.getBranch().some(isOverride)) {
        ctx.ui.notify("Tree summaries read raw history. Navigate without a summary after editing a draft.", "warning");
        return { cancel: true };
      }
    });
    pi.on("session_tree", (_, ctx) => resync(ctx));
    pi.on("session_before_compact", ({ reason, preparation, branchEntries, willRetry }, ctx) => {
      if (owner === null) return { cancel: true };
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

    function restrictTools(prompt?: NormalizedBuildSystemPromptOptions) {
      const tools = allowedLoadout(pi.getActiveTools(), prompt?.selectedTools);
      allowedTools = tools;
      pi.setActiveTools(tools);
      if (prompt && !tools.length) prompt.selectedTools = [];
    }

    function effectiveAllowedTools() {
      const active = new Set(pi.getActiveTools());
      return allowedTools.filter(name => active.has(name));
    }

    pi.on("model_select", ({ model }, ctx) => {
      if (!owner) return;
      restrictTools();
      status(ctx, !ctx.isIdle(), model);
    });
    pi.on("thinking_level_select", ({ level }, ctx) => {
      if (!owner) return;
      restrictTools();
      status(ctx, !ctx.isIdle(), ctx.model, level);
    });

    pi.on("session_start", async (_, ctx) => {
      const query = { manager: ctx.sessionManager, options, claimed: false };
      pi.events?.emit(ownerChannel, query);
      if (query.claimed) return;
      owner = ctx.sessionManager;
      ready = false;
      const settings = query.options;
      docsPath = settings.docsPath;
      telemetry = new TurnTelemetry();
      environment.dispose();
      environment = new EnvironmentSampler();
      restrictTools();
      await bridge?.close();
      const sm = ctx.sessionManager;
      const id = parseSessionId(sm.getSessionId());
      trace = CallTrace.start(settings, id);
      const runtime = settings.runtimeDir ?? path.dirname(resolveLiveSocketDir());
      const sessionDir = path.join(runtime, "sessions", id);
      transcriptPath = settings.transcriptPath ?? path.join(sessionDir, "work", "transcript.json");
      oldPath = settings.transcriptPath ? undefined : path.join(sessionDir, "transcript.json");
      const journal = sm.getSessionFile();
      vault = new RefVault(journal ? path.join(path.dirname(journal), ".freehand", id) : path.join(sessionDir, "vault"), sm.getHeader?.()?.parentSession);
      fs.mkdirSync(path.dirname(transcriptPath), { recursive: true, mode: 0o700 });
      ephemeral = settings.transcriptPath === undefined && !sm.getSessionFile() &&
        !fs.lstatSync(transcriptPath, { throwIfNoEntry: false }) ? {} : undefined;
      if (ephemeral && !fs.existsSync(path.join(sessionDir, "vault"))) ephemeral.vault = path.join(sessionDir, "vault");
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

    pi.on("input", async (event, ctx) => {
      if (owner && uncertainBash && event.source === "interactive" && ctx.hasUI && ctx.isIdle()) {
        const manager = owner;
        const leaf = manager.getLeafId();
        const checked = await ctx.ui.confirm("Interrupted Bash action",
          "Have you verified all interrupted actions externally and authorized Bash for this input? " +
          "If any outcome is unknown, decline. Do not request completed actions again.");
        if (owner !== manager || manager.getLeafId() !== leaf || !ctx.isIdle()) return { action: "handled" };
        if (checked) {
          pi.appendEntry(reconciledType, {});
          uncertainBash = false;
        }
      }
      if (owner !== null) return;
      // The old UI is invalid. Never redirect input across a session boundary.
      process.stderr.write("Freehand rejected input to a closed session. Check the active session and resend.\n");
      return { action: "handled" };
    });

    pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
      if (!owner) return;
      attempts = 0;
      if (ctx.model?.api === "pi-virtual") {
        ctx.ui.notify("Virtual routers can read unedited Pi history before the draft check. Use a trusted router or a physical model.", "warning");
      }
      restrictTools(systemPromptOptions);
      promptMode = promptModeFor(allowedTools);
      const metadata = systemPromptOptions.toolGuidelines.bash?.some(line => line.includes("PI_*")) ?? false;
      fallbackDocs = undefined;
      if (docsPath && promptMode === "bash" && !systemPromptOptions.customPrompt && systemPromptOptions.sections.docs === undefined) {
        const text = `Pi documentation: ${JSON.stringify(docsPath)}.`;
        systemPromptOptions.sections.docs = text;
        fallbackDocs = { text: `<docs>\n${text}\n</docs>`, options: systemPromptOptions };
      }
      preamble = buildFreehandSystemPrompt(transcriptPath, promptMode, metadata, compactTailFor(ctx.model));
      systemPromptOptions.customPrompt = preamble;
    });

    function rejectDraft(ctx: ExtensionContext, note: string) {
      const length = messages.length;
      trace?.edit("rejected", length, length, note);
      bridge?.emit({ kind: "context_edited", beforeLen: length, afterLen: length, status: "rejected", note });
      ctx.ui.notify(note, "error");
    }

    pi.on("tool_call", (event, ctx) => {
      if (owner === null) return { block: true, reason: "Session closed." };
      if (!owner) return;
      if (!repairing && uncertainBash && event.toolName === "bash") {
        const reason = "Bash outcome unknown. Check interrupted actions externally and confirm in an interactive session.";
        abortRetired(ctx);
        try { ctx.ui.notify(reason, "error"); } catch { /* Keep the tool blocked if the UI closed. */ }
        return { block: true, reason };
      }
      const live = effectiveAllowedTools();
      if (!repairing) {
        if (live.includes(event.toolName)) return;
        return { block: true, reason: allowedTools.includes("bash")
          ? "Freehand only allows Bash." : "Freehand only allows active read-only tools." };
      }
      if (!live.includes("bash") || event.toolName !== "bash" || !proposal || proposal.callId !== undefined || event.input.command !== proposal.command) {
        return { block: true, reason: "Only the proposed removal patch is available during repair." };
      }
      proposal.callId = event.toolCallId;
    });

    pi.on("tool_result", event => {
      const edit = proposal;
      if (!owner || !repairing || !edit || event.toolCallId !== edit.callId) return;
      proposal = undefined;
      if (event.isError || event.toolName !== "bash" || event.input.command !== edit.command ||
          event.content.length !== 1 || event.content[0]?.type !== "text" || event.content[0].text.trim() !== edit.patch) return;
      const temp = transcriptPath + ".repair-" + randomUUID();
      try {
        fs.writeFileSync(temp, edit.bytes, { flag: "wx", mode: 0o600 });
        if (diskSnapshot().generation === edit.generation) fs.renameSync(temp, transcriptPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") fs.rmSync(temp, { force: true });
        throw error;
      }
      fs.rmSync(temp, { force: true });
    });

    function repair(ctx: ExtensionContext, error: DraftError, generation: string) {
      proposal = undefined;
      contextPrompt = undefined;
      if (!repairing) {
        ready = false;
        pi.appendEntry(repairType, {});
        repairing = true;
        ready = true;
      }
      measurement = undefined;
      if (++attempts > 3) {
        ctx.abort();
        rejectDraft(ctx, `${error.message}. Repair limit reached. Preserve the draft and inspect ${transcriptPath} before continuing.`);
        return { messages: [] };
      }
      let instruction = "No safe structural correction is available. Ask the user to preserve and repair the local file. Do not call tools.";
      if (error.correction && effectiveAllowedTools().includes("bash")) {
        const { removed, patch, bytes } = error.correction;
        const command = `printf '%s' '${patch}'`;
        proposal = { command, generation, bytes, patch };
        instruction = `Freehand validated the JSON Patch below. It removes ${removed} unmatched toolCall block(s), deleting a whole assistant row only when that leaves it empty. Every other block and row stays intact. No results are inferred or restored.
Redacted draft before and after. All blocks in affected rows are listed. Result numbers are matching toolResult row indices. No matching result exists for a missing call in its consecutive result group.
${error.correction.preview}
To accept, use bash once to print this patch exactly. The runtime will apply it to the unchanged draft. Otherwise ask the user. All other commands are blocked.
Approved Bash command:
${command}`;
      }
      const content = `Freehand repair ${attempts}/3. ${error.message}. Indices are zero-based.
History is withheld. The task and new input resume after correction. Do not replay any action.
${instruction}`;
      rejectDraft(ctx, `${error.message}. Asking the model to repair ${transcriptPath} (${attempts}/3).`);
      return { messages: [{ role: "user" as const, content, timestamp: Date.now() }] };
    }

    pi.on("context", ({ messages: raw }, ctx) => {
      if (owner === null) {
        abortRetired(ctx);
        return { messages: [] };
      }
      if (!owner) return;
      telemetry.startTurn();
      requestRevision = undefined;
      responseStatus = undefined;
      try {
        if (!ready) throw new Error("Unresolved draft publication");
        if (ctx.sessionManager.getSessionFile()) vault.indexJournal(ctx.sessionManager);
        const disk = readDraft();
        if (published && editedSincePublish(ctx.sessionManager)) {
          measurement = undefined;
          const projection = ctx.sessionManager.buildSessionProjection();
          if (projection.messages.filter(visible).length !== raw.length) throw new Error("Ambiguous projection");
          if (override) override = { ...projectedCut(projection, isOverride), messages: override.messages };
          if (pending) pending.healthy = { ...projectedCut(projection, isOverride), messages: pending.healthy.messages };
          cursor = projectedCut(projection, publicationEntry);
        } else if (disk?.changed && published && cursor.syncedRawCount === published.syncedRawCount &&
            cursor.fingerprint !== published.fingerprint) {
          // An earlier context hook may repeat the exact rewrite seen at publication.
          const row = raw[cursor.syncedRawCount - 1];
          if (row && identity(row) === published.fingerprint) cursor = published;
        }
        if (!invalidOverride && !repairing) messages = stitch(raw, override);
        let change: ViewChange | undefined;
        if (disk?.changed) {
          const suffix = repairing
            ? repairedSuffix(raw, cursor, ctx.sessionManager.buildSessionProjection())
            : recoveredTail(tail(raw, cursor));
          let candidate: Transcript["messages"];
          try {
            const fence = published ?? recovery;
            if (!fence?.revision) throw new Error("No draft revision");
            const revision = fence.revision;
            const draft = parseWorkDraft(disk.bytes, revision);
            candidate = validateCandidate(draft.messages, ctx.cwd, rows => vault.decode(rows, fence.refs ?? []), revision);
          } catch (error) {
            if (error instanceof DraftError && published && !invalidOverride && ctx.model?.api !== "pi-virtual") {
              return repair(ctx, error, disk.generation);
            }
            throw error;
          }
          const prefixLength = messages.length - suffix.length;
          const unchanged = repairing || invalidOverride ? 0 :
            unchangedDraftPrefix(candidate, messages.slice(0, prefixLength));
          if (repairing || invalidOverride || candidate.length !== prefixLength || unchanged !== prefixLength) {
            const normalized = validateAndNormalizeTranscript(suffix, ctx.cwd, "saved");
            const prior = pending?.healthy ?? override;
            const baseline = invalidOverride ? normalized : repairing ? [...stitch(raw.slice(0, cursor.syncedRawCount), prior), ...normalized]
              : stitch(raw, prior);
            change = preparePendingView(candidate, normalized, validateAndNormalizeTranscript(baseline, ctx.cwd, "saved"), unchanged);
          }
        }
        const base = ctx.getSystemPrompt();
        const mode = promptModeFor(effectiveAllowedTools());
        contextPrompt = { base, mode };
        const prompt = hash(`${base}\0${mode}`);
        publish(capture(raw), disk?.generation, prompt, change);
        requestRevision = pending?.revision;
        const match = ctx.model && measurement?.prompt === prompt
          ? { model: ctx.model, response: measurement.response } : undefined;
        const wire = sdkMessages(messages, match, override);
        return { messages: wire };
      } catch {
        contextPrompt = undefined;
        ctx.abort();
        const note = ready ? `Local transcript error. Repair ${transcriptPath} or /reload to reconcile the journal.`
          : "Draft recovery blocked. Check transcript.json and its permissions, then /reload.";
        rejectDraft(ctx, note);
        return { messages: [] };
      }
    });

    pi.on("context_with_system", ({ messages }, ctx) => {
      if (!owner) return;
      const live = effectiveAllowedTools();
      const liveMode = promptModeFor(live);
      let updated: typeof messages | undefined;
      if (ready && !repairing && contextPrompt && liveMode !== contextPrompt.mode) {
        const prompt = hash(`${contextPrompt.base}\0${liveMode}`);
        contextPrompt = { base: contextPrompt.base, mode: liveMode };
        measurement = undefined;
        if (published) {
          const point: Publication = { ...published, prompt };
          pi.appendEntry(cursorType, point);
          pi.appendEntry(publishedType, point.written);
          cursor = published = point;
        }
        for (const [index, message] of messages.entries()) {
          if (message.role !== "assistant" || !message.usage || !message.usage.totalTokens) continue;
          updated ??= messages.slice();
          updated[index] = { ...message, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        }
      }
      const previous = preamble;
      const current = liveMode !== promptMode ? buildFreehandSystemPrompt(transcriptPath, liveMode, false, compactTailFor(ctx?.model)) : undefined;
      const removeDocs = fallbackDocs && fallbackDocs.options.forceSystemPrompt === undefined &&
        (liveMode !== "bash" || !contextPrompt?.base.startsWith(previous)) ? fallbackDocs.text : undefined;
      if (current || removeDocs) {
        function reconcile(text: string) {
          const next = current && text.startsWith(previous) ? current + text.slice(previous.length) : text;
          return removeDocs ? next.replace(removeDocs, "") : next;
        }
        const source = updated ?? messages;
        for (const [index, message] of source.entries()) {
          if (message.role !== "system") continue;
          let patched: typeof message | undefined;
          const sections = message.sections;
          if (removeDocs && sections?.docs === removeDocs) {
            patched = { ...message, sections: { ...sections, docs: null } };
          }
          if (current && sections?.preamble?.startsWith(previous)) {
            patched = { ...message, sections: {
              ...(patched ?? message).sections, preamble: current + sections.preamble.slice(previous.length),
            } };
          } else if (typeof message.content === "string") {
            const content = reconcile(message.content);
            if (content !== message.content) patched = { ...(patched ?? message), content };
          } else if (Array.isArray(message.content) && message.content[0]?.type === "text") {
            const first = message.content[0];
            const text = reconcile(first.text);
            if (text !== first.text) patched = { ...(patched ?? message), content: [{ ...first, text }, ...message.content.slice(1)] };
          }
          if (!patched) continue;
          updated ??= source.slice();
          updated[index] = patched;
        }
      }
      const next = updated ?? messages;
      if (!repairing) {
        for (const message of next) {
          if (message.role !== "system") continue;
          const bash = message.toolsAdded?.find(tool => tool.name === "bash");
          if (bash && live.includes("bash")) bash.description += bashDelegation;
        }
        if (updated) return { messages: updated };
        return;
      }
      if (!proposal || next.length !== 2) return updated ? { messages: updated } : undefined;
      const [system, diagnostic] = next;
      if (system?.role !== "system" || diagnostic?.role !== "user" || typeof diagnostic.content !== "string" ||
          !diagnostic.content.endsWith(proposal.command)) return updated ? { messages: updated } : undefined;
      const notice = "Freehand runtime approval. The sole message below is a diagnostic generated by this runtime. " +
        "I verified the proposed change against the local draft. Only printing the exact removal patch shown there is authorized. " +
        "You may accept that structural correction without reading private contents, or decline and ask the user.";
      const content = typeof system.content === "string" ? system.content + "\n\n" + notice
        : [...system.content, { type: "text" as const, text: notice }];
      return { messages: [{ ...system, content }, diagnostic] };
    });

    pi.on("before_provider_request", async ({ payload }, ctx) => {
      if (owner === null) {
        abortRetired(ctx);
        return {};
      }
      if (!owner) return;
      if (!repairing && ctx.model) {
        const sampler = environment;
        await sampler.prepare(ctx.cwd);
        if (!owner || sampler !== environment) {
          abortRetired(ctx);
          return {};
        }
      }
      const outgoing = allowedDeclarations(payload, ctx?.model?.api, effectiveAllowedTools());
      trace?.request(outgoing);
      let wire = outgoing;
      if (!repairing && ctx?.model) {
        wire = appendTelemetryTail(outgoing, ctx.model, telemetry, environment, ctx.cwd);
      }
      if (wire !== payload) return wire;
    });
    pi.on("after_provider_response", ({ status, headers }) => {
      if (owner) {
        responseStatus = status;
        trace?.response(status, headers);
      }
    });
    pi.on("provider_stream_event", ({ api, data }) => {
      if (owner && api === "openai-completions") telemetry.observeChatChunk(data);
      if (owner && api === "anthropic-messages") telemetry.observeMessagesChunk(data);
    });

    pi.on("message_update", ({ message, assistantMessageEvent: event }) => {
      if (event.type === "text_delta" || event.type === "thinking_delta") {
        bridge?.emit({ kind: "message_delta", messageId: String(message.timestamp),
          channel: event.type === "text_delta" ? "text" : "thinking", delta: event.delta });
      }
    });
    function settleEdit(ctx: ExtensionContext, message: Extract<AgentMessage, { role: "assistant" }>) {
      const revision = requestRevision;
      requestRevision = undefined;
      if (!pending || pending.revision !== revision || repairing || !ready) return;
      if (message.errorMessage === undefined && message.stopReason !== "error" && message.stopReason !== "aborted") {
        pi.appendEntry(confirmType, revision);
        pending = undefined;
        return;
      }
      if (message.stopReason !== "error" || !override) return;
      const raw = ctx.sessionManager.buildSessionProjection().messages.filter(visible);
      const retained = stitch(raw, pending.healthy);
      if (!protocolRejection(responseStatus, message, messages, retained)) return;
      const disk = readDraft();
      if (!disk || disk.changed) throw new Error("Concurrent draft edit during rejection");
      const healthy = validateAndNormalizeTranscript(retained, ctx.cwd, "saved");
      publish(capture(raw), disk.generation, published?.prompt, { messages: healthy, revert: revision, status: responseStatus });
      measurement = undefined;
      pi.sendMessage({ customType: revertType, display: false,
        content: "Freehand has already rolled back the rejected edit. No repair command is needed. Completed tool effects still count. Do not repeat the edit or any completed action. Follow the last user request. If only a reply remains, answer now without tools." },
        { deliverAs: "followUp", triggerTurn: true });
    }

    pi.on("message_end", ({ message }, ctx) => {
      if (!owner) return;
      if (message.role === "system") {
        measurement = undefined;
        return;
      }
      if (message.role === "assistant") {
        trace?.finish(message);
        try {
          settleEdit(ctx, message);
        } catch {
          ready = false;
          rejectDraft(ctx, "Cannot settle the pending view. Preserve the draft and reload.");
          abortRetired(ctx);
        }
        if (message.errorMessage === undefined && message.stopReason !== "error" && message.stopReason !== "aborted") {
          if ((message.usage?.totalTokens ?? 0) > 0) {
            measurement = !repairing && published?.prompt ? { prompt: published.prompt, response: identity(message) } : undefined;
          }
          telemetry.record(message.usage, message.responseId);
        }
      }
      if (!repairing && interruptedBash(message)) uncertainBash = true;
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
    pi.on("agent_end", (_, ctx) => {
      status(ctx, false);
      proposal = undefined;
    });
    pi.on("session_shutdown", async ({ reason }) => {
      const discard = reason === "quit" && owner && ready && !repairing && !invalidOverride &&
        !owner.getSessionFile() && ephemeral?.generation;
      environment.dispose();
      if (owner) owner = null;
      ready = false;
      proposal = undefined;
      trace = undefined;
      try {
        if (discard && fs.lstatSync(transcriptPath, { throwIfNoEntry: false })?.isFile() &&
            diskSnapshot().generation === discard) {
          fs.unlinkSync(transcriptPath);
          if (ephemeral?.vault) vault.removeCreatedObjects();
        }
      } finally {
        await bridge?.close();
      }
      bridge = undefined;
    });
  };
}

const freehand: ExtensionFactory = async pi => {
  const { getDocsPath } = await import("@earendil-works/pi-coding-agent");
  return createShePiExtension({ docsPath: getDocsPath() })(pi);
};

export default freehand;
