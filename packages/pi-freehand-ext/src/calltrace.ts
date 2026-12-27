import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ShePiExtensionOptions } from "./index.ts";
import { hash } from "./transcript.ts";

const safeHeader = /^(?:content-type|x-request-id|request-id|openai-processing-ms|openai-version|x-ratelimit-[\w-]+|retry-after)$/i;
const secretField = /^(?:authorization|proxy-authorization|cookie|set-cookie|password|(?:access|refresh|id|auth|bearer)?[-_]?token|(?:client[-_]?)?secret|(?:[\w-]+-)?api[-_]?key)$/i;

function image(mimeType: string, bytes: Uint8Array) {
  return { __redacted_image: true, mimeType, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
}

function sanitize(value: unknown, omitHeaders = false): unknown {
  if (typeof value === "string") {
    const match = /data:(image\/[\w.+-]+)(?:;[^,]*)?;base64,/i.exec(value);
    if (match) return image(match[1]!, Buffer.from(value.slice(match.index + match[0].length), "base64"));
    return value;
  }
  if (Array.isArray(value)) return value.map(item => sanitize(item, omitHeaders));
  if (!value || typeof value !== "object") return value;
  const obj = value as Record<string, unknown>;
  // Bedrock supplies bytes in its pre-serialization ConverseStream input.
  const bytes = (obj.source as { bytes?: unknown } | undefined)?.bytes;
  if (bytes instanceof Uint8Array && typeof obj.format === "string") {
    return image(`image/${obj.format}`, bytes);
  }
  const mime = obj.mimeType ?? obj.media_type ?? obj.mime_type;
  if (typeof obj.data === "string" && (obj.type === "image" || obj.type === "base64" ||
      (typeof mime === "string" && mime.startsWith("image/")))) {
    return image(typeof mime === "string" ? mime : "image/unknown", Buffer.from(obj.data, "base64"));
  }
  return Object.fromEntries(Object.entries(obj)
    .filter(([key]) => !secretField.test(key) && key !== "toJSON" && (!omitHeaders || !/^headers$/i.test(key)))
    .map(([key, item]) => [key, sanitize(item, omitHeaders)]));
}

function directory(dir: string, create: boolean) {
  const parent = path.dirname(dir);
  if (parent !== dir) directory(parent, create);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat && create) {
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  } else if (!stat?.isDirectory()) {
    throw new Error("Unsafe trace directory");
  }
}

function checkFile(file: string, create: boolean) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat && create) {
    fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 });
    fs.chmodSync(file, 0o600);
  } else if (!stat?.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
    throw new Error("Unsafe trace file");
  }
}

function openAppend(file: string) {
  directory(path.dirname(file), false);
  checkFile(file, false);
  return fs.openSync(file, fs.constants.O_APPEND | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
}

function append(file: string, line: string) {
  const fd = openAppend(file);
  try {
    fs.writeFileSync(fd, line + "\n");
  } finally {
    fs.closeSync(fd);
  }
}

// Both logs put their index field first. Reopening needs only that prefix,
// even when a single tool result or a session spans hundreds of megabytes.
function* linePrefixes(file: string) {
  const buffer = Buffer.alloc(64 * 1024);
  const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
  let prefix = "";
  let lastByte: number | undefined;
  let offset = 0;
  let committed = 0;
  try {
    for (;;) {
      const length = fs.readSync(fd, buffer);
      if (!length) break;
      const chunk = buffer.subarray(0, length);
      let start = 0;
      while (start < length) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? length : newline;
        prefix += chunk.toString("ascii", start, Math.min(end, start + 80 - prefix.length));
        if (end > start) lastByte = chunk[end - 1];
        if (newline < 0) break;
        committed = offset + newline + 1;
        if (lastByte === 0x7d) yield prefix; // Only index lines ending in }.
        lastByte = undefined;
        prefix = "";
        start = newline + 1;
      }
      offset += length;
    }
    // A newline commits a record. A torn suffix can end with a nested value's }.
    if (offset > committed) fs.ftruncateSync(fd, committed);
  } finally {
    fs.closeSync(fd);
  }
}

const files = ["blobs.jsonl", "requests.jsonl"];

function prune(base: string, current: string) {
  const mb = Number(process.env.SHE_PI_TRACE_MAX_MB);
  const limit = (Number.isFinite(mb) && mb > 0 ? mb : 256) * 1024 * 1024;
  let total = 0;
  const sessions = [];
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(base, entry.name);
    // A configured base may also contain unrelated data. Only remove known trace files.
    const names = fs.readdirSync(dir);
    if (!names.length || names.some(name => !files.includes(name))) continue;
    const stats = names.map(name => fs.lstatSync(path.join(dir, name)));
    if (stats.some(stat => !stat.isFile())) continue;
    const size = stats.reduce((sum, stat) => sum + stat.size, 0);
    total += size;
    sessions.push({ dir, names, size, time: Math.max(fs.lstatSync(dir).mtimeMs, ...stats.map(s => s.mtimeMs)) });
  }
  let count = sessions.length;
  for (const session of sessions.sort((a, b) => a.time - b.time)) {
    if (count <= 200 && total <= limit) break;
    if (session.dir === current) continue;
    directory(session.dir, false);
    for (const name of session.names) fs.unlinkSync(path.join(session.dir, name));
    fs.rmdirSync(session.dir);
    total -= session.size;
    count--;
  }
}

function toolName(tool: unknown): string | undefined {
  if (!tool || typeof tool !== "object") return undefined;
  const candidate = tool as { name?: unknown; function?: { name?: unknown }; toolSpec?: { name?: unknown } };
  const name = candidate.function?.name ?? candidate.toolSpec?.name ?? candidate.name;
  return typeof name === "string" ? name : undefined;
}

function declaredTools(body: Record<string, unknown>, list: unknown): string[] {
  const names: string[] = [];
  const collect = (arr: unknown) => {
    if (!Array.isArray(arr)) return;
    for (const tool of arr) {
      const name = toolName(tool);
      if (name && !names.includes(name)) names.push(name);
    }
  };
  collect(body.tools);
  const messages = (body.context as { messages?: unknown } | undefined)?.messages;
  if (Array.isArray(messages)) {
    for (const message of messages) if (message?.role === "system") collect(message.toolsAdded);
  }
  collect((body.toolConfig as { tools?: unknown } | undefined)?.tools);
  const googleTools = (body.config as { tools?: unknown } | undefined)?.tools;
  if (Array.isArray(googleTools)) {
    for (const tool of googleTools) collect(tool?.functionDeclarations);
  }
  if (Array.isArray(list)) {
    for (const item of list) {
      if (item && typeof item === "object" && (item as { type?: unknown }).type === "additional_tools") {
        collect((item as { tools?: unknown }).tools);
      }
    }
  }
  return names;
}

export class CallTrace {
  private readonly blobs: string;
  private readonly requests: string;
  private readonly seen = new Set<string>();
  private n = 0;
  // A failed write may leave half a record. Only reopen can repair the tail.
  private failed = false;
  private pending?: { ts: number; status?: number; headers?: Record<string, string> };

  static start(options: ShePiExtensionOptions, id: string): CallTrace | undefined {
    if (!(options.enableTrace ?? (process.env.SHE_PI_TRACE !== "0"))) return;
    try {
      const root = options.traceDir ?? process.env.SHE_PI_TRACE_DIR ??
        (options.runtimeDir !== undefined ? path.join(options.runtimeDir, "traces") :
          path.join(os.homedir(), ".local", "state", "she-pi", "traces"));
      if (!root) return;
      const base = path.resolve(root);
      const dir = path.join(base, id);
      if (path.dirname(dir) !== base || dir === base) return;
      directory(dir, true);
      fs.chmodSync(dir, 0o700);
      const trace = new CallTrace(dir);
      try { prune(base, dir); } catch { /* Retention is best effort. */ }
      return trace;
    } catch { return undefined; }
  }

  private constructor(dir: string) {
    this.blobs = path.join(dir, "blobs.jsonl");
    this.requests = path.join(dir, "requests.jsonl");
    for (const file of [this.blobs, this.requests]) {
      checkFile(file, true);
      for (const prefix of linePrefixes(file)) {
        if (file === this.blobs) {
          const h = /^\{"h":"([a-f0-9]{64})",/.exec(prefix)?.[1];
          if (h) this.seen.add(h);
        } else {
          const n = Number(/^\{"n":(\d+),/.exec(prefix)?.[1]);
          if (Number.isSafeInteger(n)) this.n = Math.max(this.n, n);
        }
      }
    }
  }

  request(payload: unknown) {
    if (this.failed) return;
    this.pending = undefined;
    let blobs: number | undefined;
    try {
      const put = (value: unknown) => {
        const json = JSON.stringify(value);
        const h = hash(json);
        if (!this.seen.has(h)) {
          blobs ??= openAppend(this.blobs);
          fs.writeFileSync(blobs, `{"h":"${h}","v":${json}}\n`);
          this.seen.add(h);
        }
        return h;
      };
      const ts = Date.now();
      const body = sanitize(payload, true) as Record<string, unknown>;
      const key = Array.isArray(body.messages) ? "messages" : "input";
      const list = body[key];
      const items = Array.isArray(list) ? list.map(put) : [];
      if (Array.isArray(list)) body[key] = "<items>";
      const tools = declaredTools(body, list);
      const frame = put(body);
      append(this.requests, JSON.stringify({ n: ++this.n, kind: "request", ts, model: body.model, tools,
        key: Array.isArray(list) ? key : undefined, items, frame }));
      this.pending = { ts };
    } catch { this.failed = true; }
    finally {
      if (blobs !== undefined) {
        try { fs.closeSync(blobs); } catch { /* Best effort. */ }
      }
    }
  }

  response(status: number, headers: Record<string, string>) {
    if (!this.pending) return;
    try {
      this.pending.status = status;
      this.pending.headers = Object.fromEntries(Object.entries(headers)
        .filter(([key]) => safeHeader.test(key) && !secretField.test(key))
        .map(([key, value]) => [key.toLowerCase(), value]));
    } catch { /* Keep the outcome even if headers are unavailable. */ }
  }

  finish(message: AssistantMessage) {
    const pending = this.pending;
    this.pending = undefined;
    if (this.failed || !pending) return;
    try {
      const ts = Date.now();
      let error: string | null = null;
      if (message.stopReason === "aborted") error = "aborted";
      else if (message.errorMessage || message.stopReason === "error") {
        error = (pending.status ?? 0) >= 400 ? "HTTP error" : "request failed";
      }
      // Provider error bodies can echo credentials or the entire request.
      append(this.requests, JSON.stringify(sanitize({ n: this.n, kind: "response", ts,
        latency_ms: ts - pending.ts, status: pending.status ?? null, headers: pending.headers ?? {},
        usage: message.usage, stopReason: message.stopReason, error })));
    } catch { this.failed = true; }
  }

  edit(status: "adopted" | "rejected", beforeLen: number, afterLen: number, note?: string) {
    if (this.failed) return;
    try {
      append(this.requests, JSON.stringify(sanitize({ kind: "context_edit", ts: Date.now(), status,
        beforeLen, afterLen, note: note ?? null })));
    } catch { this.failed = true; }
  }
}
