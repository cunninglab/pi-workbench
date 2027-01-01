import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [sdkFile, extension, url, phase, cut, nextExtension] = process.argv.slice(2);
const cwd = process.cwd();
const agentDir = path.join(cwd, "agent");
const transcriptPath = path.join(cwd, "transcript.json");
const filePointer = path.join(cwd, "session-path");
const wrapper = path.join(cwd, "freehand.ts");
assert.equal(new URL(url).hostname, "127.0.0.1");

function kill(boundary) {
  fs.writeFileSync("cut", boundary);
  process.kill(process.pid, "SIGKILL");
}

// Intercept the syscall wrapper in this test process. A matching append/rename
// still goes through the real filesystem. No on-disk journal records are fabricated.
if (cut !== "none") {
  const append = fs.appendFileSync;
  const rename = fs.renameSync;
  let publishingEdit = false;
  let renamed = false;
  fs.appendFileSync = (file, data, ...args) => {
    let row;
    if (typeof file === "string" && file.endsWith(".jsonl")) {
      try { row = JSON.parse(data); } catch {}
    }
    if (row?.message?.role === "toolResult" && row.message.toolCallId === "edit_once" && cut === "before-result") {
      kill(cut);
    }
    if (row?.customType === "she_pi_draft_repair" && cut === "before-repair") kill(cut);
    const torn = row?.customType === "she_pi_draft_repair" ? "torn-repair" : row?.message?.role === "toolResult" && row.message.toolCallId === "edit_once"
      ? "torn-result" : row?.customType === "she_pi_transcript_override" ? "torn-override"
        : renamed && row?.customType === "she_pi_draft_published" ? "torn-confirmation" : undefined;
    if (cut === torn) {
      append(file, data.slice(0, Math.floor(data.length / 2)), ...args);
      kill(cut);
    }
    const result = append(file, data, ...args);
    if (cut === "after-repair" && row?.customType === "she_pi_draft_repair") kill(cut);
    if (cut === "after-fix" && row?.message?.toolCallId === "fix") kill(cut);
    if (cut === "after-truncated-result" && row?.message?.role === "toolResult") kill(cut);
    if (cut === "after-native-omit" && row?.type === "context_edit") kill(cut);
    if (row?.customType === "she_pi_transcript_override") {
      publishingEdit = true;
      if (cut === "after-override") kill(cut);
    }
    if (renamed && row?.customType === "she_pi_draft_published" && cut === "after-confirmation") kill(cut);
    return result;
  };
  fs.renameSync = (source, destination) => {
    const replacement = String(source).startsWith(transcriptPath + ".repair-") && destination === transcriptPath;
    if (replacement && cut === "repair-stage") kill(cut);
    const result = rename(source, destination);
    if (replacement && cut === "repair-rename") kill(cut);
    if (publishingEdit && destination === transcriptPath) {
      renamed = true;
      if (cut === "after-rename") kill(cut);
    }
    return result;
  };
  syncBuiltinESMExports();
}

const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, ModelRuntime } =
  await import(pathToFileURL(sdkFile).href);
const opening = phase === "create" || phase === "reload" || phase === "truncate";
const manager = opening
  ? SessionManager.create(cwd, path.join(cwd, "sessions"))
  : SessionManager.open(fs.readFileSync(filePointer, "utf8"), cwd);
assert.ok(manager.getSessionFile());
fs.writeFileSync(filePointer, manager.getSessionFile());
const settingsManager = SettingsManager.inMemory({
  compaction: { enabled: phase === "native-recovery" },
  cacheWarming: "off",
  retry: { enabled: false },
});
const modelRuntime = await ModelRuntime.create({
  authPath: path.join(agentDir, "auth.json"),
  modelsPath: path.join(agentDir, "models.json"),
  modelsStorePath: path.join(agentDir, "models-store.json"),
  allowModelNetwork: false,
  refreshOnCreate: false,
});
const provider = "recovery-fixture";
const model = {
  id: "offline", name: "Offline", reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000, maxTokens: 4096,
};
modelRuntime.registerProvider(provider, {
  baseUrl: url, apiKey: "synthetic-key", api: "openai-completions", models: [model],
});

function install(source) {
  fs.writeFileSync(wrapper, `import { createShePiExtension } from ${JSON.stringify(source)};
export default createShePiExtension(${JSON.stringify({
    transcriptPath, runtimeDir: cwd, enableBridge: false, enableTrace: false,
  })});
`);
}
install(extension);
const resourceLoader = new DefaultResourceLoader({
  cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
  noContextFiles: true, noThemes: true, noPromptTemplates: true,
  additionalExtensionPaths: [wrapper],
});
await resourceLoader.reload();
const { session, extensionsResult } = await createAgentSession({
  cwd, agentDir, sessionManager: manager, settingsManager, modelRuntime, resourceLoader,
  model: { ...model, provider, api: "openai-completions", baseUrl: url },
});
assert.deepEqual(extensionsResult.errors, []);
try {
  await session.bindExtensions({
    onError: error => console.error("extension error", error),
    uiContext: { notify: (message, severity) => console.error(severity, message) },
  });
  if (opening) {
    await session.prompt("REMOVE_ME");
    await session.prompt("RUN_EDIT");
  }
  if (phase === "reload") {
    const draft = fs.readFileSync(transcriptPath, "utf8").replace("KEEP_EDIT", "KEEP_RELOAD");
    fs.writeFileSync(transcriptPath, draft);
    const before = [transcriptPath, manager.getSessionFile()].map(file => fs.readFileSync(file, "utf8"));
    install(nextExtension);
    await session.reload();
    if (Array.isArray(JSON.parse(draft))) {
      assert.ok(fs.readdirSync(path.dirname(transcriptPath)).some(name =>
        name.startsWith(path.basename(transcriptPath) + ".legacy-") &&
        fs.readFileSync(path.join(path.dirname(transcriptPath), name), "utf8") === draft));
    } else {
      assert.deepEqual([transcriptPath, manager.getSessionFile()].map(file => fs.readFileSync(file, "utf8")), before);
    }
  }
  if (phase === "repair-native") {
    const { base_rev } = JSON.parse(fs.readFileSync(transcriptPath + ".recovery", "utf8"));
    const messages = [{ role: "user", content: "REPAIRED_VIEW", timestamp: 1 }];
    fs.writeFileSync(transcriptPath, JSON.stringify({ base_rev, messages }));
  }
  if (!opening || phase === "reload") {
    const prompt = { blocked: "BLOCKED_ATTEMPT", "verify-native": "VERIFY_REPAIRED" }[phase] ?? "RESUME_ME";
    await session.prompt(prompt);
  }
  console.log(JSON.stringify(session.messages.at(-1)));
} finally {
  session.dispose();
  modelRuntime.dispose();
}
