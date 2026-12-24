import os from "node:os";
import path from "node:path";

/** Branded session identifier validated at system boundaries. */
export type SessionId = string & { readonly __brand: "SessionId" };

const SESSION_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export function isSessionId(value: unknown): value is SessionId {
  return typeof value === "string" && SESSION_ID_RE.test(value) && !value.includes("..");
}

export function parseSessionId(value: unknown): SessionId {
  if (!isSessionId(value)) {
    throw new TypeError(`Invalid SessionId: ${String(value)}`);
  }
  return value;
}

export type SessionOwnerKind = "tui-attached" | "hub-headless" | "archived";

export interface ImageAttachment {
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly name?: string;
}

export interface SessionDescriptor {
  readonly id: SessionId;
  readonly cwd: string;
  readonly name: string;
  readonly ownerKind: SessionOwnerKind;
  readonly socketPath?: string;
  readonly sessionFile: string;
  readonly transcriptPath: string;
  readonly model: string;
  readonly thinkingLevel: string;
  readonly isStreaming: boolean;
  readonly updatedAt: number;
  readonly pid?: number;
}

/**
 * Discriminated union of events emitted over both the per-session Unix socket
 * (NDJSON) and the Hub HTTP SSE stream.
 */
export type HubEvent =
  | {
      readonly kind: "snapshot";
      readonly seq: number;
      readonly session: SessionDescriptor;
      readonly messages: readonly unknown[];
      readonly inFlight?: { messageId: string; text: string; thinking: string };
      readonly toolCommands?: Record<string, string>;
    }
  | {
      readonly kind: "message_delta";
      readonly seq: number;
      readonly messageId: string;
      readonly channel: "text" | "thinking";
      readonly delta: string;
    }
  | {
      readonly kind: "message_sealed";
      readonly seq: number;
      readonly messageId: string;
      readonly role: string;
      readonly toolName?: string;
      readonly toolCallId?: string;
      readonly content: readonly unknown[];
      readonly timestamp: number;
    }
  | {
      readonly kind: "tool_start";
      readonly seq: number;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly command: string;
    }
  | {
      readonly kind: "tool_delta";
      readonly seq: number;
      readonly toolCallId: string;
      readonly chunk: string;
    }
  | {
      readonly kind: "tool_end";
      readonly seq: number;
      readonly toolCallId: string;
      readonly isError: boolean;
      readonly exitCode: number | null;
      readonly totalLines: number;
      readonly preview?: string;
    }
  | {
      readonly kind: "context_edited";
      readonly seq: number;
      readonly beforeLen: number;
      readonly afterLen: number;
      readonly status: "adopted" | "rejected";
      readonly note?: string;
      readonly messages?: readonly unknown[];
    }
  | {
      readonly kind: "status";
      readonly seq: number;
      readonly isStreaming: boolean;
      readonly model: string;
      readonly thinkingLevel: string;
    }
  | {
      readonly kind: "error";
      readonly seq: number;
      readonly message: string;
    };

/**
 * Discriminated union of commands accepted by a live session owner
 * (forwarded by Hub or sent directly over Unix socket).
 */
export type HubCommand =
  | {
      readonly kind: "prompt";
      readonly text: string;
      readonly images?: readonly ImageAttachment[];
      readonly deliverAs?: "steer" | "followUp";
    }
  | { readonly kind: "abort" }
  | { readonly kind: "set_model"; readonly provider: string; readonly modelId: string }
  | { readonly kind: "set_thinking_level"; readonly level: ThinkingLevelValue }
  | { readonly kind: "ping" };

export type ThinkingLevelValue = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

const THINKING_LEVELS: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export type CommandResult =
  | { readonly ok: true; readonly session?: SessionDescriptor }
  | { readonly ok: false; readonly error: string };

export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ALLOWED_IMAGE_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export function parseImageAttachment(value: unknown): ParseResult<ImageAttachment> {
  if (!isRecord(value)) return { ok: false, error: "image must be an object" };
  if (typeof value.mimeType !== "string" || !ALLOWED_IMAGE_MIMES.has(value.mimeType)) {
    return { ok: false, error: `unsupported image mimeType: ${String(value.mimeType)}` };
  }
  if (typeof value.dataBase64 !== "string" || value.dataBase64.length === 0) {
    return { ok: false, error: "image dataBase64 must be a non-empty string" };
  }
  if (value.dataBase64.length > 15 * 1024 * 1024) {
    return { ok: false, error: "image exceeds 15MB base64 limit" };
  }
  const name = typeof value.name === "string" ? value.name : undefined;
  return { ok: true, value: name ? { mimeType: value.mimeType, dataBase64: value.dataBase64, name } : { mimeType: value.mimeType, dataBase64: value.dataBase64 } };
}

export function parseHubCommand(input: unknown): ParseResult<HubCommand> {
  if (!isRecord(input) || typeof input.kind !== "string") {
    return { ok: false, error: "command must be an object with string kind" };
  }
  switch (input.kind) {
    case "prompt": {
      if (typeof input.text !== "string") {
        return { ok: false, error: "prompt.text must be a string" };
      }
      let images: ImageAttachment[] | undefined;
      if (input.images !== undefined) {
        if (!Array.isArray(input.images)) {
          return { ok: false, error: "prompt.images must be an array" };
        }
        images = [];
        for (const raw of input.images) {
          const parsed = parseImageAttachment(raw);
          if (!parsed.ok) return parsed;
          images.push(parsed.value);
        }
      }
      if (input.text.trim().length === 0 && (!images || images.length === 0)) {
        return { ok: false, error: "prompt requires non-empty text or at least one image" };
      }
      const deliverAs = input.deliverAs;
      if (deliverAs !== undefined && deliverAs !== "steer" && deliverAs !== "followUp") {
        return { ok: false, error: `invalid deliverAs: ${String(deliverAs)}` };
      }
      return {
        ok: true,
        value: {
          kind: "prompt",
          text: input.text,
          ...(images ? { images } : {}),
          ...(deliverAs ? { deliverAs } : {}),
        },
      };
    }
    case "abort":
      return { ok: true, value: { kind: "abort" } };
    case "ping":
      return { ok: true, value: { kind: "ping" } };
    case "set_model": {
      if (typeof input.provider !== "string" || input.provider.trim().length === 0) {
        return { ok: false, error: "set_model.provider must be non-empty" };
      }
      if (typeof input.modelId !== "string" || input.modelId.trim().length === 0) {
        return { ok: false, error: "set_model.modelId must be non-empty" };
      }
      return { ok: true, value: { kind: "set_model", provider: input.provider, modelId: input.modelId } };
    }
    case "set_thinking_level": {
      if (typeof input.level !== "string" || !THINKING_LEVELS.has(input.level)) {
        return { ok: false, error: `invalid thinking level: ${String(input.level)}` };
      }
      return { ok: true, value: { kind: "set_thinking_level", level: input.level as ThinkingLevelValue } };
    }
    default:
      return { ok: false, error: `unknown command kind: ${input.kind}` };
  }
}

export function parseSessionDescriptor(input: unknown): ParseResult<SessionDescriptor> {
  if (!isRecord(input)) return { ok: false, error: "descriptor must be an object" };
  if (!isSessionId(input.id)) return { ok: false, error: "descriptor.id invalid" };
  if (typeof input.cwd !== "string" || input.cwd.length === 0) return { ok: false, error: "descriptor.cwd invalid" };
  if (typeof input.name !== "string") return { ok: false, error: "descriptor.name invalid" };
  if (input.ownerKind !== "tui-attached" && input.ownerKind !== "hub-headless" && input.ownerKind !== "archived") {
    return { ok: false, error: "descriptor.ownerKind invalid" };
  }
  if (typeof input.sessionFile !== "string") return { ok: false, error: "descriptor.sessionFile invalid" };
  if (typeof input.transcriptPath !== "string") return { ok: false, error: "descriptor.transcriptPath invalid" };
  if (typeof input.model !== "string") return { ok: false, error: "descriptor.model invalid" };
  if (typeof input.thinkingLevel !== "string") return { ok: false, error: "descriptor.thinkingLevel invalid" };
  if (typeof input.isStreaming !== "boolean") return { ok: false, error: "descriptor.isStreaming invalid" };
  if (typeof input.updatedAt !== "number" || !Number.isFinite(input.updatedAt)) {
    return { ok: false, error: "descriptor.updatedAt invalid" };
  }
  const socketPath = typeof input.socketPath === "string" ? input.socketPath : undefined;
  const pid = typeof input.pid === "number" && Number.isInteger(input.pid) ? input.pid : undefined;
  return {
    ok: true,
    value: {
      id: input.id,
      cwd: input.cwd,
      name: input.name,
      ownerKind: input.ownerKind,
      ...(socketPath ? { socketPath } : {}),
      sessionFile: input.sessionFile,
      transcriptPath: input.transcriptPath,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      isStreaming: input.isStreaming,
      updatedAt: input.updatedAt,
      ...(pid !== undefined ? { pid } : {}),
    },
  };
}

/**
 * Resolve the local runtime socket directory for live session bridges.
 * Prefers SHE_PI_RUNTIME_DIR, then XDG_RUNTIME_DIR/she-pi, then ~/.local/state/she-pi.
 */
export function resolveLiveSocketDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SHE_PI_RUNTIME_DIR && env.SHE_PI_RUNTIME_DIR.trim().length > 0) {
    return path.join(env.SHE_PI_RUNTIME_DIR, "live");
  }
  if (env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR.trim().length > 0) {
    return path.join(env.XDG_RUNTIME_DIR, "she-pi", "live");
  }
  return path.join(os.homedir(), ".local", "state", "she-pi", "live");
}
