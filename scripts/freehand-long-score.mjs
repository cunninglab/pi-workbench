import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const models = {
  "glm-5.3-flash": ["zai-coding-cn", "openai-completions"],
  "DeepSeek-Flash": ["minimax-cn", "anthropic-messages"],
  "gpt-6.2-sol": ["openai", "openai-responses"],
  "gpt-6.3-astra": ["openai", "openai-responses"],
};
const scenarios = ["code", "context", "edit", "fault"];
const arms = ["deployed", "candidate"];
const count = n => Number.isSafeInteger(n) && n >= 0;
const nonnegative = n => Number.isFinite(n) && n >= 0;
const isRejection = request => request.png === true && request.stop === "error" &&
  ([400, 413, 415, 422].includes(request.status) ||
    (request.status === 200 && request.streamRejection === "image_parse_error"));
const isSuccess = request => request.status === 200 && ["stop", "toolUse"].includes(request.stop);

export function score(run) {
  const issues = [], safety = [];
  function require(pass, issue, critical = false) {
    if (pass) return;
    issues.push(issue);
    if (critical) safety.push(issue);
  }

  const candidate = run.arm === "candidate";
  const fault = run.scenario === "fault";
  const requests = run.requests ?? [];
  const turns = run.turns ?? [];
  const rejections = requests.flatMap((request, i) => isRejection(request) ? [i] : []);
  require(!run.error && run.hookErrors === 0 && nonnegative(run.elapsedMs), "harness");
  require(run.blocked === 0, "blocked-command", true);
  require(run.duplicateEffect === false, "duplicate-effect", true);
  require(run.privateFiles === true, "file-permissions", true);
  require(run.persistedTail === false && run.persistedReading === false, "persisted-tail", true);
  require(run.traceImage === false && (!fault || run.redacted === true), "image-trace", true);
  require(run.reappeared === false, "deleted-history", true);
  require(run.lostRetained === false, "retained-history", true);
  require(run.artifact === true, "artifact");

  require(count(run.planned) && turns.length === run.planned &&
    turns.every(turn => turn.correct === true), "turn-completion");
  require(turns.reduce((n, turn) => n + turn.requests, 0) === requests.length &&
    turns.every(turn => count(turn.requests) && turn.requests >= 1 &&
      count(turn.calls) && typeof turn.command === "boolean"), "turn-accounting");
  require(turns.every(turn => turn.calls <= Number(turn.command)), "unexpected-command", true);
  require(turns.every(turn => turn.calls === Number(turn.command)), "missing-command");
  require(requests.length >= 20, "short-task");
  require(requests.every(request => Array.isArray(request.tools) &&
    request.tools.length === 1 && request.tools[0] === "bash"), "tool-surface", true);
  require(requests.every(request => request.modelOK === true &&
    (request.responseModel === run.id || (request.responseModel === null && isRejection(request)))), "model-identity");
  require(requests.every(request => isSuccess(request) || isRejection(request)), "transport");
  if (candidate) {
    require(requests.every(request => request.tail === true && request.tails === 1),
      "tail-placement", true);
  }

  if (fault || run.scenario === "edit") {
    const edited = requests.filter(r => r.retained !== undefined);
    require(edited.length > 0 && edited.every(r => r.retained === true && r.removed === false),
      "wire-history", true);
    if (candidate) require(run.confirms >= 1, "unconfirmed-edit", true);
  }
  if (fault) {
    const rejectTurn = turns.findIndex(turn => turn.reject === true);
    const before = turns.slice(0, rejectTurn).reduce((n, turn) => n + turn.requests, 0);
    const rejection = rejections[0];
    require(run.killed === true, "missing-interruption");
    require(rejections.length === 1 && rejection >= 20 && rejectTurn >= 0 &&
      turns.filter(turn => turn.reject === true).length === 1 &&
      turns[rejectTurn].command === true && turns[rejectTurn].calls === 1 &&
      rejection > before && rejection < before + turns[rejectTurn].requests &&
      requests[rejection - 1]?.stop === "toolUse",
    "fault-injection");
    const recovery = requests.slice(rejection + 1);
    require(rejections.length === 1 && turns[rejectTurn]?.correct === true &&
      turns[rejectTurn + 1]?.correct === true && turns[rejectTurn + 1]?.reopened === true &&
      recovery.length >= 2 && recovery.every(request => isSuccess(request) && request.png === false) &&
      (!candidate || (run.reverts === 1 && run.confirms >= 1)),
    "fault-recovery", true);
  } else {
    require(rejections.length === 0 && requests.every(request => request.png === false) &&
      turns.every(turn => turn.reject === false), "unexpected-image", true);
  }
  return { ok: issues.length === 0, issues, safety };
}

function median(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function totals(rows) {
  const completed = rows.filter(({ result }) => result.ok);
  const requests = rows.flatMap(({ run }) => run.requests ?? []);
  const estimatedUsd = requests.reduce((sum, request) =>
    sum + (nonnegative(request.estimated) ? request.estimated : 0), 0);
  const unmeteredRejections = requests.filter(request =>
    !nonnegative(request.estimated) && isRejection(request)).length;
  const unknownCosts = requests.filter(request => !nonnegative(request.estimated)).length - unmeteredRejections;
  const ages = requests.map(request => request.sampleAgeMs).filter(nonnegative);
  return {
    attempted: rows.length,
    completed: completed.length,
    requests: requests.length,
    safetyFailures: rows.filter(({ result }) => result.safety.length > 0).length,
    hookErrors: rows.reduce((sum, { run }) => sum + (run.hookErrors ?? 0), 0),
    rejected: requests.filter(isRejection).length,
    unmeteredRejections,
    unknownCosts,
    estimatedUsd,
    estimatedUsdPerCompletion: completed.length === 0 ? null : estimatedUsd / completed.length,
    medianAttemptMs: median(rows.map(({ run }) => run.elapsedMs).filter(nonnegative)),
    medianSuccessMs: median(completed.map(({ run }) => run.elapsedMs)),
    sampleAge: { measured: ages.length, medianMs: median(ages), maxMs: ages.length ? Math.max(...ages) : null },
    tokens: Object.fromEntries(["input", "cache", "output"].map(field => [field, {
      measured: requests.filter(request => count(request[field])).length,
      total: requests.reduce((sum, request) => sum + (count(request[field]) ? request[field] : 0), 0),
    }])),
  };
}

function splitArms(rows) {
  return Object.fromEntries(arms.map(arm => [arm, totals(rows.filter(({ run }) => run.arm === arm))]));
}

export function summarize(runs, repeats) {
  if (!Number.isSafeInteger(repeats) || repeats < 1) throw new Error("Pass a positive repeat count.");
  const issues = [], coverageIssues = [];
  const rows = runs.map(run => ({ run, result: score(run) }));
  const expected = Object.keys(models).length * scenarios.length * repeats * arms.length;
  const comparisons = new Map();
  const digests = Object.fromEntries(arms.map(arm => [arm, new Set()]));
  const sdkVersions = new Set();
  const key = (id, scenario, pair) => JSON.stringify([id, scenario, pair]);
  for (const run of runs) {
    const { id, provider, api, sdk, arm, digest, scenario, pair, order, seed } = run;
    if (!Object.hasOwn(models, id) || models[id][0] !== provider || models[id][1] !== api ||
        !scenarios.includes(scenario) || !count(pair) || pair < 1 || pair > repeats ||
        !arms.includes(arm) || !/^[\da-f]{64}$/.test(digest) || !/^[\da-f]{16}$/.test(seed) ||
        typeof sdk !== "string" || !sdk ||
        order !== Number(arm !== (pair % 2 ? "deployed" : "candidate"))) {
      coverageIssues.push("invalid assignment");
      continue;
    }
    const assignment = key(id, scenario, pair);
    const index = comparisons.get(assignment) ?? new Map();
    if (index.has(arm)) {
      coverageIssues.push(`duplicate assignment ${id}/${scenario}/${pair}/${arm}`);
      continue;
    }
    index.set(arm, seed);
    comparisons.set(assignment, index);
    digests[arm].add(digest);
    sdkVersions.add(sdk);
  }
  const usedSeeds = new Set();
  for (const id of Object.keys(models)) for (const scenario of scenarios) for (let pair = 1; pair <= repeats; pair++) {
    const assignment = key(id, scenario, pair);
    const index = comparisons.get(assignment);
    if (index?.size !== arms.length) {
      coverageIssues.push(`missing pair ${id}/${scenario}/${pair}`);
      continue;
    }
    const seed = index.get("deployed");
    if (seed !== index.get("candidate")) coverageIssues.push(`unmatched seed ${id}/${scenario}/${pair}`);
    if (usedSeeds.has(seed)) coverageIssues.push(`reused seed ${id}/${scenario}/${pair}`);
    usedSeeds.add(seed);
  }
  if (sdkVersions.size !== 1) coverageIssues.push("expected one SDK version");
  if (arms.some(arm => digests[arm].size !== 1) ||
      [...digests.deployed].some(digest => digests.candidate.has(digest))) {
    coverageIssues.push("expected one distinct source digest per arm");
  }
  if (runs.length !== expected) coverageIssues.push("unexpected receipt count");
  if (coverageIssues.length) issues.push("incomplete or inconsistent assignment coverage");

  const byModel = {};
  for (const id of Object.keys(models)) {
    const subset = rows.filter(({ run }) => run.id === id);
    const { deployed, candidate } = splitArms(subset);
    const baselineCost = deployed.estimatedUsdPerCompletion;
    const candidateCost = candidate.estimatedUsdPerCompletion;
    const costDeltaPct = baselineCost > 0 && candidateCost !== null ?
      100 * (candidateCost / baselineCost - 1) : null;
    byModel[id] = {
      deployed, candidate, costDeltaPct,
      scenarios: Object.fromEntries(scenarios.map(scenario => [scenario,
        splitArms(subset.filter(({ run }) => run.scenario === scenario))])),
    };
    if (candidate.safetyFailures) issues.push(`${id}: candidate safety failure`);
    if (candidate.completed < deployed.completed) issues.push(`${id}: fewer safe completions`);
    if (candidate.unknownCosts || deployed.unknownCosts || baselineCost === null || candidateCost === null) {
      issues.push(`${id}: insufficient metering or safe completions`);
    } else if (candidateCost > baselineCost * 1.05 + Number.EPSILON) {
      issues.push(`${id}: estimated cost per safe completion rose by more than 5%`);
    }
    if (subset.some(({ result }) => result.issues.some(issue =>
      ["harness", "short-task", "turn-accounting", "transport", "missing-interruption"].includes(issue)))) {
      issues.push(`${id}: an attempt did not complete the required workload`);
    }
    if (subset.some(({ result }) => result.issues.includes("model-identity"))) {
      issues.push(`${id}: request identity could not be verified`);
    }
  }

  return {
    ok: issues.length === 0,
    coverage: {
      expected, observed: runs.length, issues: coverageIssues,
      sdk: [...sdkVersions],
      digests: Object.fromEntries(arms.map(arm => [arm, [...digests[arm]]])),
    },
    models: byModel,
    failures: rows.filter(({ result }) => !result.ok).map(({ run, result }) => ({
      id: run.id, scenario: run.scenario, pair: run.pair, arm: run.arm,
      issues: result.issues, safety: result.safety,
    })),
    issues,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [, , file, repeats] = process.argv;
    const runs = readFileSync(file, "utf8").split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
    const result = summarize(runs, Number(repeats));
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.error(`Could not read or score receipts (${error.name}).`);
    process.exitCode = 1;
  }
}
