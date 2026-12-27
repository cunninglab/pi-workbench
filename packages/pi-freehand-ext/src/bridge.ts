import { checkLiveDir } from "../../protocol/src/live-dir.ts";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  parseHubCommand,
  parseSessionId,
  resolveLiveSocketDir,
  type HubEvent,
  type SessionDescriptor,
  type ThinkingLevelValue,
} from "../../protocol/src/index.ts";

type WithoutSequence<T> = T extends HubEvent ? Omit<T, "seq"> : never;
type BridgeEvent = WithoutSequence<HubEvent>;

// Match the Hub HTTP body limit. A single outbound snapshot may be larger.
const maxCommandBytes = 32 * 1024 * 1024;
const maxQueuedBytes = 1024 * 1024;

interface BridgeOptions {
  runtimeDir?: string;
  getSession(): SessionDescriptor;
  getMessages(): readonly unknown[];
  onPrompt(text: string, images: ImageContent[], deliverAs?: "steer" | "followUp"): void;
  onAbort(): void;
  onSetModel(provider: string, modelId: string): Promise<void>;
  onSetThinkingLevel(level: ThinkingLevelValue): void;
}

async function removeStaleSocket(socketPath: string): Promise<void> {
  const existing = fs.lstatSync(socketPath, { throwIfNoEntry: false });
  if (!existing) return;
  if (!existing.isSocket()) throw new Error(`Expected a socket at ${socketPath}`);

  try {
    await new Promise<void>((resolve, reject) => {
      const probe = net.createConnection(socketPath);
      probe.once("error", reject);
      probe.once("connect", () => {
        probe.destroy();
        resolve();
      });
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    if (code !== "ECONNREFUSED") throw error;
    const current = fs.lstatSync(socketPath, { throwIfNoEntry: false });
    if (!current) return;
    if (current.dev !== existing.dev || current.ino !== existing.ino) {
      throw new Error(`Socket path changed while cleaning up ${socketPath}`);
    }
    fs.unlinkSync(socketPath);
    return;
  }
  throw new Error(`A live bridge already owns ${socketPath}`);
}

export async function startBridge(options: BridgeOptions): Promise<{
  emit(event: BridgeEvent): void;
  close(): Promise<void>;
}> {
  const liveDir = options.runtimeDir === undefined
    ? resolveLiveSocketDir()
    : path.join(options.runtimeDir, "live");
  const id = parseSessionId(options.getSession().id);
  const socketPath = path.join(liveDir, `${id}.sock`);
  checkLiveDir(liveDir, true);
  await removeStaleSocket(socketPath);

  const clients = new Set<net.Socket>();
  let seq = 0;
  let closing: Promise<void> | undefined;
  function encode(event: BridgeEvent): string {
    return JSON.stringify({ ...event, seq: ++seq }) + "\n";
  }

  function write(client: net.Socket, line: string): void {
    if (!client.writable) return;
    if (client.writableNeedDrain &&
        client.writableLength + Buffer.byteLength(line) > maxQueuedBytes) {
      // Dropping deltas corrupts the view. Reconnection starts from a snapshot.
      client.destroy();
      return;
    }
    client.write(line);
  }

  function send(client: net.Socket, event: BridgeEvent): void {
    if (client.writable) write(client, encode(event));
  }

  function reportError(client: net.Socket, error: unknown): void {
    send(client, { kind: "error", message: error instanceof Error ? error.message : String(error) });
  }

  async function handle(client: net.Socket, line: string): Promise<void> {
    if (closing || client.destroyed) return;
    let command: unknown;
    try {
      command = JSON.parse(line);
    } catch {
      throw new Error("Invalid JSON command");
    }
    const parsed = parseHubCommand(command);
    if (!parsed.ok) throw new Error(parsed.error);
    switch (parsed.value.kind) {
      case "prompt": {
        const { text, images, deliverAs } = parsed.value;
        const content = (images ?? []).map<ImageContent>(({ mimeType, dataBase64 }) => ({
          type: "image",
          mimeType,
          data: dataBase64,
        }));
        // A prompt can run until the next abort command arrives.
        void Promise.resolve(options.onPrompt(text, content, deliverAs))
          .catch((error: unknown) => reportError(client, error));
        break;
      }
      case "abort":
        options.onAbort();
        break;
      case "set_model":
        await options.onSetModel(parsed.value.provider, parsed.value.modelId);
        break;
      case "set_thinking_level":
        options.onSetThinkingLevel(parsed.value.level);
        break;
      case "ping": {
        const { isStreaming, model, thinkingLevel } = options.getSession();
        send(client, { kind: "status", isStreaming, model, thinkingLevel });
        break;
      }
    }
  }

  const server = net.createServer((client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
    client.on("error", () => client.destroy());
    try {
      send(client, {
        kind: "snapshot",
        session: { ...options.getSession(), socketPath },
        messages: options.getMessages(),
      });
    } catch (error) {
      reportError(client, error);
      client.end();
      return;
    }

    void readCommands(client).catch(() => client.destroy());
  });

  async function readCommands(client: net.Socket): Promise<void> {
    let fragments: string[] = [];
    let bytes = 0;
    client.setEncoding("utf8");
    // Pull another chunk only after processing the current one.
    for await (const chunk of client) {
      const lines = String(chunk).split("\n");
      const tail = lines.pop()!;
      for (const line of lines) {
        if (closing || client.destroyed) return;
        if (bytes + Buffer.byteLength(line) > maxCommandBytes) return;
        fragments.push(line);
        const command = fragments.join("").trim();
        fragments = [];
        bytes = 0;
        if (command) {
          try { await handle(client, command); }
          catch (error) { reportError(client, error); }
        }
      }
      bytes += Buffer.byteLength(tail);
      if (bytes > maxCommandBytes) return;
      if (tail) fragments.push(tail);
    }
  }

  function close(): Promise<void> {
    closing ??= new Promise<void>((resolve, reject) => {
      for (const client of clients) client.destroy();
      server.close((error) => {
        try {
          fs.unlinkSync(socketPath);
        } catch {
          // Socket may already be unlinked by libuv or startup failure.
        }
        if (error) reject(error);
        else resolve();
      });
    });
    return closing;
  }

  await new Promise<void>((resolve, reject) => {
    if (!checkLiveDir(liveDir)) throw new Error("Missing live socket directory");
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    fs.chmodSync(socketPath, 0o600);
  } catch (error) {
    await close();
    throw error;
  }
  server.unref();

  return {
    emit(event) {
      if (clients.size === 0) return;
      const line = encode(event);
      for (const client of clients) {
        write(client, line);
      }
    },
    close,
  };
}
