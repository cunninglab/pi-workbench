import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { monitorEventLoopDelay, PerformanceObserver, performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const { sdk, extension, trace, scenario, baseUrl, dir, turns } = JSON.parse(process.argv[2]);
const boot = performance.now();
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await import(pathToFileURL(sdk).href);
const agentDir = path.join(dir, "agent");
const transcriptPath = path.join(dir, "transcript.json");
fs.mkdirSync(agentDir);
const modelRuntime = await ModelRuntime.create({
  authPath: path.join(agentDir, "auth.json"),
  modelsPath: path.join(agentDir, "models.json"),
  modelsStorePath: path.join(agentDir, "models-store.json"),
  allowModelNetwork: false,
  refreshOnCreate: false,
});
modelRuntime.registerProvider("bench", {
  api: "openai-completions", baseUrl, apiKey: "local-only",
  models: [{
    id: "bench", name: "bench", reasoning: false, input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 2_000_000, maxTokens: 4096,
  }],
});
const model = (await modelRuntime.getAvailable("bench")).find(m => m.provider === "bench" && m.id === "bench");
const settingsManager = SettingsManager.inMemory();
const sessionManager = SessionManager.create(dir, dir);
const settings = {
  cwd: dir, agentDir, settingsManager, noExtensions: true, noSkills: true,
  noPromptTemplates: true, noThemes: true, noContextFiles: true,
};
const io = () => {
  if (process.platform !== "linux") return {};
  return Object.fromEntries(fs.readFileSync("/proc/self/io", "utf8").trim().split("\n")
    .map(line => { const [key, value] = line.split(": "); return [key, Number(value)]; }));
};
function metrics() {
  return { at: performance.now(), cpu: process.cpuUsage(), io: io(), ...process.memoryUsage() };
}
const diff = (from, to) => Object.fromEntries(Object.keys(to).map(k => [k, to[k] - from[k]]));
const measurement = (from, to) => ({
  ms: to.at - from.at, cpuUs: diff(from.cpu, to.cpu), io: diff(from.io, to.io),
  rss: to.rss, heapUsed: to.heapUsed, external: to.external,
});

const rows = scenario === "large" ? 128 : scenario === "long" ? 512 : 0;
for (let i = 0; i < rows; i++) {
  sessionManager.appendMessage({
    role: "user", content: `historic-${i} ` + "x".repeat(scenario === "large" ? 8192 : 64), timestamp: i * 2 + 1,
  });
  sessionManager.appendMessage({
    role: "assistant", content: [{ type: "text", text: `old-answer-${i}` }],
    model: model.id, provider: model.provider, api: model.api, stopReason: "stop", timestamp: i * 2 + 2,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
}
const seedDone = performance.now();
const startup = metrics();
if (extension) {
  const { createShePiExtension } = await import(pathToFileURL(extension).href);
  settings.extensionFactories = [createShePiExtension({
    transcriptPath, runtimeDir: dir, enableBridge: false, enableTrace: trace,
  })];
}
const loader = new DefaultResourceLoader(settings);
await loader.reload();
const { session, extensionsResult } = await createAgentSession({
  cwd: dir, agentDir, modelRuntime, model, tools: ["bash"], resourceLoader: loader, settingsManager, sessionManager,
});
const errors = [...extensionsResult.errors];
await session.bindExtensions({ onError: (error) => errors.push(error) });
const bound = metrics();
const delay = monitorEventLoopDelay({ resolution: 1 });
delay.enable();
const gc = [];
const observer = new PerformanceObserver(list => {
  for (const entry of list.getEntries()) gc.push({ at: entry.startTime, ms: entry.duration, kind: entry.detail.kind });
});
observer.observe({ entryTypes: ["gc"] });
const results = [];
const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

for (let i = 0; i < turns; i++) {
  if (scenario === "edits" && i > 0) {
    const draft = JSON.parse(fs.readFileSync(transcriptPath, "utf8"));
    for (const row of Array.isArray(draft) ? draft : draft.messages) {
      if (row.role !== "user") continue;
      if (typeof row.content === "string") row.content = row.content.replaceAll("remove-me-", "edited-");
      else if (Array.isArray(row.content)) for (const block of row.content) {
        if (block.type === "text" && typeof block.text === "string" && !block.$ref) block.text = block.text.replaceAll("remove-me-", "edited-");
      }
    }
    fs.writeFileSync(transcriptPath + ".next", JSON.stringify(draft));
    fs.renameSync(transcriptPath + ".next", transcriptPath);
  }
  const from = metrics();
  await session.prompt(`${scenario}-round-${i}${scenario === "edits" ? " remove-me-" + i : ""}`, {
    images: scenario === "image" ? [{ type: "image", mimeType: "image/png", data: image }] : [],
  });
  const to = metrics();
  assert.equal(session.messages.at(-1)?.stopReason, "stop");
  results.push(measurement(from, to));
}
const disk = {
  transcript: fs.statSync(transcriptPath, { throwIfNoEntry: false })?.size ?? 0,
  journal: fs.statSync(sessionManager.getSessionFile(), { throwIfNoEntry: false })?.size ?? 0,
};
const reloadStart = metrics();
await session.reload();
const reloaded = metrics();
await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
session.dispose();
await new Promise(resolve => setImmediate(resolve));
observer.disconnect();
delay.disable();
assert.deepEqual(errors, []);
const traceRoot = path.join(dir, "traces");
if (extension && trace) {
  const tracePath = path.join(traceRoot, sessionManager.getSessionId());
  const jsonl = filename => fs.readFileSync(path.join(tracePath, filename), "utf8").trimEnd().split("\n")
    .map(line => JSON.parse(line));
  const frames = jsonl("requests.jsonl");
  const blobs = new Set(jsonl("blobs.jsonl").map(blob => blob.h));
  const requests = frames.filter(frame => frame.kind === "request");
  const responses = frames.filter(frame => frame.kind === "response");
  assert.equal(requests.length, turns, "trace dropped a request");
  assert.deepEqual(responses.map(frame => frame.n), requests.map(frame => frame.n), "trace response pairing");
  assert.ok(requests.every(req => blobs.has(req.frame) && req.items.every(hash => blobs.has(hash))));
} else {
  assert.equal(fs.existsSync(traceRoot), false, "disabled trace created files");
}
console.log(JSON.stringify({
  boot, seedDone, ready: bound.at, startup: measurement(startup, bound),
  reload: measurement(reloadStart, reloaded), turns: results, gc,
  peakRSSKiB: process.resourceUsage().maxRSS, disk,
  loopDelayMs: { p50: delay.percentile(50) / 1e6, p95: delay.percentile(95) / 1e6, p99: delay.percentile(99) / 1e6 },
}));
