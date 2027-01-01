import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { requestView } from "./freehand-receipts.mjs";

const { values } = parseArgs({ options: {
  sdk: { type: "string" }, baseline: { type: "string" }, candidate: { type: "string" },
  out: { type: "string" }, scratch: { type: "string" }, runs: { type: "string", default: "5" },
  turns: { type: "string", default: "12" }, scenarios: { type: "string", default: "short,long,large,tools,tool-output,image,edits,trace" },
  "pair-prompt": { type: "boolean" }, profiles: { type: "boolean" }, bodies: { type: "boolean" }, variants: { type: "string", default: "native,baseline,candidate" },
} });
assert(values.sdk && values.baseline && values.candidate && values.out,
  "Usage: node scripts/bench-pi.mjs --sdk DIST/index.js --baseline OLD/src/index.ts --candidate NEW/src/index.ts --out RESULTS");
const runs = Number(values.runs), turns = Number(values.turns);
assert(Number.isInteger(runs) && runs > 0 && Number.isInteger(turns) && turns > 0);
const out = path.resolve(values.out);
const sdk = fs.realpathSync(values.sdk);
const scratch = path.resolve(values.scratch ?? os.tmpdir());
assert(fs.statSync(scratch).isDirectory(), "scratch must be an existing directory");
const fullVariants = {
  native: undefined, baseline: fs.realpathSync(values.baseline), candidate: fs.realpathSync(values.candidate),
};
const variants = values.variants.split(",");
for (const variant of variants) assert(Object.hasOwn(fullVariants, variant), variant);
fs.mkdirSync(out, { recursive: true });
const sha = str => createHash("sha256").update(str).digest("hex");
const digestExtension = entry => Object.fromEntries(fs.readdirSync(path.dirname(entry))
  .filter(name => name.endsWith(".ts")).sort()
  .map(name => [name, sha(fs.readFileSync(path.join(path.dirname(entry), name)))]));
const rawFile = path.join(out, "samples.jsonl");
fs.writeFileSync(rawFile, "", { flag: "wx" });

function withoutTail(messages) {
  const { stable, tail } = requestView(messages, "openai-completions");
  if (!tail) return messages;
  if (stable.length < messages.length) return messages.slice(0, -1);
  const last = messages.at(-1);
  const content = stable.at(-1).content;
  return messages.with(-1, {
    ...last, content: Array.isArray(content) ? last.content.slice(0, content.length) : content,
  });
}

const telemetry = /\[turn \d+ \| last request input [^\]]+\]/g;
const toolScenario = scenario => scenario === "tools" || scenario === "tool-output";
let plan;
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = Buffer.concat(chunks);
  const at = performance.now();
  const body = JSON.parse(request);
  const index = plan.bodies.length;
  plan.bodies.push({ body, at, bytes: request.length });
  const tool = toolScenario(plan.scenario) && index % 4 !== 3;
  const chunk = (delta, finish_reason, usage) => `data: ${JSON.stringify({
    id: `cmpl-bench-${index}`, object: "chat.completion.chunk", created: 1, model: "bench",
    choices: [{ index: 0, delta, finish_reason }], usage,
  })}\n\n`;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(chunk({ role: "assistant", content: tool ? null : "ok" }, null) +
    (tool ? chunk({ tool_calls: [{ id: `call_${index}`, type: "function", index: 0,
      function: { name: "bash", arguments: JSON.stringify({ command: plan.scenario === "tool-output" ? "seq 1 1900" : "printf 'bench output\\n'" }) } }] }, null) : "") +
    chunk({}, tool ? "tool_calls" : "stop", { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }) +
    "data: [DONE]\n\n");
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
fs.writeFileSync(path.join(out, "environment.json"), JSON.stringify({
  at: new Date().toISOString(), args: values, sdk, node: process.version,
  sdkVersion: JSON.parse(fs.readFileSync(path.join(path.dirname(sdk), "..", "package.json"), "utf8")).version,
  sdkIndexSHA256: sha(fs.readFileSync(sdk)), platform: os.platform(), arch: os.arch(), hostname: os.hostname(),
  release: os.release(), cpu: os.cpus()[0]?.model, nCPU: os.availableParallelism(), loadavg: os.loadavg(),
  ram: os.totalmem(), scratch, scratchFsType: fs.statfsSync(scratch).type, sources: Object.fromEntries(Object.entries(fullVariants).filter(([, entry]) => entry)
    .map(([variant, entry]) => [variant, { entry, sha256: digestExtension(entry) }])),
}, null, 2));

async function runSample(scenario, variant, repetition, trace = scenario === "trace") {
  plan = { scenario, bodies: [] };
  const tag = `${scenario}-${variant}-${repetition}`;
  const dir = fs.mkdtempSync(path.join(scratch, "shepi-bench-"));
  const config = { sdk, baseUrl, scenario, trace, dir, turns, extension: fullVariants[variant] };
  const args = [
    ...(values.profiles && repetition === 0 ? ["--cpu-prof", `--cpu-prof-dir=${out}`, `--cpu-prof-name=${tag}.cpuprofile`] : []),
    fileURLToPath(new URL("bench-worker.mjs", import.meta.url)), JSON.stringify(config),
  ];
  const loadBefore = os.loadavg();
  const start = performance.now();
  const child = spawn(process.execPath, args, { cwd: dir, env: {
    PATH: process.env.PATH, HOME: dir, TMPDIR: dir, XDG_CONFIG_HOME: dir, XDG_RUNTIME_DIR: dir,
    XDG_CACHE_HOME: dir, XDG_STATE_HOME: dir, PI_CODING_AGENT_DIR: path.join(dir, "agent"),
  } });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 120_000);
  const [code, signal] = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (...exit) => resolve(exit));
  }).finally(() => clearTimeout(timeout));
  const elapsed = performance.now() - start;
  const loadAfter = os.loadavg();
  const all = plan.bodies;
  const saveBodies = () => fs.writeFileSync(path.join(out, tag + ".json.gz"), gzipSync(JSON.stringify(all)));
  try {
    assert.equal(code, 0, stderr || stdout || signal);
    const metrics = JSON.parse(stdout);
    assert.equal(all.length, turns * (toolScenario(scenario) ? 4 : 1));
    let prior;
    const stable = all.map(({ body }) => ({ ...body, messages: withoutTail(body.messages) }));
    const messageSets = stable.map((body, i) => {
      assert.deepEqual(body.tools.map(t => t.function.name), ["bash"]);
      const messages = body.messages.filter(m => m.role !== "system" && m.role !== "developer");
      assert.ok(JSON.stringify(messages).includes(`${scenario}-round-${Math.floor(i / (toolScenario(scenario) ? 4 : 1))}`));
      if (toolScenario(scenario)) {
        const calls = messages.flatMap(m => (m.tool_calls ?? []).map(c => c.id));
        assert.deepEqual(messages.filter(m => m.role === "tool").map(m => m.tool_call_id), calls);
      }
      if (scenario === "image") assert.equal(messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
        .filter(c => c.type === "image_url").length, i + 1);
      if (scenario === "edits" && i > 0) assert.ok(!JSON.stringify(messages).includes(`remove-me-${i - 1}`));
      if (prior && scenario !== "edits") assert.deepEqual(messages.slice(0, prior.length), prior, "historical request prefix changed");
      prior = messages;
      return messages;
    });
    const strip = text => text.replace(new RegExp("(?:\\n)?" + telemetry.source, "g"), "");
    const normalized = JSON.stringify(messageSets.map(messages => messages.map(m => ({
      ...m,
      ...(typeof m.content === "string" ? { content: strip(m.content) } :
        Array.isArray(m.content) ? { content: m.content.map(block => block.type === "text"
          ? { ...block, text: strip(block.text) } : block).filter(block => block.type !== "text" || block.text !== "") } : {}),
    }))));
    const comparable = stable.map(body => {
      if (!values["pair-prompt"] || variant !== "candidate") return body;
      const change = "Keep each assistant’s toolCall blocks paired with immediately following toolResult rows by id and name. When trimming, remove both sides together. Never replay a command because its result is missing.";
      const messages = body.messages.map(m => m.role === "system" || m.role === "developer"
        ? { ...m, content: m.content.replace(change, "Keep tool calls paired with their results.") } : m);
      return { ...body, messages };
    });
    const wireDigest = sha(JSON.stringify(comparable)
      .replaceAll(dir, "<bench-root>").replace(/elapsed \d+s/g, "elapsed <time>"));
    const transcriptBytes = fs.statSync(path.join(dir, "transcript.json"), { throwIfNoEntry: false })?.size ?? 0;
    if (values.bodies && repetition === 0) saveBodies();
    return { tag, scenario, variant, repetition, elapsed, loadBefore, loadAfter, firstRequestMs: all[0].at - start,
      finalRequestBytes: all.at(-1).bytes, transcriptBytes, messageDigest: sha(normalized), wireDigest, ...metrics };
  } catch (err) {
    if (values.bodies) saveBodies();
    return { tag, scenario, variant, repetition, elapsed, loadBefore, loadAfter, code, signal, stderr, stdout, error: String(err), requests: all.length };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const samples = [];
try {
  for (const scenario of values.scenarios.split(",")) {
    assert(["short", "long", "large", "tools", "tool-output", "image", "edits", "trace"].includes(scenario));
    const capable = variants.filter(v => !(scenario === "edits" && v === "native"));
    for (let r = 0; r < runs; r++) {
      // Rotate order and reverse it after a full rotation to balance position effects.
      const offset = r % capable.length;
      const order = [...capable.slice(offset), ...capable.slice(0, offset)];
      if (Math.floor(r / capable.length) % 2) order.reverse();
      for (const variant of order) {
        const sample = await runSample(scenario, variant, r);
        samples.push(sample);
        fs.appendFileSync(rawFile, JSON.stringify(sample) + "\n");
        console.error(sample.tag, sample.error ?? Math.round(sample.elapsed) + "ms");
      }
    }
  }
} finally {
  server.close();
}
const quantiles = numbers => {
  const sorted = [...numbers].sort((a, b) => a - b);
  return Object.fromEntries([0, 50, 95, 99, 100].map(p => ["p" + p, sorted[Math.max(0, Math.ceil(p / 100 * sorted.length) - 1)]]));
};
const summary = [];
for (const scenario of new Set(samples.map(s => s.scenario))) {
  const successful = samples.filter(s => s.scenario === scenario && !s.error);
  const sameMessages = new Set(successful.map(s => s.messageDigest)).size === 1;
  const sameExtensionWire = new Set(successful.filter(s => s.variant !== "native").map(s => s.wireDigest)).size <= 1;
  for (const variant of variants) {
    const all = samples.filter(s => s.scenario === scenario && s.variant === variant);
    if (!all.length) continue;
    const good = all.filter(s => !s.error);
    summary.push({
      scenario, variant, n: good.length, failures: all.length - good.length, sameMessages, sameExtensionWire,
      firstRequestMs: quantiles(good.map(s => s.firstRequestMs)),
      warmTurnMs: quantiles(good.flatMap(s => s.turns.slice(1).map(t => t.ms))),
      warmCPUUs: quantiles(good.flatMap(s => s.turns.slice(1).map(t => t.cpuUs.user + t.cpuUs.system))),
      reloadMs: quantiles(good.map(s => s.reload.ms)), peakRSSKiB: quantiles(good.map(s => s.peakRSSKiB)),
      finalRequestBytes: quantiles(good.map(s => s.finalRequestBytes)),
    });
  }
}
fs.writeFileSync(path.join(out, "summary.json"), JSON.stringify(summary, null, 2));
process.exitCode = samples.some(s => s.error) || summary.some(s => !s.sameMessages || !s.sameExtensionWire) ? 1 : 0;
