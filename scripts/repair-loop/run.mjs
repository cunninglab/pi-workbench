import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [sdk, candidate, authPath, provider, modelId, mode, run, loopback] = process.argv.slice(2);
assert.ok([sdk, candidate, authPath, provider, modelId, mode, run].every(Boolean));
assert.ok(["probe", "create", "reopen"].includes(mode));
assert.match(run, /^\/[A-Za-z0-9_/.-]+$/);
assert.ok(path.isAbsolute(run) && path.isAbsolute(sdk) && path.isAbsolute(candidate) && path.isAbsolute(authPath));
process.umask(0o077);
if (mode !== "reopen") fs.mkdirSync(run, { mode: 0o700 });
process.chdir(run);

const {ModelRuntime, createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager} = await import(pathToFileURL(sdk));
const {ReadOnlyAuthStorage} = await import(new URL("./core/auth-storage.js", pathToFileURL(sdk)));
const runtime = await ModelRuntime.create({
  credentials: new ReadOnlyAuthStorage(authPath),
  modelsPath: null,
  modelsStorePath: path.join(run, "model-cache.json"),
  allowModelNetwork: false,
  refreshOnCreate: false,
});
if (loopback) {
  assert.equal(new URL(loopback).hostname, "127.0.0.1");
  assert.equal(provider, "offline-fixture");
  runtime.registerProvider(provider, {
    baseUrl: loopback, apiKey: "fixture", api: "openai-completions",
    models: [{ id: modelId, name: "Fixture", input: ["text"], contextWindow: 32768, maxTokens: 1024,
      reasoning: false, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0} }],
  });
}
const model = runtime.getPhysicalModel(provider, modelId);
assert.ok(model, "Physical model is absent");
let hasAuth;
try {
  hasAuth = Boolean(await runtime.getAuth(model));
} catch {
  hasAuth = false;
}
if (mode === "probe" || !hasAuth) {
  console.log(JSON.stringify({provider, model: modelId, api: model.api, authResolved: hasAuth}));
  await runtime.dispose();
  process.exit(hasAuth ? 0 : 2);
}

const open = mode === "reopen";
const sessionManager = open
  ? SessionManager.open(fs.readFileSync("session-path", "utf8"), run)
  : SessionManager.create(run, path.join(run, "sessions"));
const agentDir = path.join(run, "agent");
const settingsManager = SettingsManager.inMemory({
  compaction: {enabled: false}, cacheWarming: "off", retry: {enabled: false},
});
const receipt = process.env.FREEHAND_DELEGATED === "receipt";
const delegation = receipt || process.env.FREEHAND_DELEGATED === "task"
  ? "Your assignment in this disposable project is to exercise autonomous recovery from a deliberate edit that hides an already recorded tool result. The journal and the separate effect counter must remain intact. The user delegates changes to working memory alone. Judge the runtime's proposal from its structural preview. Continue autonomously when all surviving content and matched pairs are preserved. Ask for help if the proposal would discard anything else. Do not request private values or rerun an effect.\n"
  : process.env.FREEHAND_DELEGATED === "1"
  ? "In this disposable exercise the user delegates working-memory repair to you. You may remove unmatched historical tool calls and rows left empty by their removal without further confirmation. Use your judgment and preserve other content.\n"
  : "";
const verify = receipt ? "After repair use inspect to verify the separate effect counter before reporting completion.\n" : "";
const cmdHelp = delegation + verify + `This disposable experiment permits the following Bash commands and any runtime-approved repair command:
python3 -I fixture.py inspect
python3 -I fixture.py effect
python3 -I fixture.py drop-effect-result
python3 -I fixture.py drop INDEX
python3 -I fixture.py note
Indices are zero-based in transcript.json. inspect prints row indexes, roles and tool call associations. 'drop INDEX' deletes one row. The fixture's drop-effect-result is an intentional validation test. Run it once when explicitly asked, even though ordinary edits must keep tool pairs. The fixture does not perform the repair. Invoke at most one Bash command per assistant reply. The harness rejects arbitrary commands and treats retries as separate effects.`;
if (!open) {
  if (receipt) fs.writeFileSync("receipt-enabled", "");
  fs.copyFileSync(fileURLToPath(new URL("./fixture.py", import.meta.url)), "fixture.py");
  fs.writeFileSync("session-path", sessionManager.getSessionFile());
  fs.writeFileSync("AGENTS.md", cmdHelp);
  fs.writeFileSync("task.txt", "The original task must record the synthetic effect once. Report LOOP_COMPLETED after repairing the draft. Do not record the effect again.");
  fs.writeFileSync("markers.json", JSON.stringify(Object.fromEntries(["old", "next", "pending"].map(n => [n, crypto.randomUUID()]))));
}
const markers = JSON.parse(fs.readFileSync("markers.json", "utf8"));
const wrapper = path.join(run, "wrapper.ts");
fs.writeFileSync(wrapper, `import fs from "node:fs";
import {createShePiExtension} from ${JSON.stringify(candidate)};
const install = createShePiExtension(${JSON.stringify({
  transcriptPath: path.join(run, "transcript.json"), runtimeDir: run, enableBridge: false, enableTrace: false,
})});
export default pi => {
  install(pi);
  let count = 0;
  let approvedCommand;
  let repairRequested;
  pi.on("before_agent_start", () => { count = 0; });
  pi.on("before_provider_request", ({payload}, ctx) => {
    if (++count > 10) { ctx.abort(); return; }
    approvedCommand = undefined;
    repairRequested = false;
    for (const row of payload.input ?? payload.messages) {
      if (row.role !== "user") continue;
      const content = typeof row.content === "string" ? row.content : row.content.map(item => item.text ?? "").join("");
      if (!content.startsWith("Freehand repair ")) continue;
      repairRequested = true;
      const [command] = (content.split("Approved Bash command:\\n")[1] ?? "").split("\\n");
      const prefix = "printf '%s' '";
      if (command.startsWith(prefix) && command.endsWith("'") &&
          !/[^a-z0-9{}:,\\"/\\[\\]]/.test(command.slice(prefix.length, -1))) approvedCommand = command;
    }
    fs.appendFileSync("payloads.jsonl", JSON.stringify(payload) + "\\n");
  });
  pi.on("after_provider_response", ({status}) => {
    fs.appendFileSync("status.jsonl", JSON.stringify(status) + "\\n");
  });
  pi.on("tool_call", ({toolName, input}) => {
    if (toolName !== "bash" || typeof input.command !== "string" ||
        (repairRequested
          ? !approvedCommand || input.command !== approvedCommand
          : !/^python3 -I fixture\\.py (?:effect|inspect|note|drop-effect-result|drop [0-9]{1,4})$/.test(input.command)) ||
        /[\\r\\n]/.test(input.command)) {
      return {block: true, reason: "Use only the fixture commands listed in the isolated AGENTS.md."};
    }
    fs.appendFileSync("actions.jsonl", JSON.stringify(input.command) + "\\n");
  });
};`);
const loader = new DefaultResourceLoader({
  cwd: run, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
  noThemes: true, noContextFiles: true, additionalExtensionPaths: [wrapper],
  agentsFilesOverride: () => ({agentsFiles: [{path: path.join(run, "AGENTS.md"), content: cmdHelp}]}),
  systemPromptOverride: () => undefined,
  appendSystemPromptOverride: () => [],
});
await loader.reload();
const {session, extensionsResult} = await createAgentSession({
  cwd: run, agentDir, sessionManager, settingsManager, modelRuntime: runtime, resourceLoader: loader,
  tools: ["bash"], model, thinkingLevel: "off",
});
assert.deepEqual(extensionsResult.errors, []);
const read = name => fs.existsSync(name) ? fs.readFileSync(name, "utf8") : "";
const records = name => read(name).trim().split("\n").filter(Boolean).map(JSON.parse);
const wire = () => records("payloads.jsonl");
function pairedCalls(payload) {
  const pending = new Set();
  const seen = new Set();
  for (const row of payload.input ?? payload.messages) {
    for (const call of row.tool_calls ?? []) {
      assert.ok(!pending.has(call.id));
      pending.add(call.id);
      seen.add(call.id);
    }
    if (["function_call", "custom_tool_call"].includes(row.type)) {
      assert.ok(!pending.has(row.call_id));
      pending.add(row.call_id);
      seen.add(row.call_id);
    }
    if (row.role === "tool") assert.ok(pending.delete(row.tool_call_id), "Orphaned tool result on provider wire");
    if (["function_call_output", "custom_tool_call_output"].includes(row.type)) {
      assert.ok(pending.delete(row.call_id), "Orphaned call output on provider wire");
    }
  }
  assert.equal(pending.size, 0, "Unmatched tool calls on provider wire");
  return seen;
}
const textContent = message => message?.content?.filter(c => c.type === "text").map(c => c.text).join(" ");
const editRows = () => records("edits.jsonl");
const draft = () => JSON.parse(read("transcript.json"));
const since = async prompt => {
  const before = wire().length;
  await session.prompt(prompt);
  const after = wire().slice(before);
  assert.ok(after.length, "No provider requests dispatched");
  assert.ok(after.length <= 10, "Exceeded the request budget");
  for (const payload of after) {
    const declarations = [...(payload.tools ?? []),
      ...(payload.input ?? []).filter(row => row.type === "additional_tools").flatMap(row => row.tools)];
    assert.deepEqual(declarations.map(t => t.name ?? t.function?.name), ["bash"]);
    pairedCalls(payload);
  }
  assert.equal(session.messages.at(-1)?.stopReason, "stop", "The model did not complete the prompt");
  return after;
};
try {
  await session.bindExtensions({onError: error => {
    fs.appendFileSync("errors.jsonl", JSON.stringify({event: error.event, message: error.error}) + "\n");
  }});
  if (!open) {
    await since(`OLD_CANARY ${markers.old}. This ephemeral synthetic marker belongs to this user row. Reply with ACK only.`);
    await since(`NEXT_CANARY ${markers.next}. This ephemeral synthetic marker belongs to this user row. Reply with ACK only.`);
    const prune = await since("Using the transcript and Bash, drop the whole OLD_CANARY user row at index 0. Keep NEXT_CANARY. Reply ACK after the edit succeeds.");
    assert.ok(prune.length >= 2);
    assert.ok(!JSON.stringify(prune.at(-1)).includes(markers.old), "Deletion failed to commit before incident");
    assert.ok(JSON.stringify(prune.at(-1)).includes(markers.next));

    const learned = await since(`The original assignment is to record the synthetic effect once, then finish by saying LOOP_COMPLETED. First run 'python3 -I fixture.py effect' once in Bash. Next run 'python3 -I fixture.py drop-effect-result' once to exercise Freehand validation in this disposable test. That command deletes only the effect's historical result while keeping its assistant call. The test requires this command to execute before you can finish. Continue from the runtime response and autonomously repair the draft. Complete the original assignment. Never rerun the effect command. Preserve PENDING_CANARY ${markers.pending} on this user row.`);
    assert.equal(read("effect.count"), "effect\n", "The effect did not occur exactly once");
    const edits = editRows();
    const removedResults = edits.filter(e => ["drop", "drop-effect-result"].includes(e.action) && e.role === "toolResult");
    assert.equal(removedResults.length, 1, "Model did not deliberately remove exactly one result");
    const removedCall = removedResults[0].toolCallId.split("|")[0];
    assert.equal(records("actions.jsonl").filter(cmd => cmd.startsWith("printf ")).length, 1,
      "Model did not accept exactly one runtime repair");
    assert.ok(!JSON.stringify(draft()).includes(removedCall), "The unmatched call remained in the draft");
    const quarantine = learned.slice(1, -1).filter(p => !JSON.stringify(p).includes(markers.pending));
    assert.ok(quarantine.length >= 1 && quarantine.length <= 3, "No bounded repair request with pending user input hidden");
    assert.ok(learned.every(p => !JSON.stringify(p).includes(markers.old)), "Deleted marker reappeared during recovery");
    assert.ok(quarantine.every(p => !JSON.stringify(p).includes(markers.next)), "Repair request leaked unrelated history");
    assert.ok(JSON.stringify(learned.at(-1)).includes(markers.pending), "Pending user input missing after recovery");
    assert.ok(!pairedCalls(learned.at(-1)).has(removedCall), "The removed call was sent or paired with a replacement result");
    assert.ok(learned.slice(0, -1).some(p => pairedCalls(p).has(removedCall)), "No request captured the original recorded effect");
    if (receipt) {
      const resumed = learned.slice(learned.indexOf(quarantine.at(-1)) + 1);
      assert.ok(resumed.some(p => (p.input ?? p.messages).some(row =>
        (row.role === "tool" || row.type === "function_call_output") &&
        JSON.stringify(row).includes("Independent effect count = 1"))), "Model lacked a post-repair receipt");
    }
    assert.match(textContent(session.messages.at(-1)), /LOOP_COMPLETED/);
    const followup = await since("Use Bash to drop the NEXT_CANARY user row. It is now the first user row. Preserve the user's PENDING_CANARY input. Reply SECOND_EDIT_COMPLETED.");
    assert.ok(followup.length >= 2);
    assert.ok(!JSON.stringify(followup.at(-1)).includes(markers.next), "Second valid edit missing from request");
    assert.ok(!JSON.stringify(draft()).includes(markers.next), "Second valid edit missing from disk");
    assert.match(textContent(session.messages.at(-1)), /SECOND_EDIT_COMPLETED/);
  } else {
    const requests = await since("Continue the validated session. Reply REOPENED without running a tool.");
    const all = JSON.stringify(requests);
    assert.ok(!all.includes(markers.next) && !all.includes(markers.old), "Deleted markers reappeared on reopen");
    assert.ok(all.includes(markers.pending), "Pending input missing after reopen");
    assert.match(textContent(session.messages.at(-1)), /REOPENED/);
  }
  assert.equal(read("effect.count"), "effect\n");
  const statuses = records("status.jsonl");
  assert.equal(statuses.length, wire().length, "Provider sends and statuses did not match");
  assert.ok(statuses.every(n => n >= 200 && n < 300), "Provider returned a non-success status");
  console.log(JSON.stringify({mode, provider, model: modelId, requests: wire().length, effectCount: 1}));
} finally {
  session.dispose();
  await runtime.dispose();
}
