import { checkLiveDir } from "../../../internal/live-protocol/src/live-dir.ts";
import { lstatSync, unlinkSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { isSessionId, parseHubCommand, parseSessionDescriptor,
  type HubEvent, type SessionDescriptor, type SessionId } from "../../../internal/live-protocol/src/index.ts";

async function readArchive(sessionFile: string, messages?: unknown[]): Promise<SessionDescriptor | undefined> {
  const file = await open(sessionFile);
  let id: SessionId | undefined;
  let cwd = "", name = "", updatedAt = 0, model = "", thinkingLevel = "";
  try {
    for await (const line of file.readLines()) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || typeof entry !== "object") continue;
      if (entry.type === "session" && isSessionId(entry.id) && typeof entry.cwd === "string") {
        id = entry.id;
        cwd = entry.cwd;
        name = typeof entry.name === "string" ? entry.name : id;
        updatedAt = Date.parse(entry.timestamp) || 0;
      } else if (entry.type === "session_info" && typeof entry.name === "string") {
        name = entry.name;
      } else if (entry.type === "message" && typeof entry.message?.role === "string") {
        if (entry.message.role !== "system") messages?.push(entry.message);
        updatedAt = Number.isFinite(entry.message.timestamp) ? entry.message.timestamp :
          Date.parse(entry.timestamp) || updatedAt;
      } else if (entry.type === "model_change") {
        model = `${entry.provider}/${entry.modelId}`;
      } else if (entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") {
        thinkingLevel = entry.thinkingLevel;
      }
    }
  } finally {
    await file.close();
  }
  return id && cwd ? {
    id, cwd, name, updatedAt, model, thinkingLevel, sessionFile,
    ownerKind: "archived", transcriptPath: "", isStreaming: false,
  } : undefined;
}

export async function readArchivedHistory(sessionFile: string) {
  const messages: unknown[] = [];
  await readArchive(sessionFile, messages);
  return messages;
}

type Listener = (event: HubEvent | null) => void;

const capacity = 2000;

class LiveSession {
  session: SessionDescriptor;
  messages: unknown[];
  readonly socket: net.Socket;
  readonly listeners = new Set<Listener>();
  private events: HubEvent[] = [];
  private next = 0;
  private latest: number;
  private inFlight?: Extract<HubEvent, { kind: "snapshot" }>["inFlight"];
  private toolCommands = new Map<string, string>();

  constructor(socket: net.Socket, snapshot: Extract<HubEvent, { kind: "snapshot" }>) {
    this.socket = socket;
    this.session = snapshot.session;
    this.messages = [...snapshot.messages];
    this.inFlight = snapshot.inFlight;
    this.toolCommands = new Map(Object.entries(snapshot.toolCommands ?? {}));
    this.latest = snapshot.seq;
    this.events.push(snapshot);
  }

  publish(event: HubEvent) {
    if (event.seq <= this.latest) return;
    this.latest = event.seq;
    if (event.kind === "message_delta") {
      if (this.inFlight?.messageId !== event.messageId) {
        this.inFlight = { messageId: event.messageId, text: "", thinking: "" };
      }
      this.inFlight[event.channel] += event.delta;
    } else if (event.kind === "tool_start") {
      // Keep the command after tool_end for late subscribers viewing the result.
      this.toolCommands.set(event.toolCallId, event.command);
    } else if (event.kind === "message_sealed") {
      if (event.role === "assistant") this.inFlight = undefined;
      const { role, content, timestamp, toolName, toolCallId } = event;
      this.messages.push({ role, content, timestamp, toolName, toolCallId });
    } else if (event.kind === "context_edited" && event.status === "adopted" && Array.isArray(event.messages)) {
      this.messages = [...event.messages];
      this.inFlight = undefined;
    } else if (event.kind === "status") {
      const { model, thinkingLevel, isStreaming } = event;
      this.session = { ...this.session, model, thinkingLevel, isStreaming };
    }
    this.session = { ...this.session, updatedAt: Date.now() };
    if (this.events.length < capacity) {
      this.events.push(event);
    } else {
      this.events[this.next] = event;
      this.next = (this.next + 1) % capacity;
    }
    for (const notify of this.listeners) notify(event);
  }

  subscribe(cursor: number, notify: Listener) {
    const oldestSeq = this.events[this.next]!.seq;
    if (cursor === 0 || cursor > this.latest || cursor < oldestSeq - 1) {
      cursor = this.latest;
      notify({ kind: "snapshot", seq: cursor, session: this.session, messages: [...this.messages],
        ...(this.inFlight && { inFlight: { ...this.inFlight } }),
        ...(this.toolCommands.size && { toolCommands: Object.fromEntries(this.toolCommands) }) });
    }
    const deliver: Listener = event => {
      if (!event || event.seq > cursor) {
        if (event) cursor = event.seq;
        notify(event);
      }
    };
    for (let i = 0; cursor < this.latest && i < this.events.length; i++) {
      deliver(this.events[(this.next + i) % capacity]!);
    }
    this.listeners.add(deliver);
    return () => this.listeners.delete(deliver);
  }
}

export class Registry {
  readonly live = new Map<SessionId, LiveSession>();
  private archives = new Map<SessionId, SessionDescriptor>();
  private cache = new Map<string, { stamp: string; session: SessionDescriptor }>();
  private probes = new Map<SessionId, Promise<void>>();
  private sockets = new Set<net.Socket>();
  private liveDir: string;
  private sessionsDir: string;
  private timer: NodeJS.Timeout;
  private closed = false;

  constructor(runtimeDir: string, sessionsDir: string) {
    this.liveDir = path.join(runtimeDir, "live");
    this.sessionsDir = sessionsDir;
    this.timer = setInterval(() => void this.scanLive().catch(() => {}), 2000);
    this.timer.unref();
  }

  async scanLive() {
    if (!checkLiveDir(this.liveDir)) return;
    const files = await readdir(this.liveDir, { withFileTypes: true }).catch(missingDirectory);
    await Promise.all(files.map(file => {
      const id = file.name.slice(0, -5);
      if (file.isSocket() && file.name.endsWith(".sock") && isSessionId(id)) return this.connect(id);
    }));
  }

  async connect(id: SessionId) {
    if (this.closed || this.live.has(id)) return;
    let pending = this.probes.get(id);
    if (!pending) {
      pending = this.probe(id).finally(() => this.probes.delete(id));
      this.probes.set(id, pending);
    }
    await pending;
  }

  private probe(id: SessionId): Promise<void> {
    return new Promise(resolve => {
      if (!checkLiveDir(this.liveDir)) return resolve();
      const file = path.join(this.liveDir, id + ".sock");
      const original = lstatSync(file, { throwIfNoEntry: false });
      if (!original?.isSocket()) return resolve();
      const socket = net.createConnection(file);
      this.sockets.add(socket);
      const timeout = setTimeout(() => socket.destroy(), 1500);
      let owner: LiveSession | undefined;
      socket.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "ECONNREFUSED") return;
        try {
          if (!checkLiveDir(this.liveDir)) return;
          const current = lstatSync(file, { throwIfNoEntry: false });
          if (current?.isSocket() && current.dev === original.dev && current.ino === original.ino) {
            unlinkSync(file);
          }
        } catch { /* Another owner or cleanup may have raced the probe. */ }
      });
      socket.once("close", () => {
        clearTimeout(timeout);
        this.sockets.delete(socket);
        if (owner) {
          this.live.delete(id);
          for (const notify of owner.listeners) notify(null);
        }
        resolve();
      });
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        const lines = (buffer + chunk).split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const event: HubEvent = JSON.parse(line);
            if (!Number.isSafeInteger(event.seq) || event.seq < 0) throw new Error("Invalid sequence");
            if (owner) {
              owner.publish(event);
              continue;
            }
            if (event.kind !== "snapshot" || !Array.isArray(event.messages)) throw new Error("Missing snapshot");
            const parsed = parseSessionDescriptor(event.session);
            if (!parsed.ok || parsed.value.id !== id || parsed.value.ownerKind === "archived") {
              throw new Error("Invalid owner");
            }
            owner = new LiveSession(socket, { ...event, session: parsed.value });
            this.live.set(id, owner);
            clearTimeout(timeout);
            resolve();
          } catch {
            socket.destroy();
            return;
          }
        }
      });
    });
  }

  private async scanArchives() {
    const files = await readdir(this.sessionsDir, { recursive: true, withFileTypes: true }).catch(missingDirectory);
    const archives = new Map<SessionId, SessionDescriptor>();
    const cache = new Map<string, { stamp: string; session: SessionDescriptor }>();
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
      const filename = path.join(file.parentPath, file.name);
      try {
        const info = await stat(filename);
        const stamp = `${info.mtimeMs}:${info.size}`;
        const old = this.cache.get(filename);
        const session = old?.stamp === stamp ? old.session : await readArchive(filename);
        if (!session) continue;
        cache.set(filename, { stamp, session });
        archives.set(session.id, session);
      } catch { /* Skip unreadable or concurrently removed sessions. */ }
    }
    this.cache = cache;
    this.archives = archives;
  }

  async list() {
    await Promise.all([this.scanLive(), this.scanArchives()]);
    const sessions = new Map(this.archives);
    for (const [id, owner] of this.live) sessions.set(id, owner.session);
    return [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async lookup(id: SessionId) {
    await this.connect(id);
    if (!this.live.has(id)) await this.scanArchives();
    return this.live.get(id)?.session ?? this.archives.get(id);
  }

  async sendCommand(id: SessionId, input: unknown) {
    const parsed = parseHubCommand(input);
    if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
    await this.connect(id);
    const socket = this.live.get(id)?.socket;
    if (!socket?.writable) return { status: 404, body: { error: "No live owner" } };
    await new Promise<void>((resolve, reject) => {
      socket.write(JSON.stringify(parsed.value) + "\n", error => error ? reject(error) : resolve());
    });
    return { status: 202, body: { ok: true } };
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await Promise.all([...this.sockets].map(socket => new Promise<void>(resolve => {
      socket.once("close", resolve);
      socket.destroy();
    })));
  }
}

function missingDirectory(error: NodeJS.ErrnoException): never[] {
  if (error.code === "ENOENT") return [];
  throw error;
}
