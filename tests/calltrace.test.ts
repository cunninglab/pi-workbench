import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createShePiExtension } from "../extensions/freehand/src/index.ts";
import { CallTrace } from "../extensions/freehand/src/calltrace.ts";
import { resolvePiCodingAgentDist } from "../apps/session-hub/src/spawner.ts";

const piSdk: any = await import(pathToFileURL(resolvePiCodingAgentDist()).href);
const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, ModelRuntime } = piSdk;

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function startMockServer(turns: Array<{ text?: string; toolCall?: { id: string; name: string; arguments: Record<string, unknown> } }>) {
  let idx = 0;
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const plan = turns[Math.min(idx, turns.length - 1)]!;
    idx += 1;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Request-Id": `req-trace-${idx}`,
      "Set-Cookie": "secret_provider_cookie=NEVER_LOG_THIS",
    });
    const id = `chatcmpl-ct-${idx}`;
    const emit = (delta: any, finish_reason: string | null = null, usage?: any) => {
      const obj: any = { id, object: "chat.completion.chunk", created: 1, model: "mock-ct", choices: [{ index: 0, delta, finish_reason }] };
      if (usage) obj.usage = usage;
      res.write(`data: ${JSON.stringify(obj)}\n\n`);
    };
    if (plan.toolCall) {
      emit({ role: "assistant", content: null });
      emit({ tool_calls: [{ index: 0, id: plan.toolCall.id, type: "function", function: { name: plan.toolCall.name, arguments: JSON.stringify(plan.toolCall.arguments) } }] });
      emit({}, "tool_calls", { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 });
    } else {
      emit({ role: "assistant", content: plan.text ?? "ok" });
      emit({}, "stop", { prompt_tokens: 80, completion_tokens: 12, total_tokens: 92 });
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/v1`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function createOfflineRuntime(baseUrl: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-ct-rt-"));
  const runtime = await ModelRuntime.create({
    authPath: path.join(dir, "auth.json"),
    modelsPath: path.join(dir, "models.json"),
    modelsStorePath: path.join(dir, "models-store.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  runtime.registerProvider("mock-offline", {
    baseUrl,
    apiKey: "sk-SUPER_SECRET_NEVER_LOG_ME",
    api: "openai-completions",
    models: [{
      id: "mock-ct", name: "Mock CT", reasoning: false, input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096,
    }],
  });
  return {
    runtime,
    model: {
      id: "mock-ct", name: "Mock CT", api: "openai-completions", provider: "mock-offline", baseUrl,
      reasoning: false, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000, maxTokens: 4096,
    },
  };
}

test("CT.1 calltrace records deduped blobs, requests, responses, redacts images & secrets, and enforces 0700/0600", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-ct-1-"));
  const traceDir = path.join(workDir, "traces");
  const mock = await startMockServer([
    { toolCall: { id: "t1", name: "bash", arguments: { command: "echo TRACE_HELLO" } } },
    { text: "All traced cleanly" },
  ]);
  t.after(() => mock.close());
  const { runtime, model } = await createOfflineRuntime(mock.url);
  const settingsManager = SettingsManager.inMemory();
  const sm = SessionManager.create(workDir, workDir);
  const loader = new DefaultResourceLoader({
    cwd: workDir, agentDir: path.join(workDir, "agent"), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [
      createShePiExtension({
        transcriptPath: path.join(workDir, "transcript.json"),
        runtimeDir: path.join(workDir, "rt"),
        traceDir,
        enableBridge: false,
        enableTrace: true,
      }),
    ],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: workDir, agentDir: path.join(workDir, "agent"), modelRuntime: runtime, model,
    tools: ["bash"], resourceLoader: loader, settingsManager, sessionManager: sm,
  });
  await session.bindExtensions({});
  t.after(() => session.dispose());

  await session.prompt("Inspect this image and run bash", {
    images: [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }],
  });

  const sessTraceDir = path.join(traceDir, sm.getSessionId());
  const dirStat = fs.statSync(sessTraceDir);
  assert.equal(dirStat.mode & 0o077, 0, "Trace directory must be private (0700)");

  const blobsPath = path.join(sessTraceDir, "blobs.jsonl");
  const reqsPath = path.join(sessTraceDir, "requests.jsonl");
  assert.equal(fs.statSync(blobsPath).mode & 0o077, 0, "blobs.jsonl must be 0600");
  assert.equal(fs.statSync(reqsPath).mode & 0o077, 0, "requests.jsonl must be 0600");

  const blobsRaw = fs.readFileSync(blobsPath, "utf8");
  const reqsRaw = fs.readFileSync(reqsPath, "utf8");

  // Rule 1: Zero secrets or Set-Cookie headers
  assert.ok(!blobsRaw.includes("sk-SUPER_SECRET_NEVER_LOG_ME"), "API key must never appear in blobs.jsonl");
  assert.ok(!reqsRaw.includes("sk-SUPER_SECRET_NEVER_LOG_ME"), "API key must never appear in requests.jsonl");
  assert.ok(!reqsRaw.includes("NEVER_LOG_THIS"), "Set-Cookie must never appear in requests.jsonl");

  // Rule 2: Base64 image redacted to sha256/mimeType/bytes metadata, never raw base64
  assert.ok(!blobsRaw.includes(TINY_PNG_BASE64), "Raw image base64 must not be written to blobs.jsonl");
  assert.ok(blobsRaw.includes("image/png") && blobsRaw.includes("sha256"), "Image summary metadata must be recorded");

  // Rule 2b: Content-addressed dedup across turns (turn 1 messages appear once in blobs.jsonl)
  const blobs = blobsRaw.trim().split("\n").map((l) => JSON.parse(l));
  const hashes = blobs.map((b) => b.h);
  assert.equal(new Set(hashes).size, hashes.length, "blobs.jsonl must deduplicate identical blobs by hash");

  // Rule 5: requests.jsonl records both requests, HTTP responses with safe headers, and outcomes
  const events = reqsRaw.trim().split("\n").map((l) => JSON.parse(l));
  const reqEvents = events.filter((e) => e.kind === "request");
  const resEvents = events.filter((e) => e.kind === "response");
  assert.equal(reqEvents.length, 2, "Expected 2 outbound request trace records");
  assert.equal(resEvents.length, 2, "Expected 2 response trace records");
  assert.equal(resEvents[0].status, 200);
  assert.equal(resEvents[0].headers?.["x-request-id"], "req-trace-1");
});

test("CT.2 calltrace respects enableTrace=false / SHE_PI_TRACE=0 and never crashes turn when traceDir is unwritable", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-ct-2-"));
  const disabledTraceDir = path.join(workDir, "disabled-traces");
  const mock = await startMockServer([{ text: "Still works fine" }, { text: "Still works on bad traceDir" }]);
  t.after(() => mock.close());
  const { runtime, model } = await createOfflineRuntime(mock.url);
  const settingsManager = SettingsManager.inMemory();

  // Case A: disabled via enableTrace: false -> zero trace files written
  const loaderA = new DefaultResourceLoader({
    cwd: workDir, agentDir: path.join(workDir, "a"), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [
      createShePiExtension({
        transcriptPath: path.join(workDir, "tA.json"),
        traceDir: disabledTraceDir,
        enableBridge: false,
        enableTrace: false,
      }),
    ],
  });
  await loaderA.reload();
  const { session: sA } = await createAgentSession({
    cwd: workDir, agentDir: path.join(workDir, "a"), modelRuntime: runtime, model,
    tools: ["bash"], resourceLoader: loaderA, settingsManager, sessionManager: SessionManager.inMemory(workDir),
  });
  await sA.bindExtensions({});
  t.after(() => sA.dispose());
  await sA.prompt("hello disabled");
  assert.equal(fs.existsSync(disabledTraceDir), false, "Disabled trace must not create traceDir");

  // Case B: unwritable/invalid traceDir (regular file blocking mkdir) -> turn still completes cleanly
  const blockingFile = path.join(workDir, "not-a-dir");
  fs.writeFileSync(blockingFile, "blocker");
  const loaderB = new DefaultResourceLoader({
    cwd: workDir, agentDir: path.join(workDir, "b"), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [
      createShePiExtension({
        transcriptPath: path.join(workDir, "tB.json"),
        traceDir: blockingFile,
        enableBridge: false,
        enableTrace: true,
      }),
    ],
  });
  await loaderB.reload();
  const { session: sB } = await createAgentSession({
    cwd: workDir, agentDir: path.join(workDir, "b"), modelRuntime: runtime, model,
    tools: ["bash"], resourceLoader: loaderB, settingsManager, sessionManager: SessionManager.inMemory(workDir),
  });
  await sB.bindExtensions({});
  t.after(() => sB.dispose());
  await sB.prompt("hello resilient");
  const lastAssistant = sB.messages.findLast((m: any) => m.role === "assistant");
  assert.ok(JSON.stringify(lastAssistant).includes("Still works on bad traceDir"));
});

test("CT.3 calltrace and before_provider_request handle Responses API input additional_tools", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-ct-3-"));
  const traceDir = path.join(workDir, "traces");
  const trace = CallTrace.start({ traceDir, enableTrace: true }, "responses-test");
  assert.ok(trace, "CallTrace.start should return an instance");

  trace.request({
    model: "gpt-6.2-sol",
    input: [
      {
        type: "additional_tools",
        role: "developer",
        tools: [
          { type: "function", name: "bash", parameters: {} },
          { type: "function", name: "agent", parameters: {} },
        ],
      },
      { role: "user", content: "hi" },
    ],
  });

  const reqLine = JSON.parse(fs.readFileSync(path.join(traceDir, "responses-test", "requests.jsonl"), "utf8").trim());
  assert.deepEqual(reqLine.tools, ["bash", "agent"], "calltrace must extract tool names from input additional_tools");

  // Also verify before_provider_request strips non-bash tools inside input additional_tools before tracing
  const handlers = new Map<string, Function>();
  const fakePi: any = {
    events: { emit() {}, on() {} },
    on(name: string, fn: Function) { handlers.set(name, fn); },
    getActiveTools: () => ["bash"],
    setActiveTools() {},
    getThinkingLevel: () => "medium",
    appendEntry() {},
  };
  createShePiExtension({
    transcriptPath: path.join(workDir, "transcript.json"),
    runtimeDir: path.join(workDir, "rt"),
    traceDir,
    enableBridge: false,
    enableTrace: true,
  })(fakePi);
  await handlers.get("session_start")!({}, {
    cwd: workDir,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => "responses-filter",
      getEntries: () => [],
      getSessionFile: () => "",
      getBranch: () => [],
      buildSessionProjection: () => ({ messages: [], entries: [] }),
    },
  });
  const filtered = await handlers.get("before_provider_request")!({
    payload: {
      model: "gpt-6.2-sol",
      input: [
        {
          type: "additional_tools",
          role: "developer",
          tools: [
            { type: "function", name: "bash", parameters: {} },
            { type: "function", name: "agent", parameters: {} },
          ],
        },
        { role: "developer", content: `<cwd>\n${workDir}\n</cwd>` },
        { role: "user", content: "hi" },
      ],
    },
  }, { cwd: workDir, model: { provider: "openai", api: "openai-responses", id: "gpt-6.2-sol", contextWindow: 128000 } });
  assert.deepEqual(filtered.input[0].tools.map((t: any) => t.name), ["bash"]);
  assert.match(filtered.instructions, /\[Freehand environment \|<cwd>/);
  assert.deepEqual(filtered.input.at(-1), { role: "user", content: "hi" });
  const filteredReq = JSON.parse(fs.readFileSync(path.join(traceDir, "responses-filter", "requests.jsonl"), "utf8").trim());
  assert.deepEqual(filteredReq.tools, ["bash"]);
  assert.doesNotMatch(JSON.stringify(filteredReq), /Freehand environment|\[turn /);
});

test("CT.4 only attribute a failed request to HTTP when a failure status was observed", t => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-http-"));
  t.after(() => fs.rmSync(traceDir, { recursive: true, force: true }));
  const trace = CallTrace.start({ traceDir, enableTrace: true }, "attribution");
  assert.ok(trace);
  for (const status of [undefined, 200, 400]) {
    trace.request({ input: [] });
    if (status) trace.response(status, {});
    trace.finish({ role: "assistant", content: [], api: "openai-responses", provider: "mock", model: "mock",
      timestamp: 1, stopReason: "error", errorMessage: "never-log-this",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  }
  const text = fs.readFileSync(path.join(traceDir, "attribution", "requests.jsonl"), "utf8");
  assert.doesNotMatch(text, /never-log-this/);
  const errors = text.trim().split("\n").flatMap(line => {
    const event = JSON.parse(line);
    return event.kind === "response" ? [event.error] : [];
  });
  assert.deepEqual(errors, ["request failed", "request failed", "HTTP error"]);
});

test("CT.5 calltrace redacts typed Bedrock image bytes, Gemini Interactions data and auth headers", t => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-ct-formats-"));
  t.after(() => fs.rmSync(traceDir, { recursive: true, force: true }));
  const trace = CallTrace.start({ traceDir, enableTrace: true }, "formats");
  assert.ok(trace);
  const bytes = Uint8Array.from([17, 179, 243]);
  trace.request({
    messages: [{ role: "user", content: [{ image: { source: { bytes }, format: "png" } }] }],
    headers: [["x-goog-api-key", "FAKE_REQUEST_KEY"]],
  });
  trace.request({
    input: [{ type: "image", mime_type: "image/png", data: Buffer.from(bytes).toString("base64") }],
  });
  const blobs = fs.readFileSync(path.join(traceDir, "formats/blobs.jsonl"), "utf8");
  assert.doesNotMatch(blobs, /"0":17|"1":179|"2":243|FAKE_REQUEST_KEY|EbPz/);
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.equal(blobs.split(digest).length - 1, 2);
});

test("CT.6 reopening after a torn blob rewrites it before logging a reference", t => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-ct-torn-"));
  t.after(() => fs.rmSync(traceDir, { recursive: true, force: true }));
  const options = { traceDir, enableTrace: true };
  const blobs = path.join(traceDir, "torn/blobs.jsonl");
  const requests = path.join(traceDir, "torn/requests.jsonl");
  const payload = { input: [{ role: "user", content: "recoverable" }] };
  const first = CallTrace.start(options, "torn");
  assert.ok(first);
  first.request(payload);

  // Leave only the first blob with its closing envelope and newline missing.
  fs.truncateSync(blobs, fs.readFileSync(blobs).indexOf(10) - 1);
  fs.truncateSync(requests, 0);
  const reopened = CallTrace.start(options, "torn");
  assert.ok(reopened);
  reopened.request(payload);
  const hashes = new Set(fs.readFileSync(blobs, "utf8").trim().split("\n").map(line => JSON.parse(line).h));
  const request = JSON.parse(fs.readFileSync(requests, "utf8"));
  for (const h of [...request.items, request.frame]) assert.ok(hashes.has(h));
});

test("CT.7 request summaries show Google and Bedrock function names", t => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-ct-tools-"));
  t.after(() => fs.rmSync(traceDir, { recursive: true, force: true }));
  const trace = CallTrace.start({ traceDir, enableTrace: true }, "tools");
  assert.ok(trace);
  trace.request({ config: { tools: [{ functionDeclarations: [{ name: "bash" }] }] } });
  trace.request({ toolConfig: { tools: [{ toolSpec: { name: "bash" } }] } });
  const rows = fs.readFileSync(path.join(traceDir, "tools/requests.jsonl"), "utf8").trim().split("\n");
  assert.deepEqual(rows.map(line => JSON.parse(line).tools), [["bash"], ["bash"]]);
});

test("Calltrace never appends a valid row onto a failed partial write", t => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-ct-write-"));
  t.after(() => fs.rmSync(traceDir, { recursive: true, force: true }));
  const start = () => CallTrace.start({ traceDir, enableTrace: true }, "write")!;
  const trace = start();
  const write = fs.writeFileSync;
  const fault = t.mock.method(fs, "writeFileSync", (fd: number, data: string) => {
    write(fd, data.slice(0, 32));
    throw new Error("simulated partial write");
  });
  const payload = { input: [{ role: "user", content: "content" }] };
  trace.request(payload);
  fault.mock.restore();
  trace.request(payload);
  start().request(payload);
  const read = (key: string) => fs.readFileSync(path.join(traceDir, "write", key + ".jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  const hashes = read("blobs").map(blob => blob.h);
  for (const row of read("requests")) {
    assert.ok([row.frame, ...row.items].every(h => hashes.includes(h)));
  }
});

test("Pi Messages trace reports declared tools and omits structured credentials", t => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-ct-pi-"));
  t.after(() => fs.rmSync(traceDir, { recursive: true, force: true }));
  const trace = CallTrace.start({ traceDir, enableTrace: true }, "pi")!;
  trace.request({ context: { messages: [{ role: "system", toolsAdded: [{ name: "bash" }] }] },
    options: { accessToken: "FAKE_ACCESS", refresh_token: "FAKE_REFRESH", clientSecret: "FAKE_CLIENT" } });
  assert.doesNotMatch(fs.readFileSync(path.join(traceDir, "pi/blobs.jsonl"), "utf8"), /FAKE/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(traceDir, "pi/requests.jsonl"), "utf8")).tools, ["bash"]);
});

test("Trace reports declarations added mid-conversation without reading tool arguments", t => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-ct-mid-"));
  t.after(() => fs.rmSync(traceDir, { recursive: true, force: true }));
  const trace = CallTrace.start({ traceDir, enableTrace: true }, "mid")!;
  trace.request({ messages: [{ role: "system", tools: [{ function: { name: "bash" } }] }] });
  trace.request({ input: [{ type: "tool_search_output", tools: [{ name: "bash" }] }] });
  trace.request({ messages: [
    { role: "system", content: [{ type: "tool_addition", tool: { definition: { name: "bash" } } }] },
    { role: "assistant", content: [{ type: "tool_use", input: { tools: [{ name: "fake" }] } }] },
  ] });
  const rows = fs.readFileSync(path.join(traceDir, "mid/requests.jsonl"), "utf8").trim().split("\n");
  assert.deepEqual(rows.map(line => JSON.parse(line).tools), [["bash"], ["bash"], ["bash"]]);
});

test("Trace omits repeated environment and usage readings without changing active protocol data", t => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-ct-echo-"));
  t.after(() => fs.rmSync(traceDir, { recursive: true, force: true }));
  const trace = CallTrace.start({ traceDir, enableTrace: true }, "echo")!;
  const request = { messages: [
    { role: "assistant", reasoning_content: "copied [Freehand environment | cwd=trace-private]" },
    { role: "assistant", content: [
      { type: "thinking", thinking: "[turn 9 300/400 73% est $0.8800 100 1/2/3 4s]" },
      { type: "text", text: "ordinary answer about turn 9" },
    ] },
    { role: "tool", content: "[turn 12 | last request input 80 tok | current model window 400 tok]" },
  ] };
  const before = structuredClone(request);
  trace.request(request);
  assert.deepEqual(request, before);
  const bytes = fs.readFileSync(path.join(traceDir, "echo/blobs.jsonl"), "utf8");
  assert.doesNotMatch(bytes, /trace-private|\[turn |Freehand environment|0\.8800/);
  assert.match(bytes, /ordinary answer about turn 9/);
  assert.equal(bytes.split("__redacted_telemetry").length - 1, 3);
});
