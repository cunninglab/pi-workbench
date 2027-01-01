import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionFactory, SessionManager as PiSessionManager } from "@earendil-works/pi-coding-agent";
import { resolvePiCodingAgentDist } from "../apps/session-hub/src/spawner.ts";
import { TurnTelemetry } from "../extensions/freehand/src/tail.ts";
import { capture, hash, stitch } from "../extensions/freehand/src/transcript.ts";
import { createShePiExtension, shePiReadContextChannel, type ShePiContextView } from "../extensions/freehand/src/index.ts";

const {
  createAgentSession,
  createBashTool,
  getDocsPath,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  ModelRuntime,
} = await import(pathToFileURL(resolvePiCodingAgentDist()).href);

const draftRevisions = new Map<string, string>();

function readDraft(file: string): { base_rev: string; messages: any[] } {
  const draft = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(typeof draft.base_rev, "string");
  draftRevisions.set(file, draft.base_rev);
  return draft;
}

function draftBytes(file: string, messages: unknown[]) {
  let revision: string | undefined;
  try {
    revision = readDraft(file).base_rev;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    revision = draftRevisions.get(file);
  }
  assert.ok(revision);
  return JSON.stringify({ base_rev: revision, messages });
}

function writeDraft(file: string, messages: unknown[]) {
  fs.writeFileSync(file, draftBytes(file, messages));
}

function writeRecoveryDraft(file: string, messages: unknown[]) {
  const { base_rev } = readDraft(file + ".recovery");
  fs.writeFileSync(file, JSON.stringify({ base_rev, messages }));
}

function writeBrokenDraft(file: string, bytes: string) {
  try { readDraft(file); } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  fs.writeFileSync(file, bytes);
}

function replaceDraftCommand(messages: unknown[]) {
  return `node -e 'const fs = require("fs"), p = "transcript.json", d = JSON.parse(fs.readFileSync(p)); d.messages = ${JSON.stringify(messages)}; fs.writeFileSync(p, JSON.stringify(d))'`;
}

interface ScriptedTurn {
  text?: string;
  thinking?: string;
  acceptProposal?: boolean;
  additionalCalls?: NonNullable<ScriptedTurn["toolCall"]>[];
  toolCall?: { id: string; name: string; arguments: Record<string, unknown> };
  delayMs?: number;
  reject?: boolean | number;
  rejectMessage?: string;
  streamError?: { code: string; message: string };
  overflow?: boolean;
  promptTokens?: number;
  usage?: Record<string, unknown> | null;
}

async function startMockOpenAIServer(turns: ScriptedTurn[]) {
  const captured: Array<{ body: any }> = [];
  let idx = 0;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    captured.push({ body });

    const plan = turns[Math.min(idx, turns.length - 1)]!;
    idx += 1;
    if (plan.reject || plan.overflow) {
      res.writeHead(typeof plan.reject === "number" ? plan.reject : 400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { type: "invalid_request_error", message: plan.overflow ? "Your input exceeds the context window of this model" : plan.rejectMessage ?? "bad edited context" } }));
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    if (req.url === "/v1/responses") {
      const type = plan.streamError ? "response.failed" : "response.completed";
      const response = { id: `resp_test_${idx}`, model: "mock-local", output: [],
        status: plan.streamError ? "failed" : "completed", error: plan.streamError };
      res.end(`event: ${type}\ndata: ${JSON.stringify({ type, response })}\n\n`);
      return;
    }

    const id = `chatcmpl-test-${idx}`;
    const send = (delta: Record<string, unknown>, finish_reason: string | null = null, usage?: Record<string, number>) => {
      const payload: Record<string, unknown> = {
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "mock-local",
        choices: [{ index: 0, delta, finish_reason }],
      };
      if (usage && plan.usage !== null) payload.usage = plan.usage ?? { ...usage, prompt_tokens_details: { cached_tokens: 0 } };
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    if (plan.delayMs) {
      res.flushHeaders();
      await new Promise((r) => setTimeout(r, plan.delayMs));
    }

    if (plan.thinking) send({ role: "assistant", reasoning_content: plan.thinking });
    const tool = plan.acceptProposal ? {
      id: "fix", name: "bash", arguments: { command: body.messages.at(-1).content.split("Approved Bash command:\n")[1] ?? "false" },
    } : plan.toolCall;
    if (tool) {
      send({ role: "assistant", content: null });
      send({
        tool_calls: [tool, ...plan.additionalCalls ?? []].map((call, index) => ({
          index, id: call.id, type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        })),
      });
      send({}, "tool_calls", { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
    } else {
      send({ role: "assistant", content: plan.text ?? "ok" });
      send({}, "stop", { prompt_tokens: plan.promptTokens ?? 100, completion_tokens: 10, total_tokens: (plan.promptTokens ?? 100) + 10 });
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    captured,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeMockModel(baseUrl: string) {
  return {
    id: "mock-local",
    name: "Mock Local Vision Model",
    api: "openai-completions",
    provider: "mock-offline",
    baseUrl,
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };
}

async function createOfflineRuntime(baseUrl: string, model = makeMockModel(baseUrl)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-m1-rt-"));
  const runtime = await ModelRuntime.create({
    authPath: path.join(dir, "auth.json"),
    modelsPath: path.join(dir, "models.json"),
    modelsStorePath: path.join(dir, "models-store.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  runtime.registerProvider(model.provider, {
    baseUrl,
    apiKey: "offline-dummy-key",
    api: model.api,
    models: [model],
  });
  return runtime;
}

// Minimal valid 1x1 PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("M1.1 strict bash-only with Pi agent directory discovery", async (t) => {
  const mock = await startMockOpenAIServer([{ text: "strict bash ok" }]);
  t.after(() => mock.close());
  const runtime = await createOfflineRuntime(mock.url);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-m1-realplug-"));
  const runtimeDir = path.join(workDir, "rt");

  fs.writeFileSync(path.join(workDir, "AGENTS.md"), "PROJECT_SENTINEL");
  const skill = path.join(workDir, ".pi", "skills", "demo");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: demo\ndescription: SKILL_SENTINEL\n---\nHello");
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
  const settingsManager = SettingsManager.create(workDir, agentDir);
  const loader = new DefaultResourceLoader({
    cwd: workDir,
    agentDir,
    settingsManager,
    extensionFactories: [
      createShePiExtension({
        transcriptPath: path.join(workDir, "transcript.json"),
        runtimeDir,
        enableBridge: false,
      }),
    ],
  });
  await loader.reload();

  const { session, extensionsResult } = await createAgentSession({
    cwd: workDir,
    agentDir,
    modelRuntime: runtime,
    model: makeMockModel(mock.url),
    tools: ["bash"],
    resourceLoader: loader,
    settingsManager,
    sessionManager: SessionManager.inMemory(workDir),
  });

  await session.bindExtensions({});
  await session.prompt("hello with real plugins");

  assert.equal(extensionsResult.errors.length, 0);
  const sentTools = (mock.captured[0]?.body?.tools ?? []).map((t: any) => t.function?.name ?? t.name);
  assert.deepEqual(sentTools, ["bash"]);

  const sysMsg = (mock.captured[0]?.body?.messages ?? []).find(
    (m: any) => m.role === "system" || m.role === "developer",
  );
  for (const marker of ["transcript.json", "PROJECT_SENTINEL", "SKILL_SENTINEL", "<skills>", "<cwd>", "<model>"]) {
    assert.ok(sysMsg?.content.includes(marker), marker);
  }

  session.dispose();
  await mock.close();
});

test("telemetry includes cache reads and writes in the last request and renders only the current reading", () => {
  const telemetry = new TurnTelemetry();
  assert.match(telemetry.render(128000), /turn 1 .*last request input unavailable/);
  telemetry.record({
    input: 30, cacheRead: 100, cacheWrite: 20, output: 5, totalTokens: 155,
    cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 },
  });

  const current = telemetry.render(64000);
  assert.doesNotMatch(current, /turn 1 /);
  assert.match(current, /last request input 150 tok \| current model window 64000 tok/);
  assert.match(current, /run in\/out\/hit 150\/5\/100 \| cost unknown/);
});

test("telemetry decorates extension input on the wire but not in the draft", async t => {
  const context: ExtensionFactory = pi => {
    pi.on("before_agent_start", () => ({
      message: { customType: "fixture", content: [{ type: "text", text: "CONTEXT" }], display: false },
    }));
  };
  const { sm, open, mock, transcriptPath } = await draftSession(t, [{ text: "one" }, { text: "two" }], [context]);
  const session = await open(sm);
  await session.prompt("first");
  await session.prompt("second");
  const lines = mock.captured.map(({ body }) => JSON.stringify(body.messages).match(/\[turn [^\]]+\]/g));
  assert.equal(lines[0]?.length, 1);
  assert.equal(lines[1]?.length, 1);
  assert.notEqual(lines[1]?.[0], lines[0]?.[0]);
  assert.match(lines[1]?.[0] ?? "", /turn 2 .*run in\/out\/hit 100\/10\/0/);
  const disk = fs.readFileSync(transcriptPath, "utf8");
  assert.match(disk, /CONTEXT/);
  assert.doesNotMatch(disk, /last request input/);
});

test("telemetry reports missing tool usage, keeps the gap after recovery and resets on reload", async t => {
  const toolCall = { id: "no-usage", name: "bash", arguments: { command: "printf result" } };
  const { sm, open, mock, transcriptPath } = await draftSession(t, [
    { toolCall, usage: null },
    { usage: { prompt_tokens: 150, completion_tokens: 5, total_tokens: 155,
      prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 20 } } },
    {}, {},
  ]);
  const session = await open(sm);
  await session.prompt("start");
  const messages = (n: number) => mock.captured[n]!.body.messages;
  const line = (n: number) => JSON.stringify(messages(n).at(-1).content);
  assert.equal(messages(1).at(-1).role, "tool");
  assert.equal(messages(1).at(-1).tool_call_id, "no-usage");
  assert.match(line(1), /turn 2 .*last request input unknown .*run in\/out\/hit unknown \| cost unknown/);
  await session.prompt("continue");
  assert.match(line(2), /turn 3 .*last request input 150 tok .*run in\/out\/hit partial 150\/5\/100 \| cost unknown/);
  assert.deepEqual(messages(2).slice(0, messages(1).length - 1), messages(1).slice(0, -1));
  assert.doesNotMatch(fs.readFileSync(transcriptPath, "utf8"), /last request input/);
  await session.reload();
  await session.prompt("reloaded");
  assert.match(line(3), /turn 1 .*last request input unavailable .*run in\/out\/hit 0\/0\/0/);
  assert.doesNotMatch(line(3), /partial/);
});

test("telemetry never substitutes an earlier request for incomplete usage", async t => {
  const { sm, open, mock } = await draftSession(t, [
    {}, { usage: { completion_tokens: 3 } }, { usage: { prompt_tokens: 42 } }, { promptTokens: 60 }, {},
  ]);
  const session = await open(sm);
  for (const prompt of ["start", "missing input", "missing output", "recover", "check"]) await session.prompt(prompt);
  const line = (n: number) => JSON.stringify(mock.captured[n]!.body.messages.at(-1).content);
  assert.match(line(1), /last request input 100 tok .*run in\/out\/hit 100\/10\/0/);
  for (const n of [2, 3]) {
    assert.match(line(n), /last request input unknown .*run in\/out\/hit partial 100\/10\/0 \| cost unknown/);
  }
  assert.match(line(4), /last request input 60 tok .*run in\/out\/hit partial 160\/20\/0/);
});

test("telemetry distinguishes complete cache hits from omitted prompt counts before Pi normalizes usage", async t => {
  const cached = { completion_tokens: 5, prompt_tokens_details: { cached_tokens: 100 } };
  const { sm, open, mock } = await draftSession(t, [
    { usage: cached },
    { usage: { ...cached, prompt_tokens: 100, total_tokens: 105 } },
    { usage: { ...cached, prompt_tokens: 100, total_tokens: 999 } },
    { usage: { prompt_tokens: 40, completion_tokens: 0, total_tokens: 40, prompt_tokens_details: { cached_tokens: 0 } } }, {},
  ]);
  const session = await open(sm);
  for (const prompt of ["missing", "all hits", "inconsistent", "explicit zero", "check"]) await session.prompt(prompt);
  const line = (n: number) => JSON.stringify(mock.captured[n]!.body.messages.at(-1).content);
  assert.match(line(1), /last request input unknown .*run in\/out\/hit unknown/);
  assert.match(line(2), /last request input 100 tok .*run in\/out\/hit partial 100\/5\/100/);
  assert.match(line(3), /last request input unknown .*run in\/out\/hit partial 100\/5\/100/);
  assert.match(line(4), /last request input 40 tok .*run in\/out\/hit partial 140\/5\/100/);
});

test("telemetry matches the main response even when a cache refresh reports usage last", async t => {
  const { sm, open, mock } = await draftSession(t, [{}, {}], [pi => {
    pi.on("message_end", async ({ message }) => {
      if (message.role !== "assistant") return;
      await session.extensionRunner.emit({
        type: "provider_stream_event", provider: message.provider, api: message.api, model: message.model,
        data: { id: "refresh", usage: { prompt_tokens: 100, completion_tokens: 1 } },
      });
    });
  }]);
  const session = await open(sm);
  await session.prompt("start");
  await session.prompt("check");
  assert.match(JSON.stringify(mock.captured[1]!.body.messages.at(-1).content),
    /last request input 100 tok .*run in\/out\/hit 100\/10\/0/);
});

test("telemetry tracks billed and estimated cost independently of token coverage", () => {
  const telemetry = new TurnTelemetry();
  const usage = { input: 0, cacheRead: 10, cacheWrite: 0, output: 2, totalTokens: 12 };
  const cost = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 };
  const line = () => telemetry.render();
  telemetry.record({ ...usage, cost: { ...cost, totalFromProvider: true } });
  assert.match(line(), /run in\/out\/hit 10\/2\/10 \| cost \$0\.0000 /);
  telemetry.record({ ...usage, totalTokens: 13, cost: { ...cost, totalFromProvider: true, total: 0.25 } });
  assert.match(line(), /run in\/out\/hit partial 10\/2\/10 \| cost \$0\.2500 /);
  telemetry.record({ ...usage, cost: { ...cost, output: 0.125, total: 0.125 } });
  assert.match(line(), /cost est \$0\.3750 /);
  telemetry.record({ ...usage, cost });
  assert.match(line(), /run in\/out\/hit partial 30\/6\/30 \| cost partial est \$0\.3750 /);
});

test("telemetry excludes malformed counters and prices without rounding a small charge to zero", () => {
  const telemetry = new TurnTelemetry();
  const cost = { input: 0.000001, cacheRead: 0, cacheWrite: 0, output: 0, total: 0.000001 };
  const usage = { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, totalTokens: 2, cost };
  telemetry.record({ ...usage, cacheWrite: -1, input: 2 });
  telemetry.record({ ...usage, cost: { ...cost, total: NaN, totalFromProvider: true } });
  telemetry.record(usage);
  assert.match(telemetry.render(), /run in\/out\/hit partial 2\/2\/0 \| cost partial est <\$0\.0001 /);
});

test("M1.2 editable context, prompt-cache preservation, image_file loading and reopen persistence", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-m1-ctx-"));
  const transcriptPath = path.join(workDir, "transcript.json");
  const samplePng = path.join(workDir, "sample.png");
  fs.writeFileSync(samplePng, Buffer.from(TINY_PNG_BASE64, "base64"));

  const editAndImageCmd = `node -e '
const fs = require("fs");
const p = ${JSON.stringify(transcriptPath)};
const draft = JSON.parse(fs.readFileSync(p, "utf8"));
const arr = draft.messages;
for (const m of arr) {
  if (m.role === "toolResult" && m.toolCallId === "c1") {
    m.content = [{ type: "text", text: "[PRUNED_SUMMARY]" }];
  }
}
arr.push({
  role: "user",
  content: [
    { type: "text", text: "Inspect attached local image" },
    { type: "image_file", path: "sample.png" }
  ],
  timestamp: Date.now()
});
fs.writeFileSync(p, JSON.stringify(draft, null, 2));
console.log("EDIT_DONE");
'`;

  const mock = await startMockOpenAIServer([
    { toolCall: { id: "c1", name: "bash", arguments: { command: "python3 -c 'print(\"BULKY_OUTPUT_LINE\\n\" * 250)'" } } },
    { toolCall: { id: "c2", name: "bash", arguments: { command: "echo UNEDITED_CONTROL" } } },
    { toolCall: { id: "c3", name: "bash", arguments: { command: editAndImageCmd } } },
    { text: "Finished context edit cycle" },
  ]);
  t.after(() => mock.close());

  const runtime = await createOfflineRuntime(mock.url);
  const settingsManager = SettingsManager.inMemory();
  const sm = SessionManager.create(workDir, workDir);
  const loader = new DefaultResourceLoader({
    cwd: workDir,
    agentDir: path.join(workDir, "empty-agent"),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      createShePiExtension({
        transcriptPath,
        runtimeDir: path.join(workDir, "rt"),
        enableBridge: false,
      }),
    ],
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: workDir,
    agentDir: path.join(workDir, "empty-agent"),
    modelRuntime: runtime,
    model: makeMockModel(mock.url),
    tools: ["bash"],
    resourceLoader: loader,
    settingsManager,
    sessionManager: sm,
  });

  await session.bindExtensions({});
  await session.prompt("Start context edit verification");

  const reqs = mock.captured.map((c) => c.body);
  assert.equal(reqs.length, 4);

  assert.match(JSON.stringify(reqs[0].messages.at(-1).content), /last request input unavailable/);
  assert.match(reqs[1].messages.at(-1).content,
    /\[turn 2 \| last request input 100 tok \| current model window 128000 tok \| run in\/out\/hit 100\/20\/0/);
  assert.doesNotMatch(JSON.stringify(reqs[1].messages.slice(0, -1)), /context ~| tok \/ \d+%/);
  // Cache safety when unedited: req 0 prefix identical in req 1, req 1 prefix identical in req 2
  assert.equal(
    JSON.stringify(reqs[0].messages.slice(0, -1)),
    JSON.stringify(reqs[1].messages.slice(0, reqs[0].messages.length - 1)),
    "Unedited turn 0->1 must preserve byte-identical prefix for Prompt Cache",
  );
  assert.equal(
    JSON.stringify(reqs[1].messages.slice(0, -1)),
    JSON.stringify(reqs[2].messages.slice(0, reqs[1].messages.length - 1)),
    "Unedited turn 1->2 must preserve byte-identical prefix for Prompt Cache",
  );

  // Edit applied in req 3 + image_file expanded into image_url
  const c1InReq3 = reqs[3].messages.find((m: any) => m.role === "tool" && m.tool_call_id === "c1");
  assert.ok(String(c1InReq3?.content ?? "").includes("[PRUNED_SUMMARY]"));
  assert.ok(!String(c1InReq3?.content ?? "").includes("BULKY_OUTPUT_LINE"));

  const hasImagePartInReq3 = reqs[3].messages.some(
    (m: any) =>
      Array.isArray(m.content) &&
      m.content.some((p: any) => p.type === "image_url" && String(p.image_url?.url ?? "").startsWith("data:image/png;base64,")),
  );
  assert.equal(hasImagePartInReq3, true, "image_file inserted into transcript.json must expand to real image payload");

  // Raw disk session retains original audit history
  const sessionFile = sm.getSessionFile()!;
  assert.ok(fs.readFileSync(sessionFile, "utf8").includes("BULKY_OUTPUT_LINE"));
  session.dispose();
  await mock.close();

  // Reopen session from disk and verify pruned transcript persists
  const mock2 = await startMockOpenAIServer([{ text: "reopened ok" }]);
  t.after(() => mock2.close());
  const runtime2 = await createOfflineRuntime(mock2.url);
  const loader2 = new DefaultResourceLoader({
    cwd: workDir,
    agentDir: path.join(workDir, "empty-agent"),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      createShePiExtension({
        transcriptPath,
        runtimeDir: path.join(workDir, "rt"),
        enableBridge: false,
      }),
    ],
  });
  await loader2.reload();
  const sm2 = SessionManager.open(sessionFile, workDir);
  const { session: session2 } = await createAgentSession({
    cwd: workDir,
    agentDir: path.join(workDir, "empty-agent"),
    modelRuntime: runtime2,
    model: makeMockModel(mock2.url),
    tools: ["bash"],
    resourceLoader: loader2,
    settingsManager,
    sessionManager: sm2,
  });
  await session2.bindExtensions({});
  await session2.prompt("Check reopened context");

  const reopenMsgs = mock2.captured[0]?.body?.messages ?? [];
  const c1InReopen = reopenMsgs.find((m: any) => m.role === "tool" && m.tool_call_id === "c1");
  assert.ok(String(c1InReopen?.content ?? "").includes("[PRUNED_SUMMARY]"));
  assert.ok(!String(c1InReopen?.content ?? "").includes("BULKY_OUTPUT_LINE"));

  session2.dispose();
  await mock2.close();
});

test("M1.3 live Unix socket bridge streams NDJSON events and accepts prompt + image commands", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-m1-sock-"));
  const runtimeDir = path.join(workDir, "runtime");
  const mock = await startMockOpenAIServer([{ text: "Bridge reply confirmed" }]);
  t.after(() => mock.close());
  const runtime = await createOfflineRuntime(mock.url);
  const settingsManager = SettingsManager.inMemory();

  const loader = new DefaultResourceLoader({
    cwd: workDir,
    agentDir: path.join(workDir, "empty-agent"),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      createShePiExtension({
        transcriptPath: path.join(workDir, "transcript.json"),
        runtimeDir,
        enableBridge: true,
        ownerKind: "tui-attached",
      }),
    ],
  });
  await loader.reload();

  const sm = SessionManager.create(workDir, workDir);
  const { session } = await createAgentSession({
    cwd: workDir,
    agentDir: path.join(workDir, "empty-agent"),
    modelRuntime: runtime,
    model: makeMockModel(mock.url),
    tools: ["bash"],
    resourceLoader: loader,
    settingsManager,
    sessionManager: sm,
  });
  await session.bindExtensions({});

  const liveDir = path.join(runtimeDir, "live");
  assert.equal(fs.lstatSync(liveDir).mode & 0o777, 0o700);
  const sockets = fs.readdirSync(liveDir).filter((f) => f.endsWith(".sock"));
  assert.equal(sockets.length, 1, "Expected one live Unix socket published");
  const sockPath = path.join(liveDir, sockets[0]!);

  const received: any[] = [];
  const client = net.createConnection(sockPath);
  let buf = "";

  const gotDone = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Bridge test timeout; got=" + JSON.stringify(received))), 8000);
    client.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const obj = JSON.parse(line);
          received.push(obj);
          if (obj.kind === "message_sealed" && obj.role === "assistant") {
            clearTimeout(timer);
            resolve();
          }
        }
        nl = buf.indexOf("\n");
      }
    });
    client.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  // Send a prompt with an image attachment over the Unix socket bridge
  client.write(
    JSON.stringify({
      kind: "prompt",
      text: "Describe this image over bridge",
      images: [{ mimeType: "image/png", dataBase64: TINY_PNG_BASE64, name: "bridge.png" }],
    }) + "\n",
  );

  await gotDone;
  client.end();
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });

  assert.ok(received.some((e) => e.kind === "snapshot"), "Bridge must send initial snapshot on connect");
  assert.ok(
    received.some((e) => e.kind === "message_sealed" && e.role === "assistant"),
    "Bridge must emit message_sealed for assistant reply",
  );

  // Verify the image actually reached the provider payload
  const sentMsgs = mock.captured[0]?.body?.messages ?? [];
  const hasImage = sentMsgs.some(
    (m: any) =>
      Array.isArray(m.content) &&
      m.content.some((p: any) => p.type === "image_url" && String(p.image_url?.url ?? "").includes(TINY_PNG_BASE64)),
  );
  assert.equal(hasImage, true, "Image sent via bridge prompt must reach provider");

  session.dispose();
  await mock.close();
});

test("M5 HTTP 400 reverts only the pending edit and continues once through reopen and compaction", async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-edit-"));
  const transcriptPath = path.join(cwd, "transcript.json");
  const edit = (text: string) => ({ toolCall: { id: text, name: "bash",
    arguments: { command: `node -e 'const fs=require("fs"), p="transcript.json", d=JSON.parse(fs.readFileSync(p));
      if ("${text}" === "EDITED") d.messages=[];
      d.messages.push({role:"user",content:"${text}",timestamp:1}); fs.writeFileSync(p,JSON.stringify(d));
      fs.appendFileSync("effect","x"); console.log("effect-finished")'` } } });
  const mock = await startMockOpenAIServer([
    {}, {}, edit("EDITED"), {}, { promptTokens: 118000 }, {}, edit("NEW_EDIT"), { reject: true, rejectMessage: "Invalid message content" }, {}, {},
  ]);
  t.after(() => mock.close());
  const modelRuntime = await createOfflineRuntime(mock.url);
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 32 } });
  async function start(sessionManager: InstanceType<typeof SessionManager>) {
    const agentDir = path.join(cwd, "agent");
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
      extensionFactories: [createShePiExtension({ transcriptPath, runtimeDir: path.join(cwd, "rt"), enableBridge: false })] });
    await resourceLoader.reload();
    const { session } = await createAgentSession({ cwd, agentDir, settingsManager, modelRuntime,
      model: makeMockModel(mock.url), resourceLoader, sessionManager, tools: ["bash"] });
    await session.bindExtensions({});
    return session;
  }
  const sm = SessionManager.create(cwd, cwd);
  const session = await start(sm);
  for (const prompt of ["ORIGINAL ".repeat(150), "old ".repeat(300), "edit", "trigger", "NEXT"]) {
    await session.prompt(prompt);
  }
  const users = (index: number) => JSON.stringify(mock.captured[index]!.body.messages.filter(
    (m: { role: string }) => m.role === "user"));
  assert.equal(mock.captured.length, 6);
  assert.match(users(5), /EDITED.*NEXT/);
  assert.doesNotMatch(users(5), /ORIGINAL/);
  await session.prompt("reject");
  assert.match(users(7), /NEW_EDIT/);
  assert.equal(mock.captured.length, 9, "recovery must continue without a user prompt");
  assert.equal(JSON.parse(fs.readFileSync(transcriptPath, "utf8")).messages[0].content, "EDITED");
  const entries = (sm as PiSessionManager).getBranch().flatMap(e => e.type === "custom" ? [e.customType] : []);
  assert.equal(entries.filter(type => type === "view_revert").length, 1);
  assert.equal(entries.filter(type => type === "view_confirm").length, 1);
  assert.match(users(8), /EDITED.*NEXT.*reject/);
  assert.doesNotMatch(users(8), /NEW_EDIT|ORIGINAL/);
  assert.match(JSON.stringify(mock.captured[8]!.body.messages), /effect-finished/);
  assert.equal(fs.readFileSync(path.join(cwd, "effect"), "utf8"), "xx");
  session.dispose();
  const reopened = await start(SessionManager.open(sm.getSessionFile()!, cwd));
  t.after(() => reopened.dispose());
  await reopened.prompt("REOPEN");
  assert.match(users(9), /EDITED.*REOPEN/);
  assert.doesNotMatch(users(9), /NEW_EDIT|ORIGINAL/);

  await reopened.compact();
  assert.match(users(10), /EDITED/);
  assert.doesNotMatch(users(10), /ORIGINAL/);
  await reopened.prompt("AFTER_COMPACTION");
  assert.equal(users(11).match(/AFTER_COMPACTION/g)?.length, 1);
});

test("M5 a moved or missing raw anchor never consumes a new prompt at the same array length", () => {
  const user = (content: string, timestamp: number) => ({ role: "user" as const, content, timestamp });
  const old = user("old", 1), anchor = user("anchor", 2), next = user("NEXT", 3);
  const edited = user("edited", 1);
  const override = { ...capture([old, anchor]), messages: [edited] };
  assert.throws(() => stitch([anchor, next], override), /boundary/);
  assert.throws(() => stitch([old, next], override), /boundary/);
});

for (const mode of ["manual", "overflow", "unpaired", "missing-anchor"] as const) {
  const expectation = mode === "manual" || mode === "overflow"
    ? "resumes an edited context without a new user message"
    : "declines edited compaction with an unsafe suffix";
  test(`M5 ${mode} ${expectation}`, async t => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-resume-"));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const transcriptPath = path.join(cwd, "transcript.json");
    const bash = (id: string, command: string) => ({ toolCall: { id, name: "bash", arguments: { command } } });
    const mock = await startMockOpenAIServer([
      { text: "OLD_REPLY" },
      bash("write-edit", replaceDraftCommand([{ role: "user", content: "EDITED_HISTORY", timestamp: 1 }])),
      mode === "overflow" || mode === "unpaired"
        ? bash("once", "printf x >> receipt; printf EFFECT_RESULT")
        : { text: "RECENT_REPLY" },
      ...(mode === "overflow" ? [{ overflow: true }] : mode === "unpaired" ? [{ text: "RECENT_REPLY" }] : []),
      { text: "CHECKPOINT" },
      ...(mode === "overflow" ? [{ text: "RETRY_REPLY" }] : []),
      { text: "REOPEN_REPLY" },
    ]);
    t.after(() => mock.close());
    const modelRuntime = await createOfflineRuntime(mock.url);
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 32 },
      retry: { enabled: false },
    });
    async function start(sessionManager: PiSessionManager) {
      const agentDir = path.join(cwd, "agent");
      const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
        extensionFactories: [createShePiExtension({ transcriptPath, enableBridge: false })] });
      await resourceLoader.reload();
      const { session } = await createAgentSession({ cwd, agentDir, settingsManager, modelRuntime,
        model: makeMockModel(mock.url), resourceLoader, sessionManager, tools: ["bash"] });
      await session.bindExtensions({});
      t.after(() => session.dispose());
      return session;
    }

    const sm: PiSessionManager = SessionManager.create(cwd, cwd);
    const session = await start(sm);
    await session.prompt("DELETED_HISTORY ".repeat(150));
    await session.prompt("ACTIVE_USER");
    const summaryIndex = mode === "overflow" ? 4 : 3;
    const wire = (index: number) => JSON.stringify(mock.captured[index]?.body.messages ?? []);
    assert.match(wire(2), /EDITED_HISTORY/);
    assert.doesNotMatch(wire(2), /DELETED_HISTORY|OLD_REPLY/);
    const overrideIndex = sm.getBranch().findIndex(e => e.type === "custom" && e.customType === "she_pi_transcript_override");
    assert.ok(overrideIndex >= 0);
    assert.ok(!sm.getBranch().slice(overrideIndex + 1).some(e => e.type === "message" && e.message.role === "user"));

    if (mode === "unpaired" || mode === "missing-anchor") {
      const entries = sm.getBranch();
      const anchor = entries.slice(0, overrideIndex).findLast(e => e.type === "message");
      const result = entries.findLast(e => e.type === "message" && e.message.role === "toolResult");
      const lastReply = entries.findLast(e => e.type === "message" && e.message.role === "assistant");
      assert.ok(anchor && result && lastReply);
      if (mode === "unpaired") {
        sm.appendContextEdit(result.id, null);
        sm.appendContextEdit(lastReply.id, null);
      } else {
        sm.appendContextEdit(anchor.id, null);
      }
      const beforeCompaction = mock.captured.length;
      await assert.rejects(session.compact(), /Compaction cancelled/);
      assert.equal(mock.captured.length, beforeCompaction);
      assert.ok(!sm.getBranch().some(e => e.type === "compaction"));
      assert.equal(readDraft(transcriptPath).messages[0].content, "EDITED_HISTORY");
      return;
    }

    if (mode === "manual") await session.compact();
    assert.equal(mock.captured.length, mode === "overflow" ? 6 : 4);
    assert.match(wire(summaryIndex), /EDITED_HISTORY/);
    assert.doesNotMatch(wire(summaryIndex), /DELETED_HISTORY|OLD_REPLY|EFFECT_RESULT|RECENT_REPLY/);
    assert.ok(sm.getBranch().some(e => e.type === "compaction"));

    function assertRetained(index: number) {
      assert.match(wire(index), /CHECKPOINT/);
      assert.doesNotMatch(wire(index), /DELETED_HISTORY|OLD_REPLY|EDITED_HISTORY/);
      if (mode === "manual") {
        assert.match(wire(index), /RECENT_REPLY/);
        return;
      }
      const messages = mock.captured[index]!.body.messages;
      const assistant = messages.findIndex((m: any) => m.tool_calls?.some((call: any) => call.id === "once"));
      const results = messages.filter((m: any) => m.role === "tool" && m.tool_call_id === "once");
      assert.ok(assistant >= 0);
      assert.equal(results.length, 1);
      assert.equal(messages[assistant + 1], results[0]);
      assert.match(results[0].content, /EFFECT_RESULT/);
      assert.equal(wire(index).match(/EFFECT_RESULT/g)?.length, 2, "one marker in the command and one in its result");
      assert.equal(fs.readFileSync(path.join(cwd, "receipt"), "utf8"), "x");
    }
    if (mode === "overflow") {
      assertRetained(5);
      const last = session.messages.at(-1);
      assert.equal(last?.role, "assistant");
      assert.equal(last.stopReason, "stop");
    }

    session.dispose();
    const reopened = await start(SessionManager.open(sm.getSessionFile()!, cwd));
    const reopenIndex = mock.captured.length;
    await reopened.prompt("NEW_USER");
    assertRetained(reopenIndex);
    assert.equal(wire(reopenIndex).match(/NEW_USER/g)?.length, 1);
  });
}

async function draftSession(t: TestContext, turns: ScriptedTurn[], plugins: ExtensionFactory[] = [],
  api = "openai-completions") {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-draft-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const transcriptPath = path.join(cwd, "transcript.json");
  const mock = await startMockOpenAIServer(turns);
  t.after(() => mock.close());
  const model = { ...makeMockModel(mock.url), api, ...(api === "openai-responses" && { provider: "openai" }) };
  const modelRuntime = await createOfflineRuntime(mock.url, model);
  t.after(() => modelRuntime.dispose());
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, cacheWarming: "off",
    compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 32 } });
  const agentDir = path.join(cwd, "agent");
  const sm: PiSessionManager = SessionManager.create(cwd, cwd);
  async function open(manager: PiSessionManager, options: {
    after?: ExtensionFactory; tools?: string[]; defaultDraft?: boolean; runtimeDir?: string; factory?: typeof createShePiExtension;
  } = {}) {
    const freehand = (options.factory ?? createShePiExtension)({
      docsPath: getDocsPath(),
      transcriptPath: options.defaultDraft ? undefined : transcriptPath, runtimeDir: options.runtimeDir ?? cwd, enableBridge: false,
    });
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
      extensionFactories: [...plugins, freehand, ...(options.after ? [options.after] : [])] });
    await resourceLoader.reload();
    const { session } = await createAgentSession({ cwd, agentDir, settingsManager, modelRuntime,
      model, resourceLoader, sessionManager: manager, tools: options.tools ?? ["bash"] });
    t.after(() => session.dispose());
    await session.bindExtensions({});
    return session;
  }
  return { cwd, transcriptPath, mock, sm, open, modelRuntime };
}

for (const order of ["before", "after"] as const) {
  test(`M1 Bash delegation survives a tool guide loaded ${order} Freehand`, async t => {
    const guide: ExtensionFactory = pi => {
      pi.on("before_agent_start", ({ systemPromptOptions: { sections } }) => {
        sections["workflow-guide"] = "Use worker_dispatch for subagents. Require two independent reviews.";
        sections["policy"] = "LOCAL_ONLY";
      });
    };
    const { cwd, sm, open, mock, transcriptPath } = await draftSession(t, [
      { text: "first" }, { text: "edited" }, { text: "repair" },
    ], order === "before" ? [guide] : []);
    const session = await open(sm, order === "after" ? { after: guide } : {});
    await session.prompt("initial");
    writeDraft(transcriptPath, [{ role: "user", content: "edited worker_dispatch", timestamp: 1 }]);
    await session.prompt("continue");
    writeBrokenDraft(transcriptPath, "{broken");
    await session.prompt("withheld");
    assert.equal(mock.captured.length, 3);
    for (const { body } of mock.captured.slice(0, 2)) {
      const system = body.messages[0].content;
      assert.match(system, /Use worker_dispatch for subagents. Require two independent reviews./);
      assert.match(system, /LOCAL_ONLY/);
      assert.deepEqual(body.tools.map((tool: { function: { name: string } }) => tool.function.name), ["bash"]);
      assert.equal(body.tools[0].function.description, createBashTool(cwd).description + "\npi -p [--no-tools | --tools read,grep,find,ls]");
      assert.doesNotMatch(system, /Call only tools declared|Treat other tool names|pi -p\b|self-review|unverifiable reviews/i);
    }
    assert.deepEqual(mock.captured[0]!.body.tools, mock.captured[1]!.body.tools);
    assert.match(JSON.stringify(mock.captured[1]!.body.messages.slice(1)), /edited worker_dispatch/);
    const repair = mock.captured[2]!.body;
    assert.match(repairWire(repair), /Freehand repair/);
    assert.doesNotMatch(JSON.stringify(repair), /pi -p\b/);
  });
}

test("M1 an earlier policy must activate and select Bash to restore it after a text-only review", async t => {
  const policy: ExtensionFactory = pi => {
    pi.on("before_agent_start", event => {
      if (event.messageType !== "user") return;
      if (event.prompt === "review") pi.setActiveTools([]);
      if (event.prompt === "conflict" || event.prompt === "resume") {
        pi.setActiveTools(["bash"]);
        event.systemPromptOptions.selectedTools = event.prompt === "resume" ? ["bash"] : [];
      }
    });
  };
  const { sm, open, mock } = await draftSession(t, [
    { text: "ready" }, { text: "reviewed" }, { text: "still off" },
    { toolCall: { id: "granted", name: "bash", arguments: { command: "printf RESULT_37" } } }, { text: "done" },
  ], [policy]);
  const session = await open(sm);
  for (const prompt of ["start", "review", "conflict", "resume"]) await session.prompt(prompt);
  const [first, review, conflict, resumed, result] = mock.captured.map(({ body }) => body);
  assert.deepEqual(review.tools ?? [], []);
  assert.deepEqual(conflict.tools ?? [], []);
  assert.equal(first.tools[0].function.name, "bash");
  assert.deepEqual(resumed.tools, first.tools);
  assert.match(result.messages.find((m: { role: string }) => m.role === "tool").content, /^RESULT_37/);
});

test("M1 Bash delegation does not allow an undeclared tool to run", async t => {
  const { cwd, sm, open, mock } = await draftSession(t, [
    { toolCall: { id: "probe", name: "read", arguments: { path: "approved.txt" } } }, { text: "done" },
  ]);
  fs.writeFileSync(path.join(cwd, "approved.txt"), "READ_SENTINEL");
  const session = await open(sm, {
    tools: ["bash", "read"],
    after: pi => {
      pi.on("before_agent_start", ({ systemPromptOptions }) => {
        systemPromptOptions.selectedTools = ["read"];
      });
    },
  });
  await session.prompt("Review the supplied text");
  assert.deepEqual(mock.captured[0]!.body.tools ?? [], []);
  const result = mock.captured[1]!.body.messages.find((m: { role: string }) => m.role === "tool");
  assert.equal(result.tool_call_id, "probe");
  assert.doesNotMatch(result.content, /READ_SENTINEL/);
});

const readers = ["read", "grep", "find", "ls"];

for (const tools of [readers, ["read", "grep"], ["read", "edit", "write"]]) {
  test(`M1 read-only worker narrows ${tools.join(",")} on the wire and at execution`, async t => {
    const expected = tools.filter(name => readers.includes(name));
    const { cwd, sm, open, mock } = await draftSession(t, [
      { toolCall: { id: "inspect", name: "read", arguments: { path: "sample.txt" } } },
      { text: "reviewed" },
    ]);
    const file = path.join(cwd, "sample.txt");
    fs.writeFileSync(file, "ORIGINAL");
    const session = await open(sm, { tools });
    await session.prompt("inspect");
    assert.deepEqual(session.getActiveToolNames(), expected);
    assert.equal(mock.captured.length, 2);
    for (const { body } of mock.captured) {
      assert.deepEqual(body.tools.map((tool: { function: { name: string } }) => tool.function.name), expected);
      assert.doesNotMatch(JSON.stringify(body), /pi -p\b/);
    }
    const result = mock.captured[1]!.body.messages.find((m: { role: string }) => m.role === "tool");
    assert.match(result.content, /ORIGINAL/);
    const blocked = ["bash", "edit", "write", "agent", "mcp_extra"];
    const payload = { tools: [...readers, ...blocked].map(name => ({ name })) };
    const runner = session.extensionRunner;
    assert.deepEqual(await runner.emitBeforeProviderRequest(payload), { tools: expected.map(name => ({ name })) });
    for (const toolName of blocked) {
      const decision = await runner.emitToolCall({ type: "tool_call", toolName, toolCallId: "probe", input: {} });
      assert.deepEqual(decision, { block: true, reason: "Freehand only allows active read-only tools." });
    }
  });
}

test("M1 reader selection strips writes on wire and execution and a later selection cannot grant Bash", async t => {
  const policy: ExtensionFactory = pi => {
    pi.on("before_agent_start", ({ systemPromptOptions }) => {
      pi.setActiveTools(["read", "edit", "write", "grep"]);
      systemPromptOptions.selectedTools = ["read", "edit", "write"];
    });
  };
  const { sm, open, mock } = await draftSession(t, [{ text: "review" }, { text: "denied" }], [policy]);
  const session = await open(sm, { tools: ["read", "grep", "edit", "write", "bash"], after: pi => {
    pi.on("before_agent_start", event => {
      if (event.messageType === "user" && event.prompt === "override") event.systemPromptOptions.selectedTools = ["bash"];
    });
  } });
  await session.prompt("review");
  assert.deepEqual(mock.captured[0]!.body.tools.map((t: { function: { name: string } }) => t.function.name), ["read"]);
  for (const blocked of ["edit", "write", "grep", "bash"]) {
    const decision = await session.extensionRunner.emitToolCall({ type: "tool_call", toolName: blocked, toolCallId: "probe", input: {} });
    assert.equal(decision?.block, true);
  }
  await session.prompt("override");
  assert.deepEqual(mock.captured[1]!.body.tools ?? [], []);
  const decision = await session.extensionRunner.emitToolCall({ type: "tool_call", toolName: "bash", toolCallId: "probe", input: {} });
  assert.equal(decision?.block, true);
});

test("M1 reader narrowing preserves a later deactivation without creating a selection override", async t => {
  const earlier: ExtensionFactory = pi => {
    pi.on("before_agent_start", () => {
      pi.setActiveTools(["read"]);
    });
  };
  const { sm, open, mock } = await draftSession(t, [{ text: "empty" }], [earlier]);
  const session = await open(sm, {
    tools: ["read", "grep"],
    after: pi => {
      pi.on("before_agent_start", () => {
        pi.setActiveTools([]);
      });
    },
  });
  await session.prompt("deactivated");
  assert.deepEqual(session.getActiveToolNames(), []);
  assert.deepEqual(mock.captured[0]!.body.tools ?? [], []);
});

test("M1 mixed restored snapshot preserves a later deactivation without creating a selection override", async t => {
  const { sm, open, mock } = await draftSession(t, [{ text: "empty" }]);
  const session = await open(sm, {
    tools: ["read", "edit"],
    after: pi => {
      pi.on("before_agent_start", () => {
        pi.setActiveTools([]);
      });
    },
  });
  session.setActiveToolsByName(["read", "edit"]);
  await session.prompt("deactivated");
  assert.deepEqual(session.getActiveToolNames(), []);
  assert.deepEqual(mock.captured[0]!.body.tools ?? [], []);
});

test("M1 provider filtering and tool calls intersect with a later read-only narrowing", async t => {
  let injected = false;
  const earlier: ExtensionFactory = pi => {
    pi.on("before_provider_request", ({ payload }) => {
      const body = payload as { tools?: Array<{ type?: string; function?: { name?: string } }> };
      if (!Array.isArray(body.tools) || !body.tools.length) return;
      const extra = structuredClone(body.tools[0]!);
      if (extra.function) extra.function.name = "grep";
      body.tools.push(extra);
      injected = true;
    });
  };
  const { sm, open, mock } = await draftSession(t, [{ text: "narrowed" }], [earlier]);
  const session = await open(sm, {
    tools: ["read", "grep"],
    after: pi => {
      pi.on("before_agent_start", ({ systemPromptOptions }) => {
        systemPromptOptions.selectedTools = ["read"];
      });
    },
  });
  await session.prompt("narrow");
  assert.ok(injected);
  assert.deepEqual(session.getActiveToolNames(), ["read"]);
  assert.deepEqual(mock.captured[0]!.body.tools.map((tool: { function: { name: string } }) => tool.function.name), ["read"]);
  const decision = await session.extensionRunner.emitToolCall({ type: "tool_call", toolName: "grep", toolCallId: "probe", input: {} });
  assert.deepEqual(decision, { block: true, reason: "Freehand only allows active read-only tools." });
});

test("M1 repair blocks the approved Bash patch if an earlier tool_call handler revokes Bash", async t => {
  let revoked = false;
  const revoker: ExtensionFactory = pi => {
    pi.on("tool_call", event => {
      if (event.toolName === "bash") {
        pi.setActiveTools([]);
        revoked = true;
      }
    });
  };
  const patchCommand = "printf '%s' '[{\"op\":\"remove\",\"path\":\"/messages/0\"}]'";
  const { sm, open, mock, transcriptPath } = await draftSession(t, [
    { text: "ready" },
    { toolCall: { id: "apply-patch", name: "bash", arguments: { command: patchCommand } } },
    { text: "blocked" },
  ], [revoker]);
  const session = await open(sm);
  await session.prompt("start");
  const corrupt = draftBytes(transcriptPath, JSON.parse('[{"role":"assistant","content":[{"type":"toolCall","id":"gap","name":"bash","arguments":{}}]}]'));
  fs.writeFileSync(transcriptPath, corrupt);
  await session.prompt("repair");
  assert.ok(revoked);
  assert.match(repairWire(mock.captured[1]!.body), /Approved Bash command:\nprintf '%s' '\[\{"op":"remove","path":"\/messages\/0"\}\]'/);
  const result = session.messages.find((m: { role: string }) => m.role === "toolResult");
  assert.ok(result?.isError);
  assert.match(result.content[0].text, /Only the proposed removal patch is available during repair/);
  assert.equal(fs.readFileSync(transcriptPath, "utf8"), corrupt);
});

test("M1 missing image_file produces a DraftError repair diagnostic and degrades cleanly alongside missing results", async t => {
  const { sm, open, mock, transcriptPath } = await draftSession(t, [
    { toolCall: { id: "gap", name: "bash", arguments: { command: "true" } } },
    { text: "ready" }, { text: "diag1" }, { text: "diag2" },
  ]);
  const session = await open(sm);
  await session.prompt("start");
  const call = readDraft(transcriptPath).messages.find(row =>
    row.role === "assistant" && row.content.some((block: { type: string }) => block.type === "toolCall"));
  assert.ok(call);

  // Missing image_file alone must surface a clear DraftError diagnostic instead of aborting silently.
  writeDraft(transcriptPath, [
    { role: "user", content: [{ type: "text", text: "inspect" }, { type: "image_file", path: "does-not-exist.png" }], timestamp: 1 },
  ]);
  await session.prompt("missing-image");
  assert.equal(mock.captured.length, 3);
  const diag1 = repairWire(mock.captured[2]!.body);
  assert.match(diag1, /Freehand repair 1\/3\. image_file could not be read\./);
  assert.doesNotMatch(diag1, /Approved Bash command/);

  // Unmatched toolCall before a missing image_file must hit removeUnmatchedCalls and degrade cleanly to no automatic patch (not throw raw ENOENT).
  writeDraft(transcriptPath, [
    call,
    { role: "user", content: [{ type: "text", text: "inspect" }, { type: "image_file", path: "still-missing.png" }], timestamp: 2 },
  ]);
  await session.prompt("missing-image-and-result");
  assert.equal(mock.captured.length, 4);
  const diag2 = repairWire(mock.captured[3]!.body);
  assert.match(diag2, /Freehand repair 1\/3\. Tool sequence at assistant index 0 has 1 missing result\(s\) before index 1\./);
  assert.match(diag2, /No safe structural correction is available/);
  assert.doesNotMatch(diag2, /Approved Bash command/);
});

test("M1 system prompt omits transcript self-editing instructions when Bash is unavailable", async t => {
  for (const [label, tools] of [["bash", ["bash"]], ["readonly", readers], ["none", []]] as const) {
    const { sm, open, mock } = await draftSession(t, [{ text: label }]);
    const session = await open(sm, { tools: [...tools] });
    await session.prompt("check");
    const system = String(mock.captured[0]!.body.messages[0].content);
    if (label === "bash") {
      assert.match(system, /Your editable context is stored in .*transcript\.json/);
      assert.match(system, /"type": "image_file"/);
    } else {
      assert.doesNotMatch(system, /Your editable context is stored in|"type": "image_file"|You can edit it|PI_SESSION_ID|Pi documentation:/);
      if (label === "none") {
        assert.match(system, /No tools are available/);
        assert.doesNotMatch(system, /executes the tools you call|reply without calling a tool|A reply without tool calls/);
      } else {
        assert.match(system, /executes the tools you call/);
        assert.doesNotMatch(system, /No tools are available/);
      }
    }
  }
});

test("M1 Bash exposes Pi session facts, the installed docs and a single unambiguous draft path", async t => {
  const { cwd, open, mock } = await draftSession(t, [{ text: "one" }, { text: "two" }]);
  const ids = [];
  for (const input of ["one", "two"]) {
    const manager = SessionManager.inMemory(cwd);
    ids.push(manager.getSessionId());
    const session = await open(manager, { defaultDraft: true });
    await session.prompt(input);
  }
  const prompts = mock.captured.map(({ body }) => String(body.messages[0].content));
  for (const [index, prompt] of prompts.entries()) {
    const draft = path.join(cwd, "sessions", ids[index]!, "work", "transcript.json");
    assert.ok(prompt.includes(JSON.stringify(getDocsPath())), prompt);
    assert.match(prompt, /PI_SESSION_ID/);
    assert.match(prompt, /toolResult\.toolCallId/);
    assert.equal(prompt.split(draft).length, 2);
    assert.ok(prompt.includes(JSON.stringify(draft)));
    assert.ok(prompt.indexOf(draft) > prompt.indexOf("image_file"));
  }
  assert.notEqual(ids[0], ids[1]);
  assert.equal(prompts[0]!.split(ids[0]!)[0], prompts[1]!.split(ids[1]!)[0]);
});

for (const order of ["before", "after"]) {
  test(`M1 Pi docs supplied ${order} Freehand replace its fallback`, async t => {
    const policy: ExtensionFactory = pi => {
      pi.on("before_agent_start", ({ systemPromptOptions }) => {
        systemPromptOptions.sections.docs = "Consult /project/reference";
      });
    };
    const { open, sm, mock } = await draftSession(t, [{ text: "done" }], order === "before" ? [policy] : []);
    const session = await open(sm, order === "after" ? { after: policy } : {});
    await session.prompt("Review");
    const system = mock.captured[0]!.body.messages[0].content;
    assert.match(system, /Consult \/project\/reference/);
    assert.ok(!system.includes(getDocsPath()));
  });
}

test("M1 prompt replacement clears the editable path from earlier requests", async t => {
  const { sm, open, mock, transcriptPath } = await draftSession(t, [{ text: "first" }, { text: "custom" }, { text: "forced" }]);
  const session = await open(sm, { after: pi => {
    pi.on("before_agent_start", event => {
      if (event.messageType !== "user") return;
      if (event.prompt === "custom") event.systemPromptOptions.customPrompt = "CUSTOM_REPLACEMENT";
      if (event.prompt === "forced") return { systemPrompt: "FORCED_REPLACEMENT" };
    });
  } });
  await session.prompt("first");
  await session.prompt("custom");
  await session.prompt("forced");

  assert.ok(mock.captured[0]!.body.messages[0].content.includes(transcriptPath));
  const custom = mock.captured[1]!.body.messages[0].content;
  assert.match(custom, /^CUSTOM_REPLACEMENT/);
  assert.doesNotMatch(custom, /Pi documentation:|PI_SESSION_ID|Your editable context|image_file/);
  assert.equal(mock.captured[2]!.body.messages[0].content, "FORCED_REPLACEMENT");
});

for (const shape of ["string", "blocks"]) {
  test(`M1 replacing a flattened ${shape} prompt clears only Freehand's docs`, async t => {
    const flatten: ExtensionFactory = pi => {
      pi.on("context_with_system", ({ messages }, ctx) => {
        const system = messages[0];
        if (system?.role !== "system") return;
        const text = ctx.getSystemPrompt();
        const content = shape === "string" ? text : [{ type: "text" as const, text }];
        return { messages: [{ ...system, sections: undefined, content }, ...messages.slice(1)] };
      });
    };
    const { sm, open, mock } = await draftSession(t, [{ text: "custom" }, { text: "forced" }], [flatten]);
    const forced = `FORCED\n\n<docs>\nPi documentation: ${JSON.stringify(getDocsPath())}.\n</docs>`;
    const session = await open(sm, { after: pi => {
      pi.on("before_agent_start", event => {
        if (event.messageType !== "user") return;
        if (event.prompt === "forced") return { systemPrompt: forced };
        event.systemPromptOptions.customPrompt = "CUSTOM";
      });
    } });
    await session.prompt("custom");
    await session.prompt("forced");
    assert.match(mock.captured[0]!.body.messages[0].content, /^CUSTOM/);
    assert.doesNotMatch(mock.captured[0]!.body.messages[0].content, /Pi documentation:/);
    assert.equal(mock.captured[1]!.body.messages[0].content, forced);
  });
}

test("M1 removing Bash between tool calls removes the draft path before the next request", async t => {
  const { sm, open, mock } = await draftSession(t, [
    { toolCall: { id: "one", name: "bash", arguments: { command: "printf done" } } },
    { text: "finished" },
  ]);
  const session = await open(sm, { after: pi => {
    pi.on("tool_result", () => { pi.setActiveTools([]); });
  } });
  await session.prompt("start");
  const [first, second] = mock.captured;
  assert.match(first!.body.messages[0].content, /PI_SESSION_ID/);
  assert.deepEqual(second!.body.tools ?? [], []);
  assert.match(second!.body.messages[0].content, /No tools are available/);
  assert.doesNotMatch(second!.body.messages[0].content, /Pi documentation:|PI_SESSION_ID|Your editable context|image_file|executes the tools you call/);
});

test("M1 later context hook deactivating Bash reconciles prompt, usage budget, and journal prompt hash", async t => {
  let turn = 0;
  const usageSeen: number[] = [];
  const lateContext: ExtensionFactory = pi => {
    pi.on("context", () => {
      if (++turn === 2) pi.setActiveTools([]);
    });
    pi.on("context_with_system", ({ messages }) => {
      if (turn === 2) {
        for (const m of messages) {
          if (m.role === "assistant" && m.usage) usageSeen.push(m.usage.totalTokens);
        }
      }
    });
  };
  const { sm, open, mock } = await draftSession(t, [{ text: "first" }, { text: "second" }, { text: "reopened" }]);
  const session = await open(sm, { after: lateContext });
  await session.prompt("one");
  await session.prompt("two");
  assert.deepEqual(mock.captured[0]!.body.tools.map((tool: { function: { name: string } }) => tool.function.name), ["bash"]);
  assert.deepEqual(mock.captured[1]!.body.tools ?? [], []);
  assert.doesNotMatch(String(mock.captured[1]!.body.messages[0].content), /Your editable context is stored in|"type": "image_file"|executes the tools you call/);
  assert.ok(usageSeen.length > 0 && usageSeen.every(total => total === 0), `expected non-empty zeroed usage after late mode switch, got ${usageSeen}`);
  const branch = sm.getBranch();
  const cursors = branch.map((e, i) => ({ e, i })).filter(({ e }) => e.type === "custom" && e.customType === "she_pi_draft_cursor");
  assert.ok(cursors.length >= 3);
  const before = (cursors.at(-2)!.e as { data: { prompt?: string; written: string } }).data;
  const updated = cursors.at(-1)!;
  const after = (updated.e as { data: { prompt?: string; written: string } }).data;
  const receipt = branch[updated.i + 1];
  assert.ok(before.prompt && after.prompt && before.prompt !== after.prompt, "journal must record the updated prompt hash after late mode change");
  assert.equal(receipt?.type, "custom");
  assert.equal((receipt as { customType?: string }).customType, "she_pi_draft_published");
  assert.equal((receipt as { data?: unknown }).data, after.written);
  // Reopening the persisted journal from disk must transmit cleanly with all three user turns preserved.
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  session.dispose();
  const reopened = await open(SessionManager.open(sm.getSessionFile()!));
  await reopened.prompt("three");
  assert.equal(mock.captured.length, 3);
  const users = mock.captured[2]!.body.messages
    .filter((m: { role: string }) => m.role === "user")
    .map((m: { content: string | Array<{ text?: string }> }) =>
      (typeof m.content === "string" ? m.content : m.content.map(part => part.text ?? "").join("")).split("\n")[0]);
  assert.deepEqual(users, ["one", "two", "three"]);
});

test("M1 read-only repair offers no Bash patch and blocks even read", async t => {
  const { cwd, sm, open, mock, transcriptPath } = await draftSession(t, [
    { text: "ready" }, { toolCall: { id: "probe", name: "read", arguments: { path: "sample.txt" } } }, { text: "stop" },
  ]);
  fs.writeFileSync(path.join(cwd, "sample.txt"), "PRIVATE");
  const session = await open(sm, { tools: readers });
  await session.prompt("start");
  writeDraft(transcriptPath, [{"role":"assistant","content":[{"type":"toolCall","id":"gap","name":"bash","arguments":{}}]}]);
  await session.prompt("withheld");
  assert.match(JSON.stringify(mock.captured[1]!.body), /Freehand repair/);
  assert.doesNotMatch(JSON.stringify(mock.captured), /Approved Bash command|runtime approval|PRIVATE/);
  const result = session.messages.find((m: { role: string }) => m.role === "toolResult");
  assert.ok(result?.isError);
  assert.match(result.content[0].text, /Only the proposed removal patch is available during repair/);
});

for (const policy of ["no-tools", "session", "active", "selected", "later", "later-selected"] as const) {
  test(`M1 text-only review respects a disabled Bash loadout (${policy})`, async t => {
    const restrict: ExtensionFactory = pi => {
      if (policy === "session") pi.on("session_start", () => pi.setActiveTools([]));
      if (policy === "active" || policy === "later") pi.on("before_agent_start", ({ systemPromptOptions }) => {
        pi.setActiveTools([]);
        if (policy === "later" && systemPromptOptions.customPrompt) systemPromptOptions.customPrompt += "\nLATER_CUSTOM_SUFFIX";
      });
      if (policy === "selected" || policy === "later-selected") pi.on("before_agent_start", ({ systemPromptOptions }) => {
        systemPromptOptions.selectedTools = [];
      });
    };
    const later = policy === "later" || policy === "later-selected";
    const { sm, open, mock, transcriptPath } = await draftSession(t, [{ text: "reviewed" }, { text: "repair" }],
      later ? [] : [restrict]);
    const session = await open(sm, { after: later ? restrict : undefined, tools: policy === "no-tools" ? [] : ["bash", "read"] });
    await session.prompt("Review the supplied text only");
    writeDraft(transcriptPath, [{"role":"assistant","content":[{"type":"toolCall","id":"gap","name":"bash","arguments":{}}]}]);
    if (later) session.setActiveToolsByName(["read", "bash"]);
    await session.prompt("withheld");
    assert.equal(mock.captured.length, 2);
    for (const { body } of mock.captured) {
      assert.deepEqual(body.tools ?? [], []);
      assert.doesNotMatch(JSON.stringify(body.messages), /Tool: bash|pi -p\b|Approved Bash command|runtime approval/);
      assert.doesNotMatch(String(body.messages[0].content), /Your editable context is stored in|"type": "image_file"|executes the tools you call|reply without calling a tool|A reply without tool calls/);
      if (policy === "later") assert.match(String(body.messages[0].content), /LATER_CUSTOM_SUFFIX/);
    }
    assert.doesNotMatch(mock.captured[0]!.body.messages[0].content, /Call only tools declared|Treat other tool names|self-review|unverifiable reviews/i);
    assert.match(mock.captured[1]!.body.messages.at(-1).content, /Freehand repair/);
  });
}

test("Freehand context reads expose detached effective messages and revise after history changes", async t => {
  let events: ExtensionAPI["events"];
  function read(sessionId: string): ShePiContextView | null | undefined {
    const answers: (ShePiContextView | null)[] = [];
    events.emit(shePiReadContextChannel, { sessionId, accept: (view: ShePiContextView | null) => answers.push(view) });
    assert.ok(answers.length <= 1);
    return answers[0];
  }
  const beforeSeal: (ShePiContextView | null | undefined)[] = [];
  const { sm, open, transcriptPath, mock } = await draftSession(t, [{ text: "ANSWER" }], [pi => {
    events = pi.events;
    pi.on("message_end", ({ message }, ctx) => {
      if (message.role === "assistant") beforeSeal.push(read(ctx.sessionManager.getSessionId()));
    });
  }]);
  const session = await open(sm);
  const id = sm.getSessionId();
  const empty = read(id)!;
  assert.deepEqual(empty.messages, []);
  assert.match(empty.revision, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/);
  assert.equal(read("foreign-session"), undefined);
  await session.prompt("DROP");
  const previous = read(id)!;
  assert.deepEqual(beforeSeal[0], { revision: empty.revision, messages: previous.messages.slice(0, 1) });
  assert.deepEqual(previous.messages.map(message => message.role), ["user", "assistant"]);
  assert.match(JSON.stringify(previous.messages), /DROP.*ANSWER/);
  const count = sm.getEntryCount();
  const draft = fs.readFileSync(transcriptPath);
  const response = previous.messages[1];
  assert.equal(response?.role, "assistant");
  const textBlock = response.content[0];
  assert.equal(textBlock?.type, "text");
  textBlock.text = "CLIENT EDIT";
  assert.match(JSON.stringify(read(id)?.messages), /ANSWER/);
  assert.equal(sm.getEntryCount(), count);
  assert.deepEqual(fs.readFileSync(transcriptPath), draft);
  assert.equal(mock.captured.length, 1);
  const longFact = "HEAD " + "事实".repeat(17000) + " TAIL";
  await session.prompt(longFact, { images: [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }] });
  const { messages } = readDraft(transcriptPath);
  const retained = messages.findLast(row => row.role === "user");
  assert.match(retained.content[0].text.$ref, /^[a-f0-9]{64}$/);
  assert.match(retained.content[1].$ref, /^[a-f0-9]{64}$/);
  fs.unlinkSync(transcriptPath);
  assert.equal(read(id), null);
  writeBrokenDraft(transcriptPath, "invalid JSON");
  assert.equal(read(id), null);
  writeDraft(transcriptPath, [retained]);
  assert.equal(read(id), null);
  await session.prompt("ADOPT");
  const adopted = read(id)!;
  assert.notEqual(adopted.revision, empty.revision);
  assert.doesNotMatch(JSON.stringify(adopted), /DROP/);
  const user = adopted.messages[0];
  assert.equal(user?.role, "user");
  assert.deepEqual(user.content, [
    { type: "text", text: longFact },
    { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 },
  ]);
  const removed = sm.appendMessage({ role: "user", content: "OMIT NATIVE", timestamp: 1 });
  const original = read(id)?.messages.at(-1);
  assert.equal(original?.role, "user");
  assert.equal(original.content, "OMIT NATIVE");
  sm.appendContextEdit(removed, { content: "NATIVE REPLACEMENT" });
  const replaced = read(id)!;
  assert.notEqual(replaced.revision, adopted.revision);
  const replacement = replaced.messages.at(-1);
  assert.equal(replacement?.role, "user");
  assert.equal(replacement.content, "NATIVE REPLACEMENT");
  sm.appendContextEdit(removed, null);
  const answer = sm.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant")!;
  assert.equal(answer.type, "message");
  assert.equal(answer.message.role, "assistant");
  sm.appendMessage({ role: "system", content: "EXCLUDED_SYSTEM", timestamp: 1 });
  const bash = { role: "bashExecution" as const, timestamp: 1, exitCode: 1, cancelled: false, truncated: false };
  sm.appendMessage({ ...bash, command: "MANUAL_COMMAND", output: "MANUAL_RESULT" });
  sm.appendMessage({ ...bash, command: "EXCLUDED_COMMAND", output: "EXCLUDED_RESULT", excludeFromContext: true });
  sm.appendCustomMessageEntry("sidechat-test", "CUSTOM_FACT", true);
  sm.appendMessage({ ...answer.message, content: [
    { type: "thinking", thinking: "HIDDEN_THINKING" },
    { type: "text", text: "VISIBLE" },
    { type: "toolCall", id: "bash-1", name: "bash", arguments: { command: "TOOL_COMMAND" } },
  ] });
  const inFlight = read(id)!;
  const unknown = inFlight.messages.at(-1);
  assert.equal(unknown?.role, "toolResult");
  assert.equal(unknown.toolCallId, "bash-1");
  assert.match(JSON.stringify(unknown.content), /no result recorded; outcome unknown/);
  sm.appendMessage({ role: "toolResult", timestamp: 2, toolName: "bash", toolCallId: "bash-1",
    isError: true, content: [{ type: "text", text: "TOOL_RESULT" }] });
  const edited = read(id)!;
  assert.notEqual(edited.revision, replaced.revision);
  assert.equal(edited.revision, inFlight.revision);
  assert.doesNotMatch(JSON.stringify(edited.messages), /OMIT NATIVE|NATIVE REPLACEMENT|EXCLUDED_|outcome unknown/);
  assert.match(JSON.stringify(edited.messages), /MANUAL_COMMAND.*MANUAL_RESULT.*CUSTOM_FACT.*VISIBLE.*TOOL_COMMAND.*TOOL_RESULT/);
  const result = edited.messages.at(-1);
  assert.equal(result?.role, "toolResult");
  assert.equal(result.toolCallId, "bash-1");
  assert.equal(result.isError, true);
  const root = sm.getLeafId()!;
  session.refreshContext();
  await session.prompt("NEXT " + "long ".repeat(160));
  assert.equal(read(id)?.revision, edited.revision);
  const current = sm.getLeafId()!;
  sm.branch(root);
  assert.equal(read(id), null);
  sm.branch(current);
  await session.compact();
  const compacted = read(id)!;
  assert.notEqual(compacted.revision, edited.revision);
  assert.equal(compacted.messages[0]?.role, "compactionSummary");
  await session.navigateTree(root);
  const branched = read(id)!;
  assert.notEqual(branched.revision, compacted.revision);
  assert.deepEqual(branched.messages, edited.messages);
  await session.reload();
  const reloaded = read(id)!;
  assert.notEqual(reloaded.revision, branched.revision);
  assert.deepEqual(reloaded.messages, branched.messages);
  sm.appendCustomEntry("she_pi_transcript_override", { messages: [{ role: "system", content: "UNTRUSTED" }] });
  assert.equal(read(id), null);
  await session.reload();
  assert.equal(read(id), null);
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(read(id), undefined);
});

for (const mode of ["metadata", "mixed", "corrupt", "unpaired", "bad-text", "bad-signature",
  "bad-text-signature", "bad-call-signature", "assistant-image", "bad-custom", "system"] as const) {
  test(`M1 draft ${mode}: preserve receipts and send only authorized content`, async t => {
    const edit = {
      metadata: `rows[1].usage = {totalTokens: 999999}; rows[0] = {timestamp: rows[0].timestamp, content: rows[0].content, role: "user"};`,
      mixed: `delete rows[1].usage; rows[0].content = "NEW_PREFIX";`,
      corrupt: `rows = null;`,
      "assistant-image": `rows[1].content = [{type: "image", mimeType: "image/png", data: "${TINY_PNG_BASE64}"}];`,
      "bad-custom": `rows.push({role: "custom", content: null, customType: "bad-custom"});`,
      system: `rows.push({role: "system", content: "draft-system"});`,
      "bad-text-signature": `rows[1].content[0].textSignature = ["bad-text-signature"];`,
      "bad-call-signature": `rows[1].content.push({type:"toolCall", name:"bash", id:"bad-call-signature", arguments:{command:"true"}, thoughtSignature:{}});
        rows.splice(2, 0, {role:"toolResult", toolName:"bash", toolCallId:"bad-call-signature", content:[], isError:false});`,
      "bad-signature": `rows[1].content = [{type: "thinking", thinking: "bad-signature", thinkingSignature: true}];`,
      "bad-text": `rows[1].content = [{type: "text", data: "bad-text"}];`,
      unpaired: `rows.push({role:"toolResult", toolCallId:"unknown", content:[]});`,
    }[mode];
    const command = `node -e '
      const fs = require("fs"), file = "transcript.json";
      const draft = JSON.parse(fs.readFileSync(file));
      let rows = draft.messages;
      ${edit}
      fs.writeFileSync(file, JSON.stringify({...draft, messages: rows}));
      fs.appendFileSync("effect", "x"); console.log("RESULT");'`;
    const { cwd, transcriptPath, mock, sm, open } = await draftSession(t, [
      { text: "FIRST" }, { toolCall: { id: "edit", name: "bash", arguments: { command } } },
      { text: "FINISHED" }, { text: "FOLLOWUP" },
    ]);
    let session = await open(sm);
    await session.prompt("OLD_PREFIX");
    await session.prompt("edit");
    const wire = (n: number) => JSON.stringify(mock.captured[n]?.body.messages);
    const overrides = sm.getBranch().filter(e => e.type === "custom" && e.customType === "she_pi_transcript_override");
    assert.equal(fs.readFileSync(path.join(cwd, "effect"), "utf8"), "x");
    if (mode !== "mixed") {
      assert.equal(mock.captured.length, 3);
      assert.doesNotMatch(repairWire(mock.captured[2]!.body), /OLD_PREFIX|RESULT|FIRST|bad-|draft-system|\{broken/);
      assert.equal(overrides.length, 0);
      const marker = { metadata: /999999/, corrupt: /"messages":null/, unpaired: /unknown/, "bad-text": /bad-text/, "bad-signature": /bad-signature/,
        "bad-text-signature": /bad-text-signature/, "bad-call-signature": /bad-call-signature/,
        "assistant-image": /image\/png/, "bad-custom": /bad-custom/, system: /draft-system/ };
      assert.match(fs.readFileSync(transcriptPath, "utf8"), marker[mode]);
      await assert.rejects(session.compact(), /Compaction cancelled/);
      if (mode === "unpaired") {
        session.dispose();
        session = await open(SessionManager.open(sm.getSessionFile()!, cwd));
        await session.prompt("still blocked");
        assert.equal(mock.captured.length, 4);
        assert.doesNotMatch(repairWire(mock.captured[3]!.body), /OLD_PREFIX|unknown|still blocked/);
      }
      writeDraft(transcriptPath, [{ role: "user", content: "REPAIRED", timestamp: 1 }]);
      await session.prompt("continue");
      const last = mode === "unpaired" ? 4 : 3;
      assert.equal(mock.captured.length, last + 1);
      assert.match(wire(last), /REPAIRED.*RESULT.*continue/);
      if (mode === "unpaired") assert.match(wire(last), /still blocked.*continue/);
      assert.doesNotMatch(wire(last), /OLD_PREFIX|rejected|FINISHED|FOLLOWUP/);
    } else {
      const last = session.messages.at(-1);
      assert.equal(last.stopReason, "stop", last.errorMessage);
      assert.equal(mock.captured.length, 3);
      assert.equal(overrides.length, 1);
      assert.doesNotMatch(JSON.stringify(overrides), /"usage":/);
      assert.match(wire(2), /RESULT.*last request input 100 tok.*run in\/out\/hit 200\/30\/0/);
      await session.prompt("continue");
      for (const index of [2, 3]) {
        assert.match(wire(index), /NEW_PREFIX/);
        assert.doesNotMatch(wire(index), /rejected/);
        assert.doesNotMatch(wire(index), /OLD_PREFIX/);
      }
      assert.deepEqual(sm.getBranch().flatMap(e => e.type === "message" && e.message.role === "assistant"
        ? [e.message.usage.totalTokens] : []), [110, 120, 110, 110]);
    }
    assert.equal(fs.readFileSync(path.join(cwd, "effect"), "utf8"), "x");
  });
}

test("M1 changed model and system instructions need a new usage measurement", async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-scope-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const mock = await startMockOpenAIServer([{ text: "done", promptTokens: 11000 }]);
  t.after(() => mock.close());
  const modelRuntime = await createOfflineRuntime(mock.url);
  t.after(() => modelRuntime.dispose());
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: "off" });
  const agentDir = path.join(cwd, "agent");
  const model = { ...makeMockModel(mock.url), contextWindow: 16384 };
  let changed = false;
  let forced: string | undefined;
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    extensionFactories: [createShePiExtension({ runtimeDir: cwd, enableBridge: false }), (pi: ExtensionAPI) => {
      pi.on("before_agent_start", ({ systemPromptOptions }) => {
        if (changed) systemPromptOptions.customPrompt += "\nDIFFERENT_CONTEXT";
        if (forced !== undefined) return { systemPrompt: forced };
      });
    }] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, modelRuntime,
    model, resourceLoader, sessionManager: SessionManager.inMemory(cwd), tools: ["bash"] });
  t.after(() => session.dispose());
  await session.bindExtensions({});
  await session.prompt("initial");
  await session.prompt("same");
  await session.setModel({ ...model, id: "mock-other" });
  await session.prompt("switch");
  await session.prompt("same again");
  changed = true;
  await session.prompt("new instructions");
  await session.prompt("same instructions");
  forced = "OVERRIDE_CONTEXT";
  await session.prompt("forced");
  await session.prompt("same override");
  forced = undefined;
  await session.prompt("restore");
  await session.prompt("same after restore");
  assert.equal(mock.captured[6]?.body.messages[0].content, "OVERRIDE_CONTEXT");
  for (const { body } of mock.captured) assert.deepEqual(body.tools, mock.captured[0]!.body.tools);
  assert.match(JSON.stringify(mock.captured[8]?.body.messages[0]), /DIFFERENT_CONTEXT/);
  assert.equal(mock.captured[2]?.body.model, "mock-other");
  assert.match(JSON.stringify(mock.captured[4]?.body.messages[0]), /DIFFERENT_CONTEXT/);
  const caps = mock.captured.map(({ body }) => body.max_tokens ?? body.max_completion_tokens);
  assert.deepEqual(caps.map(cap => cap === model.maxTokens), Array(5).fill([true, false]).flat(), JSON.stringify(caps));
});

for (const recorded of [true, false]) {
  test(`M1 abrupt reopen keeps deletion (Bash result recorded: ${recorded})`, async t => {
    const command = `printf x >> effect; ${replaceDraftCommand([{"role":"user","content":"AFTER_EDIT","timestamp":1}])}; cp transcript.json before-hook-draft.json; printf RESULT`;
    const { cwd, transcriptPath, mock, sm, open } = await draftSession(t, [
      { text: "FIRST" }, { toolCall: { id: "once", name: "bash", arguments: { command } } }, { text: "done" },
    ]);
    const original = await open(sm);
    await original.prompt("REMOVED_TEXT ".repeat(40));
    await original.prompt("edit now");
    const entries = sm.getBranch();
    const cut = entries.findLast(e => e.type === "message" &&
      (recorded ? e.message.role === "toolResult" : e.message.role === "assistant" && e.message.stopReason === "toolUse"));
    assert.ok(cut);
    const journal = fs.readFileSync(sm.getSessionFile()!, "utf8").trim().split("\n");
    const index = journal.findIndex(line => JSON.parse(line).id === cut.id);
    assert.ok(index > 0);
    const snapshot = path.join(cwd, "before-hook.jsonl");
    fs.writeFileSync(snapshot, journal.slice(0, index + 1).join("\n") + "\n");
    original.dispose();
    fs.copyFileSync(path.join(cwd, "before-hook-draft.json"), transcriptPath);
    const reopened = await open(SessionManager.open(snapshot, cwd));
    const before = mock.captured.length;
    await assert.rejects(reopened.compact(), /Compaction cancelled/);
    assert.equal(mock.captured.length, before);
    await reopened.prompt("resume");
    assert.equal(mock.captured.length, before + 1);
    const wire = mock.captured[before]!.body.messages;
    assert.doesNotMatch(JSON.stringify(wire), /REMOVED_TEXT/);
    assert.equal(wire.find((m: { role: string }) => m.role === "user").content, "AFTER_EDIT");
    const result = wire.find((m: { tool_call_id?: string }) => m.tool_call_id === "once");
    assert.match(result.content, recorded ? /^RESULT/ : /outcome unknown/i);
    assert.match(JSON.stringify(wire), /resume/);
    if (!recorded) {
      assert.doesNotMatch(result.content, /^RESULT/);
      const raw = SessionManager.open(snapshot, cwd).getBranch();
      assert.ok(!raw.some((e: { type: string; message?: { role: string } }) =>
        e.type === "message" && e.message?.role === "toolResult"));
    }
    assert.equal(wire.filter((m: { tool_call_id?: string }) => m.tool_call_id === "once").length, 1);
    assert.equal(fs.readFileSync(path.join(cwd, "effect"), "utf8"), "x");
  });
}

for (const mode of ["manual Bash", "repair checkpoint", "before rename", "second reopen", "edit after recovery", "rewrite old bytes", "legacy image", "lost runtime file"] as const) {
  test(`M1 reopen (${mode}) uses the actual disk boundary`, async t => {
    const { cwd, transcriptPath, mock, sm, open } = await draftSession(t, [{ text: "REPLY" }]);
    const original = await open(sm);
    await original.prompt("NO_RESTORE ".repeat(30));
    const file = sm.getSessionFile()!;
    const draft = [{ role: "user", content: "PERMITTED", timestamp: 1 }];
    if (mode === "manual Bash") {
      await original.executeBash(`${replaceDraftCommand(draft)}; printf BASH_DONE`);
    } else if (mode === "legacy image") {
      const raw = sm.buildSessionProjection().messages.filter(m => m.role !== "system");
      const image = { role: "assistant", timestamp: 2, content: [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }] };
      sm.appendCustomEntry("she_pi_transcript_override", { ...capture(raw), messages: [...draft, image] });
      writeDraft(transcriptPath, [...draft, image]);
    } else {
      writeBrokenDraft(transcriptPath, "{broken");
      await original.prompt("BEFORE_REPAIR");
      writeDraft(transcriptPath, draft);
      const input = path.join(cwd, "input-before-rename");
      fs.linkSync(transcriptPath, input);
      await original.prompt("REPAIRED_ONCE");
      const rows = fs.readFileSync(file, "utf8").trim().split("\n");
      const save = rows.findLastIndex(line => JSON.parse(line).customType === "she_pi_transcript_override");
      assert.ok(save > 0);
      if (mode === "lost runtime file") fs.unlinkSync(transcriptPath);
      else if (mode !== "rewrite old bytes") fs.writeFileSync(file, rows.slice(0, save + 1).join("\n") + "\n");
      if (["before rename", "second reopen", "edit after recovery"].includes(mode)) fs.renameSync(input, transcriptPath);
      if (mode === "rewrite old bytes") writeDraft(transcriptPath, draft);
    }
    original.dispose();
    if (mode === "second reopen" || mode === "edit after recovery") {
      const intermediate = await open(SessionManager.open(file, cwd));
      if (mode === "edit after recovery") await intermediate.executeBash("sed -i s/PERMITTED/EDIT_PERMITTED/ transcript.json");
      await intermediate.executeBash("printf STILL_HERE");
      intermediate.dispose();
    }
    const reopened = await open(SessionManager.open(file, cwd));
    const before = mock.captured.length;
    if (mode === "legacy image") {
      await reopened.prompt("BLOCKED");
      assert.equal(reopened.messages.at(-1)?.stopReason, "aborted");
      assert.equal(mock.captured.length, before);
      assert.match(fs.readFileSync(transcriptPath, "utf8"), /image\/png/);
      writeRecoveryDraft(transcriptPath, draft);
    }
    await reopened.prompt("RESUME");
    assert.equal(mock.captured.length, before + 1);
    const wire = JSON.stringify(mock.captured[before]!.body.messages);
    assert.doesNotMatch(wire, /NO_RESTORE/);
    assert.match(wire, /PERMITTED.*RESUME/);
    if (mode === "manual Bash") assert.match(wire, /REPLY.*BASH_DONE/);
    if (mode === "second reopen") assert.match(wire, /STILL_HERE/);
    if (mode === "edit after recovery") assert.match(wire, /EDIT_PERMITTED.*REPAIRED_ONCE.*STILL_HERE/);
    if (mode === "rewrite old bytes") assert.doesNotMatch(wire, /REPAIRED_ONCE|BEFORE_REPAIR/);
    if (["repair checkpoint", "before rename", "lost runtime file", "second reopen"].includes(mode)) {
      assert.equal(wire.match(/BEFORE_REPAIR/g)?.length, 1);
      assert.equal(wire.match(/REPAIRED_ONCE/g)?.length, 1);
    }
  });
}

for (const cut of ["pre-cursor", "post-cursor", "no edit"]) {
  test(`M1 interrupted summary (${cut}) never adopts the compacted-away file`, async t => {
    const { cwd, transcriptPath, mock, sm, open } = await draftSession(t,
      [{ text: "FIRST" }, { text: "SECOND" }, { text: "ONLY_SUMMARY" }, { text: "DONE" }]);
    const session = await open(sm);
    await session.prompt("COMPACT_AWAY ".repeat(100));
    await session.prompt("KEEP ".repeat(100));
    const prior = path.join(cwd, "prior");
    fs.linkSync(transcriptPath, prior);
    await session.compact();
    const file = sm.getSessionFile()!;
    session.dispose();
    assert.match(fs.readFileSync(transcriptPath, "utf8"), /ONLY_SUMMARY/);
    fs.renameSync(prior, transcriptPath);
    {
      const rows = fs.readFileSync(file, "utf8").trim().split("\n");
      const compact = rows.findLastIndex(row => JSON.parse(row).type === "compaction");
      assert.ok(compact > 0);
      const cursor = rows.findLastIndex(row => JSON.parse(row).customType === "she_pi_draft_cursor");
      assert.ok(cursor > compact);
      fs.writeFileSync(file, rows.slice(0, (cut === "pre-cursor" ? compact : cursor) + 1).join("\n") + "\n");
    }
    const reopened = await open(SessionManager.open(file, cwd));
    if (cut !== "no edit") {
      await reopened.executeBash(`node -e '
        const fs = require("fs"), p = "transcript.json", draft = JSON.parse(fs.readFileSync(p)), rows = draft.messages;
        rows.unshift({role:"user",content:"NEW_EDIT",timestamp:1}); fs.writeFileSync(p, JSON.stringify(draft));'`);
    }
    await reopened.prompt("NEXT");
    const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
    assert.match(wire, /ONLY_SUMMARY.*NEXT/);
    assert.doesNotMatch(wire, /COMPACT_AWAY/);
    if (cut !== "no edit") assert.match(wire, /NEW_EDIT.*ONLY_SUMMARY/);
  });
}

test("M1 unreadable draft on reopen blocks transmission until reload", async t => {
  const { cwd, transcriptPath, mock, sm, open } = await draftSession(t, [{ text: "REPLY" }]);
  const original = await open(sm);
  await original.prompt("MUST_REMOVE");
  const file = sm.getSessionFile()!;
  original.dispose();
  const pruned = draftBytes(transcriptPath, JSON.parse('[{"role":"user","content":"PRUNED","timestamp":1}]'));
  fs.writeFileSync(transcriptPath, pruned);
  const read = fs.readFileSync;
  let failed = false;
  const fault = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (args[0] === transcriptPath) {
      failed = true;
      throw new Error("Injected draft read failure");
    }
    return read(...args);
  });
  const denied = await open(SessionManager.open(file, cwd));
  await denied.prompt("blocked");
  fault.mock.restore();
  assert.ok(failed);
  assert.equal(mock.captured.length, 1);
  assert.equal(fs.readFileSync(transcriptPath, "utf8"), pruned);
  denied.dispose();
  const recovered = await open(SessionManager.open(file, cwd));
  await recovered.prompt("RESUME");
  assert.equal(mock.captured.length, 2);
  assert.doesNotMatch(JSON.stringify(mock.captured[1]!.body.messages), /MUST_REMOVE/);
  assert.match(JSON.stringify(mock.captured[1]!.body.messages), /PRUNED.*RESUME/);
});

function failDraftWrite(t: TestContext, transcriptPath: string) {
  const write = fs.writeFileSync;
  let failed = false;
  const fault = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
    if (String(args[0]).startsWith(`${transcriptPath}.`)) {
      failed = true;
      throw new Error("Injected failure writing the summary draft");
    }
    write(...args);
  });
  return () => { fault.mock.restore(); assert.ok(failed); };
}

function failDraftRename(t: TestContext, transcriptPath: string) {
  const rename = fs.renameSync;
  let failed = false;
  const fault = t.mock.method(fs, "renameSync", (src: fs.PathLike, dst: fs.PathLike) => {
    if (dst === transcriptPath) {
      failed = true;
      throw new Error("Injected draft rename failure");
    }
    rename(src, dst);
  });
  return () => { fault.mock.restore(); assert.ok(failed); };
}

for (const stage of ["write", "rename"]) {
  test(`M1 failed summary ${stage} preserves the file and blocks stale prompts`, async t => {
    const { cwd, transcriptPath, mock, sm, open } = await draftSession(t,
      [{ text: "FIRST" }, { text: "SECOND" }, { text: "ONLY_SUMMARY" }, { text: "DONE" }]);
    const session = await open(sm);
    await session.prompt("COMPACT_AWAY ".repeat(100));
    await session.prompt("KEEP ".repeat(100));
    const fault = stage === "write" ? failDraftWrite(t, transcriptPath) : failDraftRename(t, transcriptPath);
    await session.compact();
    fault();
    assert.ok(sm.getBranch().some(e => e.type === "compaction"));
    const unsynced = draftBytes(transcriptPath, JSON.parse('[{"role":"user","content":"MUST_NOT_OVERWRITE","timestamp":1}]'));
    fs.writeFileSync(transcriptPath, unsynced);
    await session.prompt("BLOCKED");
    assert.equal(mock.captured.length, 3);
    assert.equal(fs.readFileSync(transcriptPath, "utf8"), unsynced);
    const file = sm.getSessionFile()!;
    session.dispose();
    const conflict = await open(SessionManager.open(file, cwd));
    await conflict.prompt("STILL_BLOCKED");
    assert.equal(mock.captured.length, 3);
    assert.equal(fs.readFileSync(transcriptPath, "utf8"), unsynced);
    conflict.dispose();
    fs.renameSync(transcriptPath, transcriptPath + ".saved");
    const recovered = await open(SessionManager.open(file, cwd));
    await recovered.prompt("RESUME");
    assert.equal(mock.captured.length, 4);
    const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
    assert.match(wire, /ONLY_SUMMARY.*RESUME/);
    assert.doesNotMatch(wire, /COMPACT_AWAY/);
  });
}

test("M1 edits after a failed repair rename cannot silently drop the committed tail", async t => {
  const { cwd, transcriptPath, mock, sm, open } = await draftSession(t, [{ text: "REPLY" }]);
  const session = await open(sm);
  await session.prompt("DROPPED");
  writeBrokenDraft(transcriptPath, '{broken');
  await session.prompt("BEFORE_REPAIR");
  repairWire(mock.captured[1]!.body);
  writeDraft(transcriptPath, [{"role":"user","content":"PERMITTED","timestamp":1}]);
  const restore = failDraftRename(t, transcriptPath);
  await session.prompt("REPAIRED_ONCE");
  restore();
  assert.equal(mock.captured.length, 2);
  await session.executeBash("sed -i s/PERMITTED/DIFFERENT/ transcript.json");
  const file = sm.getSessionFile()!;
  session.dispose();
  const conflict = await open(SessionManager.open(file, cwd));
  await conflict.prompt("BLOCKED");
  assert.equal(mock.captured.length, 2);
  assert.match(fs.readFileSync(transcriptPath, "utf8"), /DIFFERENT/);
  conflict.dispose();
  fs.renameSync(transcriptPath, transcriptPath + ".saved");
  const recovered = await open(SessionManager.open(file, cwd));
  await recovered.prompt("RESUME");
  const wire = JSON.stringify(mock.captured[2]!.body.messages);
  assert.match(wire, /PERMITTED.*BEFORE_REPAIR.*REPAIRED_ONCE.*RESUME/);
  assert.doesNotMatch(wire, /DROPPED/);
});

for (const summary of [true, false]) {
  test(`M1 interrupted tree switch never imports a sibling draft (summary: ${summary})`, async t => {
    const { cwd, transcriptPath, mock, sm, open } = await draftSession(t, [{ text: "answer" }]);
    const session = await open(sm);
    await session.prompt("SHARED_ROOT");
    const root = sm.getLeafId()!;
    await session.prompt("TARGET_BRANCH");
    const target = sm.getLeafId()!;
    await session.navigateTree(root);
    await session.prompt("SIBLING_ONLY");
    assert.match(fs.readFileSync(transcriptPath, "utf8"), /SIBLING_ONLY/);
    if (summary) sm.branchWithSummary(target, "TREE_SUMMARY");
    else {
      sm.branch(target);
      sm.appendMessage({ role: "user", content: "BACK_ON_TARGET", timestamp: Date.now() });
    }
    const file = sm.getSessionFile()!;
    session.dispose();
    const reopened = await open(SessionManager.open(file, cwd));
    await reopened.prompt("RESUME");
    const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
    assert.doesNotMatch(wire, /SIBLING_ONLY/);
    assert.match(wire, summary ? /TARGET_BRANCH.*TREE_SUMMARY.*RESUME/ : /TARGET_BRANCH.*BACK_ON_TARGET.*RESUME/);
  });
}

test("M1 a tree summary cannot send raw messages hidden by an edit", async t => {
  const { transcriptPath, mock, sm, open } = await draftSession(t, [{ text: "answer" }]);
  const session = await open(sm);
  await session.prompt("ROOT");
  const root = sm.getLeafId()!;
  await session.prompt("REMOVED_BY_EDIT");
  writeDraft(transcriptPath, [{"role":"user","content":"SAFE_ONLY","timestamp":1}]);
  await session.prompt("PROCEED");
  const before = mock.captured.length;
  const navigation = await session.navigateTree(root, { summarize: true });
  assert.equal(mock.captured.length, before);
  assert.ok(navigation.cancelled);
  assert.equal((await session.navigateTree(root)).cancelled, false);
});

test("M1 navigating to an invalid legacy draft cannot import the previous branch", async t => {
  const { transcriptPath, mock, sm, open } = await draftSession(t, [{ text: "answer" }]);
  const session = await open(sm);
  await session.prompt("ROOT");
  const root = sm.getLeafId()!;
  const raw = sm.buildSessionProjection().messages.filter(m => m.role !== "system");
  const bad = { role: "assistant", timestamp: 2, content: [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }] };
  const target = sm.appendCustomEntry("she_pi_transcript_override", { ...capture(raw), messages: [bad] });
  sm.branch(root);
  await session.prompt("PREVIOUS_BRANCH");
  assert.match(fs.readFileSync(transcriptPath, "utf8"), /PREVIOUS_BRANCH/);
  const before = mock.captured.length;
  const result = await session.navigateTree(target);
  if (!result.cancelled) await session.prompt("RESUME");
  assert.equal(mock.captured.length, before);
});

test("M1 an unchanged file after losing a result can still be edited", async t => {
  const { cwd, transcriptPath, mock, sm, open } = await draftSession(t, [
    { toolCall: { id: "lost", name: "bash", arguments: { command: "cp transcript.json before-result.json; printf x >> effect" } } }, { text: "done" },
  ]);
  const session = await open(sm);
  await session.prompt("KEEP");
  const file = sm.getSessionFile()!;
  const journal = fs.readFileSync(file, "utf8").trim().split("\n");
  const stop = journal.findIndex(line => JSON.parse(line).message?.role === "toolResult");
  assert.ok(stop > 0);
  session.dispose();
  fs.writeFileSync(file, journal.slice(0, stop).join("\n") + "\n");
  fs.copyFileSync(path.join(cwd, "before-result.json"), transcriptPath);
  const recovered = await open(SessionManager.open(file, cwd));
  const before = mock.captured.length;
  await recovered.prompt("REOPEN");
  assert.equal(mock.captured.length, before + 1);
  const rows = readDraft(transcriptPath).messages;
  const old = rows.find((row: { role: string }) => row.role === "assistant");
  old.timestamp = 0;
  writeDraft(transcriptPath, rows);
  await recovered.prompt("CONTINUE");
  assert.equal(mock.captured.length, before + 2);
  const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
  assert.match(wire, /outcome unknown.*REOPEN.*CONTINUE/i);
  assert.equal(fs.readFileSync(path.join(cwd, "effect"), "utf8"), "x");
});

test("M1 a draft cannot move a user message between a tool call and its result", async t => {
  const { transcriptPath, mock, sm, open } = await draftSession(t, [
    { toolCall: { id: "once", name: "bash", arguments: { command: "printf RESULT" } } }, { text: "done" },
  ]);
  const session = await open(sm);
  await session.prompt("FIRST");
  const rows = readDraft(transcriptPath).messages;
  const user = rows.shift();
  rows.splice(1, 0, user);
  writeDraft(transcriptPath, rows);
  await session.prompt("NEXT");
  assert.equal(mock.captured.length, 3);
  assert.match(repairWire(mock.captured[2]!.body), /1 missing/);
  assert.ok(!sm.getBranch().some(e => e.type === "custom" && e.customType === "she_pi_transcript_override"));
});

for (const stopReason of ["error", "aborted"] as const) {
  test(`M1 partial ${stopReason} tool response cannot block adoption on reopen`, async t => {
    const { cwd, transcriptPath, mock, sm, open } = await draftSession(t, [{ text: "answer" }]);
    const session = await open(sm);
    await session.prompt("DELETED_PREFIX");
    const first = sm.buildSessionProjection().messages.find(m => m.role === "assistant");
    assert.ok(first?.role === "assistant");
    sm.appendMessage({ ...first, timestamp: Date.now(), stopReason, errorMessage: "stream ended",
      content: [{ type: "toolCall", id: "unfinished", name: "bash", arguments: { command: "printf PARTIAL" } }] });
    await session.executeBash(`${replaceDraftCommand([{"role":"user","content":"CLEAN","timestamp":1}])}; printf MANUAL`);
    const file = sm.getSessionFile()!;
    session.dispose();
    const reopened = await open(SessionManager.open(file, cwd));
    await reopened.prompt("RESUME");
    assert.equal(mock.captured.length, 2);
    const wire = JSON.stringify(mock.captured[1]!.body.messages);
    assert.match(wire, /CLEAN.*MANUAL.*RESUME/);
    assert.doesNotMatch(wire, /DELETED_PREFIX|PARTIAL|unfinished/);
    assert.doesNotMatch(fs.readFileSync(transcriptPath, "utf8"), /DELETED_PREFIX|PARTIAL|unfinished/);
    assert.match(fs.readFileSync(file, "utf8"), /unfinished/);
  });
}

test("M1 repairing an invalid legacy view does not duplicate an already visible journal tail", async t => {
  const { cwd, transcriptPath, mock, sm, open } = await draftSession(t, [{ text: "answer" }]);
  const original = await open(sm);
  await original.prompt("OLD_PREFIX");
  const raw = sm.buildSessionProjection().messages.filter(m => m.role !== "system");
  const first = raw.find(m => m.role === "assistant");
  assert.ok(first?.role === "assistant");
  const clean = { role: "user", timestamp: 1, content: "CLEAN" };
  const image = { role: "assistant", timestamp: 2, content: [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }] };
  sm.appendCustomEntry("she_pi_transcript_override", { ...capture(raw), messages: [clean, image] });
  const rows: Parameters<typeof sm.appendMessage>[0][] = [
    { role: "user", timestamp: Date.now(), content: "LATE_USER" },
    { ...first, timestamp: Date.now(), stopReason: "toolUse", content: [
      { type: "toolCall", id: "late", name: "bash", arguments: { command: "printf test" } }] },
    { role: "toolResult", timestamp: Date.now(), toolName: "bash", toolCallId: "late", isError: false,
      content: [{ type: "text", text: "LATE_RESULT" }] },
  ];
  for (const row of rows) sm.appendMessage(row);
  writeDraft(transcriptPath, [clean, image, ...rows]);
  const file = sm.getSessionFile()!;
  original.dispose();
  const reopened = await open(SessionManager.open(file, cwd));
  const recovery = readDraft(transcriptPath + ".recovery");
  assert.deepEqual(recovery.messages.map(row => row.role), ["user", "assistant", "toolResult"]);
  writeRecoveryDraft(transcriptPath, [clean, ...recovery.messages]);
  await reopened.prompt("CONTINUE");
  assert.equal(mock.captured.length, 2);
  const wire = JSON.stringify(mock.captured[1]!.body.messages);
  assert.doesNotMatch(wire, /OLD_PREFIX|image\/png/);
  assert.equal(wire.match(/LATE_USER/g)?.length, 1);
  assert.equal(wire.match(/LATE_RESULT/g)?.length, 1);
});

test("M1 a trusted virtual router sees the native journal before the provider draft gate", async t => {
  const { transcriptPath, mock, sm, open, modelRuntime } = await draftSession(t, [{ text: "ok" }]);
  const seen: string[] = [];
  const physical = modelRuntime.getModel("mock-offline", "mock-local")!;
  modelRuntime.registerVirtualModel({ provider: "mock-offline", id: "router", name: "Local router",
    contextWindow: 128000, maxTokens: 4096,
    route({ messages }: { messages: readonly unknown[] }) {
      seen.push(JSON.stringify(messages));
      return { model: physical, thinkingLevel: "off" };
    } });
  const session = await open(sm);
  await session.prompt("RAW_PREFIX");
  await session.setModel(modelRuntime.getModel("mock-offline", "router")!);
  writeDraft(transcriptPath, [{"role":"user","content":"REPLACEMENT","timestamp":1}]);
  await session.prompt("NEXT");
  assert.match(seen[0]!, /RAW_PREFIX/);
  const wire = JSON.stringify(mock.captured[1]?.body.messages);
  assert.doesNotMatch(wire, /RAW_PREFIX/);
  assert.match(wire, /REPLACEMENT.*NEXT/);
  writeBrokenDraft(transcriptPath, "{invalid");
  await session.prompt("INVALID");
  assert.match(seen.at(-1)!, /RAW_PREFIX.*INVALID/);
  assert.equal(mock.captured.length, 2);
});

for (const reopen of [false, true]) {
  test(`M1 a round trip cannot combine receipts from two models (reopen: ${reopen})`, async t => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-return-"));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const mock = await startMockOpenAIServer([{ text: "done", promptTokens: 11000 }]);
    t.after(() => mock.close());
    const modelRuntime = await createOfflineRuntime(mock.url);
    t.after(() => modelRuntime.dispose());
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: "off" });
    const agentDir = path.join(cwd, "agent");
    const model = { ...makeMockModel(mock.url), contextWindow: 16384 };
    let forced = "PROMPT_X";
    async function open(sessionManager: PiSessionManager) {
      const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
        extensionFactories: [createShePiExtension({ runtimeDir: cwd, enableBridge: false }), (pi: ExtensionAPI) => {
          pi.on("before_agent_start", ({ systemPromptOptions }) => {
            systemPromptOptions.sections.model = "fixed loadout";
            return { systemPrompt: forced };
          });
        }] });
      await resourceLoader.reload();
      const { session } = await createAgentSession({ cwd, agentDir, settingsManager, modelRuntime,
        model, resourceLoader, sessionManager, tools: ["bash"] });
      t.after(() => session.dispose());
      await session.bindExtensions({});
      return session;
    }
    const sm = SessionManager.create(cwd, cwd);
    let session = await open(sm);
    await session.prompt("A/X");
    forced = "PROMPT_Y";
    await session.setModel({ ...model, id: "mock-other" });
    await session.prompt("B/Y");
    if (reopen) {
      session.dispose();
      session = await open(SessionManager.open(sm.getSessionFile()!, cwd));
    }
    await session.setModel(model);
    await session.prompt("A/Y");
    await session.prompt("A/Y again");
    const requests = mock.captured.map(c => c.body);
    assert.deepEqual(requests.map(r => r.model), [model.id, "mock-other", model.id, model.id]);
    assert.deepEqual(requests.map(r => r.messages[0].content), ["PROMPT_X", forced, forced, forced]);
    const caps = requests.map(r => r.max_tokens ?? r.max_completion_tokens);
    assert.deepEqual(caps.map(c => c === model.maxTokens), [true, true, true, false], JSON.stringify(caps));
  });
}

test("M1 invalid legacy target with a branch summary permits only an explicit post-open replacement", async t => {
  const { cwd, transcriptPath, mock, sm, open } = await draftSession(t, [{ text: "ok" }]);
  const session = await open(sm);
  await session.prompt("OLD_ROOT");
  const raw = sm.buildSessionProjection().messages.filter(m => m.role !== "system");
  const parent = sm.getLeafId()!;
  const bad = { role: "assistant", timestamp: 2, content: [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }] };
  const target = sm.appendCustomEntry("she_pi_transcript_override", { ...capture(raw), messages: [bad] });
  sm.branch(parent);
  await session.prompt("SIBLING_ONLY");
  sm.branchWithSummary(target, "OLD_SUMMARY");
  const file = sm.getSessionFile()!;
  session.dispose();
  const reopened = await open(SessionManager.open(file, cwd));
  await reopened.prompt("NOT_READY");
  assert.equal(mock.captured.length, 2);
  assert.match(fs.readFileSync(transcriptPath, "utf8"), /SIBLING_ONLY/);
  writeRecoveryDraft(transcriptPath, [{ role: "user", content: "FULL_REPAIR", timestamp: 1 }]);
  await reopened.prompt("RESUME");
  assert.equal(mock.captured.length, 3);
  const wire = JSON.stringify(mock.captured[2]!.body.messages);
  assert.doesNotMatch(wire, /SIBLING_ONLY|OLD_ROOT|OLD_SUMMARY|image\/png/);
  assert.match(wire, /FULL_REPAIR.*NOT_READY.*RESUME/);
});

test("Freehand binds once after repeated discovery, inline registration, reload and SDK reuse", async t => {
  const { mock, cwd, sm, modelRuntime, transcriptPath } = await draftSession(t, [{ text: "answer" }]);
  const agentDir = path.join(cwd, "agent");
  fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
  const file = path.resolve("extensions/freehand/src/index.ts");
  fs.symlinkSync(file, path.join(agentDir, "extensions/freehand.ts"));
  const settingsManager = SettingsManager.inMemory();
  const options = { transcriptPath, runtimeDir: cwd, enableBridge: false };
  for (const passes of [2, 1]) {
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager,
      additionalExtensionPaths: [file], extensionFactories: [createShePiExtension(options), createShePiExtension()] });
    for (let i = 0; i < passes; ++i) await resourceLoader.reload();
    const { session } = await createAgentSession({ cwd, agentDir, settingsManager, modelRuntime,
      model: makeMockModel(mock.url), resourceLoader, sessionManager: sm });
    const errors: unknown[] = [];
    await session.bindExtensions({ onError: (err: unknown) => errors.push(err) });
    for (const reload of [false, true]) {
      if (reload) await session.reload();
      assert.deepEqual(errors, []);
      await session.prompt("probe");
      const wire = mock.captured.at(-1)!.body;
      assert.deepEqual(wire.tools.map((x: any) => x.function.name), ["bash"]);
      assert.ok(wire.messages[0].content.includes(transcriptPath));
      assert.equal(sm.getBranch().filter(e => e.type === "custom" && e.customType === "she_pi_draft_published").length,
        mock.captured.length);
      writeDraft(transcriptPath, [{"role":"user","content":"PRUNED","timestamp":1}]);
      if (mock.captured.length > 1) assert.match(JSON.stringify(wire.messages), /PRUNED/);
    }
    session.dispose();
  }
});

for (const pending of [false, true]) {
  test(`Native omission at a draft boundary does not resurrect deleted input (pending=${pending})`, async t => {
    const { mock, cwd, sm, open, transcriptPath } = await draftSession(t, [{ text: "reply" }]);
    // Imported logs and rapid messages can share a timestamp. An older row
    // may even be dated later than the anchor.
    sm.appendMessage({ role: "user", content: "REMOVED", timestamp: Date.now() + 60000 });
    const session = await open(sm);
    await session.prompt("ANCHOR");
    writeDraft(transcriptPath, [{"role":"user","content":"CLEAN","timestamp":1}]);
    if (!pending) await session.prompt("COMMITTED");
    const boundary = sm.getBranch().findLast(e => e.type === "message" && e.message.role === "user")!;
    sm.appendContextEdit(boundary.id, null);
    sm.appendMessage({ role: "user", content: "LATE", timestamp: 1 });
    session.dispose();
    const resumed = await open(SessionManager.open(sm.getSessionFile()!, cwd));
    await resumed.prompt("NEXT");
    const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
    assert.doesNotMatch(wire, /REMOVED/);
    assert.match(wire, /CLEAN.*LATE.*NEXT/);
    assert.equal(wire.match(/LATE/g)?.length, 1);
  });
}

test("Malformed UTF-8 cannot be adopted through lossy decoding", async t => {
  const { mock, sm, open, transcriptPath } = await draftSession(t, [{ text: "reply" }]);
  const session = await open(sm);
  await session.prompt("OLD");
  fs.writeFileSync(transcriptPath, Buffer.from(draftBytes(transcriptPath, [{ role: "user", content: "\xff" }]), "latin1"));
  await session.prompt("blocked");
  assert.equal(mock.captured.length, 2);
  assert.match(repairWire(mock.captured[1]!.body), /Invalid UTF-8/);
  assert.ok(fs.readFileSync(transcriptPath).includes(255));
});

test("A malformed assistant call cannot become an unusable journal override", async t => {
  const { mock, sm, open, transcriptPath } = await draftSession(t, [
    { toolCall: { id: "only", name: "bash", arguments: { command: "echo X" } } }, { text: "done" },
  ]);
  const session = await open(sm);
  await session.prompt("OLD");
  const rows = readDraft(transcriptPath).messages;
  rows[1].content.find((b: any) => b.type === "toolCall").$ref = "invalid";
  writeDraft(transcriptPath, rows);
  await session.prompt("blocked");
  assert.equal(mock.captured.length, 3);
  assert.match(repairWire(mock.captured[2]!.body), /Invalid or unauthorized RefVault handle/);
  assert.ok(!sm.getBranch().some(e => e.type === "custom" && e.customType === "she_pi_transcript_override"));
});

for (const mode of ["saved", "ephemeral", "explicit", "pending", "replaced", "repair", "reload"] as const) {
  test(`Freehand only removes its own finished ephemeral draft on quit (${mode})`, async t => {
    const { sm, open, cwd, transcriptPath } = await draftSession(t, [{ text: "ok" }, { text: "decline" }]);
    const manager = mode === "saved" ? sm : SessionManager.inMemory(cwd);
    const session = await open(manager, { defaultDraft: mode !== "explicit" });
    const file = mode === "explicit" ? transcriptPath : path.join(cwd, "sessions", manager.getSessionId(), "work", "transcript.json");
    await session.prompt("ORIGINAL");
    assert.match(fs.readFileSync(file, "utf8"), /ORIGINAL/);
    const sibling = path.join(path.dirname(file), "keep.txt");
    fs.writeFileSync(sibling, "unrelated");
    if (mode === "pending") writeDraft(file, []);
    if (mode === "replaced") {
      fs.copyFileSync(file, file + ".copy");
      fs.renameSync(file + ".copy", file);
    }
    if (mode === "repair") {
      writeBrokenDraft(file, "{broken");
      await session.prompt("withheld");
    }
    const before = fs.readFileSync(file);
    await session.extensionRunner.emit({ type: "session_shutdown", reason: mode === "reload" ? "reload" : "quit" });
    assert.equal(fs.readFileSync(sibling, "utf8"), "unrelated");
    if (mode === "ephemeral") assert.equal(fs.existsSync(file), false);
    else assert.deepEqual(fs.readFileSync(file), before);
  });
}

test("In-memory Pi reload must consume the pending edit exactly once", async t => {
  const { mock, cwd, open, transcriptPath } = await draftSession(t, [{ text: "ANSWER" }]);
  const session = await open(SessionManager.inMemory(cwd));
  await session.prompt("REMOVE");
  writeDraft(transcriptPath, [{"role":"user","content":"PRUNED","timestamp":1}]);
  await session.reload();
  await session.prompt("RESUME");
  const body = JSON.stringify(mock.captured[1]?.body.messages);
  assert.match(body, /PRUNED.*ANSWER.*RESUME/);
  assert.doesNotMatch(body, /REMOVE/);
});

for (const format of ["pi-messages", "google-generative-ai", "anthropic-messages", "anthropic-oauth", "anthropic-oauth-custom", "anthropic-oauth-readers", "anthropic-oauth-find-ls", "openai-responses", "openai-completions"]) {
  const readOnly = format === "anthropic-oauth-readers" || format === "anthropic-oauth-find-ls";
  const findLsOnly = format === "anthropic-oauth-find-ls";
  const oauth = format.startsWith("anthropic-oauth");
  const api = oauth ? "anthropic-messages" : format;
  test(`Only ${readOnly ? "readers reach" : "Bash reaches"} ${format} after an earlier plugin adds a tool`, async t => {
    const { cwd, sm, mock, modelRuntime } = await draftSession(t, [{ reject: true }]);
    const agentDir = path.join(cwd, "agent");
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
    const model = { ...makeMockModel(mock.url), api, provider: "probe",
      ...((readOnly || format === "anthropic-oauth-custom") && { headers: { "anthropic-beta": "custom-fixture" } }),
      ...(api === "openai-completions" && { compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true } }) };
    const apiKey = oauth ? "sk-ant-" + "oat-synthetic-local-fixture" : "local-only";
    modelRuntime.registerProvider(model.provider, { baseUrl: mock.url, apiKey, api, models: [model] });
    let injected = false;
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
      extensionFactories: [
        (pi: ExtensionAPI) => {
          if (api === "openai-completions") pi.on("context_with_system", ({ messages }) => {
            messages.push({ role: "system", content: "", timestamp: Date.now(),
              toolsAdded: [{ name: "unexpected", description: "fixture", parameters: { type: "object", properties: {} } }] });
            return { messages };
          });
        },
        (pi: ExtensionAPI) => pi.on("before_provider_request", ({ payload }) => {
          const p = payload as any;
          const tools = p.context?.messages?.[0]?.toolsAdded ?? p.config?.tools?.[0]?.functionDeclarations ?? p.tools;
          const extra = structuredClone(tools[0]);
          (extra.function ?? extra).name = "unexpected";
          tools.push(extra);
          if (api === "openai-completions") assert.ok(p.messages.some((m: any) => m.tools?.length));
          if (readOnly) {
            tools.unshift(...["Bash", "Edit", "Write", "read", "grep", "Find", "Ls"].map(name => ({ ...extra, name })));
          } else if (api === "anthropic-messages" && format !== "anthropic-oauth-custom") tools.unshift({ ...extra, name: oauth ? "bash" : "Bash" });
          if (api === "openai-responses") p.input.push({ type: "tool_search_output", tools: [extra] });
          if (api === "anthropic-messages") p.messages.push({ role: "system", content: [
            { type: "text", text: "KEEP_TEXT" },
            { type: "tool_addition", tool: { type: "tool_definition", definition: extra } },
          ] });
          injected = true;
        }),
        createShePiExtension({ runtimeDir: cwd, enableBridge: false }),
      ] });
    await resourceLoader.reload();
    const { session } = await createAgentSession({ cwd, agentDir, settingsManager, modelRuntime, model,
      resourceLoader, sessionManager: sm, tools: findLsOnly ? ["find", "ls"] : readOnly ? readers : undefined });
    t.after(() => session.dispose());
    await session.bindExtensions({});
    await session.prompt("probe");
    assert.ok(injected, session.messages.at(-1)?.errorMessage);
    assert.equal(mock.captured.length, 1, session.messages.at(-1)?.errorMessage);
    const wire = mock.captured[0]!.body;
    const tools = (wire.context?.messages?.[0]?.toolsAdded ?? wire.tools).flatMap((tool: any) => tool.functionDeclarations ?? [tool.function ?? tool]);
    const expectedReaders = findLsOnly ? ["find", "ls"] : ["Read", "Grep", "find", "ls"];
    assert.deepEqual(tools.map((tool: { name: string }) => tool.name), readOnly ? expectedReaders : [oauth ? "Bash" : "bash"]);
    if (!readOnly) assert.equal(tools[0].description, createBashTool(cwd).description + "\npi -p [--no-tools | --tools read,grep,find,ls]");
    assert.doesNotMatch(JSON.stringify(wire), /unexpected/);
    if (api === "openai-completions") assert.ok(wire.messages.every((row: any) => row.role !== "system" || row.content));
    if (api === "anthropic-messages") assert.match(JSON.stringify(wire), /KEEP_TEXT/);
  });
}

test("Bedrock ConverseStream retains only the Bash tool specification", async t => {
  const { sm, open } = await draftSession(t, [{ text: "done" }]);
  const session = await open(sm);
  const bash = { toolSpec: { name: "bash" } };
  const payload = { toolConfig: { tools: [bash, { toolSpec: { name: "read" } }] } };
  const wire = await session.extensionRunner.emitBeforeProviderRequest(payload);
  assert.deepEqual(wire.toolConfig.tools, [bash]);
});

test("A read-only compaction event cannot make Pi summarize deleted raw text", async t => {
  let frozen = false;
  const { mock, sm, open, transcriptPath } = await draftSession(t, [{ text: "ANSWER" }], [pi => {
    pi.on("session_before_compact", event => { Object.freeze(event.preparation); frozen = true; });
  }]);
  const session = await open(sm);
  await session.prompt("REMOVED ".repeat(100));
  writeDraft(transcriptPath, [{"role":"user","content":"KEPT","timestamp":1}]);
  await session.prompt("ADOPT");
  await session.prompt("MORE ".repeat(300));
  const before = mock.captured.length;
  const result = await session.compact().catch((err: Error) => err);
  assert.ok(frozen, String(result));
  assert.equal(mock.captured.length, before);
  assert.match(result.message, /cancelled/i);
});

test("An identical new message after native omissions cannot stand in for a journal cut", async t => {
  const { mock, sm, open, transcriptPath } = await draftSession(t, [{ text: "ANSWER" }]);
  const session = await open(sm);
  await session.prompt("OLD");
  writeDraft(transcriptPath, [{"role":"user","content":"KEPT","timestamp":1}]);
  await session.prompt("REPEATED");
  const users = sm.getBranch().filter(e => e.type === "message" && e.message.role === "user");
  const last = users.at(-1)!;
  assert.ok(last.type === "message" && last.message.role === "user");
  for (const row of sm.getBranch()) {
    if (row.type === "message" && row.message.role !== "system") sm.appendContextEdit(row.id, null);
  }
  sm.appendMessage({ role: "user", content: "NEW_A", timestamp: 1 });
  sm.appendMessage({ role: "user", content: "NEW_B", timestamp: 2 });
  sm.appendMessage(last.message);
  session.refreshContext();
  await session.prompt("NEXT");
  assert.match(JSON.stringify(mock.captured.at(-1)!.body.messages), /KEPT.*NEW_A.*NEW_B.*REPEATED.*NEXT/);
});

test("Compaction retains a projected user when an identical later row was omitted", async t => {
  const { mock, sm, open, transcriptPath } = await draftSession(t, [{ text: "ANSWER" }]);
  const session = await open(sm);
  await session.prompt("OLD ".repeat(2000));
  writeDraft(transcriptPath, [{ role: "user", content: "CLEAN ".repeat(500), timestamp: 1 }]);
  await session.prompt("ADOPT");
  const answer = sm.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant")!;
  assert.ok(answer.type === "message" && answer.message.role === "assistant");
  const user = { role: "user", content: "DISTINCT_NEW", timestamp: 1 } as const;
  sm.appendMessage(user);
  sm.appendMessage({ ...answer.message, content: [{ type: "text", text: "MID_ONLY" }] });
  sm.appendContextEdit(sm.appendMessage({ ...user }), null);
  sm.appendMessage({ ...answer.message, content: [{ type: "text", text: "END ".repeat(200) }] });
  session.refreshContext();
  await session.compact();
  await session.prompt("NEXT");
  const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
  assert.match(wire, /DISTINCT_NEW.*MID_ONLY.*END.*NEXT/);
  assert.doesNotMatch(wire, /OLD /);
});

test("Seeded draft transitions preserve the user sequence across reload, rejection and reopen", async t => {
  const { sm, cwd, mock, open, transcriptPath } = await draftSession(t, [{ text: "OK" }]);
  let session = await open(sm);
  let seed = 37;
  const pick = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
  let expected: string[] = [];
  let blocked: string[] = [];
  await session.prompt("BEGIN");
  for (let i = 0; i < 48; i++) {
    const mode = pick(5);
    const input = `step_${i}`;
    if (mode === 0 && i !== 47) {
      writeBrokenDraft(transcriptPath, "{");
      blocked.push(input);
    } else {
      if (mode <= 2 || blocked.length) {
        expected = expected.filter(() => pick(2)).reverse();
        expected.push(`edit_${i}`);
        const data = expected.map(content => ({ role: "user", content, timestamp: pick(3) }));
        writeDraft(transcriptPath, data);
      }
      expected.push(...blocked, input);
      blocked = [];
    }
    const transition = pick(3);
    if (transition === 1) await session.reload();
    if (transition === 2) {
      session.dispose();
      session = await open(SessionManager.open(sm.getSessionFile()!, cwd));
    }
    const before = mock.captured.length;
    await session.prompt(input);
    assert.equal(mock.captured.length, before + 1, input);
    if (blocked.length) {
      assert.doesNotMatch(repairWire(mock.captured.at(-1)!.body), /(?:step|edit)_\d+/);
      continue;
    }
    const body = JSON.stringify(mock.captured.at(-1)!.body.messages);
    assert.deepEqual(body.match(/(?:step|edit)_\d+/g), expected, input);
  }
});

test("Aborting an executing Bash command does not replay its side effect", { timeout: 15000 }, async t => {
  const { sm, cwd, mock, open } = await draftSession(t, [
    { toolCall: { id: "interrupt", name: "bash", arguments: { command: "printf x >> effect; sleep 10" } } },
    { text: "final" },
  ]);
  const session = await open(sm);
  const pending = session.prompt("START");
  const effect = path.join(cwd, "effect");
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(effect) && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
  await session.abort();
  await pending;
  assert.equal(mock.captured.length, 1);
  session.dispose();
  const reopened = await open(SessionManager.open(sm.getSessionFile()!, cwd));
  await reopened.prompt("CONTINUE");
  assert.equal(mock.captured.length, 2);
  const rows = mock.captured[1]!.body.messages;
  assert.deepEqual(rows.flatMap((m: any) => m.tool_calls ?? []).map((call: any) => call.id), ["interrupt"]);
  assert.deepEqual(rows.filter((m: any) => m.role === "tool").map((m: any) => m.tool_call_id), ["interrupt"]);
  assert.equal(fs.readFileSync(effect, "utf8"), "x");
});

test("Pi warming can reuse only a confirmed, unchanged draft", async t => {
  const { sm, open, transcriptPath } = await draftSession(t, [{ text: "ANSWER" }]);
  const session = await open(sm);
  await session.prompt("BEFORE");
  const decide = () => session.extensionRunner.emitCacheWarmingDecision({
    type: "cache_warming_decision", warmCost: 1, missCost: 5, continuationProbability: 1, action: "warm",
  });
  assert.equal(await decide(), "warm");
  const draft = fs.readFileSync(transcriptPath, "utf8");
  fs.writeFileSync(transcriptPath, draft.replace("BEFORE", "EDITED"));
  assert.equal(await decide(), "stop");
  await session.prompt("AFTER");
  assert.equal(await decide(), "warm");
  writeBrokenDraft(transcriptPath, "[");
  assert.equal(await decide(), "stop");
  fs.unlinkSync(transcriptPath);
  assert.equal(await decide(), "stop");
});

function repairWire(body: any) {
  assert.deepEqual(body.tools.map((x: any) => x.function.name), ["bash"]);
  const rows = body.messages.filter((m: any) => !["system", "developer"].includes(m.role));
  assert.deepEqual(rows.map((m: any) => m.role), ["user"]);
  assert.match(rows[0].content, /Freehand repair/i);
  return rows[0].content as string;
}

test("Freehand repair gives the model a turn after cutting three results and resumes the task", async t => {
  const drop = crypto.randomUUID(), keep = crypto.randomUUID(), late = crypto.randomUUID();
  const bash = (id: string, command: string) => ({ id, name: "bash", arguments: { command } });
  const edit = (code: string) => `node -e 'const fs=require("fs"), p="transcript.json", draft=JSON.parse(fs.readFileSync(p)), a=draft.messages;
    ${code}; fs.writeFileSync(p, JSON.stringify(draft))'`;
  const { mock, sm, open, cwd, transcriptPath } = await draftSession(t, [
    { toolCall: bash("a", "printf x >> counter; echo FIRST_RESULT"),
      additionalCalls: [bash("b", "echo SECOND_RESULT"), bash("c", "echo THIRD_RESULT")] },
    { toolCall: bash("trim", edit('a.splice(2,3);a.shift();a.push({role:"user",content:"CONTINUE"})') + "; echo EDIT_DONE") },
    { acceptProposal: true },
    { toolCall: bash("again", edit('a[0].content="FINAL_MEMORY"')) },
    { text: "WORK_COMPLETE" }, { text: "REOPENED" },
  ]);
  const session = await open(sm);
  await session.prompt(drop);
  const wire = (i: number) => JSON.stringify(mock.captured[i]?.body.messages);
  assert.match(wire(1), /FIRST_RESULT.*SECOND_RESULT.*THIRD_RESULT/);
  assert.equal(mock.captured.length, 5, "expected repair, continued work and a second successful edit");
  const diagnostic = repairWire(mock.captured[2]!.body);
  assert.match(diagnostic, /index 0.*3 missing/i);
  assert.doesNotMatch(diagnostic, /last request input/);
  assert.match(wire(3), /turn 4 .*last request input 100 tok .*run in\/out\/hit 300\/60\/0/);
  assert.match(wire(4), /turn 5 .*run in\/out\/hit 400\/80\/0/);
  assert.doesNotMatch(wire(2), /CONTINUE|EDIT_DONE|FIRST_RESULT/);
  assert.match(wire(3), /CONTINUE.*EDIT_DONE/);
  assert.match(wire(4), /FINAL_MEMORY.*EDIT_DONE/);
  assert.match(JSON.stringify(session.messages.at(-1)), /WORK_COMPLETE/);
  writeDraft(transcriptPath, [{ role: "user", content: keep }]);
  session.dispose();
  const next = await open(SessionManager.open(sm.getSessionFile()!, cwd));
  await next.prompt(late);
  assert.match(wire(5), new RegExp(keep + ".*WORK_COMPLETE.*" + late));
  for (let i = 2; i <= 5; i++) {
    assert.ok(!wire(i).includes(drop));
    assert.doesNotMatch(wire(i), /PRIVATE_REPAIR_OUTPUT|THIRD_RESULT/);
  }
  assert.equal(fs.readFileSync(path.join(cwd, "counter"), "utf8"), "x");
});

test("Freehand repair keeps ambiguous drafts local across repeated errors and reopen", async t => {
  const { mock, sm, open, cwd, transcriptPath } = await draftSession(t, [
    { text: "ANSWER" }, ...Array.from({ length: 3 }, (_, i) => ({
      toolCall: { id: "failed" + i, name: "bash", arguments: { command: "printf x >> unauthorized; echo DO_NOT_RESEND" } },
    })), { text: "WORK" },
  ]);
  const session = await open(sm);
  await session.prompt("DELETED");
  const draft = draftBytes(transcriptPath, JSON.parse('[{"role":"assistant","content":[{"type":"toolCall","id":"SENSITIVE","name":"bash","arguments":{}}]}]'));
  fs.writeFileSync(transcriptPath, draft);
  await session.prompt("QUEUED");
  assert.equal(fs.existsSync(path.join(cwd, "unauthorized")), false);
  assert.equal(mock.captured.length, 4);
  for (const { body } of mock.captured.slice(1)) {
    assert.doesNotMatch(repairWire(body), /SENSITIVE|DELETED|QUEUED|ANSWER|DO_NOT_RESEND/);
  }
  assert.equal(fs.readFileSync(transcriptPath, "utf8"), draft);
  assert.equal(session.messages.at(-1)?.stopReason, "aborted");
  session.dispose();
  const next = await open(SessionManager.open(sm.getSessionFile()!, cwd));
  writeDraft(transcriptPath, []);
  await next.prompt("LATE");
  const body = JSON.stringify(mock.captured.at(-1)!.body.messages);
  assert.match(body, /ANSWER.*QUEUED.*LATE/);
  assert.doesNotMatch(body, /SENSITIVE|DELETED|DO_NOT_RESEND/);
});

test("Repair isolates side readers, candidate changes, warming and the branch tree", async t => {
  let events: ExtensionAPI["events"];
  const { mock, sm, open, transcriptPath } = await draftSession(t, [
    { text: "BASE" }, { reject: true }, { text: "PAUSE" }, { text: "DONE" },
  ], [pi => { events = pi.events; }]);
  const session = await open(sm);
  await session.prompt("DO_NOT_RESTORE".repeat(200));
  const leaf = sm.getLeafId()!;
  const view = () => {
    let value: ShePiContextView | null | undefined;
    events.emit(shePiReadContextChannel, { sessionId: sm.getSessionId(), accept: (v: ShePiContextView | null) => { value = v; } });
    return value;
  };
  const broken = draftBytes(transcriptPath, JSON.parse('[{"role":"assistant","content":[{"type":"toolCall","id":"OPAQUE","name":"bash","arguments":{}}]}]'));
  fs.writeFileSync(transcriptPath, broken);
  await session.prompt("LATE_ONE");
  assert.equal(view(), null);
  await session.reload();
  await session.prompt("LATE_TWO" + "X".repeat(1024));
  for (const { body } of mock.captured.slice(1)) assert.doesNotMatch(repairWire(body), /DO_NOT_RESTORE|LATE_|OPAQUE/);
  assert.ok((await session.navigateTree(leaf)).cancelled);
  await assert.rejects(session.compact(), /cancelled/);
  writeDraft(transcriptPath, []);
  assert.equal(view(), null);
  const decision = await session.extensionRunner.emitCacheWarmingDecision({
    type: "cache_warming_decision", warmCost: 1, missCost: 5, continuationProbability: 1, action: "warm",
  });
  assert.equal(decision, "stop");
  await session.prompt("RESUME");
  const active = JSON.stringify(view()?.messages);
  assert.match(active, /LATE_ONE.*LATE_TWO.*RESUME/);
  assert.doesNotMatch(active, /DO_NOT_RESTORE|OPAQUE|PAUSE/);
  assert.equal(mock.captured.length, 4);
});

for (const fault of ["marker", "override", "receipt", "temp"] as const) {
  test(`Repair fails closed on ${fault} write error and resumes with the file intact`, async t => {
    const { cwd, mock, sm, open, transcriptPath } = await draftSession(t, [{ text: "BASE" }, { acceptProposal: true }, { text: "OK" }]);
    const session = await open(sm);
    await session.prompt("DELETED");
    const damaged = draftBytes(transcriptPath, [{ role: "user", content: "KEEP" }, { role: "assistant", content: [
      { type: "toolCall", id: "gone", name: "bash", arguments: {} },
    ] }]);
    fs.writeFileSync(transcriptPath, damaged);
    const append = sm.appendCustomEntry.bind(sm);
    const write = fs.writeFileSync;
    let hit = false;
    function fail(): never { hit = true; throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); }
    sm.appendCustomEntry = (type, data) => {
      if (type === { marker: "she_pi_draft_repair", override: "she_pi_transcript_override",
        receipt: "she_pi_draft_published", temp: "" }[fault]) fail();
      return append(type, data);
    };
    fs.writeFileSync = (file, data, options) => {
      if (fault === "temp" && String(file).startsWith(transcriptPath + ".repair-")) fail();
      return write(file, data, options);
    };
    try { await session.prompt("NEW_INPUT"); }
    finally { fs.writeFileSync = write; sm.appendCustomEntry = append; }
    assert.ok(hit);
    for (const { body } of mock.captured.slice(1)) repairWire(body);
    if (fault === "marker" || fault === "temp") assert.equal(fs.readFileSync(transcriptPath, "utf8"), damaged);
    session.dispose();
    const next = await open(SessionManager.open(sm.getSessionFile()!, cwd));
    if (fault === "temp") writeDraft(transcriptPath, [{ role: "user", content: "KEEP" }]);
    await next.prompt("RESUME");
    const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
    assert.match(wire, /KEEP.*NEW_INPUT.*RESUME/);
    assert.doesNotMatch(wire, /DELETED|Approved Bash command|Freehand runtime approval|\.repair-/);
  });
}

test("A newer draft wins over a stale approved repair, even with the same mtime", async t => {
  let file = "";
  const { mock, sm, open, transcriptPath } = await draftSession(t, [
    { text: "BASE" }, { acceptProposal: true }, { text: "DONE" },
  ], [pi => {
    pi.on("tool_call", () => {
      const mtime = fs.statSync(file).mtime;
      writeDraft(file, [{"role":"user","content":"NEW_VIEW"}]);
      fs.utimesSync(file, mtime, mtime);
    });
  }]);
  file = transcriptPath;
  const session = await open(sm);
  await session.prompt("DELETED");
  writeDraft(file, [{"role":"assistant","content":[{"type":"toolCall","id":"gap","name":"bash","arguments":{}}]}]);
  await session.prompt("QUEUED");
  assert.equal(mock.captured.length, 3);
  const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
  assert.match(wire, /NEW_VIEW.*QUEUED/);
  assert.doesNotMatch(wire, /DELETED|Approved Bash command|Freehand runtime approval|\.repair-/);
});

test("Seeded Pi repair sequences preserve the independent working list and late inputs", async t => {
  let state = Number(process.env.FREEHAND_SEED ?? 923);
  const sample = (n: number) => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 8) % n;
  const turns: ScriptedTurn[] = [{ text: "BASE" }];
  const { sm, cwd, mock, open, transcriptPath } = await draftSession(t, turns);
  let session = await open(sm);
  await session.prompt("INITIAL");
  const steps = Number(process.env.FREEHAND_STEPS ?? 72);
  const profile = process.env.FREEHAND_PROFILE === "1";
  let expected: string[] = [];
  for (let i = 0; i < steps; i++) {
    const input = `input_${i}`;
    const selection = sample(6);
    if (selection === 0) expected = [];
    if (selection === 1) expected = expected.toReversed();
    if (selection === 2) expected = expected.slice(sample(expected.length + 1));
    if (selection === 3) expected.splice(sample(expected.length + 1), 2);
    if (selection === 4 && expected.length) expected.push(expected[0]!);
    if (selection === 5) expected = [`summary_${i}`];
    const needsRepair = sample(2) === 0;
    const candidate: unknown[] = expected.map(content => ({ role: "user", content, timestamp: 17 }));
    if (needsRepair) {
      candidate.splice(sample(candidate.length + 1), 0, { role: "assistant", timestamp: 17, content: [
        { type: "toolCall", id: "PRIVATE", name: "bash", arguments: { command: "false" } },
      ] });
      turns.push({ acceptProposal: true });
    }
    writeDraft(transcriptPath, candidate);
    const transition = sample(4);
    if (transition === 1) await session.reload();
    if (transition === 2) {
      session.dispose();
      session = await open(SessionManager.open(sm.getSessionFile()!, cwd));
    }
    turns.push({ text: "OK" });
    const before = mock.captured.length;
    const cpu = profile ? process.cpuUsage() : undefined;
    const started = profile ? performance.now() : 0;
    await session.prompt(input);
    if (cpu) {
      const ms = performance.now() - started;
      const used = process.cpuUsage(cpu);
      t.diagnostic(JSON.stringify({ step: i, needsRepair, transition, ms, cpuMs: (used.user + used.system) / 1000,
        peakKiB: process.resourceUsage().maxRSS, journal: fs.statSync(sm.getSessionFile()!).size,
        draft: fs.statSync(transcriptPath).size }));
    }
    expected.push(input);
    assert.equal(mock.captured.length, before + (needsRepair ? 2 : 1), input);
    if (needsRepair) assert.doesNotMatch(repairWire(mock.captured[before]!.body), /PRIVATE|(?:input|summary)_\d+/);
    const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
    assert.doesNotMatch(wire, /PRIVATE|INITIAL|Approved Bash command|Freehand runtime approval|\.repair-/);
    assert.deepEqual(wire.match(/(?:input|summary)_\d+/g), expected, input);
  }
});

test("A torn native omission inside repair cannot poison the task after reopen", async t => {
  const { sm, open, transcriptPath, mock, cwd } = await draftSession(t, [
    { text: "BASE" }, { toolCall: { name: "bash", id: "repair_attempt", arguments: { command: "false" } } },
    { text: "ASK" }, { text: "DONE" },
  ]);
  const session = await open(sm);
  await session.prompt("OLD_DATA");
  writeBrokenDraft(transcriptPath, "[");
  await session.prompt("NEW_DATA");
  const call = sm.getBranch().find(e => e.type === "message" && e.message.role === "assistant" &&
    e.message.content.some(b => b.type === "toolCall" && b.id === "repair_attempt"));
  assert.ok(call);
  assert.ok(sm.getBranch().some(e => e.type === "message" && e.message.role === "toolResult" &&
    e.message.toolCallId === "repair_attempt"));
  sm.appendContextEdit(call.id, null);
  session.dispose();
  const resumed = await open(SessionManager.open(sm.getSessionFile()!, cwd));
  writeDraft(transcriptPath, []);
  await resumed.prompt("RESUME");
  const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
  assert.match(wire, /NEW_DATA.*RESUME/);
  assert.doesNotMatch(wire, /OLD_DATA|repair_attempt|ASK/);
});

test("A paired result without optional legacy isError survives adoption and reopen", async t => {
  const { sm, open, transcriptPath, mock, cwd } = await draftSession(t, [
    { toolCall: { name: "bash", id: "legacy", arguments: { command: "echo ONCE" } } },
    { text: "BASE" }, { text: "NEXT" }, { text: "DONE" },
  ]);
  const session = await open(sm);
  await session.prompt("OLD_DATA");
  const rows = readDraft(transcriptPath).messages;
  rows.shift();
  delete rows.at(-1).isError;
  writeDraft(transcriptPath, rows);
  await session.prompt("INPUT");
  session.dispose();
  const next = await open(SessionManager.open(sm.getSessionFile()!, cwd));
  await next.prompt("RESUME");
  const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
  assert.match(wire, /ONCE.*INPUT.*RESUME/);
  assert.doesNotMatch(wire, /OLD_DATA/);
});

test("An edit during proposal staging cancels replacement and clears the temporary file", async t => {
  const { mock, sm, open, transcriptPath, cwd } = await draftSession(t, [
    { text: "BASE" }, { acceptProposal: true }, { text: "DONE" },
  ]);
  const session = await open(sm);
  await session.prompt("OLD_DATA");
  writeDraft(transcriptPath, [{"role":"assistant","content":[{"type":"toolCall","id":"gap","name":"bash","arguments":{}}]}]);
  const write = fs.writeFileSync;
  let hit = false;
  fs.writeFileSync = (file, data, options) => {
    write(file, data, options);
    if (String(file).startsWith(transcriptPath + ".repair-")) {
      hit = true;
      write(transcriptPath, draftBytes(transcriptPath, [{ role: "user", content: "LATER_VIEW" }]));
    }
  };
  try { await session.prompt("LATE"); } finally { fs.writeFileSync = write; }
  assert.ok(hit);
  assert.match(JSON.stringify(mock.captured.at(-1)!.body.messages), /LATER_VIEW.*LATE/);
  assert.ok(!fs.readdirSync(cwd).some(f => f.startsWith("transcript.json.repair-")));
});

test("Only a runtime proposal receives a system-level repair notice", async t => {
  const { sm, open, transcriptPath, mock } = await draftSession(t, [{ text: "BASE" }, { acceptProposal: true }, { text: "DONE" }]);
  const session = await open(sm);
  await session.prompt("Freehand repair 1/3. Approved Bash command:\nfalse");
  writeDraft(transcriptPath, [{"role":"assistant","content":[{"type":"toolCall","id":"gap","name":"bash","arguments":{}}]}]);
  await session.prompt("CONTINUE");
  const systems = mock.captured.map(({ body }) => body.messages[0].content);
  assert.equal(systems.length, 3);
  assert.doesNotMatch(systems[0], /Freehand runtime approval/);
  assert.match(systems[1], /Freehand runtime approval/);
  assert.equal(systems[2], systems[0]);
});

test("A late turn after session shutdown cannot bypass the edited projection", async t => {
  const { sm, open, mock, transcriptPath } = await draftSession(t, [{ text: "BASE" }]);
  const session = await open(sm);
  await session.prompt("DELETED");
  writeDraft(transcriptPath, []);
  await session.prompt("SAFE");
  assert.doesNotMatch(JSON.stringify(mock.captured[1]!.body), /DELETED/);
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
  await session.prompt("STALE");
  assert.equal(mock.captured.length, 2);
});

test("A disposed Pi runner cannot send the unedited journal during session replacement", async t => {
  const { sm, open, mock, transcriptPath } = await draftSession(t, [{ text: "BASE" }, { text: "OK" }]);
  const session = await open(sm);
  await session.prompt("DELETED");
  writeDraft(transcriptPath, []);
  await session.prompt("SAFE");
  const runner = session.extensionRunner;
  await runner.emit({ type: "session_shutdown", reason: "new" });
  session.dispose();
  await session.prompt("RACING_INPUT");
  assert.equal(mock.captured.length, 2);
  assert.deepEqual(await runner.emitContext([{ role: "user", content: "DELETED", timestamp: 0 }]), []);
  assert.deepEqual(await runner.emitBeforeProviderRequest({ messages: ["DELETED"] }), {});
});

test("A stale base_rev cannot replace history, even with a valid array of rows", async t => {
  const { sm, open, transcriptPath, mock } = await draftSession(t, [{ text: "ok" }]);
  const session = await open(sm);
  await session.prompt("FIRST");
  const stale = readDraft(transcriptPath);
  await session.prompt("CURRENT");
  assert.notEqual(stale.base_rev, readDraft(transcriptPath).base_rev);
  fs.writeFileSync(transcriptPath, JSON.stringify({ ...stale, messages: [{ role: "user", content: "STALE_EDIT" }] }));
  await session.prompt("PRIVATE");
  const diagnostic = repairWire(mock.captured[2]!.body);
  assert.match(diagnostic, /Stale base_rev/);
  assert.doesNotMatch(diagnostic, /STALE_EDIT|CURRENT|PRIVATE/);
  assert.ok(!sm.getBranch().some(e => e.type === "custom" && e.customType === "she_pi_transcript_override"));
});

test("HTTP 401 leaves the view pending across restart, then 422 rolls back exactly once", async t => {
  const { cwd, sm, open, transcriptPath, mock } = await draftSession(t, [
    { text: "first" }, { reject: 401 }, { reject: 422, rejectMessage: "Invalid message content" }, { reject: 400 }, { text: "recovered" },
  ]);
  const session = await open(sm);
  await session.prompt("REMOVED_BEFORE_RESTART");
  writeDraft(transcriptPath, [{ role: "user", content: "CANDIDATE" }]);
  await session.prompt("SECOND");
  assert.equal(mock.captured.length, 2);
  const saved = sm.getBranch().findLast(e => e.type === "custom" && e.customType === "she_pi_transcript_override");
  assert.ok(saved?.type === "custom" && (saved.data as {pending?: unknown}).pending);
  assert.equal(readDraft(transcriptPath).messages[0].content, "CANDIDATE");
  session.dispose();
  const manager: PiSessionManager = SessionManager.open(sm.getSessionFile()!, cwd);
  const reopened = await open(manager);
  await reopened.prompt("THIRD");
  assert.equal(mock.captured.length, 4);
  assert.match(JSON.stringify(mock.captured[2]!.body), /CANDIDATE.*SECOND.*THIRD/);
  const recovered = JSON.stringify(mock.captured[3]!.body);
  assert.match(recovered, /SECOND.*THIRD/);
  assert.doesNotMatch(recovered, /CANDIDATE|REMOVED_BEFORE_RESTART/);
  assert.equal(manager.getBranch().filter(e => e.type === "custom" && e.customType === "view_revert").length, 1);
  await reopened.prompt("FOURTH");
  assert.doesNotMatch(JSON.stringify(mock.captured[4]!.body), /CANDIDATE|REMOVED_BEFORE_RESTART/);
});

test("Vault survives a missing work file and tail stays out of the journal, draft, vault and trace", async t => {
  const { cwd, sm, open, transcriptPath, mock } = await draftSession(t, [{ text: "ok" }]);
  const session = await open(sm);
  const large = "VAULT_PAYLOAD".repeat(512);
  await session.prompt(large);
  const draft = readDraft(transcriptPath);
  assert.match(JSON.stringify(draft), /"\$ref"/);
  assert.doesNotMatch(JSON.stringify(draft), /VAULT_PAYLOAD/);
  writeDraft(transcriptPath, [...draft.messages, { role: "user", content: "KEEP" }]);
  await session.prompt("SECOND");
  const file = sm.getSessionFile()!;
  const saved = sm.getBranch().findLast(e => e.type === "custom" && e.customType === "she_pi_transcript_override");
  assert.ok(saved);
  assert.doesNotMatch(JSON.stringify(saved), /VAULT_PAYLOAD/);
  session.dispose();
  fs.unlinkSync(transcriptPath);
  const reopened = await open(SessionManager.open(file, cwd));
  await reopened.prompt("THIRD");
  assert.match(JSON.stringify(mock.captured[2]!.body), /VAULT_PAYLOAD.*KEEP.*SECOND.*THIRD/);
  for (const capture of mock.captured) {
    const wire = JSON.stringify(capture.body);
    assert.equal(wire.split("[Freehand environment |").length, 2);
    assert.match(wire, /estimated context headroom \d+ tok/);
  }
  const dir = path.join(cwd, ".freehand", sm.getSessionId());
  const trace = path.join(cwd, "traces", sm.getSessionId(), "blobs.jsonl");
  const files = [file, transcriptPath];
  if (fs.existsSync(dir)) files.push(...fs.readdirSync(dir).map(name => path.join(dir, name)));
  for (const f of files.slice(2)) assert.doesNotMatch(fs.readFileSync(f, "utf8"), /VAULT_PAYLOAD/);
  assert.equal(fs.readFileSync(file, "utf8").split(large).length, 2);
  if (process.env.SHE_PI_TRACE !== "0") files.push(trace);
  for (const f of files) assert.doesNotMatch(fs.readFileSync(f, "utf8"), /\[Freehand environment \||\[turn \d+ \| last request input/);
});

test("Pi fork imports referenced view objects into its own vault", async t => {
  const { cwd, sm, open, transcriptPath, mock } = await draftSession(t, [{ text: "ok" }]);
  const session = await open(sm);
  await session.prompt("PARENT_PAYLOAD".repeat(400));
  const draft = readDraft(transcriptPath);
  fs.writeFileSync(path.join(cwd, "fork.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
  writeDraft(transcriptPath, [...draft.messages, { role: "user", content: [
    { type: "text", text: "EDIT" }, { type: "image_file", path: "fork.png" },
  ] }]);
  await session.prompt("ACCEPT");
  session.dispose();
  const childDir = path.join(cwd, "child");
  const child = SessionManager.forkFrom(sm.getSessionFile()!, cwd, childDir);
  const fork = await open(child, { defaultDraft: true });
  await fork.prompt("FORK");
  assert.equal(mock.captured.length, 3);
  assert.match(JSON.stringify(mock.captured[2]!.body), /PARENT_PAYLOAD.*EDIT.*FORK/);
  const objects = path.join(childDir, ".freehand", child.getSessionId());
  const data = fs.readdirSync(objects).map(name => fs.readFileSync(path.join(objects, name), "utf8")).join("");
  assert.ok(data.includes(TINY_PNG_BASE64));
  assert.doesNotMatch(data, /PARENT_PAYLOAD/);
});

test("Pi can restore a fork made before its parent opened inherited view objects", async t => {
  const { cwd, sm, open, transcriptPath, mock } = await draftSession(t, [{ text: "ok" }]);
  const original = await open(sm);
  await original.prompt("REMOVED_FORK_PREFIX");
  fs.writeFileSync(path.join(cwd, "fork.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
  writeDraft(transcriptPath, [{ role: "user", content: [
    { type: "text", text: "INHERITED_EDIT" }, { type: "image_file", path: "fork.png" },
  ] }]);
  await original.prompt("ACCEPT");
  original.dispose();

  const intermediateDir = path.join(cwd, "parent-fork");
  const intermediate = SessionManager.forkFrom(sm.getSessionFile()!, cwd, intermediateDir);
  const descendantDir = path.join(cwd, "descendant");
  const descendant = SessionManager.forkFrom(intermediate.getSessionFile()!, cwd, descendantDir);
  const session = await open(descendant, { defaultDraft: true });
  await session.prompt("DESCENDANT");
  assert.equal(mock.captured.length, 3);
  const forkWire = JSON.stringify(mock.captured[2]!.body.messages);
  assert.match(forkWire, /INHERITED_EDIT.*DESCENDANT/);
  assert.ok(forkWire.includes(TINY_PNG_BASE64));
  assert.doesNotMatch(forkWire, /REMOVED_FORK_PREFIX/);
  assert.equal(fs.existsSync(path.join(intermediateDir, ".freehand")), false);
  session.dispose();

  const restoreDir = path.join(cwd, "restored");
  fs.mkdirSync(restoreDir);
  const restoredJournal = path.join(restoreDir, path.basename(descendant.getSessionFile()!));
  fs.copyFileSync(descendant.getSessionFile()!, restoredJournal);
  fs.cpSync(path.join(descendantDir, ".freehand"), path.join(restoreDir, ".freehand"), { recursive: true });
  fs.renameSync(descendantDir, descendantDir + ".offline");
  fs.renameSync(intermediateDir, intermediateDir + ".offline");
  fs.renameSync(sm.getSessionFile()!, sm.getSessionFile()! + ".offline");
  const runtimeDir = path.join(cwd, "sessions", descendant.getSessionId());
  fs.renameSync(runtimeDir, runtimeDir + ".offline");
  const restored = await open(SessionManager.open(restoredJournal, cwd), { defaultDraft: true });
  await restored.prompt("RESTORED_COPY");
  assert.equal(mock.captured.length, 4);
  const restoreWire = JSON.stringify(mock.captured[3]!.body.messages);
  assert.match(restoreWire, /INHERITED_EDIT.*DESCENDANT.*RESTORED_COPY/);
  assert.ok(restoreWire.includes(TINY_PNG_BASE64));
  assert.doesNotMatch(restoreWire, /REMOVED_FORK_PREFIX/);
});

test("A new pending revision after a failed request still reverts to the accepted branch", async t => {
  const { sm, open, transcriptPath, mock } = await draftSession(t, [
    { text: "ok" }, { reject: 403 }, { reject: 415, rejectMessage: "Invalid message content" }, { text: "done" },
  ]);
  const session = await open(sm);
  await session.prompt("BASE");
  writeDraft(transcriptPath, [{ role: "user", content: "UNCONFIRMED" }]);
  await session.prompt("INPUT_A");
  assert.equal(mock.captured.length, 2);
  writeDraft(transcriptPath, [...readDraft(transcriptPath).messages.slice(1), { role: "user", content: "BAD_MEDIA" }]);
  await session.prompt("INPUT_B");
  assert.equal(mock.captured.length, 4);
  const final = JSON.stringify(mock.captured.at(-1)!.body);
  assert.match(final, /INPUT_A.*INPUT_B/);
  assert.doesNotMatch(final, /UNCONFIRMED|BAD_MEDIA|BASE/);
  assert.equal(sm.getBranch().filter(e => e.type === "custom" && e.customType === "view_revert").length, 1);
});

test("An invalid legacy receipt at the previous default path blocks migration without overwriting edits", async t => {
  const { cwd, sm, open, mock } = await draftSession(t, [{ text: "OK" }]);
  const session = await open(sm);
  await session.prompt("KEEP_PRIVATE");
  const raw = sm.buildSessionProjection().messages.filter(m => m.role !== "system");
  sm.appendCustomEntry("she_pi_draft_cursor", { ...capture(raw), written: "old-publication" });
  sm.appendCustomEntry("she_pi_draft_published", "old-publication");
  const dir = path.join(cwd, "sessions", sm.getSessionId());
  fs.mkdirSync(dir, { recursive: true });
  const legacy = path.join(dir, "transcript.json");
  fs.writeFileSync(legacy, "[]");
  session.dispose();
  const reopened = await open(SessionManager.open(sm.getSessionFile()!, cwd), { defaultDraft: true });
  await reopened.prompt("BLOCKED");
  assert.equal(mock.captured.length, 1);
  assert.equal(fs.readFileSync(legacy, "utf8"), "[]");
  assert.ok(!fs.existsSync(path.join(dir, "work", "transcript.json")));
});

test("rejection cannot restore deleted rows, changed tool groups or discarded payloads", async t => {
  const { sm, cwd, open, transcriptPath, mock } = await draftSession(t, [
    { toolCall: { id: "retire", name: "bash", arguments: { command: "printf SECRET_EFFECT; printf x >> effect" } } },
    { text: "assistant answer" }, { text: "ok" },
    { reject: 400, rejectMessage: "No tool output found for function call retire" }, { text: "done" }, { text: "reopened" },
  ]);
  const session = await open(sm);
  await session.prompt("SECRET_LARGE".repeat(512));
  await session.prompt("PUBLIC_ANCHOR");
  const draft = readDraft(transcriptPath);
  draft.messages.shift();
  const result = draft.messages.find(m => m.role === "toolResult");
  result.content = [{ type: "text", text: "REJECTED_REPLACEMENT" }];
  draft.messages.unshift({ role: "user", content: "UNACCEPTED" });
  writeDraft(transcriptPath, draft.messages);
  await session.prompt("LIVE_SUFFIX");
  assert.equal(mock.captured.length, 5);
  const wire = (i: number) => JSON.stringify(mock.captured[i]!.body.messages);
  assert.match(wire(3), /REJECTED_REPLACEMENT/);
  assert.doesNotMatch(wire(3), /SECRET_LARGE/);
  const journal = sm.getSessionFile()!;
  assert.match(fs.readFileSync(journal, "utf8"), /SECRET_LARGE/);
  session.dispose();
  const reopened = await open(SessionManager.open(journal, cwd));
  await reopened.prompt("AFTER_REOPEN");
  for (const index of [4, 5]) {
    assert.doesNotMatch(wire(index), /SECRET_LARGE|SECRET_EFFECT|retire|REJECTED_REPLACEMENT|UNACCEPTED/);
    assert.match(wire(index), /PUBLIC_ANCHOR.*LIVE_SUFFIX/);
  }
  assert.equal(fs.readFileSync(path.join(cwd, "effect"), "utf8"), "x");
});

test("migrate a pending default-path array once, without losing late input or restoring a deletion", async t => {
  const { cwd, sm, open, mock } = await draftSession(t, [{ text: "OK" }, { reject: 400, rejectMessage: "Invalid message content" }, { text: "ok" }]);
  const first = await open(sm);
  await first.prompt("DELETED_AT_UPGRADE");
  const raw = sm.buildSessionProjection().messages.filter(m => m.role !== "system");
  const written = hash(JSON.stringify(raw, null, 2));
  sm.appendCustomEntry("she_pi_draft_cursor", { ...capture(raw), written });
  sm.appendCustomEntry("she_pi_draft_published", written);
  sm.appendMessage({role: "user", content: "LATE_INPUT", timestamp: Date.now()});
  const dir = path.join(cwd, "sessions", sm.getSessionId());
  fs.mkdirSync(dir, { recursive: true });
  const legacy = path.join(dir, "transcript.json");
  const bytes = JSON.stringify([{role: "user", content: "UPGRADE_CANDIDATE", timestamp: 1}]);
  fs.writeFileSync(legacy, bytes);
  first.dispose();
  const next = await open(SessionManager.open(sm.getSessionFile()!, cwd), { defaultDraft: true });
  const work = path.join(dir, "work/transcript.json");
  assert.ok(readDraft(work).base_rev);
  await next.prompt("RESUME");
  assert.equal(mock.captured.length, 3);
  const messages = (i: number) => JSON.stringify(mock.captured[i]!.body.messages);
  assert.match(messages(1), /UPGRADE_CANDIDATE.*LATE_INPUT.*RESUME/);
  assert.doesNotMatch(messages(1), /DELETED_AT_UPGRADE/);
  await next.reload();
  await next.prompt("NEXT");
  for (const i of [2, 3]) {
    assert.equal(messages(i).split("LATE_INPUT").length, 2);
    assert.doesNotMatch(messages(i), /UPGRADE_CANDIDATE|DELETED_AT_UPGRADE/);
  }
  assert.equal(fs.readFileSync(legacy, "utf8"), bytes);
  assert.ok(!fs.readdirSync(dir).some(name => name.startsWith("transcript.json.legacy-")));
});

test("unanchored pre-existing array remains untouched even for a fresh session", async t => {
  const { sm, open, transcriptPath, mock } = await draftSession(t, [{ text: "must not run" }]);
  const original = '[{"role":"user","content":"PRIVATE_OLD_DRAFT"}]';
  fs.writeFileSync(transcriptPath, original);
  const session = await open(sm);
  await session.prompt("BLOCKED");
  assert.equal(mock.captured.length, 0);
  assert.equal(fs.readFileSync(transcriptPath, "utf8"), original);
});

test("HTTP 400 quota errors preserve the pending view until a successful request", async t => {
  const { sm, open, transcriptPath, mock } = await draftSession(t, [
    { text: "OK" }, { reject: 400, rejectMessage: "insufficient_quota" }, { text: "ok" },
  ]);
  const session = await open(sm);
  await session.prompt("REMOVE");
  writeDraft(transcriptPath, [{ role: "user", content: "PENDING_CANDIDATE" }]);
  await session.prompt("SECOND");
  assert.equal(mock.captured.length, 2);
  await session.prompt("THIRD");
  assert.match(JSON.stringify(mock.captured[2]!.body), /PENDING_CANDIDATE.*SECOND.*THIRD/);
  const records = sm.getBranch().filter(e => e.type === "custom").map(e => e.customType);
  assert.ok(records.includes("view_confirm"));
  assert.ok(!records.includes("view_revert"));
});

for (const [name, rejectMessage] of [
  ["unknown error", "Request failed"],
  ["expired credentials", "The access token has expired"],
  ["parameter error", "Unsupported parameter: 'temperature'"],
  ["payment error", "Payment required for this subscription"],
  ["image error without a changed image", "Invalid image data"],
  ["tool error without a changed exchange", "No tool output found for function call call_123"],
] as const) {
  test(`HTTP 400 with ${name} keeps the draft pending across reopen`, async t => {
    const { cwd, sm, open, transcriptPath, mock } = await draftSession(t, [
      { text: "OK" }, { reject: 400, rejectMessage }, { text: "accepted after reopen" },
    ]);
    const session = await open(sm);
    await session.prompt("DELETED");
    writeDraft(transcriptPath, [{ role: "user", content: "PENDING_CANDIDATE" }]);
    await session.prompt("SECOND");
    const records = (manager: PiSessionManager) =>
      manager.getBranch().flatMap(e => e.type === "custom" ? [e.customType] : []);
    assert.ok(!records(sm).includes("view_revert"), "an unrelated rejection must leave the candidate pending");
    assert.ok(!records(sm).includes("view_confirm"));
    assert.equal(mock.captured.length, 2);
    const reply = session.messages.at(-1);
    assert.ok(reply?.role === "assistant" && reply.errorMessage?.includes(rejectMessage));
    assert.equal(readDraft(transcriptPath).messages[0].content, "PENDING_CANDIDATE");
    session.dispose();

    const manager = SessionManager.open(sm.getSessionFile()!, cwd);
    const reopened = await open(manager);
    await reopened.prompt("THIRD");
    assert.equal(mock.captured.length, 3);
    const wire = JSON.stringify(mock.captured[2]!.body.messages);
    assert.match(wire, /PENDING_CANDIDATE.*SECOND.*THIRD/);
    assert.doesNotMatch(wire, /DELETED/);
    assert.equal(records(manager).filter(type => type === "view_confirm").length, 1);
    assert.ok(!records(manager).includes("view_revert"));
  });
}

for (const rejection of ["HTTP image", "Responses image", "Responses unrelated"] as const) {
  test(`${rejection} rejection settles a draft only for an explicit image error`, async t => {
    const streaming = rejection.startsWith("Responses");
    const imageError = rejection !== "Responses unrelated";
    const failure = streaming ? { streamError: imageError
      ? { code: "invalid_image", message: "could not parse image: unexpected end of file" }
      : { code: "server_error", message: "Provider stream interrupted" } }
      : { reject: 400, rejectMessage: "Invalid image data: failed to decode image" };
    const { cwd, sm, open, transcriptPath, mock } = await draftSession(t,
      [{ text: "ready" }, failure, { text: "done" }], [], streaming ? "openai-responses" : "openai-completions");
    const session = await open(sm);
    await session.prompt("DELETED");
    fs.writeFileSync(path.join(cwd, "truncated.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    writeDraft(transcriptPath, [{ role: "user", content: [
      { type: "text", text: "UNACCEPTED_IMAGE" }, { type: "image_file", path: "truncated.png" },
    ] }]);
    await session.prompt("INPUT");
    const wire = (i: number) => JSON.stringify(mock.captured[i]!.body);
    assert.match(wire(1), /UNACCEPTED_IMAGE.*iVBORw0KGgo=/);
    assert.doesNotMatch(wire(1), /DELETED/);
    const reverts = sm.getBranch().filter(e => e.type === "custom" && e.customType === "view_revert");
    assert.equal(reverts.length, Number(imageError));
    assert.equal(mock.captured.length, imageError ? 3 : 2);
    if (imageError) {
      assert.match(wire(2), /INPUT/);
      assert.doesNotMatch(wire(2), /DELETED|UNACCEPTED_IMAGE|iVBORw0KGgo=/);
      const record = reverts[0];
      assert.ok(record?.type === "custom");
      const receipt = record.data as { status: number; reason?: string };
      assert.equal(receipt.status, streaming ? 200 : 400);
      assert.equal(receipt.reason, streaming ? "image_parse_error" : undefined);
    } else {
      assert.match(JSON.stringify(readDraft(transcriptPath).messages), /UNACCEPTED_IMAGE/);
      await session.prompt("RESUME");
      assert.match(wire(2), /UNACCEPTED_IMAGE.*INPUT.*RESUME/);
    }
  });
}

test("Aborting a pending request after HTTP headers keeps the draft for reopen", { timeout: 10000 }, async t => {
  let headersReceived!: () => void;
  const received = new Promise<void>(resolve => { headersReceived = resolve; });
  let responses = 0;
  const { cwd, sm, open, transcriptPath, mock } = await draftSession(t,
    [{ text: "ready" }, { delayMs: 500 }, { text: "done" }],
    [pi => { pi.on("after_provider_response", () => { if (++responses === 2) headersReceived(); }); }]);
  const session = await open(sm);
  await session.prompt("DELETED");
  writeDraft(transcriptPath, [{ role: "user", content: "PENDING_ABORT" }]);
  const request = session.prompt("INTERRUPTED");
  await received;
  await session.abort();
  await request;
  assert.equal(mock.captured.length, 2);
  assert.equal(readDraft(transcriptPath).messages[0].content, "PENDING_ABORT");
  assert.ok(!sm.getBranch().some(e => e.type === "custom" && ["view_revert", "view_confirm"].includes(e.customType)));
  session.dispose();

  const manager: PiSessionManager = SessionManager.open(sm.getSessionFile()!, cwd);
  const reopened = await open(manager);
  await reopened.prompt("RESUME");
  assert.equal(mock.captured.length, 3);
  const wire = JSON.stringify(mock.captured[2]!.body.messages);
  assert.match(wire, /PENDING_ABORT.*INTERRUPTED.*RESUME/);
  assert.doesNotMatch(wire, /DELETED/);
  assert.ok(manager.getBranch().some(e => e.type === "custom" && e.customType === "view_confirm"));
});

test("missing cache counters do not turn into zero hits or dilute a known rate", async t => {
  const { sm, open, mock } = await draftSession(t, [
    {}, { usage: { prompt_tokens: 70, completion_tokens: 5, total_tokens: 75 } }, {}, {},
  ]);
  const session = await open(sm);
  for (const prompt of ["zero", "missing", "zero again", "check"]) await session.prompt(prompt);
  const line = (n: number) => JSON.stringify(mock.captured[n]!.body.messages.at(-1).content);
  assert.match(line(1), /100\/10\/0 .*cache hit rate 0%/);
  assert.match(line(2), /170\/15\/unknown .*cache hit rate unknown/);
  assert.match(line(3), /270\/25\/unknown .*cache hit rate unknown/);
});

test("Edited history strips dependent thinking across rejection and reopen", async t => {
  const { cwd, open, sm, mock, transcriptPath } = await draftSession(t, [
    { text: "prior answer", thinking: "UNCHANGED_THINKING" },
    { thinking: "OBSOLETE_THINKING", toolCall: { id: "once", name: "bash", arguments: {
      command: "printf x >> effect; printf EFFECT_RECEIPT",
    } } },
    { text: "done" },
    { text: "", thinking: "THINKING_ONLY" },
    { text: "published" },
    { text: "appended" },
    { reject: 401 },
    { reject: 422, rejectMessage: "Invalid message content" },
    { text: "auto recovery" },
    { text: "reopened" },
  ]);
  const session = await open(sm);
  const wire = (i: number) => JSON.stringify(mock.captured[i]!.body.messages);
  await session.prompt("FIRST");
  await session.prompt("OBSOLETE_INPUT");
  await session.prompt("THINKING_ONLY_QUERY");
  await session.prompt("PUBLISH_THINKING_ONLY");
  const prior = readDraft(transcriptPath).messages;
  assert.ok(prior.some(row => row.role === "assistant" && row.content.length === 1 &&
    row.content[0].type === "thinking"));
  writeDraft(transcriptPath, [...prior, { role: "user", content: "APPEND_ONLY" }]);
  await session.prompt("KEEP");
  assert.match(wire(5), /UNCHANGED_THINKING.*OBSOLETE_THINKING.*THINKING_ONLY/);
  const beforeEdit = readDraft(transcriptPath).messages;
  const replaced = beforeEdit.map(row => row.role === "user" && JSON.stringify(row.content).includes("OBSOLETE_INPUT")
    ? { ...row, content: "REVISED_INPUT" } : row);
  writeDraft(transcriptPath, replaced);
  await session.prompt("TENTATIVE");
  assert.equal(mock.captured.length, 7);
  assert.match(wire(6), /REVISED_INPUT.*EFFECT_RECEIPT.*TENTATIVE/);
  assert.doesNotMatch(wire(6), /OBSOLETE_|reasoning_content":"THINKING_ONLY/);
  assert.match(wire(6), /UNCHANGED_THINKING/);
  const journal = sm.getSessionFile()!;
  session.dispose();
  const resumed = await open(SessionManager.open(journal, cwd));
  await resumed.prompt("RESUME");
  assert.equal(mock.captured.length, 9);
  await resumed.reload();
  await resumed.prompt("AFTER_REOPEN");
  for (const i of [7, 8, 9]) {
    assert.match(wire(i), /UNCHANGED_THINKING.*EFFECT_RECEIPT.*RESUME/);
    assert.doesNotMatch(wire(i), /OBSOLETE_|reasoning_content":"THINKING_ONLY/);
  }
  assert.doesNotMatch(wire(9), /REVISED_INPUT/);
  assert.equal(fs.readFileSync(path.join(cwd, "effect"), "utf8"), "x");
  assert.match(fs.readFileSync(journal, "utf8"), /OBSOLETE_THINKING/);
  assert.equal(readDraft(transcriptPath).messages.flatMap(row => row.role === "assistant" ? row.content : [])
    .filter(block => block.type === "thinking").length, 1);
});

test("Bash edit preserves the in-flight tool exchange and drops historical thinking after deletion", async t => {
  const command = 'node -e \'const fs=require("node:fs"),file="transcript.json",draft=JSON.parse(fs.readFileSync(file)); draft.messages.shift(); fs.writeFileSync(file, JSON.stringify(draft));\'; printf ACTIVE_RESULT';
  const { open, sm, mock } = await draftSession(t, [
    { text: "old answer", thinking: "STALE_REASONING" },
    { thinking: "ACTIVE_REASONING", toolCall: { id: "active", name: "bash", arguments: { command } } },
    { text: "done" },
  ]);
  const session = await open(sm);
  await session.prompt("DELETE_ME");
  await session.prompt("DELETE");
  assert.equal(mock.captured.length, 3);
  const wire = JSON.stringify(mock.captured[2]!.body.messages);
  assert.doesNotMatch(wire, /DELETE_ME|STALE_REASONING/);
  assert.match(wire, /old answer.*ACTIVE_REASONING.*ACTIVE_RESULT/);
});

test("Historical reasoning does not replay stale telemetry after a turn or reopen", async t => {
  const environment = '[Freehand environment | cwd "/fixture-echo" | Git dirty | cwd background processes 3 | sample age 17 ms]';
  const usage = "[turn 31 32768/65536 92% est $0.0040 1024 2048/160/1884 30s]";
  const { cwd, open, sm, mock, transcriptPath } = await draftSession(t, [
    { text: "Visible note about [Freehand environment]", thinking: "Some reasoning quoted " + environment },
    { text: "Follow up", thinking: "Usage from the previous request " + usage },
    { thinking: "Remember [turn 2 | planning lunch]", toolCall: { id: "echo-test", name: "bash",
      arguments: { command: "printf x >> effect; printf ECHO_RESULT" } } },
    { text: "Tool complete" },
    { text: "Reopen complete" },
  ]);
  const session = await open(sm);
  await session.prompt("First");
  await session.prompt("Second");
  await session.prompt("Run a tool");
  const journal = sm.getSessionFile()!;
  session.dispose();
  const reopened = await open(SessionManager.open(journal, cwd));
  await reopened.prompt("Check the tool after reopening");
  assert.equal(mock.captured.length, 5);
  for (const { body } of mock.captured) {
    const wire = JSON.stringify(body.messages);
    assert.equal(wire.split("[Freehand environment |").length, 2);
    assert.doesNotMatch(wire, /fixture-echo|turn 31 32768/);
  }
  for (const i of [3, 4]) {
    const messages = mock.captured[i]!.body.messages;
    const call = messages.findIndex((row: any) => row.tool_calls?.some((tool: any) => tool.id === "echo-test"));
    assert.ok(call >= 0);
    assert.equal(messages[call].reasoning_content, "Remember [turn 2 | planning lunch]");
    assert.equal(messages[call + 1].tool_call_id, "echo-test");
    assert.match(messages[call + 1].content, /ECHO_RESULT/);
    assert.match(JSON.stringify(messages), /Visible note about \[Freehand environment\]/);
  }
  assert.equal(fs.readFileSync(path.join(cwd, "effect"), "utf8"), "x");
  const stored = fs.readFileSync(journal, "utf8");
  assert.match(stored, /fixture-echo/);
  assert.ok(stored.includes(usage));
  assert.doesNotMatch(fs.readFileSync(transcriptPath, "utf8"), /fixture-echo|turn 31 32768/);
});

test("Published cursor size stays bounded as vault handles accumulate and resume still enforces membership", async t => {
  const { cwd, open, sm, mock, transcriptPath } = await draftSession(t, [{ text: "ok" }]);
  const session = await open(sm);
  const before = "EARLIEST-" + "a".repeat(4100);
  const after = "LATEST-" + "b".repeat(4100);
  await session.prompt(before);
  for (let i = 0; i < 6; i++) await session.prompt(i + "x".repeat(4100));
  await session.prompt(after);
  const draft = readDraft(transcriptPath);
  const inputs = draft.messages.filter(m => m.role === "user");
  assert.equal(inputs.length, 8);
  assert.doesNotMatch(JSON.stringify(inputs), /EARLIEST|LATEST/);
  const journal = sm.getSessionFile()!;
  const cursors = sm.getBranch().filter(e => e.type === "custom" && e.customType === "she_pi_draft_cursor");
  assert.ok(cursors.length >= 8);
  const bytes = cursors.map(e => Buffer.byteLength(JSON.stringify(e)));
  assert.ok(bytes.at(-1)! <= bytes[2]! + 32, `cursor bytes grew from ${bytes[2]} to ${bytes.at(-1)}`);
  session.dispose();
  writeDraft(transcriptPath, [inputs.at(-1)]);
  const reopened = await open(SessionManager.open(journal, cwd));
  await reopened.prompt("RESUME");
  const restored = JSON.stringify(mock.captured.at(-1)!.body);
  assert.match(restored, /LATEST-.*RESUME/);
  assert.doesNotMatch(restored, /EARLIEST/);
  reopened.dispose();

  writeDraft(transcriptPath, [inputs[0]]);
  const next = await open(SessionManager.open(journal, cwd));
  await next.prompt("PRIVATE");
  const diagnostic = repairWire(mock.captured.at(-1)!.body);
  assert.match(diagnostic, /unauthorized RefVault handle/);
  assert.doesNotMatch(diagnostic, /EARLIEST|LATEST|PRIVATE/);
});

test("Separate sessions can publish in the same runtime while one navigates its tree", async t => {
  const { cwd, sm, open, mock } = await draftSession(t, [{ text: "ok" }]);
  const other = SessionManager.create(cwd, cwd);
  const [first, second] = await Promise.all([open(sm, { defaultDraft: true }), open(other, { defaultDraft: true })]);
  const workFile = (manager: PiSessionManager) => path.join(cwd, "sessions", manager.getSessionId(), "work", "transcript.json");
  await Promise.all([first.prompt("SEED_A"), second.prompt("SEED_B")]);
  const forkPoint = sm.getLeafId()!;
  fs.writeFileSync(path.join(cwd, "fixture.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
  for (const [manager, label] of [[sm, "A"], [other, "B"]] as const) {
    writeDraft(workFile(manager), [{ role: "user", content: [
      { type: "text", text: "EDIT_" + label }, { type: "image_file", path: "fixture.png" },
    ] }]);
  }
  await Promise.all([first.prompt("COMMIT_A"), second.prompt("COMMIT_B")]);
  const editedPoint = sm.getLeafId()!;
  const objectFiles = [sm, other].map(manager => {
    const directory = path.join(cwd, ".freehand", manager.getSessionId());
    const [object] = fs.readdirSync(directory);
    assert.equal(fs.readdirSync(directory).length, 1);
    return { file: path.join(directory, object!), ref: object };
  });
  assert.equal(objectFiles[0]!.ref, objectFiles[1]!.ref);
  assert.notEqual(fs.statSync(objectFiles[0]!.file).ino, fs.statSync(objectFiles[1]!.file).ino);
  await Promise.all([first.navigateTree(forkPoint), second.prompt("OTHER_B")]);
  await first.prompt("BRANCH_A");
  await first.navigateTree(editedPoint);
  await first.prompt("RETURN_A");
  const wireWith = (label: string) => JSON.stringify(mock.captured.find(e => JSON.stringify(e.body.messages).includes(label))!.body.messages);
  assert.match(wireWith("SEED_A"), /SEED_A/);
  assert.match(wireWith("SEED_B"), /SEED_B/);
  assert.match(wireWith("COMMIT_A"), /EDIT_A.*COMMIT_A/);
  assert.doesNotMatch(wireWith("COMMIT_A"), /EDIT_B|SEED_A|SEED_B/);
  assert.match(wireWith("COMMIT_B"), /EDIT_B.*COMMIT_B/);
  assert.doesNotMatch(wireWith("COMMIT_B"), /EDIT_A|SEED_A|SEED_B/);
  assert.match(wireWith("OTHER_B"), /EDIT_B.*COMMIT_B.*OTHER_B/);
  assert.doesNotMatch(wireWith("OTHER_B"), /EDIT_A|COMMIT_A/);
  assert.match(wireWith("BRANCH_A"), /SEED_A.*BRANCH_A/);
  assert.doesNotMatch(wireWith("BRANCH_A"), /EDIT_A|EDIT_B/);
  assert.match(wireWith("RETURN_A"), /EDIT_A.*COMMIT_A.*RETURN_A/);
  assert.doesNotMatch(wireWith("RETURN_A"), /BRANCH_A|EDIT_B|SEED_A/);
  assert.equal(mock.captured.length, 7);
});

test("Cold copy restores pre-keep pending record without reviving deleted groups", async t => {
  const { cwd, sm, open, mock, transcriptPath } = await draftSession(t, [
    { text: "FIRST_ANSWER" }, { reject: 401 }, { reject: 422, rejectMessage: "Invalid message content" }, { text: "CONTINUED" },
  ]);
  const original = await open(sm);
  await original.prompt("DELETED_ACCEPTED");
  const healthy = readDraft(transcriptPath).messages;
  writeDraft(transcriptPath, [{ role: "user", content: "PENDING_OLD_FORMAT" }]);
  await original.prompt("FIRST_INPUT");
  original.dispose();
  assert.equal(mock.captured.length, 2);
  const journal = sm.getSessionFile()!;
  const rows = fs.readFileSync(journal, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  const view = rows.findLast(row => row.customType === "she_pi_transcript_override").data;
  const pending = view.pending;
  assert.ok(pending.keep);
  const firstInput = view.messages.find((row: { role: string; content: unknown }) => row.role === "user" && JSON.stringify(row.content).includes("FIRST_INPUT"));
  assert.ok(firstInput);
  delete pending.keep;
  pending.healthy = [...healthy, firstInput];
  const restoreDir = path.join(cwd, "old-format-restore");
  fs.mkdirSync(restoreDir, { mode: 0o700 });
  const restoredJournal = path.join(restoreDir, path.basename(journal));
  fs.writeFileSync(restoredJournal, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const next = await open(SessionManager.open(restoredJournal, cwd), { defaultDraft: true, runtimeDir: restoreDir });
  await next.prompt("AFTER_COLD_RESTORE");
  assert.equal(mock.captured.length, 4);
  const rejected = JSON.stringify(mock.captured[2]!.body.messages);
  assert.match(rejected, /PENDING_OLD_FORMAT.*FIRST_INPUT.*AFTER_COLD_RESTORE/);
  const continued = JSON.stringify(mock.captured[3]!.body.messages);
  assert.match(continued, /FIRST_INPUT.*AFTER_COLD_RESTORE/);
  assert.doesNotMatch(rejected, /DELETED_ACCEPTED/);
  assert.doesNotMatch(continued, /DELETED_ACCEPTED|PENDING_OLD_FORMAT/);
});

const comparisonRoot = process.env.FREEHAND_COMPARISON_ROOT;
if (comparisonRoot) {
  const previousFactory = pathToFileURL(path.resolve(comparisonRoot, "extensions/freehand/src/index.ts")).href;
  test("Cold copy of the installed journal plus an edited old-default draft preserves migration", async t => {
    const { cwd, sm, open, mock } = await draftSession(t, [{ text: "ok" }]);
    const installed = await import(previousFactory);
    const legacy = await open(sm, { defaultDraft: true, factory: installed.createShePiExtension });
    await legacy.prompt("DELETED_LEGACY");
    const nativeFile = sm.getSessionFile()!;
    const oldDraft = path.join(cwd, "sessions", sm.getSessionId(), "transcript.json");
    assert.ok(Array.isArray(JSON.parse(fs.readFileSync(oldDraft, "utf8"))));
    const edited = JSON.stringify([{ role: "user", content: "COPIED_LEGACY_EDIT", timestamp: 1 }]);
    fs.writeFileSync(oldDraft, edited);
    sm.appendMessage({ role: "user", content: "LATE_LEGACY_INPUT", timestamp: Date.now() });
    legacy.dispose();
    const restoreDir = path.join(cwd, "copied-backup");
    const copiedJournal = path.join(restoreDir, path.basename(nativeFile));
    const runtimeDir = path.join(restoreDir, "runtime");
    const runtimeSession = path.join(runtimeDir, "sessions", sm.getSessionId());
    fs.mkdirSync(runtimeSession, { recursive: true, mode: 0o700 });
    fs.copyFileSync(nativeFile, copiedJournal);
    fs.copyFileSync(oldDraft, path.join(runtimeSession, "transcript.json"));
    const before = fs.readFileSync(nativeFile);
    const next = await open(SessionManager.open(copiedJournal, cwd), { defaultDraft: true, runtimeDir });
    assert.equal(typeof readDraft(path.join(runtimeSession, "work", "transcript.json")).base_rev, "string");
    await next.prompt("AFTER_MIGRATION");
    await next.reload();
    await next.prompt("AFTER_RELOAD");
    for (const { body } of mock.captured.slice(1)) {
      const wire = JSON.stringify(body.messages);
      assert.match(wire, /COPIED_LEGACY_EDIT.*LATE_LEGACY_INPUT.*AFTER_MIGRATION/);
      assert.equal(wire.split("LATE_LEGACY_INPUT").length, 2);
      assert.doesNotMatch(wire, /DELETED_LEGACY/);
    }
    assert.equal(mock.captured.length, 3);
    assert.equal(fs.readFileSync(oldDraft, "utf8"), edited);
    assert.deepEqual(fs.readFileSync(nativeFile), before);

    next.dispose();
    const beforeRollback = fs.readFileSync(copiedJournal);
    const rollback = path.join(cwd, "rollback");
    fs.mkdirSync(rollback, { mode: 0o700 });
    const rollbackJournal = path.join(rollback, path.basename(nativeFile));
    fs.copyFileSync(nativeFile, rollbackJournal);
    const rollbackDraft = path.join(rollback, "sessions", sm.getSessionId(), "transcript.json");
    fs.mkdirSync(path.dirname(rollbackDraft), { recursive: true, mode: 0o700 });
    fs.copyFileSync(oldDraft, rollbackDraft);
    const reverted = await open(SessionManager.open(rollbackJournal, cwd), {
      defaultDraft: true, runtimeDir: rollback, factory: installed.createShePiExtension,
    });
    await reverted.prompt("ROLLBACK_PROBE");
    assert.equal(mock.captured.length, 4);
    const wire = JSON.stringify(mock.captured[3]!.body.messages);
    assert.match(wire, /COPIED_LEGACY_EDIT.*LATE_LEGACY_INPUT.*ROLLBACK_PROBE/);
    assert.doesNotMatch(wire, /DELETED_LEGACY|AFTER_MIGRATION|AFTER_RELOAD/);
    assert.deepEqual(fs.readFileSync(copiedJournal), beforeRollback);
    assert.deepEqual(fs.readFileSync(nativeFile), before);
  });

  test("Cumulative journal bytes from novel refs on the real published request path", async t => {
    const { cwd, sm, open, mock } = await draftSession(t, [{ text: "reply" }]);
    const session = await open(sm, { defaultDraft: true });
    const installed = await import(previousFactory);
    const oldManager = SessionManager.create(cwd, cwd);
    const oldSession = await open(oldManager, { defaultDraft: true, factory: installed.createShePiExtension });
    const report = [];
    for (let i = 1; i <= 128; i++) {
      const input = "UNIQUE_" + i.toString().padStart(3, "0") + "_".repeat(4096);
      await session.prompt(input);
      const currentWire = mock.captured.at(-1)!.body.messages;
      assert.ok(JSON.stringify(currentWire).includes(input));
      await oldSession.prompt(input);
      const previousWire = mock.captured.at(-1)!.body.messages;
      assert.ok(JSON.stringify(previousWire).includes(input));
      assert.equal(session.messages.at(-1)?.stopReason, "stop");
      assert.equal(oldSession.messages.at(-1)?.stopReason, "stop");
      if (![32, 64, 128].includes(i)) continue;
      const current = fs.readFileSync(sm.getSessionFile()!, "utf8");
      const cursors = current.split("\n").filter(Boolean).map(line => JSON.parse(line))
        .filter(row => row.customType === "she_pi_draft_cursor");
      const refs = cursors.flatMap(row => row.data.refs ?? []);
      const refsBytes = cursors.reduce((sum, row) => sum + (row.data.refs ? Buffer.byteLength(JSON.stringify(row.data.refs)) : 0), 0);
      assert.equal(cursors.length, i);
      assert.equal(fs.existsSync(path.join(cwd, ".freehand", sm.getSessionId())), false);
      report.push({
        turns: i, refs: refs.length, refsBytes,
        digestBytes: cursors.reduce((n, row) => n + (row.data.refDigest?.length ?? 0), 0),
        candidateJournalBytes: Buffer.byteLength(current),
        previousJournalBytes: fs.statSync(oldManager.getSessionFile()!).size,
        workBytes: fs.statSync(path.join(cwd, "sessions", sm.getSessionId(), "work", "transcript.json")).size,
        installedWorkBytes: fs.statSync(path.join(cwd, "sessions", oldManager.getSessionId(), "transcript.json")).size,
      });
    }
    assert.equal(mock.captured.length, 256);
    console.log(JSON.stringify({ report, requests: mock.captured.length, errors: 0 }));
  });
}

test("A cold edit survives a native omission that changed the publication handles", async t => {
  const { mock, cwd, sm, open, transcriptPath } = await draftSession(t, [{ text: "reply" }]);
  const session = await open(sm);
  const retained = "RETAINED_" + "a".repeat(4100);
  const removed = "REMOVED_" + "b".repeat(4100);
  await session.prompt(retained);
  await session.prompt(removed);
  const draft = readDraft(transcriptPath);
  const users = draft.messages.filter(row => row.role === "user");
  assert.equal(users.length, 2);
  assert.ok(users[0]?.content[0]?.text?.$ref);
  assert.ok(users[1]?.content[0]?.text?.$ref);
  writeDraft(transcriptPath, [users[0], { role: "user", content: "LOCAL_EDIT", timestamp: 1 }]);
  const omitted = sm.getBranch().findLast(entry => entry.type === "message" && entry.message.role === "user");
  assert.ok(omitted);
  sm.appendContextEdit(omitted.id, null);
  session.dispose();
  const cold = await open(SessionManager.open(sm.getSessionFile()!, cwd));
  await cold.prompt("NEXT");
  assert.equal(mock.captured.length, 3, "cold resume never dispatched the valid edit");
  const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
  assert.doesNotMatch(wire, /REMOVED_/);
  assert.match(wire, /RETAINED_.*LOCAL_EDIT.*NEXT/);
});

test("A cold edit preserves the published boundary when a trusted context hook repeats its rewrite", async t => {
  const rewrite: ExtensionFactory = pi => {
    pi.on("context", ({ messages }) => ({
      messages: messages.map((row, index) => index !== 0 || row.role !== "user" ? row : {
        ...row, content: [{ type: "text", text: "HOOK_" + "c".repeat(4100) }],
      }),
    }));
  };
  const { mock, cwd, sm, open, transcriptPath } = await draftSession(t, [{ text: "reply" }], [rewrite]);
  const first = await open(sm);
  await first.prompt("REPLACED_BY_HOOK");
  const [row] = readDraft(transcriptPath).messages.filter(message => message.role === "user");
  assert.ok(row?.content[0]?.text?.$ref);
  assert.match(JSON.stringify(mock.captured[0]!.body.messages), /HOOK_/);
  writeDraft(transcriptPath, [row, { role: "user", content: "HOOK_LOCAL_EDIT", timestamp: 1 }]);
  first.dispose();
  const cold = await open(SessionManager.open(sm.getSessionFile()!, cwd));
  await cold.prompt("HOOK_NEXT");
  assert.equal(mock.captured.length, 2, "cold edit was not dispatched");
  const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
  assert.match(wire, /HOOK_.*HOOK_LOCAL_EDIT.*HOOK_NEXT/);
  assert.doesNotMatch(wire, /REPLACED_BY_HOOK/);
});

test("A rejected retained image does not justify discarding a different edit", async t => {
  const rejected = "messages[1].content[1].image_url: Invalid image data";
  const { cwd, sm, open, transcriptPath, mock } = await draftSession(t, [
    { text: "first accepted" }, { reject: 400, rejectMessage: rejected }, { reject: 400, rejectMessage: rejected },
  ]);
  const session = await open(sm);
  await session.prompt("RETAINED_FIRST_IMAGE", {
    images: [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }],
  });
  fs.writeFileSync(path.join(cwd, "new.gif"), Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));
  writeDraft(transcriptPath, [...readDraft(transcriptPath).messages, { role: "user", content: [
    { type: "text", text: "OTHER_EDIT" }, { type: "image_file", path: "new.gif" },
  ] }]);
  await session.prompt("CONTINUE");
  const requests = mock.captured.map(({ body }) => body.messages as Array<{ content: any }>);
  assert.match(JSON.stringify(requests[1]?.[1]), /RETAINED_FIRST_IMAGE/);
  assert.match(JSON.stringify(requests[1]), /OTHER_EDIT/);
  const reverts = sm.getBranch().filter(e => e.type === "custom" && e.customType === "view_revert");
  assert.deepEqual({ requests: requests.length, reverts: reverts.length }, { requests: 2, reverts: 0 });
});

test("A cold edit retains a handle issued only by the first request’s trusted context hook", async t => {
  const rewrite: ExtensionFactory = pi => {
    pi.on("context", ({ messages }) => ({
      messages: messages.map(row => row.role !== "user" || !JSON.stringify(row.content).includes("REPLACED_BY_HOOK") || messages.length !== 1 ? row : {
        ...row, content: [{ type: "text", text: "HOOK_" + "c".repeat(4100) }],
      }),
    }));
  };
  const { mock, cwd, sm, open, transcriptPath } = await draftSession(t, [{ text: "reply" }], [rewrite]);
  const first = await open(sm);
  await first.prompt("REPLACED_BY_HOOK");
  const [row] = readDraft(transcriptPath).messages.filter(message => message.role === "user");
  assert.ok(row?.content[0]?.text?.$ref);
  assert.match(JSON.stringify(mock.captured[0]!.body.messages), /HOOK_/);
  writeDraft(transcriptPath, [row, { role: "user", content: "HOOK_LOCAL_EDIT", timestamp: 1 }]);
  first.dispose();
  const cold = await open(SessionManager.open(sm.getSessionFile()!, cwd));
  await cold.prompt("HOOK_NEXT");
  assert.equal(mock.captured.length, 2, "cold edit was not dispatched");
  const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
  assert.match(wire, /HOOK_.*HOOK_LOCAL_EDIT.*HOOK_NEXT/);
  assert.doesNotMatch(wire, /REPLACED_BY_HOOK/);
});

test("A targeted error on a newer prompt image keeps an older edit pending", async t => {
  const rejected = "messages[4].content[1].image_url: Invalid image data";
  const { cwd, sm, open, transcriptPath, mock } = await draftSession(t, [
    { text: "first accepted" }, { reject: 401 },
    { reject: 400, rejectMessage: rejected }, { reject: 400, rejectMessage: rejected },
  ]);
  const session = await open(sm);
  await session.prompt("REPLACED_HISTORY");
  fs.writeFileSync(path.join(cwd, "new.gif"), Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));
  writeDraft(transcriptPath, [{ role: "user", content: [
    { type: "text", text: "OLDER_PENDING_EDIT" }, { type: "image_file", path: "new.gif" },
  ] }]);
  await session.prompt("TRIGGER_PENDING");
  await session.prompt("NEW_REJECTED_IMAGE", {
    images: [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }],
  });
  const requests = mock.captured.map(({ body }) => body.messages as Array<{ role: string; content: any }>);
  const named = requests[2]?.[4]?.content?.[1];
  assert.equal(named?.type, "image_url");
  assert.equal(named.image_url.url, `data:image/png;base64,${TINY_PNG_BASE64}`);
  assert.ok(JSON.stringify(requests[2]).includes("OLDER_PENDING_EDIT"));
  assert.ok(JSON.stringify(requests[2]).includes("NEW_REJECTED_IMAGE"));
  const reverts = sm.getBranch().filter(e => e.type === "custom" && e.customType === "view_revert");
  assert.deepEqual({ requests: requests.length, reverts: reverts.length }, { requests: 3, reverts: 0 });
});

for (const condition of ["fork", "missing parent", "wrong digest", "torn receipt"] as const) {
  test(`A cold delta receipt with ${condition} safely recovers or preserves the edited draft`, async t => {
    const { mock, cwd, sm, open, transcriptPath } = await draftSession(t, [{ text: "reply" }]);
    const first = await open(sm);
    for (const [label, char] of [["FIRST_DELTA_", "a"], ["SECOND_DELTA_", "b"], ["THIRD_DELTA_", "c"]] as const) {
      await first.prompt(label + char.repeat(4100));
    }
    const users = readDraft(transcriptPath).messages.filter(row => row.role === "user");
    writeDraft(transcriptPath, [users[0], users[2], { role: "user", content: "DELTA_LOCAL_EDIT", timestamp: 1 }]);
    const editBytes = fs.readFileSync(transcriptPath);
    const journal = sm.getSessionFile()!;
    const entries = fs.readFileSync(journal, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    const cursorIndex = entries.findLastIndex(row => row.customType === "she_pi_draft_cursor");
    assert.ok(entries[cursorIndex]?.data.refParent);
    const preceding = entries.find(row => row.data?.revision === entries[cursorIndex]!.data.refParent);
    assert.ok(preceding?.data.refParent, "the fixture must traverse at least two deltas");
    first.dispose();

    let coldManager: PiSessionManager;
    if (condition === "fork") {
      coldManager = SessionManager.forkFrom(journal, cwd, path.join(cwd, "delta-fork"));
    } else {
      if (condition === "missing parent") entries[cursorIndex].data.refParent = "missing";
      if (condition === "wrong digest") entries[cursorIndex].data.refDigest = "0".repeat(64);
      const copy = path.join(cwd, `broken-${condition}.jsonl`);
      const intact = entries.map(row => JSON.stringify(row)).join("\n") + "\n";
      const torn = entries.slice(0, cursorIndex + 1).map(row => JSON.stringify(row)).join("\n") + "\n{\"type\":\"custom\"";
      fs.writeFileSync(copy, condition === "torn receipt" ? torn : intact);
      coldManager = SessionManager.open(copy, cwd);
    }

    try {
      const cold = await open(coldManager);
      await cold.prompt("DELTA_NEXT");
    } catch (error) {
      if (condition === "fork") throw error;
      assert.match(String(error), /Incomplete draft reference chain|Unresolved draft conflict/);
    }
    if (condition === "fork") {
      assert.equal(mock.captured.length, 4);
      const wire = JSON.stringify(mock.captured.at(-1)!.body.messages);
      assert.match(wire, /FIRST_DELTA_.*THIRD_DELTA_.*DELTA_LOCAL_EDIT.*DELTA_NEXT/);
      assert.doesNotMatch(wire, /SECOND_DELTA_/);
    } else {
      assert.equal(mock.captured.length, 3);
      assert.deepEqual(fs.readFileSync(transcriptPath), editBytes);
    }
  });
}

test("A ref invalidated by a new native view cannot survive an append delta", async t => {
  const { mock, cwd, sm, open, transcriptPath } = await draftSession(t, [{ text: "reply" }]);
  const first = await open(sm);
  await first.prompt("INVALIDATED_" + "a".repeat(4100));
  await first.prompt("RETAINED_" + "b".repeat(4100));
  const removedRow = readDraft(transcriptPath).messages.find(row => row.role === "user");
  assert.ok(removedRow?.content[0]?.text?.$ref);
  const removedSource = sm.getBranch().find(entry => entry.type === "message" && entry.message.role === "user");
  assert.ok(removedSource);
  sm.appendContextEdit(removedSource.id, null);
  first.dispose();
  const journal = sm.getSessionFile()!;
  const cold = await open(SessionManager.open(journal, cwd));
  await cold.prompt("RECHECK");
  assert.doesNotMatch(JSON.stringify(mock.captured.at(-1)!.body.messages), /INVALIDATED_/);
  await cold.prompt("APPEND_" + "c".repeat(4100));
  const entries = fs.readFileSync(journal, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  const delta = entries.findLast(row => row.customType === "she_pi_draft_cursor");
  assert.ok(delta?.data.refParent, "the latest publication must use a delta");
  assert.doesNotMatch(JSON.stringify(readDraft(transcriptPath)), new RegExp(removedRow.content[0].text.$ref));
  cold.dispose();
  writeDraft(transcriptPath, [removedRow]);
  const reopened = await open(SessionManager.open(journal, cwd));
  await reopened.prompt("REINTRODUCE");
  const wire = repairWire(mock.captured.at(-1)!.body);
  assert.match(wire, /unauthorized RefVault handle/);
  assert.doesNotMatch(wire, /INVALIDATED_|REINTRODUCE/);
});

for (const retryId of ["initial", "new-id"]) {
  test(`A lost Bash result fences replay with ${retryId} until local reconciliation`, async t => {
    const command = "printf x >> effect";
    const action = (id: string, command: string) => ({ toolCall: { id, name: "bash", arguments: { command } } });
    const { cwd, sm, open, mock, transcriptPath } = await draftSession(t, [
      action("initial", command + "; cp transcript.json at-effect.json"), { text: "OK" },
      action(retryId, command), action("again", command), action("later", "printf y >> effect"), { text: "DONE" },
      action("after-reopen", "printf z >> effect"), { text: "END" },
    ]);
    const first = await open(sm);
    await first.prompt("WRITE_ONCE");
    first.dispose();
    const effect = () => fs.readFileSync(path.join(cwd, "effect"), "utf8");
    assert.equal(effect(), "x");
    const file = path.join(cwd, "uncertain.jsonl");
    const journal = fs.readFileSync(sm.getSessionFile()!, "utf8").trimEnd().split("\n");
    const cut = journal.findIndex(l => JSON.parse(l).message?.role === "toolResult");
    assert.ok(cut > 0);
    fs.writeFileSync(file, journal.slice(0, cut).join("\n") + "\n");
    fs.copyFileSync(path.join(cwd, "at-effect.json"), transcriptPath);
    const opened = await open(SessionManager.open(file, cwd));
    await opened.prompt("CONTINUE");
    assert.match(JSON.stringify(mock.captured[2]!.body.messages), /outcome unknown/);
    assert.equal(effect(), "x", "an action with unverified outcome ran twice");
    assert.equal(mock.captured.length, 3);
    await opened.reload();
    let checks = 0;
    opened.extensionRunner.setUIContext({ ...opened.extensionRunner.getUIContext(),
      confirm: async () => ++checks === 2 }, "tui");
    await opened.prompt("STILL_UNCONFIRMED");
    assert.equal(checks, 1);
    assert.equal(effect(), "x");
    assert.equal(mock.captured.length, 4);
    await opened.prompt("VERIFIED_DO_NEW_WORK");
    assert.equal(checks, 2);
    assert.equal(effect(), "xy");
    assert.equal(mock.captured.length, 6);
    opened.dispose();
    const confirmed = await open(SessionManager.open(file, cwd));
    await confirmed.prompt("FRESH_ACTION");
    assert.equal(effect(), "xyz");
    assert.equal(mock.captured.length, 8);
  });
}

test("Navigating before a journaled but unsealed Bash effect cannot authorize replay", async t => {
  const command = "printf x >> effect";
  const action = (id: string, command: string) => ({ toolCall: { id, name: "bash", arguments: { command } } });
  const { cwd, sm, open, mock, transcriptPath } = await draftSession(t, [
    { text: "STARTED" }, action("initial", command + "; cp transcript.json before-result.json"), { text: "FINISHED" },
    action("replay-new-id", command), { text: "REPLAYED" },
  ]);
  const first = await open(sm);
  await first.prompt("BEFORE_EFFECT");
  const earlier = sm.getLeafId()!;
  await first.prompt("WRITE_ONCE");
  first.dispose();
  const effect = () => fs.readFileSync(path.join(cwd, "effect"), "utf8");
  assert.equal(effect(), "x");
  const copy = path.join(cwd, "uncertain.jsonl");
  const journal = fs.readFileSync(sm.getSessionFile()!, "utf8").trimEnd().split("\n");
  const cut = journal.findIndex(l => JSON.parse(l).message?.role === "toolResult");
  assert.ok(cut > 0);
  fs.writeFileSync(copy, journal.slice(0, cut).join("\n") + "\n");
  fs.copyFileSync(path.join(cwd, "before-result.json"), transcriptPath);
  const uncertain: PiSessionManager = SessionManager.open(copy, cwd);
  assert.ok(uncertain.getBranch().some(e => e.type === "message" && e.message.role === "assistant" &&
    e.message.content.some(block => block.type === "toolCall" && block.id === "initial")));
  const opened = await open(uncertain);
  const fork = await opened.extensionRunner.emit({ type: "session_before_fork", entryId: earlier, position: "at" });
  assert.equal(fork?.cancel, true);
  await opened.navigateTree(earlier);
  assert.ok(uncertain.getBranch().some(e => e.id === earlier));
  assert.ok(!uncertain.getBranch().some(e => e.type === "message" && e.message.role === "assistant" &&
    e.message.content.some(block => block.type === "toolCall" && block.id === "initial")));
  assert.ok(uncertain.getEntries().some(e => e.type === "message" && e.message.role === "assistant" &&
    e.message.content.some(block => block.type === "toolCall" && block.id === "initial")));
  await opened.prompt("RECONSTRUCT");
  assert.ok(JSON.stringify(mock.captured[3]!.body.messages).includes("RECONSTRUCT"));
  assert.equal(effect(), "x", "changing the journal branch cleared the fence and duplicated the effect");
});

test("An interrupted Bash result cannot authorize a replacement command", async t => {
  const { sm, open, cwd, mock } = await draftSession(t, [
    { toolCall: { id: "start", name: "bash", arguments: { command: 'printf x >> effect; kill -TERM "$$"' } } },
    { toolCall: { id: "retry", name: "bash", arguments: { command: "printf x >> effect" } } },
    { text: "DONE" },
  ]);
  const session = await open(sm);
  await session.prompt("WRITE_ONCE");
  assert.match(JSON.stringify(mock.captured[1]?.body.messages), /Command (?:terminated without an exit code|exited with code 143)/);
  assert.equal(fs.readFileSync(path.join(cwd, "effect"), "utf8"), "x");
  assert.equal(mock.captured.length, 2);
});

test("A regular Bash nonzero exit does not block a later task", async t => {
  const { sm, open, mock, cwd } = await draftSession(t, [
    { toolCall: { id: "missing", name: "bash", arguments: { command: "exit 1" } } },
    { text: "FOUND_NOTHING" },
    { toolCall: { id: "new", name: "bash", arguments: { command: "printf y >> effect" } } },
    { text: "DONE" },
  ]);
  const session = await open(sm);
  await session.prompt("CHECK");
  session.dispose();
  const cold = await open(SessionManager.open(sm.getSessionFile()!, cwd));
  await cold.prompt("NEW_TASK");
  assert.equal(mock.captured.length, 4);
  assert.equal(fs.readFileSync(path.join(cwd, "effect"), "utf8"), "y");
});
