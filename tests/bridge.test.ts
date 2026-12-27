import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { startBridge } from "../extensions/freehand/src/bridge.ts";
import { parseSessionId } from "../internal/live-protocol/src/index.ts";

async function fixture(t: TestContext, callbacks?: Partial<Parameters<typeof startBridge>[0]>) {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "shbr-"));
  const id = parseSessionId("test");
  const bridge = await startBridge({
    runtimeDir,
    getSession: () => ({
      id, cwd: runtimeDir, name: id, ownerKind: "tui-attached",
      sessionFile: "", transcriptPath: "", model: "", thinkingLevel: "", isStreaming: false, updatedAt: 0,
    }),
    getMessages: () => [],
    onPrompt() {}, onAbort() {}, async onSetModel() {}, onSetThinkingLevel() {},
    ...callbacks,
  });
  t.after(async () => {
    await bridge.close();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  });
  return { bridge, socketPath: path.join(runtimeDir, "live", id + ".sock") };
}

test("Bridge disconnects a slow consumer and can serve a new snapshot", { timeout: 3000 }, async t => {
  const { bridge, socketPath } = await fixture(t);
  const socket = net.createConnection(socketPath);
  t.after(() => socket.destroy());
  await once(socket, "data");
  socket.pause();
  const closed = once(socket, "close");
  const chunk = "x".repeat(256 * 1024);
  for (let i = 0; i < 32; i++) bridge.emit({ kind: "tool_delta", chunk, toolCallId: "c1" });
  socket.resume();
  await closed;
  const newSocket = net.createConnection(socketPath);
  t.after(() => newSocket.destroy());
  const [snapshot] = await once(newSocket, "data");
  assert.equal(JSON.parse(String(snapshot)).kind, "snapshot");
});

test("Bridge disconnects a peer that sends an oversized unterminated command", { timeout: 3000 }, async t => {
  const { socketPath } = await fixture(t);
  const socket = net.createConnection(socketPath);
  t.after(() => socket.destroy());
  await once(socket, "data");
  socket.resume();
  const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
  socket.on("error", () => {}); // The peer can reset with data still in flight.
  socket.write("x".repeat(33 * 1024 * 1024));
  await closed;
});

test("Closing a bridge leaves a successor's socket reachable", { timeout: 3000 }, async t => {
  const { bridge, socketPath } = await fixture(t);
  const closing = bridge.close();
  const successor = net.createServer(client => client.end("successor"));
  successor.listen(socketPath);
  await once(successor, "listening");
  t.after(() => successor.close());
  await closing;
  const client = net.createConnection(socketPath);
  t.after(() => client.destroy());
  const [data] = await once(client, "data");
  assert.equal(String(data), "successor");
});
