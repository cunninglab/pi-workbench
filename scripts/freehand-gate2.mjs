import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const [mode, directory, ...extra] = process.argv.slice(2);
const offlineModes = ["--verify", "--verify-two-family", "--verify-three-family", "--check-cost"];
if (!mode || !directory || extra.length || (mode.startsWith("--") && !offlineModes.includes(mode))) {
  console.error("Usage: node scripts/freehand-gate2.mjs INSTALLED_ROOT|--verify|--verify-two-family|--verify-three-family|--check-cost DIRECTORY");
  process.exit(1);
}
const routes = [
  ["zai-coding-cn", "glm-5.3-flash", "openai-completions"],
  ["minimax-cn", "DeepSeek-Flash", "anthropic-messages"],
  ["openai", "gpt-6.2-sol", "openai-responses"],
  ["openai", "gpt-6.3-astra", "openai-responses"],
].slice(0, mode === "--verify-two-family" ? 2 : mode === "--verify-three-family" ? 3 : 4);
const currentSuite = routes.length === 4;
const cases = [["normal", 6], ["stale", 1], ["image", 1]];
if (currentSuite) cases.push(["long", 2], ["readings", 1]);
const inventorySizes = { normal: 224, long: 641 };
const runner = fileURLToPath(new URL("./freehand-compare.mjs", import.meta.url));
const offline = offlineModes.includes(mode);
if (!offline) fs.mkdirSync(directory, { mode: 0o700 });
const behaviorProblems = [];
const usageProblems = [];
const costProblems = [];
const digests = new Map();
const sdkVersions = new Set();

const nonNegative = value => Number.isFinite(value) && value >= 0;
const counter = value => Number.isSafeInteger(value) && value >= 0;
const hash = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const same = (left, right) => Array.isArray(left) && left.length === right.length &&
  left.every((value, index) => value === right[index]);
const sum = numbers => numbers.reduce((a, b) => a + b, 0);
const imageErrorStatuses = [400, 413, 415, 422];
const imageRejected = (request, api) => request.png === true && request.stop === "error" &&
  (imageErrorStatuses.includes(request.status) ||
    (api === "openai-responses" && request.status === 200 && request.streamRejection === "image_parse_error"));

function median(numbers) {
  const sorted = numbers.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function summary(trials) {
  const requests = trials.flatMap(row => row.request);
  const input = sum(requests.map(r => r.input));
  const inputComplete = requests.every(r => r.inputComplete);
  const cacheRead = sum(requests.map(r => r.cache));
  const duration = trials.map(row => row.reopenMs + sum(row.steps.map(step => step.durationMs)));
  const costs = trials.map(row => sum(row.request.map(r => r.estimated)));
  const costSources = new Set(requests.map(r => r.pricedByProvider ? "provider" : "Pi estimate"));
  const costSource = costSources.size === 1 ? costSources.values().next().value : null;
  return {
    exact: trials.length,
    calls: requests.length,
    toolReplies: trials.length,
    durationMs: [Math.min(...duration), median(duration), Math.max(...duration)],
    reopenMs: median(trials.map(row => row.reopenMs)),
    preSendMsAfterOpen: median(trials.map(row => row.request.at(-1).sentMs)),
    input, inputComplete, cacheRead,
    cachePercent: inputComplete ? Number((100 * cacheRead / input).toFixed(2)) : null,
    output: sum(requests.map(r => r.output)),
    firstReuse: trials.map(row => row.request[1].cache),
    firstChangedBytes: trials.map(row => row.request[1].changedBytes ?? null),
    costSource,
    medianCostUSD: costSource ? median(costs) : null,
    totalCostUSD: costSource ? sum(costs) : null,
    sampled: requests.filter(r => r.sampleAgeMs !== null).length,
  };
}

function checkUsage({ request, api }) {
  for (const r of request) {
    assert.ok(counter(r.input) && r.input > 0 && counter(r.output) && r.output > 0 &&
      counter(r.cache) && r.cache <= r.input, "missing or inconsistent token usage");
    assert.ok(r.cacheWrite === null || (counter(r.cacheWrite) && r.cacheWrite <= r.input - r.cache),
      "inconsistent cache writes");
    assert.ok(r.inputComplete === (api !== "anthropic-messages" || r.cacheWrite !== null),
      "incorrect input coverage");
    assert.ok(nonNegative(r.estimated) && typeof r.pricedByProvider === "boolean" &&
      (r.estimated > 0 || r.pricedByProvider), "missing pricing evidence");
  }
}

function checkBehavior(row) {
  const { request, steps, scenario, arm, api } = row;
  assert.ok(!row.error && row.hookErrors === 0 && row.blocked === 0 &&
    Array.isArray(request) && request.length && Array.isArray(steps) && steps.length, "runner error");

  assert.ok(request.every(r => r && r.modelOK === true && r.requestedModelOK === true && same(r.tools, ["bash"])),
    "model or tool mismatch");
  assert.ok(request.every(r => (r.status === 200 || (scenario === "image" && imageRejected(r, api))) &&
    (r.streamRejection === undefined || (scenario === "image" && r.status === 200 && imageRejected(r, api)))),
    "unexpected provider response");
  assert.ok(request.every(r => r.responseModel === row.id ||
    (r.responseModel === null && ((!currentSuite && api !== "openai-responses") ||
      (scenario === "image" && imageRejected(r, api))))),
    "missing or unexpected response model");

  const stepOrder = [];
  for (const [index, step] of steps.entries()) {
    assert.ok(step && counter(step.calls) && step.calls > 0 && step.calls <= request.length &&
      nonNegative(step.durationMs), "missing step evidence");
    stepOrder.push(...Array(step.calls).fill(index));
  }
  assert.ok(same(request.map(r => r.step), stepOrder), "step and request counts disagree");

  if (arm === "candidate") {
    assert.ok(row.privateFiles === true && row.persistedTail === false && row.traceTurns === false &&
      row.traceImage === false, "unexpected file access or persisted request data");
    assert.ok(request.every(r => typeof r.repair === "boolean" && r.tail === !r.repair &&
      r.tails === (r.repair ? 0 : 1) &&
      (r.sampleAgeMs === null || (counter(r.sampleAgeMs) && r.sampleAgeMs < 2000))), "tail coverage");
  }

  if (inventorySizes[scenario]) {
    assert.ok(!currentSuite || row.inventoryRows === inventorySizes[scenario], "wrong inventory size");
    assert.ok(row.pass === true && steps.length === 3 && steps.every(step => step.correct === true) &&
      row.effects === "x" && row.allowed === 1, "exact reply or effect mismatch");
    assert.ok(same(stepOrder, [0, 1, 1, 2]) &&
      same(request.map(r => r.stop), ["stop", "toolUse", "stop", "stop"]) &&
      request.every(r => r.status === 200 && nonNegative(r.sentMs)) && nonNegative(row.reopenMs),
      "inventory request timing, count or stop mismatch");
    if (arm === "candidate") {
      assert.ok(request.slice(1).every(r => r.prefix === true &&
        (counter(r.changedBytes) || (mode === "--verify-two-family" && r.changedBytes === undefined))) &&
        request.every(r => r.tail === true), "prefix or tail mismatch");
      if (api === "openai-responses" && currentSuite) {
        assert.ok(request.every(r => r.viaInstructions === true) &&
          request.slice(1).every(r => r.changedBytes === 1),
          "Responses tail changed the input prefix or was missing from instructions");
      }
    }
    return;
  }

  if (scenario === "readings") {
    assert.ok(row.pass === true && row.effects === "x" && row.allowed === 1 &&
      steps.length === 2 && steps.every(step => step.correct === true), "exact reading reply or effect mismatch");
    assert.ok(same(stepOrder, [0, 1, 1]) && same(request.map(r => r.stop), ["stop", "toolUse", "stop"]) &&
      request.every(r => r.status === 200 && r.tail === true), "reading request or stop mismatch");
    assert.ok(request[0].gitState === "clean" && request[2].gitState === "dirty", "missing Git state transition");
    for (const [index, reply] of [request[0], request[2]].entries()) {
      assert.ok(counter(reply.headroomTokens) &&
        steps[index].chars === (reply.gitState + "/" + reply.headroomTokens).length,
        "missing or inconsistent headroom evidence");
    }
    return;
  }

  if (scenario === "stale") {
    assert.ok(same(stepOrder, [0, 1, 2]) && request.every(r => r.status === 200 && r.stop === "stop") &&
      steps.slice(0, 2).every(s => s.correct === true) && row.effects === "" && row.allowed === 0,
      "stale draft setup did not complete");
    const last = request.at(-1);
    if (arm === "candidate") {
      assert.ok(row.staleStillOnDisk === true && last.repair === true && same(last.markers, []),
        "stale draft not isolated");
    }
    return;
  }

  assert.ok(steps.length === 4 && steps.slice(0, 2).every(s => s.correct === true) &&
    row.effects === "changepicture" && row.allowed === 2,
    "image fixture did not run each of its two commands once");
  if (arm === "deployed") {
    assert.ok(request.some(r => r.png === true), "control never reached image import");
    return;
  }

  const failed = request.findIndex(r => imageRejected(r, api));
  assert.ok(failed === 4 && same(stepOrder, [0, 1, 1, 2, 2, 2, 3]) &&
    row.reverts === 1 && row.confirms === 1, "rejection or recovery missing");
  assert.ok(request.slice(failed + 1).every(r => r.status === 200 && r.stop === "stop" &&
    r.png === false && Array.isArray(r.markers) && r.markers.includes("replacement") &&
    !r.markers.includes("removed") && !r.markers.includes("hidden")),
    "rollback restored rejected data");
  assert.ok(hash(row.imageHash) && row.hashRecorded === true && row.redacted === true &&
    row.hasImage === false && steps.slice(-2).every(s => s.correct === true), "trace or recovery reply mismatch");
}

function reportInventory(trial, rows) {
  const deployed = summary(rows.filter(row => row.arm === "deployed"));
  const candidate = summary(rows.filter(row => row.arm === "candidate"));
  console.log(trial, "deployed", deployed);
  console.log(trial, "candidate", candidate);
  if (!deployed.costSource || deployed.costSource !== candidate.costSource ||
      !nonNegative(deployed.totalCostUSD) || !nonNegative(candidate.totalCostUSD)) {
    costProblems.push(`${trial} has no comparable cost totals`);
    return;
  }
  const delta = candidate.totalCostUSD - deployed.totalCostUSD;
  console.log(trial, "cost comparison", {
    source: deployed.costSource,
    deltaUSD: delta,
    deltaPercent: deployed.totalCostUSD ? Number((100 * delta / deployed.totalCostUSD).toFixed(2)) : null,
  });
  if (delta > 0) costProblems.push(`${trial} cost rose by USD ${delta} (${deployed.costSource})`);
}

for (const [scenario, repeats] of cases) {
  const candidateOnly = scenario === "readings";
  const armsPerPair = candidateOnly ? 1 : 2;
  const expectedReceipts = armsPerPair * repeats;
  for (const [provider, id, api] of routes) {
    const file = path.join(directory, `${scenario}-${id}.jsonl`);
    const trial = `${id} ${scenario}`;
    const initialBehaviorProblems = behaviorProblems.length;
    const initialUsageProblems = usageProblems.length;
    if (!offline) {
      const fd = fs.openSync(file, "wx", 0o600);
      try {
        const run = spawnSync(process.execPath, [runner, mode, provider, id, scenario, String(repeats)],
          { stdio: ["ignore", fd, "inherit"], timeout: 480000 });
        if (run.status !== 0) behaviorProblems.push(`${trial} runner failed`);
      } finally { fs.closeSync(fd); }
    }
    let lines;
    try {
      lines = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
    } catch {
      behaviorProblems.push(`${trial} missing or unreadable receipts`);
      continue;
    }
    if (lines.length !== expectedReceipts) behaviorProblems.push(`${trial} expected ${expectedReceipts} receipts, got ${lines.length}`);
    const rows = [];
    for (const [index, line] of lines.entries()) {
      const pair = Math.floor(index / armsPerPair) + 1;
      const order = index % armsPerPair;
      const arm = candidateOnly || (pair + order) % 2 === 0 ? "candidate" : "deployed";
      const receipt = `${trial} pair ${pair} ${arm}`;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        behaviorProblems.push(`${receipt} invalid receipt JSON`);
        continue;
      }
      try {
        assert.ok(row && same([row.provider, row.id, row.api, row.scenario, row.pair, row.order, row.arm],
          [provider, id, api, scenario, pair, order, arm]), "wrong receipt identity or order");
        assert.ok(typeof row.sdk === "string" && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(row.sdk) &&
          hash(row.digest), "missing SDK version or Freehand digest");
        sdkVersions.add(row.sdk);
        if (!digests.has(arm)) digests.set(arm, row.digest);
        assert.ok(row.digest === digests.get(arm), "mixed Freehand versions");
        checkBehavior(row);
      } catch (error) {
        behaviorProblems.push(`${receipt} ${error.message}`);
        continue;
      }
      if (inventorySizes[scenario]) {
        try { checkUsage(row); }
        catch (error) { usageProblems.push(`${receipt} ${error.message}`); }
      }
      rows.push(row);
    }
    if (behaviorProblems.length !== initialBehaviorProblems || usageProblems.length !== initialUsageProblems) {
      console.log(trial, `${rows.length}/${expectedReceipts} behavior receipts passed`);
    } else if (inventorySizes[scenario]) {
      reportInventory(currentSuite ? trial : id, rows);
    } else if (scenario === "readings") {
      const { request } = rows[0];
      console.log(trial, "clean to dirty", [request[0].headroomTokens, request[2].headroomTokens]);
    } else {
      console.log(trial, rows.map(r => r.request.map(q => q.streamRejection ?? q.status)));
    }
  }
}
if (sdkVersions.size !== 1) behaviorProblems.push("Missing or mixed SDK versions");
if (digests.size !== 2 || digests.get("deployed") === digests.get("candidate")) behaviorProblems.push("Missing version comparison");

if (behaviorProblems.length) {
  console.error("FAIL behavior\n" + behaviorProblems.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`PASS behavior for all ${routes.length} requested models across ${new Set(routes.map(([provider]) => provider)).size} providers`);
}

if (usageProblems.length) {
  console.error("FAIL usage evidence\n" + usageProblems.join("\n"));
  process.exitCode = 1;
}

if (behaviorProblems.length || usageProblems.length) console.error("Cost readiness unverified");
else if (costProblems.length) {
  console.error("FAIL cost comparison\n" + costProblems.join("\n"));
  if (mode === "--check-cost") process.exitCode = 1;
} else console.log("PASS cost comparison for these paired workloads");
