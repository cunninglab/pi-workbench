import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { parseSessionId, resolveLiveSocketDir, type SessionOwnerKind } from "../../protocol/src/index.ts";
import { startBridge } from "./bridge.ts";
import { buildFreehandSystemPrompt, validateAndNormalizeTranscript } from "./transcript.ts";

export interface ShePiExtensionOptions {
  readonly transcriptPath?: string;
  readonly runtimeDir?: string;
  readonly enableBridge?: boolean;
  readonly ownerKind?: SessionOwnerKind;
}

const overrideType = "she_pi_transcript_override";

interface Transcript {
  syncedRawCount: number;
  messages: AgentMessage[];
}

function stitch(raw: AgentMessage[], override?: Transcript): AgentMessage[] {
  return override ? override.messages.concat(raw.slice(override.syncedRawCount)) : raw;
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function parseTranscript(text: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("transcript.json could not be parsed");
  }
  if (!Array.isArray(parsed)) throw new Error("Transcript must be a JSON array");
  return parsed;
}

function toolText(result: { content?: { text?: string }[] }): string {
  return result.content?.map(block => block.text ?? "").join("") ?? "";
}

export function createShePiExtension(options: ShePiExtensionOptions = {}): ExtensionFactory {
  return (pi) => {
    let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
    let transcriptPath: string;
    let lastWrittenHash: string | undefined;
    let override: Transcript | undefined;
    let syncedRawCount = 0;
    let messages: AgentMessage[] = [];
    const toolOutput = new Map<string, string>();

    function reload(ctx: ExtensionContext) {
      lastWrittenHash = undefined;
      toolOutput.clear();
      const sm = ctx.sessionManager;
      const saved = sm.getBranch().findLast(entry => entry.type === "custom" && entry.customType === overrideType);
      override = saved?.type === "custom" ? saved.data as Transcript : undefined;
      const raw = sm.buildSessionProjection().messages;
      if (override && raw.length < override.syncedRawCount) override = undefined;
      messages = stitch(raw, override);
      syncedRawCount = raw.length;
    }

    function resync(ctx: ExtensionContext) {
      const beforeLen = messages.length;
      reload(ctx);
      bridge?.emit({ kind: "context_edited", status: "adopted", beforeLen, afterLen: messages.length, messages });
    }
    pi.on("session_tree", (_, ctx) => resync(ctx));
    pi.on("session_compact", (_, ctx) => resync(ctx));

    function status(ctx: ExtensionContext, isStreaming = !ctx.isIdle()) {
      bridge?.emit({ kind: "status", isStreaming, model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "",
        thinkingLevel: pi.getThinkingLevel() });
    }

    pi.on("session_start", async (_, ctx) => {
      pi.setActiveTools(["bash"]);
      await bridge?.close();
      const sm = ctx.sessionManager;
      const id = parseSessionId(sm.getSessionId());
      const runtime = options.runtimeDir ?? path.dirname(resolveLiveSocketDir());
      transcriptPath = options.transcriptPath ?? path.join(runtime, "sessions", id, "transcript.json");
      fs.mkdirSync(path.dirname(transcriptPath), { recursive: true, mode: 0o700 });
      reload(ctx);

      if (options.enableBridge === false) return;
      bridge = await startBridge({
        runtimeDir: options.runtimeDir,
        getSession: () => ({
          id, cwd: ctx.cwd, name: sm.getSessionName() ?? id,
          ownerKind: options.ownerKind ?? "tui-attached",
          sessionFile: sm.getSessionFile() ?? "", transcriptPath,
          model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "", thinkingLevel: pi.getThinkingLevel(),
          isStreaming: !ctx.isIdle(), updatedAt: Date.now(), pid: process.pid,
        }),
        getMessages: () => messages,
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

    pi.on("before_agent_start", () => {
      pi.setActiveTools(["bash"]);
      return { systemPrompt: buildFreehandSystemPrompt(transcriptPath) };
    });

    // Only context writes the file. A bash edit can arrive before the turn ends.
    pi.on("context", ({ messages: raw }, ctx) => {
      if (override && raw.length < override.syncedRawCount) {
        override = undefined;
        lastWrittenHash = undefined;
      }
      const previousCount = syncedRawCount;
      messages = stitch(raw, override);
      syncedRawCount = raw.length;
      let note: string | undefined;
      const disk = lastWrittenHash && fs.existsSync(transcriptPath)
        ? fs.readFileSync(transcriptPath, "utf8") : undefined;
      if (disk !== undefined && hash(disk) !== lastWrittenHash) {
        const beforeLen = messages.length;
        try {
          messages = validateAndNormalizeTranscript(parseTranscript(disk).concat(raw.slice(previousCount)), ctx.cwd);
        } catch (error) {
          note = `Transcript edit rejected. ${error instanceof Error ? error.message : String(error)}`;
        }
        if (!note) {
          override = { syncedRawCount, messages };
          pi.appendEntry(overrideType, override);
        }
        bridge?.emit({ kind: "context_edited", beforeLen, afterLen: messages.length,
          status: note ? "rejected" : "adopted", note, messages: note ? undefined : messages });
      }
      const text = JSON.stringify(messages, null, 2);
      fs.writeFileSync(transcriptPath, text, { mode: 0o600 });
      lastWrittenHash = hash(text);
      if (note) return { messages: [...messages, { role: "user", content: note, timestamp: Date.now() }] };
      if (override) return { messages };
    });

    pi.on("before_provider_request", ({ payload }) => {
      if (!payload || typeof payload !== "object" || !("tools" in payload) || !Array.isArray(payload.tools)) return;
      const tools = payload.tools.filter(tool => (tool?.function?.name ?? tool?.name) === "bash");
      if (tools.length !== payload.tools.length) return { ...payload, tools };
    });

    pi.on("message_update", ({ message, assistantMessageEvent: event }) => {
      if (event.type === "text_delta" || event.type === "thinking_delta") {
        bridge?.emit({ kind: "message_delta", messageId: String(message.timestamp),
          channel: event.type === "text_delta" ? "text" : "thinking", delta: event.delta });
      }
    });
    pi.on("message_end", ({ message }) => {
      if (!bridge) return;
      messages = [...messages, message];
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
    pi.on("agent_end", (_, ctx) => status(ctx, false));
    pi.on("session_shutdown", async () => {
      await bridge?.close();
      bridge = undefined;
    });
  };
}

export default createShePiExtension();
