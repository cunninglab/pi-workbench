import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { parseSessionId } from "../../../internal/live-protocol/src/index.ts";
import { DraftError, hash, type ViewMessage } from "./transcript.ts";

type Ref = { $ref: string };
type WorkText = string | Ref;
type WorkBlock =
  | ({ type: "text"; text: WorkText } & Partial<Ref>)
  | ({ type: "image" | "thinking" } & Ref)
  | ({ type: "toolCall"; id: string; name: string } & Ref)
  | { type: "image_file"; path: string };

export interface WorkMessage {
  role: string;
  timestamp?: number;
  content?: WorkText | WorkBlock[];
  summary?: WorkText;
  command?: WorkText;
  output?: WorkText;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  $ref?: string;
}

export interface WorkDraft {
  base_rev: string;
  messages: WorkMessage[];
}

type Row = Record<string, unknown>;
const textLimit = 4096;
const refPattern = /^[a-f0-9]{64}$/;
const roles = new Set(["user", "assistant", "toolResult", "custom", "bashExecution", "branchSummary", "compactionSummary"]);
const commonKeys = ["role", "timestamp"];
const textKeys = ["summary", "command", "output"] as const;

function record(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exact(value: Row, keys: readonly string[]) {
  if (Object.keys(value).some(key => !keys.includes(key))) throw new DraftError("Unsupported draft field or inline provider signature");
}

export function parseWorkDraft(bytes: Buffer, expectedRev: string): WorkDraft {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new DraftError("Invalid UTF-8 or JSON in transcript.json");
  }
  if (!record(value)) throw new DraftError("Transcript requires a base_rev and messages array");
  exact(value, ["base_rev", "messages"]);
  if (typeof value.base_rev !== "string" || value.base_rev !== expectedRev) {
    throw new DraftError("Stale base_rev. Start from the current transcript before editing.");
  }
  if (!Array.isArray(value.messages)) throw new DraftError("Transcript messages must be an array");
  return { base_rev: value.base_rev, messages: value.messages };
}

function rowKeys(role: string): readonly string[] {
  switch (role) {
    case "branchSummary":
    case "compactionSummary": return [...commonKeys, "summary"];
    case "bashExecution": return [...commonKeys, "command", "output"];
    case "toolResult": return [...commonKeys, "content", "toolCallId", "toolName", "isError"];
    default: return [...commonKeys, "content"];
  }
}

function collectRefs(value: unknown, refs: Set<string>) {
  if (Array.isArray(value)) {
    for (const element of value) collectRefs(element, refs);
  } else if (record(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === "$ref" && typeof item === "string") refs.add(item);
      else collectRefs(item, refs);
    }
  }
}

export function references(rows: unknown): string[] {
  const refs = new Set<string>();
  collectRefs(rows, refs);
  return [...refs];
}

function objectRef(kind: string, value: unknown): string {
  return hash(JSON.stringify({ kind, value }));
}

type Reference = (kind: string, value: unknown) => string;
type Journal = Pick<ExtensionContext["sessionManager"], "getLeafEntry" | "getEntry">;

function project(native: Row, role: string, reference: Reference): WorkMessage {
  const packText = (text: string): WorkText =>
    Buffer.byteLength(text) > textLimit ? { $ref: reference("text", text) } : text;
  const packBlock = (block: unknown): WorkBlock => {
    if (!record(block)) throw new DraftError("Unsupported message block");
    if (block.type === "text" && typeof block.text === "string") {
      const text = packText(block.text);
      const signed = Object.keys(block).some(key => key !== "type" && key !== "text" && block[key] !== undefined);
      return { type: "text", text, ...(signed ? { $ref: reference("block:text", block) } : {}) };
    }
    if (block.type === "image" || block.type === "thinking") {
      return { type: block.type, $ref: reference(`block:${block.type}`, block) };
    }
    if (block.type === "toolCall") {
      return { type: "toolCall", id: block.id as string, name: block.name as string, $ref: reference("block:toolCall", block) };
    }
    throw new DraftError("Unsupported message block");
  };
  const keys = rowKeys(role);
  const work: Row = {};
  const metadata: Row = {};
  for (const [key, value] of Object.entries(native)) {
    if (value === undefined || (key === "usage" && role === "assistant")) continue;
    if (!keys.includes(key)) {
      Object.defineProperty(metadata, key, { value, enumerable: true });
    } else if (key === "content" && Array.isArray(value)) {
      work.content = value.map(packBlock);
    } else if ((key === "content" || key === "summary" || key === "command" || key === "output") && typeof value === "string") {
      work[key] = packText(value);
    } else {
      work[key] = value;
    }
  }
  if (Object.keys(metadata).length) work.$ref = reference(`row:${role}`, metadata);
  return work as unknown as WorkMessage;
}

function journalPayload(entry: SessionEntry): Row | undefined {
  switch (entry.type) {
    case "message": return entry.message as unknown as Row;
    case "custom_message":
      return { role: "custom", customType: entry.customType, content: entry.content, display: entry.display, details: entry.details };
    case "compaction": return { role: "compactionSummary", summary: entry.summary, tokensBefore: entry.tokensBefore };
    case "branch_summary": return { role: "branchSummary", summary: entry.summary, fromId: entry.fromId };
    case "context_edit": return entry.replacement ? { ...entry.replacement } : undefined;
  }
}

export function projectWorkMessages(messages: readonly ViewMessage[]): WorkMessage[] {
  return messages.map(message => project(message as unknown as Row, message.role, objectRef));
}

export class RefVault {
  private readonly journal = new Map<string, { kind: string; value: unknown }>();
  private leaf?: string;

  indexJournal(manager: Journal, leafId?: string) {
    const leaf = leafId ? manager.getEntry(leafId) : manager.getLeafEntry();
    const added: SessionEntry[] = [];
    let entry = leaf;
    while (entry && entry.id !== this.leaf) {
      added.push(entry);
      entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
    }
    // A different branch needs its own index. Ordinary appends only visit the suffix.
    if (!entry) this.journal.clear();
    for (const addedEntry of added) {
      const native = journalPayload(addedEntry);
      if (!native || native.role === "system") continue;
      try {
        project(native, typeof native.role === "string" ? native.role : "user", (kind, value) => {
          const ref = objectRef(kind, value);
          this.journal.set(ref, { kind, value });
          return ref;
        });
      } catch (error) {
        // Compaction may have removed an obsolete block from the active view.
        if (!(error instanceof DraftError)) throw error;
      }
    }
    this.leaf = leaf?.id;
  }

  private readonly written = new Set<string>();
  private readonly created = new Set<string>();
  private readonly directory: string;

  removeCreatedObjects() {
    for (const name of this.created) {
      const file = path.join(this.directory, name);
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() && hash(fs.readFileSync(file)) === name) fs.unlinkSync(file);
    }
    this.created.clear();
  }

  private readonly parent?: string;

  constructor(directory: string, parent?: string) {
    this.directory = directory;
    this.parent = parent;
  }

  private inherit(ref: string, kind: string) {
    const visited = new Set<string>();
    let parentFile = this.parent;
    while (parentFile) {
      const file = path.resolve(parentFile);
      if (visited.has(file)) throw new Error("Circular fork ancestry");
      visited.add(file);
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      let header;
      try {
        if (!fs.fstatSync(fd).isFile()) throw new Error("Invalid fork parent");
        const bytes = Buffer.alloc(8192);
        const length = fs.readSync(fd, bytes);
        header = JSON.parse(bytes.toString("utf8", 0, length).split("\n")[0]!);
        if (header.type !== "session") throw new Error("Missing fork header");
      } finally {
        fs.closeSync(fd);
      }
      const parent = new RefVault(path.join(path.dirname(file), ".freehand", parseSessionId(header.id)));
      let value: unknown;
      try {
        value = parent.readObject(ref, kind);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        parentFile = typeof header.parentSession === "string" ? header.parentSession : undefined;
        continue;
      }
      if (this.put(kind, value) !== ref) throw new Error("Invalid inherited object");
      return value;
    }
    throw new Error("Missing inherited object");
  }

  private put(kind: string, value: unknown): string {
    const bytes = JSON.stringify({ kind, value });
    const ref = hash(bytes);
    if (this.journal.has(ref) || this.written.has(ref)) return ref;
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(this.directory);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error("Unsafe RefVault directory");
    const destination = path.join(this.directory, ref);
    const temp = path.join(this.directory, `.${randomUUID()}`);
    if (fs.existsSync(destination)) {
      this.get(ref, kind);
    } else {
      const fd = fs.openSync(temp, "wx", 0o600);
      try {
        try {
          fs.writeFileSync(fd, bytes);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(temp, destination);
        this.created.add(ref);
        const directory = fs.openSync(this.directory, "r");
        try {
          fs.fsyncSync(directory);
        } finally {
          fs.closeSync(directory);
        }
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
    this.written.add(ref);
    return ref;
  }

  private get(ref: unknown, kind: string, authorized?: ReadonlySet<string>): unknown {
    if (typeof ref !== "string" || !refPattern.test(ref) || (authorized && !authorized.has(ref))) {
      throw new DraftError("Invalid or unauthorized RefVault handle");
    }
    try {
      const indexed = this.journal.get(ref);
      if (indexed) {
        if (indexed.kind !== kind || objectRef(kind, indexed.value) !== ref) throw new Error("Invalid journal object");
        return structuredClone(indexed.value);
      }
      if (this.parent && !fs.lstatSync(path.join(this.directory, ref), { throwIfNoEntry: false })) {
        return this.inherit(ref, kind);
      }
      return this.readObject(ref, kind);
    } catch {
      throw new DraftError("Missing, corrupt, or mismatched RefVault object");
    }
  }

  private readObject(ref: string, kind: string): unknown {
    const stat = fs.lstatSync(this.directory);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error("Unsafe directory");
    const fd = fs.openSync(path.join(this.directory, ref), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const object = fs.fstatSync(fd);
      if (!object.isFile() || object.nlink !== 1 || (object.mode & 0o077) !== 0) throw new Error("Unsafe object");
      const bytes = fs.readFileSync(fd);
      if (hash(bytes) !== ref) throw new Error("Digest mismatch");
      const stored: unknown = JSON.parse(bytes.toString("utf8"));
      if (!record(stored) || stored.kind !== kind) throw new Error("Wrong object type");
      return stored.value;
    } finally {
      fs.closeSync(fd);
    }
  }

  encode(messages: readonly ViewMessage[]): WorkMessage[] {
    return messages.map(message => project(message as unknown as Row, message.role, (kind, value) => this.put(kind, value)));
  }

  decode(rows: unknown, allowed?: readonly string[]): unknown[] {
    if (!Array.isArray(rows)) throw new DraftError("Transcript messages must be an array");
    const authorized = allowed && new Set(allowed);

    const unpackText = (value: unknown): string => {
      if (typeof value === "string") {
        if (Buffer.byteLength(value) > textLimit) throw new DraftError("Draft text exceeds the inline size limit");
        return value;
      }
      if (!record(value)) throw new DraftError("Expected draft text or a RefVault handle");
      exact(value, ["$ref"]);
      const stored = this.get(value.$ref, "text", authorized);
      if (typeof stored !== "string") throw new DraftError("RefVault text object is invalid");
      return stored;
    };
    const unpackBlock = (block: unknown): Row => {
      if (!record(block)) throw new DraftError("Invalid draft block");
      if (block.type === "image_file") {
        exact(block, ["type", "path"]);
        return block;
      }
      if (block.type === "text") {
        exact(block, ["type", "text", "$ref"]);
        const text = unpackText(block.text);
        if (block.$ref === undefined) return { type: "text", text };
        const stored = this.get(block.$ref, "block:text", authorized);
        if (!record(stored) || stored.text !== text) throw new DraftError("Text differs from its signed RefVault object");
        return stored;
      }
      if (block.type !== "image" && block.type !== "thinking" && block.type !== "toolCall") {
        throw new DraftError("Invalid draft block type");
      }
      exact(block, block.type === "toolCall" ? ["type", "id", "name", "$ref"] : ["type", "$ref"]);
      const stored = this.get(block.$ref, `block:${block.type}`, authorized);
      if (!record(stored) || stored.type !== block.type ||
          (block.type === "toolCall" && (stored.id !== block.id || stored.name !== block.name))) {
        throw new DraftError("Draft block differs from its RefVault object");
      }
      return stored;
    };
    return rows.map((row: unknown) => {
      if (!record(row) || typeof row.role !== "string" || !roles.has(row.role)) throw new DraftError("Invalid draft role");
      const keys = rowKeys(row.role);
      exact(row, [...keys, "$ref"]);
      const { $ref, ...decoded } = row;
      if (decoded.timestamp !== undefined && (typeof decoded.timestamp !== "number" || !Number.isFinite(decoded.timestamp))) {
        throw new DraftError("Invalid draft timestamp");
      }
      if (decoded.content !== undefined) {
        decoded.content = Array.isArray(decoded.content) ? decoded.content.map(unpackBlock) : unpackText(decoded.content);
      }
      for (const key of textKeys) if (decoded[key] !== undefined) decoded[key] = unpackText(decoded[key]);
      if ($ref === undefined) return decoded;
      const metadata = this.get($ref, `row:${row.role}`, authorized);
      if (!record(metadata) || Object.keys(metadata).some(key => keys.includes(key) || key === "$ref")) {
        throw new DraftError("Invalid RefVault row metadata");
      }
      return { ...metadata, ...decoded };
    });
  }
}
