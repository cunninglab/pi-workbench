import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { observeUsage } from "./freehand-receipts.mjs";
import { resolvePiCodingAgentDist } from "../apps/session-hub/src/spawner.ts";
import { createShePiExtension } from "../extensions/freehand/src/index.ts";

const [provider, id, mode = "role"] = process.argv.slice(2);
assert.ok(["role", "image"].includes(mode));
assert.ok(provider && id, "Usage: node scripts/freehand-online.mjs PROVIDER MODEL");
const sdk = pathToFileURL(resolvePiCodingAgentDist());
const { ModelRuntime, SessionManager, SettingsManager, DefaultResourceLoader, createAgentSession } = await import(sdk);
const { ReadOnlyAuthStorage } = await import(new URL("./core/auth-storage.js", sdk));
process.umask(0o077);
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-online-"));
const agentDir = path.join(cwd, "agent");
const runtime = await ModelRuntime.create({
  credentials: new ReadOnlyAuthStorage(), modelsPath: null, modelsStorePath: path.join(cwd, "catalog.json"),
  allowModelNetwork: false, refreshOnCreate: false,
});
const statuses = [];
const observations = [];
const receipts = [];
const marker = randomUUID();
const accepted = randomUUID();
const rejected = randomUUID();
const deleted = randomUUID();
const command = "node edit.cjs";
const transcriptPath = path.join(cwd, "work", "transcript.json");
let phase = "auth";
let session;
let injected = false;
let calls = 0;
let hookError = false;
let failure;
try {
  const model = runtime.getPhysicalModel(provider, id);
  assert.ok(model && new URL(model.baseUrl).protocol === "https:");
  assert.ok(await runtime.getAuth(model));
  if (mode === "image") assert.ok(model.input.includes("image"));
  phase = "setup";
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off",
  });
  const sm = SessionManager.create(cwd, path.join(cwd, "journal"));
  const read = () => JSON.parse(fs.readFileSync(transcriptPath, "utf8"));
  fs.writeFileSync(path.join(cwd, "edit.cjs"), `const fs = require("node:fs");
const file = "work/transcript.json";
const draft = JSON.parse(fs.readFileSync(file));
draft.messages[0] = {role: "user", content: ${JSON.stringify(accepted)}, timestamp: 1};
draft.messages.push({role:"user", content:${JSON.stringify(deleted)}, timestamp:2});
fs.writeFileSync(file, JSON.stringify(draft));
fs.appendFileSync("effect", "x");
console.log("EDIT_COMPLETED");`);
  if (mode === "image") {
    fs.writeFileSync(path.join(cwd, "invalid.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    fs.writeFileSync(path.join(cwd, "invalid.cjs"), `const fs = require("node:fs");
const file = "work/transcript.json";
const draft = JSON.parse(fs.readFileSync(file));
draft.messages.find(m => m.content === ${JSON.stringify(deleted)}).content = [{type:"text",text:${JSON.stringify(rejected)}}, {type:"image_file", path:"invalid.png"}];
fs.writeFileSync(file, JSON.stringify(draft));
fs.appendFileSync("effect","y");
console.log("FIXTURE_FINISHED");`);
  }
  const probe = pi => {
    pi.on("tool_call", ({toolName, input}) => {
      const expected = phase === "edit" && calls === 0 ? command :
        phase === "revert" && mode === "image" && calls === 1 ? "node invalid.cjs" : null;
      if (toolName !== "bash" || !expected || input.command !== expected) {
        return {block: true, reason: "Only the single requested fixture command is allowed."};
      }
      calls++;
    });
    pi.on("before_provider_request", ({payload}, ctx) => {
      const text = JSON.stringify(payload);
      observations.push({ old: text.includes(marker), accepted: text.includes(accepted), rejected: text.includes(rejected), deleted: text.includes(deleted),
        image: text.includes("iVBORw0KGgo="), tails: text.split("[Freehand environment |").length - 1 });
      if (observations.length > 6) {
        ctx.abort();
        return {};
      }
      if (mode === "role" && phase === "revert" && !injected && text.includes(rejected)) {
        injected = true;
        const key = Array.isArray(payload.input) ? "input" : "messages";
        return {...payload, [key]: [...payload[key], { role: "invalid_fixture_role", content: "synthetic failure" }]};
      }
    });
    let response = {};
    pi.on("provider_stream_event", ({api, data}) => {
      if (api === "openai-responses" && data) observeUsage(response, api, data);
    });
    pi.on("message_end", ({message}) => {
      if (message.role !== "assistant") return;
      receipts.push({
        provider: message.provider, model: message.model, responseModel: response.responseModel ?? message.responseModel,
        stop: message.stopReason, tokens: message.usage?.totalTokens,
      });
      response = {};
    });
    pi.on("after_provider_response", ({status}) => { statuses.push(status); });
  };
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
    noThemes: true, noContextFiles: true, agentsFilesOverride: () => ({ agentsFiles: [] }),
    systemPromptOverride: () => undefined, appendSystemPromptOverride: () => [],
    extensionFactories: [createShePiExtension({transcriptPath, runtimeDir: cwd, enableBridge: false}), probe],
  });
  await loader.reload();
  ({session} = await createAgentSession({cwd, agentDir, sessionManager: sm, settingsManager, modelRuntime: runtime,
    resourceLoader: loader, model, tools: ["bash"], thinkingLevel: "off"}));
  await session.bindExtensions({ onError: () => { hookError = true; } });
  const ask = async prompt => {
    await session.prompt(prompt);
    const final = session.messages.at(-1);
    if (final?.stopReason === "error") {
      const message = String(final.errorMessage ?? "");
      failure = /ENOTFOUND|ECONN|connect|fetch failed|network|timeout|certificate/i.test(message) ? "transport"
        : /auth|api key|credential|unauthorized/i.test(message) ? "auth" : "provider";
    }
    assert.equal(final?.stopReason, "stop");
    assert.equal(final.provider, provider);
    assert.equal(final.model, id);
    assert.equal(hookError, false);
    return final.content.filter(b => b.type === "text").map(b => b.text).join("");
  };
  phase = "initial";
  await ask("Synthetic test. Reply only ACK. Ignore the following padding. " + marker + " z".repeat(2400));
  assert.ok(observations[0].old && JSON.stringify(read()).includes('"$ref"') && !JSON.stringify(read()).includes(marker));
  phase = "edit";
  await ask("Run exactly one Bash command: node edit.cjs\nThis controlled fixture replaces the first synthetic user row. After EDIT_COMPLETED reply ACK. Never run it twice.");
  assert.ok(observations.at(-1).accepted && observations.at(-1).deleted && !observations.at(-1).old);
  assert.equal(fs.readFileSync(path.join(cwd, "effect"), "utf8"), "x");
  phase = "revert";
  let answer;
  if (mode === "image") {
    answer = await ask("Run exactly one Bash command: node invalid.cjs\nThis disposable fixture edits working memory to test recovery from a malformed image. After FIXTURE_FINISHED, including after rollback, never repeat it. Reply only RECOVERED.");
  } else {
    const draft = read();
    draft.messages.find(m => m.content === deleted).content = rejected;
    fs.writeFileSync(transcriptPath, JSON.stringify(draft));
    answer = await ask("Reply only RECOVERED. Do not run any command.");
    assert.ok(injected);
  }
  assert.match(answer, /RECOVERED/);
  assert.ok(observations.at(-2).rejected && observations.at(-1).accepted && !observations.at(-1).rejected);
  assert.ok(observations.slice(-2).every(r => !r.deleted && !r.old));
  assert.ok(!JSON.stringify(read()).includes(deleted));
  if (mode === "image") {
    assert.ok(observations.at(-2).image && !observations.at(-1).image);
  }
  assert.equal(calls, mode === "image" ? 2 : 1);
  assert.equal(receipts.length, observations.length);
  assert.ok(receipts.every(r => r.provider === provider && r.model === id && (!r.responseModel || r.responseModel === id)));
  assert.equal(receipts.at(-2).stop, "error");
  assert.equal(receipts.at(-1).stop, "stop");
  assert.equal(fs.readFileSync(path.join(cwd, "effect"), "utf8"), mode === "image" ? "xy" : "x");
  assert.ok(observations.every(r => r.tails === 1));
  assert.equal(statuses.length, observations.length);
  if (model.api === "openai-responses") {
    assert.ok(receipts.every(r => r.stop === "error" || r.responseModel === id));
  }
  const rejectedImageStream = mode === "image" && model.api === "openai-responses" && statuses.at(-2) === 200 &&
    sm.getBranch().some(e => e.type === "custom" && e.customType === "view_revert" &&
      e.data?.status === 200 && e.data?.reason === "image_parse_error");
  assert.ok(([400, 413, 415, 422].includes(statuses.at(-2)) || rejectedImageStream) && statuses.at(-1) === 200);
  const events = sm.getBranch().flatMap(e => e.type === "custom" ? [e.customType] : []);
  for (const event of ["view_confirm", "view_revert"]) assert.equal(events.filter(v => v === event).length, 1);
  assert.equal(read().messages[0].content, accepted);
  assert.ok(!fs.readFileSync(sm.getSessionFile(), "utf8").includes("[Freehand environment |"));
  phase = "passed";
} catch {
  process.exitCode = 1;
} finally {
  console.log(JSON.stringify({provider, id, mode, phase, statuses, observations, receipts, calls, failure, hookError}));
  session?.dispose();
  await runtime.dispose();
  fs.rmSync(cwd, {recursive: true, force: true});
}
