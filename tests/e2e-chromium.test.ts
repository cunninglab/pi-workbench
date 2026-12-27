import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolvePiCodingAgentDist } from "../apps/session-hub/src/spawner.ts";
import { spawn } from "node:child_process";
import { createShePiExtension } from "../extensions/freehand/src/index.ts";
import { createHubServer } from "../apps/session-hub/src/server.ts";
import { parseSessionId } from "../internal/live-protocol/src/index.ts";

const {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  ModelRuntime,
} = await import(pathToFileURL(resolvePiCodingAgentDist()).href);

const ROOT = path.resolve(import.meta.dirname, "..");
const WEB_DIR = path.join(ROOT, "apps/session-hub/web/public");
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function launchChromium() {
  const proc = spawn(
    "/usr/bin/chromium",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      "--window-size=1440,900",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const wsUrl = await new Promise<string>((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error("Chromium timeout: " + stderr)), 15000);
    proc.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]!);
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited ${code}: ${stderr}`));
    });
  });

  const ws = new WebSocket(wsUrl);
  await new Promise<void>((res, rej) => {
    ws.addEventListener("open", () => res(), { once: true });
    ws.addEventListener("error", rej, { once: true });
  });
  let id = 0;
  const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  const pageErrors: string[] = [];
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.method === "Runtime.exceptionThrown") {
      pageErrors.push(msg.params?.exceptionDetails?.text ?? "exception");
    }
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) p.rej(new Error(msg.error.message));
      else p.res(msg.result);
    }
  });
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<any>((res, rej) => {
      const myId = ++id;
      pending.set(myId, { res, rej });
      ws.send(JSON.stringify(sessionId ? { id: myId, method, params, sessionId } : { id: myId, method, params }));
    });
  return {
    send,
    pageErrors,
    close: () => {
      ws.close();
      proc.kill();
    },
  };
}

async function startMockOpenAI() {
  const captured: any[] = [];
  let turn = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    turn += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    const id = `chatcmpl-e2e-${turn}`;
    const emit = (delta: any, finish_reason: string | null = null) => {
      res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: "mock", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    };
    if (turn === 1) {
      emit({ role: "assistant", content: null });
      emit({
        tool_calls: [
          {
            index: 0,
            id: "e2e_bash_1",
            type: "function",
            function: { name: "bash", arguments: JSON.stringify({ command: "printf 'line1\\nline2\\nline3\\n'" }) },
          },
        ],
      });
      emit({}, "tool_calls");
    } else {
      emit({ role: "assistant", content: "## E2E Verified\n\nSafe text & <script>alert(1)</script> blocked.\n\n| Col | Val |\n| --- | --- |\n| status | **ok** |" });
      emit({}, "stop");
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/v1`, captured, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("E2E.1+2 Desktop (1440x900) & Mobile (390x844) full round-trip via Hub + Pi + Chromium 156", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-e2e-"));
  const runtimeDir = path.join(tmp, "rt");
  const sessionsDir = path.join(tmp, "sessions");
  const mock = await startMockOpenAI();
  t.after(() => mock.close());

  const rtDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-e2e-mr-"));
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(rtDir, "auth.json"),
    modelsPath: path.join(rtDir, "models.json"),
    modelsStorePath: path.join(rtDir, "models-store.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  modelRuntime.registerProvider("mock-offline", {
    baseUrl: mock.url,
    apiKey: "offline-e2e",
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
  sm.appendSessionInfo("e2e-live-session");
  const { session } = await createAgentSession({
    cwd: tmp,
    agentDir: path.join(tmp, "empty-agent"),
    modelRuntime,
    model: {
      id: "mock-local",
      name: "Mock Local",
      api: "openai-completions",
      provider: "mock-offline",
      baseUrl: mock.url,
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 4096,
    },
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
    webDir: WEB_DIR,
    token: "e2e-secret-token",
  });
  t.after(() => hub.close());

  const cdp = await launchChromium();
  t.after(() => cdp.close());

  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId: tab } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  await cdp.send("Page.enable", {}, tab);
  await cdp.send("Runtime.enable", {}, tab);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, tab);
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${hub.port}/?token=e2e-secret-token` }, tab);

  // Wait for session item "e2e-live-session" to appear in sidebar
  const waitFor = async (expr: string, timeoutMs = 10000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const r = await cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true }, tab);
      if (r.result?.value) return r.result.value;
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error(`Timeout waiting for: ${expr}`);
  };

  await waitFor(`document.body.textContent.includes("e2e-live-session")`);

  // Attach image via app state / input and send prompt via composer
  await cdp.send(
    "Runtime.evaluate",
    {
      expression: `(() => {
        const ta = document.querySelector(".composer textarea");
        ta.value = "Run e2e bash check";
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        const dt = new DataTransfer();
        const bin = Uint8Array.from(atob(${JSON.stringify(TINY_PNG_BASE64)}), c => c.charCodeAt(0));
        dt.items.add(new File([bin], "shot.png", { type: "image/png" }));
        const fi = document.querySelector('input[type="file"]');
        if (fi) { fi.files = dt.files; fi.dispatchEvent(new Event("change", { bubbles: true })); }
        return true;
      })()`,
      returnByValue: true,
    },
    tab,
  );
  // Wait for async FileReader image preview then click send
  await waitFor(`document.querySelectorAll(".image-preview").length >= 1`);
  await cdp.send(
    "Runtime.evaluate",
    { expression: `document.querySelector(".composer button.primary").click(); true`, returnByValue: true },
    tab,
  );

  // Wait for rendered assistant reply and tool card
  await waitFor(`document.body.textContent.includes("E2E Verified")`);
  const domState = await cdp.send(
    "Runtime.evaluate",
    {
      expression: `({
        hasHeading: !!document.querySelector(".say h2"),
        hasTable: !!document.querySelector(".say table"),
        hasToolCard: document.querySelectorAll(".tool-card").length >= 1,
        hasScriptTag: document.querySelectorAll(".say script").length,
        outlineItems: document.querySelectorAll(".outline-item").length,
      })`,
      returnByValue: true,
    },
    tab,
  );
  assert.equal(domState.result.value.hasHeading, true);
  assert.equal(domState.result.value.hasTable, true);
  assert.equal(domState.result.value.hasToolCard, true);
  assert.equal(domState.result.value.hasScriptTag, 0, "XSS script must never become a <script> element");
  assert.ok(domState.result.value.outlineItems >= 1, "Outline rail should index rendered headings");

  // Verify mock provider actually received the uploaded image
  const sentImg = mock.captured[0]?.messages?.some(
    (m: any) => Array.isArray(m.content) && m.content.some((p: any) => p.type === "image_url"),
  );
  assert.equal(sentImg, true, "Uploaded image from browser composer must reach provider");

  // E2E.2 Mobile iPhone viewport check (390x844)
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, tab);
  await new Promise((r) => setTimeout(r, 120));
  const mobileCheck = await cdp.send(
    "Runtime.evaluate",
    {
      expression: `(() => {
        const outlineStyle = getComputedStyle(document.querySelector("aside.outline-rail")).display;
        const composerRect = document.querySelector(".composer-dock").getBoundingClientRect();
        const menuBtn = document.querySelector(".mobile-menu-toggle");
        menuBtn?.click();
        const drawerOpen = document.querySelector("aside.sidebar").classList.contains("open");
        menuBtn?.click();
        return {
          scrollWidth: document.documentElement.scrollWidth,
          outlineDisplay: outlineStyle,
          composerVisible: composerRect.bottom <= 845 && composerRect.height >= 44,
          drawerToggled: drawerOpen,
        };
      })()`,
      returnByValue: true,
    },
    tab,
  );
  assert.ok(mobileCheck.result.value.scrollWidth <= 390, `Mobile horizontal overflow: ${mobileCheck.result.value.scrollWidth}`);
  assert.equal(mobileCheck.result.value.outlineDisplay, "none");
  assert.equal(mobileCheck.result.value.composerVisible, true);
  assert.equal(mobileCheck.result.value.drawerToggled, true);
  assert.deepEqual(cdp.pageErrors, []);
});

test("E2E.3 10,000+ line virtualized tool output stress & smooth scrolling in Chromium 156", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shepi-e2e-stress-"));
  const runtimeDir = path.join(tmp, "rt");
  const liveDir = path.join(runtimeDir, "live");
  fs.mkdirSync(liveDir, { recursive: true, mode: 0o700 });
  const sid = parseSessionId("stress-10k");
  const sockPath = path.join(liveDir, `${sid}.sock`);

  // Synthetic live bridge emitting 24 sections + a 10,000-line bash tool output
  const tenThousandLines = Array.from({ length: 10000 }, (_, i) => `[log] line=${i + 1} status=ok hash=${(i * 2654435761 >>> 0).toString(16)}`).join("\n") + "\n";
  const bridgeServer = net.createServer((client) => {
    let seq = 0;
    const send = (ev: Record<string, unknown>) => client.write(JSON.stringify({ ...ev, seq: ++seq }) + "\n");
    send({
      kind: "snapshot",
      session: {
        id: sid,
        cwd: tmp,
        name: "stress-10k",
        ownerKind: "tui-attached",
        socketPath: sockPath,
        sessionFile: "",
        transcriptPath: "",
        model: "openai/gpt-6.3-astra",
        thinkingLevel: "high",
        isStreaming: true,
        updatedAt: Date.now(),
        pid: process.pid,
      },
      messages: [],
    });
    send({ kind: "tool_start", toolCallId: "big_bash", toolName: "bash", command: "run-10k-log" });
    // Stream 10,000 lines in 20 chunks of 500 lines
    for (let c = 0; c < 20; c++) {
      const start = c * 500;
      const chunk = tenThousandLines.split("\n").slice(start, start + 500).join("\n") + "\n";
      send({ kind: "tool_delta", toolCallId: "big_bash", chunk });
    }
    send({ kind: "tool_end", toolCallId: "big_bash", isError: false, exitCode: 0, totalLines: 10000, preview: "done" });
    send({ kind: "message_sealed", role: "toolResult", toolName: "bash", toolCallId: "big_bash",
      messageId: "big-result", timestamp: Date.now(), content: [{ type: "text", text: tenThousandLines }] });
    for (let s = 1; s <= 24; s++) {
      send({
        kind: "message_sealed",
        messageId: `m-${s}`,
        role: "assistant",
        timestamp: Date.now() + s,
        content: [{ type: "text", text: `## Stress Section ${s}\n\nParagraph ${s} verified.\n` }],
      });
    }
    send({ kind: "status", isStreaming: false, model: "openai/gpt-6.3-astra", thinkingLevel: "high" });
  });
  await new Promise<void>((resolve) => bridgeServer.listen(sockPath, () => resolve()));

  const hub = await createHubServer({
    host: "127.0.0.1",
    port: 0,
    runtimeDir,
    sessionsDir: path.join(tmp, "sessions"),
    webDir: WEB_DIR,
    token: "stress-tok",
  });
  t.after(() => hub.close());
  t.after(() => new Promise<void>((r) => bridgeServer.close(() => r())));

  const cdp = await launchChromium();
  t.after(() => cdp.close());

  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId: tab } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  await cdp.send("Page.enable", {}, tab);
  await cdp.send("Runtime.enable", {}, tab);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, tab);
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${hub.port}/?token=stress-tok` }, tab);

  const end = Date.now() + 12000;
  while (Date.now() < end) {
    const r = await cdp.send("Runtime.evaluate", { expression: `document.body.textContent.includes("Stress Section 24")`, returnByValue: true }, tab);
    if (r.result?.value) break;
    await new Promise((r) => setTimeout(r, 60));
  }

  // Expand the 10,000-line tool card and verify virtualization + scroll performance
  const perfRes = await cdp.send(
    "Runtime.evaluate",
    {
      expression: `(async () => {
        const head = document.querySelector(".tool-card .tool-head");
        head?.click();
        await new Promise(r => requestAnimationFrame(r));
        const vrows = document.querySelectorAll(".vlist-row").length;
        const vlist = document.querySelector(".vlist");
        vlist.scrollTop = vlist.scrollHeight;
        await new Promise(r => requestAnimationFrame(r));
        const sawLine10000 = vlist.textContent.includes("line=10000 ");
        const scroller = document.querySelector(".chat-scroll");
        const deltas = [];
        let prev = performance.now();
        const maxS = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
        for (let i = 0; i < 40; i++) {
          scroller.scrollTop = Math.floor((i / 39) * maxS);
          await new Promise(r => requestAnimationFrame(r));
          const now = performance.now();
          deltas.push(now - prev);
          prev = now;
        }
        deltas.sort((a, b) => a - b);
        return {
          sawSection24: document.body.textContent.includes("Stress Section 24"),
          vlistPresent: !!vlist,
          pointerEvents: getComputedStyle(document.querySelector(".vlist-row")).pointerEvents,
          vrows,
          sawLine10000,
          p50Ms: +deltas[Math.floor(deltas.length * 0.5)].toFixed(2),
          p95Ms: +deltas[Math.floor(deltas.length * 0.95)].toFixed(2),
          maxMs: +deltas[deltas.length - 1].toFixed(2),
        };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    },
    tab,
  );

  const m = perfRes.result.value;
  assert.equal(m.sawSection24, true);
  assert.equal(m.pointerEvents, "auto");
  assert.equal(m.vlistPresent, true, "Expanded 10k-line tool card must render inside .vlist");
  assert.equal(m.sawLine10000, true, "Scrolling virtualized list to bottom must render line 10000");
  assert.ok(m.vrows > 0 && m.vrows < 120, `10,000-line tool card must virtualize rows, got ${m.vrows} DOM rows`);
  assert.ok(m.p95Ms < 30, `Scroll p95 must stay smooth (<30ms), got ${m.p95Ms}ms (p50=${m.p50Ms}ms, max=${m.maxMs}ms)`);
  assert.deepEqual(cdp.pageErrors, []);
});
