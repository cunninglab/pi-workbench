import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolvePiCodingAgentDist } from "../apps/session-hub/src/spawner.ts";
import { declaredToolNames, observeUsage, requestHistory, requestView } from "./freehand-receipts.mjs";
import { countCacheReads } from "../extensions/freehand/src/tail.ts";
import { createShePiExtension } from "../extensions/freehand/src/index.ts";

const pairs = 5;
const tokenCap = 512;
const padding = Array.from({ length: 320 }, (_, index) =>
  `Item ${index + 1} is a synthetic entry for a prompt cache experiment.`).join("\n");

function sampleRequest(payload, tag, replacement, api) {
  const messages = requestHistory(payload, api);
  assert.ok(Array.isArray(messages) && !declaredToolNames(payload, api).length, "cache-probe:messages");
  const index = messages.findIndex(row => row.role === "user");
  assert.ok(index >= 0, "cache-probe:history");
  const row = messages[index];
  const text = typeof row.content === "string" ? row.content : row.content?.[0]?.text;
  assert.ok(text?.startsWith(tag + "\n"), "cache-probe:tag");
  const tail = messages.at(-1);
  assert.equal(tail.role, "user", "cache-probe:tail-role");
  assert.equal(JSON.stringify(payload).split("[Freehand environment |").length, 2, "cache-probe:tail-count");
  assert.equal(replacement.length, tag.length);
  const replaced = replacement + text.slice(tag.length);
  const content = typeof row.content === "string" ? replaced :
    row.content.with(0, { ...row.content[0], text: replaced });
  const updated = messages.with(index, { ...row, content });
  if (api === "openai-responses") return { ...payload, input: updated };
  const capKey = Object.hasOwn(payload, "max_completion_tokens") ? "max_completion_tokens" : "max_tokens";
  return { ...payload, [capKey]: tokenCap, messages: updated };
}

if (process.argv[2] === "--dry-run") {
  const payload = { messages: [
    { role: "system", content: "system" }, { role: "user", content: "first\n" + padding },
    { role: "user", content: "[Freehand environment | fake]" },
  ] };
  const stationary = sampleRequest(payload, "first", "first");
  const churned = sampleRequest(payload, "first", "other");
  assert.deepEqual(stationary.messages, payload.messages);
  assert.equal(JSON.stringify(churned).length, JSON.stringify(stationary).length);
  assert.notDeepEqual(churned.messages, stationary.messages);
  assert.deepEqual(churned.messages.at(-1), stationary.messages.at(-1));
  assert.equal(countCacheReads({ prompt_tokens_details: { cached_tokens: 0 } }), 0);
  assert.equal(countCacheReads({ prompt_cache_hit_tokens: 52 }), 52);
  assert.equal(countCacheReads({ prompt_tokens: 52 }), null);
  console.log("Cache comparison assertions passed");
  process.exit(0);
}

const [provider, modelId] = process.argv.slice(2);
assert.ok(provider && modelId, "Usage: node scripts/freehand-cache.mjs PROVIDER MODEL");
const sdk = pathToFileURL(resolvePiCodingAgentDist());
const { ModelRuntime, SettingsManager, SessionManager, DefaultResourceLoader, createAgentSession } = await import(sdk);
const { ReadOnlyAuthStorage } = await import(new URL("./core/auth-storage.js", sdk));
process.umask(0o077);
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-cache-"));
const agentDir = path.join(cwd, "agent");
const runtime = await ModelRuntime.create({
  credentials: new ReadOnlyAuthStorage(), modelsPath: null, modelsStorePath: path.join(cwd, "catalog.json"),
  allowModelNetwork: false, refreshOnCreate: false,
});
const settingsManager = SettingsManager.inMemory({
  compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off",
});

async function runArm(model, pair, arm) {
  const tag = randomBytes(18).toString("hex");
  const otherTag = randomBytes(18).toString("hex");
  const sample = [];
  let current;
  let warmPrefix;
  const hookErrors = [];
  const probe = pi => {
    pi.on("before_provider_request", ({ payload }, ctx) => {
      if (current.requests++ || hookErrors.length) {
        ctx.abort();
        return {};
      }
      const changed = current.round === 2 && arm === "churned";
      const outgoing = sampleRequest(payload, tag, changed ? otherTag : tag, model.api);
      const { stable, tail } = requestView(requestHistory(outgoing, model.api), model.api, outgoing.instructions);
      assert.ok(tail, "cache-probe:missing-tail");
      const prefix = stable.slice(0, warmPrefix?.length);
      if (current.round === 1) warmPrefix = structuredClone(prefix);
      else {
        assert.equal(JSON.stringify(prefix).length, JSON.stringify(warmPrefix).length);
        assert.equal(JSON.stringify(prefix) === JSON.stringify(warmPrefix), !changed);
      }
      return outgoing;
    });
    pi.on("after_provider_response", ({ status }) => { current.status = status; });
    pi.on("provider_stream_event", ({ api, data }) => {
      if (!data) return;
      observeUsage(current, api, data);
      current.cacheRead = current.cache;
    });
  };
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noThemes: true, noSkills: true, noPromptTemplates: true,
    noContextFiles: true, agentsFilesOverride: () => ({ agentsFiles: [] }),
    systemPromptOverride: () => undefined, appendSystemPromptOverride: () => [],
    extensionFactories: [createShePiExtension({ runtimeDir: cwd, enableBridge: false, enableTrace: false }), probe],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir, settingsManager, sessionManager: SessionManager.inMemory(cwd),
    modelRuntime: runtime, resourceLoader: loader, model, tools: [], thinkingLevel: "off",
  });
  try {
    await session.bindExtensions({ onError: error => {
      const code = String(error.error).match(/cache-probe:[a-z-]+/)?.[0];
      hookErrors.push(code ?? error.event);
    } });
    for (const [index, prompt] of [
      tag + "\nReply with only ACK. Ignore the sample records.\n" + padding + "\nEnd of records. Reply with only ACK.",
      "Reply with exactly ACK, without punctuation.",
    ].entries()) {
      current = { round: index + 1, requests: 0, status: null, input: null, cache: null, cacheWrite: null, cacheRead: null, correct: false };
      await session.prompt(prompt);
      const reply = session.messages.at(-1);
      current.stop = reply?.stopReason;
      current.ack = reply?.role === "assistant" &&
        /^ACK[.!]?$/i.test(reply.content.filter(block => block.type === "text")
          .map(block => block.text).join("").replace(/[*`]/g, "").trim());
      current.responseModel ??= null;
      current.matchedModel = reply?.provider === provider && reply?.model === modelId &&
        current.responseModel === modelId;
      current.hookErrors = hookErrors.slice();
      current.correct = !hookErrors.length && current.requests === 1 && current.status === 200 && reply?.role === "assistant" &&
        reply.stopReason === "stop" && current.matchedModel &&
        current.ack;
      sample.push(current);
      if (!current.correct) break;
    }
    return { pair, arm, sample };
  } finally {
    session.dispose();
  }
}

try {
  const model = runtime.getPhysicalModel(provider, modelId);
  assert.ok(["openai-completions", "anthropic-messages", "openai-responses"].includes(model?.api) &&
    new URL(model.baseUrl).protocol === "https:");
  assert.ok(await runtime.getAuth(model));
  let failed = false;
  for (let pair = 1; pair <= pairs; pair++) {
    const arms = pair % 2 ? ["stable", "churned"] : ["churned", "stable"];
    for (const arm of arms) {
      const result = await runArm(model, pair, arm);
      console.log(JSON.stringify(result));
      failed ||= result.sample.length !== 2 || !result.sample.every(sample => sample.correct);
    }
  }
  assert.equal(failed, false);
} catch {
  process.exitCode = 1;
  console.error("Cache comparison did not complete. See the request summaries.");
} finally {
  await runtime.dispose();
  fs.rmSync(cwd, { recursive: true, force: true });
}
