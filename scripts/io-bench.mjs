// Run each checkout in its own process. See docs/io-evidence.md.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";

async function waitUntil(test, timeout = 750) {
  const deadline = Date.now() + timeout;
  while (!test() && Date.now() < deadline) await setImmediate();
  assert.ok(test(), "active consumer did not receive expected NDJSON frames");
}
import { pathToFileURL } from "node:url";

const root = process.argv[2] ?? ".";
const selected = process.argv[3] ?? "trace";
const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheio-"));
const src = fs.existsSync(path.resolve(root, "extensions/freehand/src")) ? "extensions/freehand/src" : "packages/pi-freehand-ext/src";
const source = name => import(pathToFileURL(path.resolve(root, src, name)));
const samples = {};
const calls = {};
const instrument = process.argv.includes("--count");
if (instrument) {
  for (const name of ["lstatSync", "openSync", "writeSync", "writeFileSync", "readSync", "closeSync"]) {
    calls[name] = 0;
    const original = fs[name];
    fs[name] = (...args) => {
      calls[name]++;
      return original(...args);
    };
  }
}
async function measure(label, work) {
  const start = performance.now();
  const cpu = process.cpuUsage();
  const rss = process.memoryUsage.rss();
  const result = await work();
  (samples[label] ??= []).push({
    ms: performance.now() - start,
    cpuUs: Object.values(process.cpuUsage(cpu)).reduce((a, b) => a + b, 0),
    rssDelta: process.memoryUsage.rss() - rss,
    ...(instrument && { calls: { ...calls } }),
  });
  for (const name of Object.keys(calls)) calls[name] = 0;
  return result;
}

try {
  if (selected === "trace" || selected === "trace-off") {
    const enabled = selected === "trace";
    const { CallTrace } = await source("calltrace.ts");
    const settings = { runtimeDir, enableTrace: enabled };
    const image = Buffer.alloc(1024 * 1024, 0xba).toString("base64");
    const make = (length, tag) => {
      const input = Array.from({ length }, (_, i) => ({
        type: i % 2 ? "function_call_output" : "message",
        content: [{ type: "input_text", text: tag + i + ": " + "X".repeat(512) }],
      }));
      if (length > 10) input.push({ type: "input_image", image_url: "data:image/png;base64," + image });
      return { model: "local-mock", input, tools: [{ type: "function", name: "bash" }] };
    };
    for (const [label, count, repeats] of [["short", 8, 24], ["history", 4096, 8]]) {
      for (let run = 0; run < repeats; run++) {
        const payload = make(count, label);
        const id = label + run;
        let trace = await measure(label + ".start", () => CallTrace.start(settings, id));
        await measure(label + ".first", () => trace?.request(payload));
        for (let turn = 0; turn < 4; turn++) {
          payload.input.push({ role: "user", content: "next turn " + turn });
          await measure(label + ".warm", () => trace?.request(payload));
        }
        trace = await measure(label + ".reopen", () => CallTrace.start(settings, id));
        await measure(label + ".reused", () => trace?.request(payload));
        if (enabled) {
          const dir = path.join(runtimeDir, "traces", id);
          const raw = fs.readFileSync(path.join(dir, "blobs.jsonl"), "utf8");
          const hashes = new Set(raw.trim().split("\n").map(line => JSON.parse(line).h));
          const rows = fs.readFileSync(path.join(dir, "requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
          assert.equal(hashes.size, payload.input.length + 1);
          assert.equal(rows.length, 6);
          for (const row of rows) {
            assert.ok(row.tools.includes("bash"));
            for (const hash of [...row.items, row.frame]) assert.ok(hashes.has(hash));
          }
          assert.ok(!raw.includes(image));
        }
        for (const name of Object.keys(calls)) calls[name] = 0;
      }
    }
  } else if (selected === "bridge") {
    const { startBridge } = await source("bridge.ts");
    const chunk = "x".repeat(64 * 1024);
    const session = {
      id: "bench", cwd: runtimeDir, name: "bench", ownerKind: "tui-attached",
      sessionFile: "", transcriptPath: "", model: "", thinkingLevel: "", isStreaming: false, updatedAt: 0,
    };
    const bridge = await measure("bridge.start", () => startBridge({
      runtimeDir, getSession: () => session, getMessages: () => [],
      onPrompt() {}, onAbort() {}, async onSetModel() {}, onSetThinkingLevel() {},
    }));
    const socketPath = path.join(runtimeDir, "live", "bench.sock");
    function emit() {
      bridge.emit({ kind: "tool_delta", chunk, toolCallId: "bench" });
    }
    for (const mode of ["disconnected", "active", "stalled"]) {
      const socket = mode === "disconnected" ? undefined : net.createConnection(socketPath);
      let lines = 0;
      await measure(mode + ".connect", async () => {
        if (socket) await once(socket, "data");
        if (mode === "stalled") socket.pause();
        else socket?.on("data", data => {
          for (const byte of data) if (byte === 10) lines++;
        });
      });
      for (let i = 0; i < 64; i++) {
        await measure(mode + ".emit", () => {
          for (let j = 0; j < 4; j++) emit();
        });
        if (mode === "active") await waitUntil(() => lines === (i + 1) * 4);
      }
      if (socket) {
        const closed = once(socket, "close");
        const disconnected = new Promise(resolve => {
          socket.resume();
          setTimeout(() => resolve(false), 250).unref();
          void closed.then(() => resolve(true));
        });
        if (mode === "active") {
          assert.equal(lines, 256);
          socket.destroy();
        } else {
          samples.stalledDisconnected = await disconnected;
          socket.destroy();
        }
        await closed;
      }
      await setImmediate();
    }
    await measure("bridge.close", () => bridge.close());
  } else throw new Error("Choose trace, trace-off or bridge");
  console.log(JSON.stringify({ selected, node: process.version, usage: process.resourceUsage(), samples }));
} finally {
  fs.rmSync(runtimeDir, { recursive: true, force: true });
}
