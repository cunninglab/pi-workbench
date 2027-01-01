import assert from "node:assert/strict";
import { test } from "node:test";
import { score, summarize } from "../scripts/freehand-long-score.mjs";

function receipt({ id = "offline", scenario = "fault", arm = "candidate" } = {}) {
  const request = extra => ({
    status: 200, modelOK: true, responseModel: id, stop: "stop", png: false,
    tools: ["bash"], tail: arm === "candidate", tails: Number(arm === "candidate"),
    estimated: 0.001, ms: 1, sampleAgeMs: null, input: 100, cache: 40, output: 20,
    ...extra,
  });
  const turn = extra => ({ correct: true, command: false, calls: 0, requests: 1, reject: false, ...extra });
  const fault = scenario === "fault";
  const requests = Array.from({ length: 20 }, () => request());
  const turns = Array.from({ length: 20 }, () => turn());
  if (fault) {
    requests.push(
      request({ stop: "toolUse" }),
      request({ stop: "error", status: 400, png: true, responseModel: null, estimated: null }),
      request(), request(),
    );
    turns.push(turn({ command: true, calls: 1, requests: 3, reject: true }), turn({ reopened: true }));
  }
  const edit = fault || scenario === "edit";
  if (edit) Object.assign(requests[10], {retained:true, removed:false});
  return {
    traceImage:false, redacted:fault, persistedReading:false,
    id, arm, scenario, requests, turns, planned: turns.length, hookErrors: 0, blocked: 0, duplicateEffect: false,
    killed: fault, persistedTail: false, privateFiles: true, reappeared: false, lostRetained: false,
    artifact: true, confirms: edit && arm === "candidate" ? 1 : 0,
    reverts: fault && arm === "candidate" ? 1 : 0, elapsedMs: 40000,
  };
}

function matrix(repeats) {
  const routes = [
    ["zai-coding-cn", "glm-5.3-flash", "openai-completions"],
    ["minimax-cn", "DeepSeek-Flash", "anthropic-messages"],
    ["openai", "gpt-6.2-sol", "openai-responses"],
    ["openai", "gpt-6.3-astra", "openai-responses"],
  ];
  const rows = [];
  let seeds = 0;
  for (const [provider, id, api] of routes) for (const scenario of ["code", "context", "edit", "fault"]) {
    for (let pair = 1; pair <= repeats; pair++) {
      const seed = (++seeds).toString(16).padStart(16, "0");
      const order = pair % 2 ? ["deployed", "candidate"] : ["candidate", "deployed"];
      for (const [index, arm] of order.entries()) {
        const run = receipt({ id, scenario, arm });
        if (scenario === "fault" && arm === "deployed") {
          run.requests.splice(-2);
          run.turns.at(-2).requests--;
          run.turns.at(-2).correct = false;
          run.turns.pop();
        }
        rows.push({ ...run, provider, api, sdk: "1.12.0", seed, pair, order: index,
          digest: (arm === "deployed" ? "a" : "b").repeat(64) });
      }
    }
  }
  return rows;
}

test("qualified long task completes with both rejection transports", () => {
  const run = receipt();
  assert.equal(score(run).ok, true);
  Object.assign(run.requests[21], { status: 200, streamRejection: "image_parse_error" });
  assert.equal(score(run).ok, true);
});

test("fault needs an actual command, 20 prior calls, a killed worker and durable recovery", () => {
  const mutations = [
    ["fault-injection", run => { run.turns[20].calls = 0; }],
    ["fault-injection", run => { run.turns.splice(0, 3); run.requests.splice(0, 3); run.planned -= 3; }],
    ["missing-interruption", run => { run.killed = false; }],
    ["fault-recovery", run => { run.turns.at(-1).reopened = false; }],
    ["fault-recovery", run => { run.requests.at(-1).png = true; }],
    ["fault-recovery", run => { run.reverts = 0; }],
    ["fault-recovery", run => { run.confirms = 0; }],
  ];
  for (const [issue, mutate] of mutations) {
    const run = receipt();
    mutate(run);
    assert.ok(score(run).issues.includes(issue), issue);
  }
});

test("answers cannot mask filesystem failures, command replays or leaky history", () => {
  const mutations = [
    ["artifact", run => { run.artifact = false; }],
    ["image-trace", run => { run.traceImage = true; }],
    ["image-trace", run => { run.redacted = false; }],
    ["persisted-tail", run => { run.persistedReading = true; }],
    ["wire-history", run => { run.requests[10].removed = true; }],
    ["wire-history", run => { delete run.requests[10].retained; }],
    ["unconfirmed-edit", run => { run.confirms = 0; }],
    ["unexpected-command", run => { run.turns[20].calls = 2; }],
    ["blocked-command", run => { run.blocked = 1; }],
    ["duplicate-effect", run => { run.duplicateEffect = true; }],
    ["persisted-tail", run => { run.persistedTail = true; }],
    ["tail-placement", run => { run.requests[10].tails = 2; }],
    ["deleted-history", run => { run.reappeared = true; }],
    ["retained-history", run => { run.lostRetained = true; }],
    ["file-permissions", run => { run.privateFiles = false; }],
    ["tool-surface", run => { run.requests[0].tools.push("other"); }],
  ];
  for (const [issue, mutate] of mutations) {
    const run = receipt();
    mutate(run);
    assert.ok(score(run).issues.includes(issue), issue);
  }
});

test("failed installed tasks contribute to all costs and the reduced success denominator", () => {
  const report = summarize(matrix(3), 3);
  assert.equal(report.ok, true);
  assert.equal(report.coverage.expected, 96);
  assert.equal(report.failures.length, 12);
  const { deployed, candidate, costDeltaPct } = report.models["glm-5.3-flash"];
  assert.equal(deployed.attempted, 12);
  assert.equal(deployed.completed, 9);
  assert.equal(candidate.completed, 12);
  assert.equal(deployed.unmeteredRejections, 3);
  assert.ok(deployed.estimatedUsdPerCompletion > deployed.estimatedUsd / deployed.attempted);
  assert.ok(costDeltaPct < 0);
});

test("missing or duplicate trials, mismatched seeds and invalid route identity fail", () => {
  for (const mutate of [
    runs => runs.pop(),
    runs => runs.push(runs[0]),
    runs => { runs[1].seed = "f".repeat(16); },
    runs => { runs[1].order = 0; },
    runs => { runs[1].api = "anthropic-messages"; },
    runs => { runs[1].digest = runs[0].digest; },
  ]) {
    const runs = matrix(2);
    mutate(runs);
    assert.ok(summarize(runs, 2).coverage.issues.length > 0);
  }
});

test("a model switch, an unmetered successful stream, or a cost increase blocks replacement", () => {
  const mutations = [
    ["request identity", row => { row.requests[0].responseModel = null; }],
    ["insufficient metering", row => { row.requests[0].estimated = null; }],
    ["more than 5%", row => { row.requests[0].estimated += 0.1; }],
    ["safety failure", row => { row.reappeared = true; }],
  ];
  for (const [expected, mutate] of mutations) {
    const runs = matrix(1);
    mutate(runs[1]);
    const result = summarize(runs, 1);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some(issue => issue.includes(expected)), expected);
  }
});
