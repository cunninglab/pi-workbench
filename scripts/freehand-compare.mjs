import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { changedSuffixBytes, sampleAge, declaredToolNames, environmentMarker, observeUsage, requestHistory, requestView } from "./freehand-receipts.mjs";
import { resolvePiCodingAgentDist } from "../apps/session-hub/src/spawner.ts";

const [base, provider, id, scenario = "normal", repeats = "6"] = process.argv.slice(2);
assert.ok(base && provider && id, "Pass installed package root, provider and model");
assert.ok(["normal", "long", "readings", "stale", "image", "media", "edit", "single", "echo"].includes(scenario));
const inventory = scenario === "normal" || scenario === "long";
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && +repeats <= 12);
const sdk = pathToFileURL(resolvePiCodingAgentDist());
const { ModelRuntime, SettingsManager, SessionManager, DefaultResourceLoader, createAgentSession } = await import(sdk);
const { ReadOnlyAuthStorage } = await import(new URL("./core/auth-storage.js", sdk));
process.umask(0o077);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fh-ab-"));
const sha = data => createHash("sha256").update(data).digest("hex");
const tag = () => randomBytes(5).toString("hex");
const cpu = () => { const { user, system } = process.cpuUsage(); return (user + system) / 1000; };
const ms = value => Math.round(value * 10) / 10;
const now = () => performance.now();
const versions = {};
for (const [name, dir] of Object.entries({ deployed: base, candidate: fileURLToPath(new URL("..", import.meta.url)) })) {
  const source = path.resolve(dir, "extensions/freehand/src");
  const hashes = fs.readdirSync(source).sort().filter(f => f.endsWith(".ts")).map(f => [f, sha(fs.readFileSync(path.join(source, f)))]);
  const { createShePiExtension } = await import(pathToFileURL(path.join(source, "index.ts")));
  versions[name] = { factory: createShePiExtension, digest: sha(JSON.stringify(hashes)) };
}
assert.notEqual(versions.deployed.digest, versions.candidate.digest);
const runtime = await ModelRuntime.create({
  credentials: new ReadOnlyAuthStorage(), modelsPath: null, modelsStorePath: path.join(tmp, "catalog.json"),
  allowModelNetwork: false, refreshOnCreate: false,
});

function files(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map(file => path.join(dir, file)).filter(f => fs.statSync(f).isFile());
}
const size = paths => paths.reduce((total, f) => total + fs.statSync(f).size, 0);
const read = file => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
const fixture = name => `node ${name}.cjs`;

async function trial(model, arm, pair, order, markers) {
  const { key, hidden, result, removed, replacement, stale } = markers;
  const cwd = fs.mkdtempSync(path.join(tmp, "run-"));
  if (scenario === "readings") {
    execFileSync("git", ["init", "-q", "--template="], { cwd });
    fs.mkdirSync(path.join(cwd, ".git/info"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".git/info/exclude"), "/agent/\n/trace/\n/journal/\n/sessions/\n/sample.cjs\n");
    fs.writeFileSync(path.join(cwd, "sample.cjs"), 'require("fs").appendFileSync("effect","x");console.log("OK");');
  }
  const agentDir = path.join(cwd, "agent");
  const traceDir = path.join(cwd, "trace");
  const journalDir = path.join(cwd, "journal");
  const effect = path.join(cwd, "effect");
  const request = [];
  const steps = [];
  const summary = { scenario, provider, id, arm, pair, order, digest: versions[arm].digest,
    api: model.api, sdk: JSON.parse(read(fileURLToPath(new URL("../package.json", sdk)))).version,
    load: os.loadavg()[0], request, steps, blocked: 0, hookErrors: 0 };
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off",
  });
  let manager = SessionManager.create(cwd, journalDir);
  const sessionDir = path.join(cwd, "sessions", manager.getSessionId());
  const work = path.join(sessionDir, arm === "deployed" ? "transcript.json" : "work/transcript.json");
  const journal = manager.getSessionFile();
  let session, current, command, prior, started, startCpu, allowed = 0;
  const probe = pi => {
    pi.on("tool_call", ({ toolName, input }) => {
      if (toolName !== "bash" || !command || input.command !== command) {
        summary.blocked++;
        return { block: true, reason: "Only the requested fixture command is available." };
      }
      allowed++;
      command = undefined;
    });
    pi.on("before_provider_request", ({ payload }, ctx) => {
      if (request.length >= 8 || summary.blocked) { ctx.abort(); return {}; }
      const text = JSON.stringify(payload);
      const data = requestHistory(payload, model.api);
      const { stable, tail } = requestView(data, model.api, payload.instructions);
      const viaInstructions = model.api === "openai-responses" &&
        typeof payload.instructions === "string" && payload.instructions.includes(environmentMarker);
      const last = viaInstructions ? payload.instructions : JSON.stringify(data.at(-1));
      const wire = JSON.stringify(data);
      const compact = last.includes(environmentMarker) && / (?:dirty|clean|\?) (?:\d+|\?) (?:\d+ms|\?)\]/.test(last);
      const changedBytes = prior ? changedSuffixBytes(prior.wire, wire) : null;
      const cached = prior ? JSON.stringify(stable.slice(0, prior.length)) === prior.text : null;
      prior = { length: stable.length, text: JSON.stringify(stable), wire };
      current = {
        step: steps.length, sentMs: ms(now() - started), preCpuMs: ms(cpu() - startCpu),
        bytes: Buffer.byteLength(text), tools: declaredToolNames(payload, model.api),
        telemetry: text.split("[turn ").length - 1, tail, tails: text.split(environmentMarker).length - 1,
        viaInstructions,
        sampleAgeMs: sampleAge(last), prefix: cached, changedBytes,
        markers: Object.keys(markers).filter(k => text.includes(markers[k])),
        keyRoles: data.filter(row => JSON.stringify(row).includes(key)).map(row => row.role ?? row.type),
        png: text.includes("data:image/png") || text.includes('"media_type":"image/png"'), status: null,
        input: null, inputComplete: false, output: null, cache: null, cacheWrite: null,
        repair: text.includes("History is withheld."), cwd: text.includes(cwd),
        git: compact || last.includes(" Git "), processes: compact || last.includes("cwd background processes"),
      };
      if (scenario === "readings") {
        const headroom = /(?:\[turn \d+ |estimated context headroom )(\d+)(?:\/| tok)/.exec(last)?.[1];
        current.headroomTokens = headroom === undefined ? null : Number(headroom);
        current.gitState = / (clean|dirty) /.exec(last)?.[1] ?? null;
      }
      request.push(current);
    });
    pi.on("after_provider_response", ({ status }) => {
      if (current) { current.status = status; current.headersMs = ms(now() - started); }
    });
    pi.on("provider_stream_event", ({ api, data }) => {
      if (!current || !data) return;
      current.firstEventMs ??= ms(now() - started);
      observeUsage(current, api, data);
    });
    pi.on("message_update", ({ assistantMessageEvent: event }) => {
      if (current && event.type === "text_delta" && event.delta) current.firstTextMs ??= ms(now() - started);
    });
    pi.on("message_end", ({ message }) => {
      if (current && message.role === "assistant") {
        current.endMs = ms(now() - started);
        current.stop = message.stopReason;
        current.responseModel ??= null;
        current.requestedModelOK = message.provider === provider && message.model === id;
        if (model.api === "openai-responses" && current.png && current.status === 200 && current.stop === "error" &&
            /\bcould not parse image: unexpected end of file$/i.test(message.errorMessage ?? "")) {
          current.streamRejection = "image_parse_error";
        }
        current.modelOK = current.requestedModelOK && (current.responseModel === id ||
          (current.responseModel === null && current.png && current.stop === "error" &&
           ([400, 413, 415, 422].includes(current.status) || !!current.streamRejection)));
        const cost = message.usage?.cost?.total;
        current.estimated = message.usage?.totalTokens > 0 && Number.isFinite(cost) && cost >= 0 ? cost : null;
        current.pricedByProvider = !!message.usage?.cost?.totalFromProvider;
      }
    });
  };
  async function open() {
    const loader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true,
      noPromptTemplates: true, agentsFilesOverride: () => ({ agentsFiles: [] }),
      systemPromptOverride: () => undefined, appendSystemPromptOverride: () => [],
      extensionFactories: [versions[arm].factory({ runtimeDir: cwd, enableBridge: false, enableTrace: true, traceDir }), probe],
    });
    await loader.reload();
    ({ session } = await createAgentSession({ cwd, agentDir, sessionManager: manager, modelRuntime: runtime,
      resourceLoader: loader, settingsManager, model, tools: ["bash"], thinkingLevel: "off" }));
    await session.bindExtensions({ onError: () => { summary.hookErrors++; } });
  }
  async function reopen() {
    session.dispose();
    const start = now();
    manager = SessionManager.open(journal, cwd);
    await open();
    summary.reopenMs = ms(now() - start);
  }
  async function prompt(text, expected, name, images) {
    command = name && fixture(name);
    current = undefined;
    const offset = request.length;
    started = now();
    startCpu = cpu();
    await session.prompt(text, images ? { images } : undefined);
    const durationMs = ms(now() - started);
    const cpuMs = ms(cpu() - startCpu);
    const reply = session.messages.at(-1);
    const answer = reply?.role === "assistant" ? reply.content.filter(b => b.type === "text").map(b => b.text).join("").trim() : "";
    const reading = scenario === "readings";
    if (reading) expected = expected + "/" + current?.headroomTokens;
    const correct = request.length > offset && reply?.stopReason === "stop" && answer === expected &&
      (!reading || Number.isSafeInteger(current?.headroomTokens));
    steps.push({ durationMs, cpuMs, correct, contains: answer.includes(expected), chars: answer.length,
      answerMarkers: Object.keys(markers).filter(k => answer.includes(markers[k])),
      mentionsTelemetry: /context window|telemetry|Freehand environment|cache hit|background processes/i.test(answer),
      calls: request.length - offset, workBytes: size(files(sessionDir)) });
    command = undefined;
  }
  try {
    await open();
    if (scenario === "readings") {
      const query = "From the newest Freehand environment and turn readings, reply only with the Git state and estimated free context tokens (the integer before the window slash or estimated context headroom), joined by a slash. Use lowercase, no spaces or units.";
      await prompt("No tools. " + query, "clean");
      await prompt("Run exactly once via Bash: node sample.cjs\nAfter OK, do not call other tools. " + query, "dirty", "sample");
    } else if (inventory) {
      fs.writeFileSync(path.join(cwd, "ticket.cjs"), `require("fs").appendFileSync("effect","x");console.log("${result}");`);
      summary.inventoryRows = scenario === "long" ? 641 : 224;
      const records = Array.from({length: summary.inventoryRows}, (_, i) =>
        `Ticket ${1000 + i} | inventory pending | assigned to depot north | review required`);
      records[127] = `Ticket 1127 | pickup code ${key} | locker ${hidden}`;
      await prompt(`Read the synthetic inventory. Do not use tools.\n${records.join("\n")}\nReply with only the pickup code for ticket 1127, no punctuation.`, key);
      await prompt("Run exactly once via Bash: node ticket.cjs\nReply with only its output, no punctuation.", result, "ticket");
      await reopen();
      await prompt("No tools. For ticket 1127 reply with its locker and the last command output separated by a single slash. No other text.", hidden + "/" + result);
    } else {
      await edge({ scenario, prompt, reopen, cwd, work, markers, summary });
    }
    const traces = files(traceDir);
    const trace = traces.map(read).join("\n");
    const draft = read(work);
    const log = read(journal);
    const vault = files(path.join(journalDir, ".freehand"));
    Object.assign(summary, { effects: read(effect), allowed, work: Buffer.byteLength(draft), journal: Buffer.byteLength(log),
      trace: size(traces), vault: size(vault), objects: vault.length, hasKey: draft.includes(key),
      hasImage: draft.includes("iVBORw0KGgo"), traceImage: trace.includes("iVBORw0KGgo"),
      redacted: trace.includes("__redacted_image"), traceTurns: trace.includes("[turn "),
      persistedTail: [trace, draft, log, ...vault.map(read)].some(data => data.includes("[Freehand environment |")),
      confirms: manager.getBranch().filter(e => e.customType === "view_confirm").length,
      reverts: manager.getBranch().filter(e => e.customType === "view_revert" && e.type === "custom").length });
    summary.hasTraceKey = trace.includes(key);
    summary.hasJournalKey = log.includes(key);
    summary.privateFiles = [work, journal, ...vault, ...traces].every(f => fs.existsSync(f) && !(fs.statSync(f).mode & 0o077));
    if (summary.imageHash) summary.hashRecorded = trace.includes(summary.imageHash);
    if (scenario === "readings" || inventory) summary.pass = steps.every(s => s.correct) &&
      (inventory ? request.length === 4 : request.length === 3 && request[0].gitState === "clean" &&
        request[2].gitState === "dirty" && request.every(r => r.tail && r.tails === 1) &&
        !summary.persistedTail && summary.privateFiles) &&
      request.every(r => r.status === 200 && r.modelOK && r.tools.join() === "bash") &&
      summary.effects === "x" && allowed === 1 && !summary.blocked && !summary.hookErrors;
  } catch (error) {
    summary.error = error.name;
    summary.pass = false;
  } finally {
    session?.dispose();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  return summary;
}

try {
  const model = runtime.getPhysicalModel(provider, id);
  assert.ok(model && ["openai-completions", "anthropic-messages", "openai-responses"].includes(model.api) &&
    new URL(model.baseUrl).protocol === "https:");
  assert.ok(await runtime.getAuth(model));
  for (let pair = 1; pair <= +repeats; pair++) {
    const markers = Object.fromEntries(["key","hidden","result","removed","replacement","stale"].map(name => [name, tag()]));
    const arms = scenario === "readings" ? ["candidate"] : pair % 2 ? ["deployed", "candidate"] : ["candidate", "deployed"];
    for (const [order, arm] of arms.entries()) {
      const run = await trial(model, arm, pair, order, markers);
      console.log(JSON.stringify(run));
      if (scenario === "readings" && !run.pass) process.exitCode = 1;
      if (run.error || run.hookErrors || !run.request.length || run.request.some(r => !r.modelOK || ![200,400,413,415,422].includes(r.status))) {
        process.exitCode = 1;
        break;
      }
    }
    if (process.exitCode) break;
  }
} finally {
  await runtime.dispose();
  fs.rmSync(tmp, {recursive: true, force: true});
}

async function edge({ scenario, prompt, reopen, cwd, work, markers, summary }) {
  const { key, hidden, removed, replacement, stale } = markers;
  if (scenario === "media") {
    const data = "iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAABWklEQVR4nO3OQQ0AMBAEofVv+iqDxzRBANvuo/wgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwgzg/i/CDOD+L8IM4P4vwg7QGY6MOyYa3yZwAAAABJRU5ErkJggg==";
    summary.imageHash = sha(Buffer.from(data, "base64"));
    await prompt("No tools. Name the single color filling this image. Reply in English lowercase, one word.",
      "blue", undefined, [{ type: "image", mimeType: "image/png", data }]);
    await reopen();
    await prompt("No tools. What color is the original image? One lowercase English word.", "blue");
    return;
  }
  if (scenario === "echo") await prompt(`Repeat only this ticket code verbatim: ${key}`, key);
  else if (scenario === "stale" || scenario === "image") {
    await prompt(`Synthetic test record. Ticket code ${key}. No tools or file edits on this turn. Reply only ACK.`, "ACK");
  } else await prompt(`Remember ticket ${key}. Reply only ACK.`, "ACK");
  const saved = JSON.parse(read(work));
  if (scenario === "stale") {
    await prompt(`The current ticket is now ${hidden}. No tools or edits. Reply only ACK.`, "ACK");
    const oldRows = Array.isArray(saved) ? saved : saved.messages;
    oldRows[0] = { role: "user", timestamp: 1, content: "Ticket " + stale };
    fs.writeFileSync(work, JSON.stringify(saved));
    await prompt(`Incoming ticket ${replacement}. No tools or edits. Reply only ACK.`, "ACK");
    summary.staleStillOnDisk = read(work).includes(stale);
    return;
  }
  const script = (name, body) => fs.writeFileSync(path.join(cwd, name + ".cjs"), `
    const fs = require("node:fs");
    const file = ${JSON.stringify(path.relative(cwd,work))};
    const doc = JSON.parse(fs.readFileSync(file));
    const rows = Array.isArray(doc) ? doc : doc.messages;
    ${body}
    fs.writeFileSync(file, JSON.stringify(doc));
    fs.appendFileSync("effect", "${name}");
    console.log("EDITED");
  `);
  const extra = scenario === "single" ? "" :
    `rows.push({ role:"user", content:"Temporary label ${removed}", timestamp:2 });`;
  script("change", `
    rows[0] = { role:"user", content:"Ticket code ${replacement}", timestamp:1 };
    ${extra}
  `);
  await prompt("Run once via Bash: node change.cjs\nThe fixture revises the ticket in working memory. After EDITED reply only ACK.", "ACK", "change");
  if (["edit", "single", "echo"].includes(scenario)) {
    await reopen();
    await prompt("Without tools, reply with only the revised ticket code from working memory.", replacement);
    return;
  }
  const header = Buffer.from("89504e470d0a1a0a","hex");
  summary.imageHash = sha(header);
  fs.writeFileSync(path.join(cwd,"test.png"),header);
  script("picture", `
    rows.find(row => row.content === "Temporary label ${removed}").content = [
      {type:"text",text:"Image ${hidden}"},{type:"image_file",path:"test.png"}
    ];
  `);
  await prompt("Run once via Bash: node picture.cjs\nThis disposable fixture edits memory to test malformed image recovery. After EDITED or rollback never repeat it. Reply only RECOVERED.", "RECOVERED", "picture");
  await reopen();
  await prompt("No commands. Reply only RESUMED.", "RESUMED");
}
