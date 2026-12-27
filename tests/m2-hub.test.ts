import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolvePiCodingAgentDist } from "../apps/session-hub/src/spawner.ts";
import { createShePiExtension } from "../extensions/freehand/src/index.ts";
import { Registry } from "../apps/session-hub/src/registry.ts";
import { startBridge } from "../extensions/freehand/src/bridge.ts";
import { parseSessionId, type HubEvent } from "../internal/live-protocol/src/index.ts";
import { isAllowedOrigin } from "../apps/session-hub/src/security.ts";
import { createHubServer, type HeadlessSessionOptions } from "../apps/session-hub/src/server.ts";

const {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  ModelRuntime,
} = await import(pathToFileURL(resolvePiCodingAgentDist()).href);

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function startMockOpenAI(replies: string[]) {
  const captured: any[] = [];
  let idx = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    const text = replies[Math.min(idx, replies.length - 1)] ?? "ok";
    idx += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    const id = `chatcmpl-hub-${idx}`;
    const send = (delta: any, finish_reason: string | null = null) => {
      res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: "mock", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    };
    send({ role: "assistant", content: text.slice(0, 6) });
    send({ content: text.slice(6) });
    send({}, "stop");
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    captured,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeMockModel(baseUrl: string): HeadlessSessionOptions["model"] {
  return {
    id: "mock-local",
    name: "Mock Local",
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

async function createOfflineRuntime(baseUrl: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-m2-rt-"));
  const runtime = await ModelRuntime.create({
    authPath: path.join(dir, "auth.json"),
    modelsPath: path.join(dir, "models.json"),
    modelsStorePath: path.join(dir, "models-store.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  runtime.registerProvider("mock-offline", {
    baseUrl,
    apiKey: "offline-key",
    api: "openai-completions",
    models: [
      {
        id: "mock-local",
        name: "Mock Local",
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      },
    ],
  });
  return runtime;
}

function httpRequest(opts: http.RequestOptions, body?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(opts, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c as Buffer));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("M2.1 security boundary: loopback bind, auth token/cookie exchange, Host DNS-rebinding & Origin CSRF guards", async (t) => {
  await assert.rejects(createHubServer({ host: "not-loopback.invalid", port: 0 }), TypeError);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-m2-sec-"));
  const webDir = path.join(tmp, "web");
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><title>she-pi</title>");

  const hub = await createHubServer({
    host: "127.0.0.1",
    port: 0,
    runtimeDir: path.join(tmp, "rt"),
    sessionsDir: path.join(tmp, "sessions"),
    webDir,
    token: "secret-test-token-123456",
    allowHosts: ["hub.example.ts.net", "other.example.ts.net"], trustProxy: true,
  });
  t.after(() => hub.close());

  assert.equal(hub.host, "127.0.0.1");

  // Unauthenticated API -> 401
  const r401 = await httpRequest({ host: "127.0.0.1", port: hub.port, path: "/api/sessions", method: "GET" });
  assert.equal(r401.status, 401);
  assert.match(String(r401.headers["content-type"]), /application\/json/);
  const login = await httpRequest({ host: hub.host, port: hub.port, path: "/", headers: { Accept: "text/html" } });
  assert.equal(login.status, 401);
  assert.match(String(login.headers["content-type"]), /text\/html/);
  assert.match(login.body, /<form method="GET" action="\/">.*<input name="token" type="password"/s);
  const cross = await httpRequest({ host: hub.host, port: hub.port, path: "/api/sessions", method: "POST",
    headers: { Host: "hub.example.ts.net", Origin: "https://other.example.ts.net", "X-Forwarded-Proto": "https",
      Authorization: "Bearer " + hub.token, "Content-Type": "application/json" } }, "{}");
  assert.equal(cross.status, 403);

  // Forged Host header (DNS rebinding) -> 403
  const rHostBad = await httpRequest({
    host: "127.0.0.1",
    port: hub.port,
    path: "/api/sessions",
    method: "GET",
    headers: { Host: "evil.attacker.invalid", Authorization: "Bearer secret-test-token-123456" },
  });
  assert.equal(rHostBad.status, 403);

  // Explicitly allowed Host header -> 200
  const rHostOk = await httpRequest({
    host: "127.0.0.1",
    port: hub.port,
    path: "/api/sessions",
    method: "GET",
    headers: { Host: "hub.example.ts.net", Authorization: "Bearer secret-test-token-123456" },
  });
  assert.equal(rHostOk.status, 200);

  // Bootstrap URL token exchanges for HttpOnly SameSite=Strict cookie and redirects
  const rBoot = await httpRequest({
    host: "127.0.0.1",
    port: hub.port,
    path: "/?token=secret-test-token-123456",
    method: "GET",
  });
  assert.equal(rBoot.status, 302);
  const setCookie = String(rBoot.headers["set-cookie"] ?? "");
  assert.ok(setCookie.includes("HttpOnly"));
  assert.ok(setCookie.includes("SameSite=Strict"));
  const cookieHeader = setCookie.split(";")[0]!;

  // Cookie authenticates API
  const rCookieOk = await httpRequest({
    host: "127.0.0.1",
    port: hub.port,
    path: "/api/sessions",
    method: "GET",
    headers: { Cookie: cookieHeader },
  });
  assert.equal(rCookieOk.status, 200);

  // Cross-origin POST -> 403 CSRF guard
  const rCsrf = await httpRequest(
    {
      host: "127.0.0.1",
      port: hub.port,
      path: "/api/sessions/does-not-exist/commands",
      method: "POST",
      headers: {
        Cookie: cookieHeader,
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
    },
    JSON.stringify({ kind: "ping" }),
  );
  assert.equal(rCsrf.status, 403);

  const local = { host: hub.host, port: hub.port };
  const headers = { Cookie: cookieHeader, Host: `127.0.0.1:${hub.port}` };
  assert.match(String(rCookieOk.headers["content-security-policy"]), /frame-ancestors 'none'/);
  assert.equal((await httpRequest({ ...local, path: "/index.html/foo", headers })).status, 404);
  for (const path of ["/api/sessions", "/api/sessions/test/commands"]) {
    const post = { ...local, path, method: "POST" };
    assert.equal((await httpRequest({ ...post, headers: {
      ...headers, Origin: "http://127.0.0.1:3000", "Content-Type": "application/json",
    } }, "{}")).status, 403);
    assert.equal((await httpRequest({ ...post, headers: {
      ...headers, "Content-Type": "text/plain",
    } }, "{}")).status, 415);
  }
  assert.ok(isAllowedOrigin("http://localhost:80", "LOCALHOST"));
  assert.ok(isAllowedOrigin("https://localhost", "localhost:443", [], true, "https"));
  assert.ok(!isAllowedOrigin("http://localhost:443", "localhost:443", [], true, "https"));
  assert.ok(!isAllowedOrigin("https://localhost:80", "localhost:80"));
  assert.ok(!isAllowedOrigin("http://alias:3000", "localhost:7420", ["alias:3000"]));
  assert.ok(!isAllowedOrigin("http://alias:7420", "localhost:7420", ["alias:7420"]));
});

test("M2.2 live TUI socket discovery, bidirectional prompt+image proxy, and SSE Last-Event-ID resume", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-m2-live-"));
  const runtimeDir = path.join(tmp, "rt");
  const sessionsDir = path.join(tmp, "sessions");
  const webDir = path.join(tmp, "web");
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><title>she-pi</title>");

  const mock = await startMockOpenAI(["Hub proxied reply 1", "Hub proxied reply 2"]);
  t.after(() => mock.close());
  const runtime = await createOfflineRuntime(mock.url);
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd: tmp,
    agentDir: path.join(tmp, "empty-agent"),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      createShePiExtension({
        transcriptPath: path.join(tmp, "transcript.json"),
        runtimeDir,
        enableBridge: true,
        ownerKind: "tui-attached",
      }),
    ],
  });
  await loader.reload();

  const sm = SessionManager.create(tmp, sessionsDir);
  const { session } = await createAgentSession({
    cwd: tmp,
    agentDir: path.join(tmp, "empty-agent"),
    modelRuntime: runtime,
    model: makeMockModel(mock.url),
    tools: ["bash"],
    resourceLoader: loader,
    settingsManager,
    sessionManager: sm,
  });
  await session.bindExtensions({});
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });

  const hub = await createHubServer({
    host: "127.0.0.1",
    port: 0,
    runtimeDir,
    sessionsDir,
    webDir,
    token: "hub-tok-live",
  });
  t.after(() => hub.close());

  const authHeaders = { Authorization: "Bearer hub-tok-live" };
  const listRes = await httpRequest({ host: "127.0.0.1", port: hub.port, path: "/api/sessions", method: "GET", headers: authHeaders });
  assert.equal(listRes.status, 200);
  const listed = JSON.parse(listRes.body);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].ownerKind, "tui-attached");
  const sessionId = listed.sessions[0].id as string;

  // Subscribe to SSE and collect events until assistant message_sealed arrives
  const sseEvents: Array<{ id: number; data: any }> = [];
  const sseDone = new Promise<void>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: hub.port, path: `/api/sessions/${sessionId}/events`, method: "GET", headers: authHeaders },
      (res) => {
        assert.equal(res.statusCode, 200);
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let split = buf.indexOf("\n\n");
          while (split !== -1) {
            const frame = buf.slice(0, split);
            buf = buf.slice(split + 2);
            const idLine = frame.split("\n").find((l) => l.startsWith("id:"));
            const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
            if (dataLine) {
              const ev = JSON.parse(dataLine.slice(5).trim());
              const id = idLine ? Number(idLine.slice(3).trim()) : Number(ev.seq ?? 0);
              sseEvents.push({ id, data: ev });
              if (ev.kind === "message_sealed" && ev.role === "assistant") {
                req.destroy();
                resolve();
              }
            }
            split = buf.indexOf("\n\n");
          }
        });
      },
    );
    req.on("error", (err: any) => {
      if (err.code !== "ECONNRESET") reject(err);
    });
    req.end();
  });

  // Give SSE a brief tick to attach, then POST prompt + image command
  await new Promise((r) => setTimeout(r, 50));
  const cmdRes = await httpRequest(
    {
      host: "127.0.0.1",
      port: hub.port,
      path: `/api/sessions/${sessionId}/commands`,
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
    },
    JSON.stringify({
      kind: "prompt",
      text: "Hello through Hub",
      images: [{ mimeType: "image/png", dataBase64: TINY_PNG_BASE64, name: "pic.png" }],
    }),
  );
  assert.equal(cmdRes.status, 202);
  await sseDone;

  assert.ok(sseEvents.some((e) => e.data.kind === "snapshot"));
  assert.ok(sseEvents.some((e) => e.data.kind === "message_sealed" && e.data.role === "assistant"));
  const sentHasImg = mock.captured[0].messages.some(
    (m: any) => Array.isArray(m.content) && m.content.some((p: any) => p.type === "image_url"),
  );
  assert.equal(sentHasImg, true);

  // A cursor from a previous bridge must yield current history immediately.
  const response = await fetch(`http://127.0.0.1:${hub.port}/api/sessions/${sessionId}/events`, {
    headers: { ...authHeaders, "Last-Event-ID": "999999" }, signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, 200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let frame = "";
  try {
    while (!frame.includes("\n\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      frame += value;
    }
  } finally {
    await reader.cancel();
  }
  const snapshot = JSON.parse(frame.split("\n").find(line => line.startsWith("data:"))!.slice(5));
  assert.equal(snapshot.kind, "snapshot");
  assert.ok(snapshot.seq >= sseEvents.at(-1)!.id && snapshot.seq < 999999);
  assert.equal(snapshot.messages.at(-1).role, "assistant");

  // Verify Last-Event-ID replays strictly events after cursor without duplicating earlier IDs
  const firstId = sseEvents[0]!.id;
  const replayed: number[] = [];
  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: hub.port,
        path: `/api/sessions/${sessionId}/events`,
        method: "GET",
        headers: { ...authHeaders, "Last-Event-ID": String(firstId) },
      },
      (res) => {
        let buf = "";
        const timer = setTimeout(() => {
          req.destroy();
          resolve();
        }, 250);
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let split = buf.indexOf("\n\n");
          while (split !== -1) {
            const frame = buf.slice(0, split);
            buf = buf.slice(split + 2);
            const idLine = frame.split("\n").find((l) => l.startsWith("id:"));
            if (idLine) replayed.push(Number(idLine.slice(3).trim()));
            split = buf.indexOf("\n\n");
          }
        });
        res.on("end", () => {
          clearTimeout(timer);
          resolve();
        });
      },
    );
    req.on("error", (err: any) => {
      if (err.code !== "ECONNRESET") reject(err);
    });
    req.end();
  });

  assert.ok(replayed.length >= 1, "Expected buffered events to replay after Last-Event-ID");
  assert.ok(replayed.every((id) => id > firstId), `Expected all replayed IDs > ${firstId}, got ${JSON.stringify(replayed)}`);
});

test("M2.3 archived session indexing and on-demand headless session spawn via POST /api/sessions", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-m2-spawn-"));
  const runtimeDir = path.join(tmp, "rt");
  const sessionsDir = path.join(tmp, "sessions");
  const webDir = path.join(tmp, "web");
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><title>she-pi</title>");

  // Create an archived session on disk first
  const archivedSm = SessionManager.create(tmp, sessionsDir);
  archivedSm.appendMessage({ role: "user", content: [{ type: "text", text: "Archived hello" }], timestamp: Date.now() });
  const archivedId = archivedSm.getSessionId();

  const mock = await startMockOpenAI(["Headless spawned reply"]);
  t.after(() => mock.close());
  const runtime = await createOfflineRuntime(mock.url);

  const agentDir = path.join(tmp, "agent");
  fs.mkdirSync(agentDir);
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ enabledModels: ["other/extra", "other/extra"] }));
  const extensions = path.join(agentDir, "extensions");
  const marker = path.join(tmp, "terminal-extension-loaded");
  fs.mkdirSync(extensions);
  fs.writeFileSync(path.join(extensions, "terminal.ts"), `
    import { writeFileSync } from "node:fs";
    export default function terminal() { writeFileSync(${JSON.stringify(marker)}, "loaded"); }
  `);
  const hub = await createHubServer({
    host: "127.0.0.1",
    port: 0,
    runtimeDir,
    sessionsDir,
    webDir,
    token: "hub-tok-spawn",
    headlessSessionOptions: {
      modelRuntime: runtime,
      model: makeMockModel(mock.url),
      agentDir,
    },
  });
  t.after(() => hub.close());

  const authHeaders = { Authorization: "Bearer hub-tok-spawn", "Content-Type": "application/json" };

  // Archived session appears in list and history endpoint returns its message
  const list1 = JSON.parse((await httpRequest({ host: "127.0.0.1", port: hub.port, path: "/api/sessions", method: "GET", headers: authHeaders })).body);
  const arch = list1.sessions.find((s: any) => s.id === archivedId);
  assert.ok(arch, "Archived JSONL session should be indexed");
  assert.equal(arch.ownerKind, "archived");

  const histRes = await httpRequest({ host: "127.0.0.1", port: hub.port, path: `/api/sessions/${archivedId}/history`, method: "GET", headers: authHeaders });
  assert.equal(histRes.status, 200);
  assert.ok(histRes.body.includes("Archived hello"));

  const models = await httpRequest({ host: hub.host, port: hub.port, path: "/api/models", headers: authHeaders });
  assert.equal(models.status, 200);
  const catalog: string[] = JSON.parse(models.body).models;
  assert.ok(catalog.includes("mock-offline/mock-local"));
  assert.equal(catalog.filter(m => m === "other/extra").length, 1);
  const resumed = await httpRequest({ host: hub.host, port: hub.port, path: "/api/sessions", method: "POST",
    headers: authHeaders }, JSON.stringify({ resumeSessionId: archivedId }));
  assert.equal(resumed.status, 201);
  assert.equal(JSON.parse(resumed.body).session.ownerKind, "hub-headless");

  // Spawn a brand-new headless session via POST /api/sessions
  const createRes = await httpRequest(
    { host: "127.0.0.1", port: hub.port, path: "/api/sessions", method: "POST", headers: authHeaders },
    JSON.stringify({ cwd: tmp, name: "mobile-spawned" }),
  );
  assert.equal(createRes.status, 201);
  const created = JSON.parse(createRes.body);
  assert.equal(created.session.ownerKind, "hub-headless");
  assert.equal(created.session.name, "mobile-spawned");

  // Send a prompt to the spawned headless session and verify provider receives it
  const cmdRes = await httpRequest(
    { host: "127.0.0.1", port: hub.port, path: `/api/sessions/${created.session.id}/commands`, method: "POST", headers: authHeaders },
    JSON.stringify({ kind: "prompt", text: "Ping headless worker" }),
  );
  assert.equal(cmdRes.status, 202);

  // Poll until mock receives the request
  const deadline = Date.now() + 5000;
  while (mock.captured.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(mock.captured.length, 1);
  assert.ok(JSON.stringify(mock.captured[0].messages).includes("Ping headless worker"));
  assert.deepEqual(mock.captured[0].tools.map((tool: { function: { name: string } }) => tool.function.name), ["bash"]);
  assert.equal(fs.existsSync(marker), false, "headless sessions must not load terminal extensions");
});

function testBridge(runtimeDir: string, id: ReturnType<typeof parseSessionId>) {
  return startBridge({
    runtimeDir,
    getSession: () => ({
      id, cwd: runtimeDir, name: id, ownerKind: "tui-attached", sessionFile: "", transcriptPath: "",
      model: "", thinkingLevel: "off", isStreaming: false, updatedAt: 0,
    }),
    getMessages: () => [],
    onPrompt() {}, onAbort() {}, async onSetModel() {}, onSetThinkingLevel() {},
  });
}

test("M2.4 live socket directory must be private and cannot be a symlink", async (t) => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-dir-"));
  const live = path.join(runtimeDir, "live");
  const registry = new Registry(runtimeDir, path.join(runtimeDir, "sessions"));
  t.after(() => registry.close());
  const id = parseSessionId("private");
  const start = () => testBridge(runtimeDir, id);
  fs.mkdirSync(live);
  fs.chmodSync(live, 0o755);
  await assert.rejects(start, /Unsafe live socket directory/);
  await assert.rejects(registry.scanLive(), /Unsafe live socket directory/);
  assert.equal(fs.lstatSync(live).mode & 0o777, 0o755);
  fs.renameSync(live, live + "-target");
  fs.chmodSync(live + "-target", 0o700);
  fs.symlinkSync(live + "-target", live);
  await assert.rejects(start, /Unsafe live socket directory/);
  await assert.rejects(registry.connect(id), /Unsafe live socket directory/);
});

test("M2.5 evicted cursors resync edited history and retain tool identity", async (t) => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-ring-"));
  const id = parseSessionId("ring");
  const bridge = await testBridge(runtimeDir, id);
  const registry = new Registry(runtimeDir, path.join(runtimeDir, "sessions"));
  t.after(async () => {
    await registry.close();
    await bridge.close();
  });
  await registry.connect(id);
  const owner = registry.live.get(id)!;
  for (let seq = 2; seq <= 2002; seq++) {
    owner.publish({ kind: "status", seq, model: "mock", thinkingLevel: "off", isStreaming: false });
  }
  const edited = { role: "user", content: "edited" };
  owner.publish({ kind: "context_edited", seq: 2003, status: "adopted", beforeLen: 0, afterLen: 1, messages: [edited] });
  const result = { role: "toolResult", toolName: "bash", toolCallId: "call", content: [], timestamp: 42 };
  owner.publish({ kind: "message_sealed", seq: 2004, messageId: "result", ...result });
  const received: HubEvent[] = [];
  const unsubscribe = owner.subscribe(1, event => { if (event) received.push(event); });
  assert.deepEqual(received, [{ kind: "snapshot", seq: 2004, session: owner.session, messages: [edited, result] }]);
  owner.publish({ kind: "status", seq: 2005, model: "new", thinkingLevel: "off", isStreaming: false });
  assert.deepEqual(received.map(event => event.seq), [2004, 2005]);
  unsubscribe();
});

test("M5 a new tab receives partial text, thinking and completed tool commands", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-tab-"));
  const id = parseSessionId("tab");
  const bridge = await testBridge(dir, id);
  const registry = new Registry(dir, dir);
  t.after(async () => { await registry.close(); await bridge.close(); });
  await registry.connect(id);
  const owner = registry.live.get(id)!;
  owner.publish({ kind: "tool_start", seq: 2, toolCallId: "c", command: "pwd", toolName: "bash" });
  owner.publish({ kind: "tool_end", seq: 3, toolCallId: "c", isError: false, exitCode: 0, totalLines: 1 });
  owner.publish({ kind: "message_delta", seq: 4, messageId: "a", channel: "thinking", delta: "plan" });
  owner.publish({ kind: "message_delta", seq: 5, messageId: "a", channel: "text", delta: "prefix" });
  const snapshots: Extract<HubEvent, { kind: "snapshot" }>[] = [];
  const open = () => owner.subscribe(0, event => { if (event?.kind === "snapshot") snapshots.push(event); })();
  open();
  assert.deepEqual(snapshots[0]?.inFlight, { messageId: "a", text: "prefix", thinking: "plan" });
  assert.equal(snapshots[0]?.toolCommands?.c, "pwd");
  owner.publish({ kind: "message_sealed", seq: 6, role: "assistant", messageId: "a", timestamp: 1, content: [] });
  open();
  assert.equal(snapshots[1]?.inFlight, undefined);
});

test("M5 CLI flags and SIGTERM close an active Pi owner cleanly", { timeout: 15000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-cli-"));
  const child = spawn(process.execPath, ["apps/session-hub/src/cli.ts", "--port", "0", "--host", "127.0.0.1",
    "--allow-host", "a.test", "--allow-host", "b.test", "--trust-proxy"], {
    env: { ...process.env, PI_OFFLINE: "1", SHE_PI_PI_DIST: resolvePiCodingAgentDist(), PI_CODING_AGENT_DIR: dir,
      SHE_PI_RUNTIME_DIR: dir, SHE_PI_TOKEN: "local-test", SHE_PI_PORT: "invalid" },
  });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  const exited = once(child, "exit");
  const [line] = await once(child.stdout, "data");
  const port = Number(/127\.0\.0\.1:(\d+)/.exec(String(line))?.[1]);
  const created = await httpRequest({ host: "127.0.0.1", port, path: "/api/sessions", method: "POST",
    headers: { Host: "a.test", Origin: "https://a.test", "X-Forwarded-Proto": "https",
      Authorization: "Bearer local-test", "Content-Type": "application/json" } }, JSON.stringify({ cwd: dir }));
  assert.equal(created.status, 201);
  const socket = JSON.parse(created.body).session.socketPath;
  assert.ok(fs.existsSync(socket));
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.ok(!fs.existsSync(socket));
});
