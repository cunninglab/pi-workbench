import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("../scripts/freehand-gate2.mjs", import.meta.url));
const historical = name => fileURLToPath(new URL(`../docs/freehand-${name}-family/receipts`, import.meta.url));
const run = (mode, dir) => {
  const result = spawnSync(process.execPath, [script, mode, dir], { encoding: "utf8" });
  assert.ifError(result.error);
  return { status: result.status, output: result.stdout + result.stderr };
};
const safeFixture = (t, ...changes) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate2-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const save = (file, records) => {
    const edit = changes.find(change => change.file === file)?.edit;
    const edited = edit ? edit(structuredClone(records)) : records;
    fs.writeFileSync(path.join(dir, file), edited.map(row => JSON.stringify(row)).join("\n") + "\n");
  };
  const saveScenarios = (name, rows) => {
    save(name, rows);
    if (!name.startsWith("normal-")) return;
    save(name.replace("normal-", "long-"),
      rows.slice(0, 4).map(row => ({ ...row, scenario: "long", inventoryRows: 641 })));
    const reading = structuredClone(rows[1]);
    reading.scenario = "readings";
    reading.order = 0;
    reading.request = reading.request.slice(0, 3).map((request, i) => ({
      ...request, gitState: i === 2 ? "dirty" : "clean", headroomTokens: 45079 - i,
    }));
    reading.steps = reading.steps.slice(0, 2).map(step => ({ ...step, chars: 11 }));
    delete reading.inventoryRows;
    save(name.replace("normal-", "readings-"), [reading]);
  };
  for (const name of fs.readdirSync(historical("three"))) {
    if (name.startsWith("cache-")) continue;
    const rows = fs.readFileSync(path.join(historical("three"), name), "utf8").trim().split("\n").map(JSON.parse);
    for (const row of rows) for (const r of row.request) {
      if (r.stop !== "error") r.responseModel = row.id;
    }
    if (name.startsWith("normal-")) {
      for (const row of rows) {
        row.inventoryRows = 224;
        for (const [index, request] of row.request.entries()) {
          request.estimated = 0.001;
          if (row.api === "openai-responses" && row.arm === "candidate") {
            request.viaInstructions = true;
            if (index !== 0) request.changedBytes = 1;
          }
        }
      }
    }
    saveScenarios(name, rows);
    if (name.endsWith("gpt-6.2-sol.jsonl")) {
      const model = "gpt-6.3-astra";
      const astra = rows.map(row => ({
        ...row, id: model,
        request: row.request.map(r => ({ ...r, responseModel: r.responseModel ? model : null })),
      }));
      saveScenarios(name.replace("gpt-6.2-sol", model), astra);
    }
  }
  return dir;
};

test("historical receipts pass only in their corresponding subset modes", () => {
  for (const [name, count] of [["two", 2], ["three", 3]]) {
    const result = run(`--verify-${name}-family`, historical(name));
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, new RegExp(`PASS behavior for all ${count} requested models`));
  }
  const missing = run("--verify", historical("three"));
  assert.equal(missing.status, 1);
  assert.match(missing.output, /gpt-6\.3-astra normal missing or unreadable receipts/);
});

test("all four models must be present for the behavioral and cost gates", t => {
  const dir = safeFixture(t);
  const result = run("--check-cost", dir);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /PASS behavior for all 4 requested models across 3 providers/);
  assert.match(result.output, /PASS cost comparison/);
  assert.match(result.output, /gpt-6\.3-astra normal cost comparison/);
  assert.match(result.output, /gpt-6\.3-astra long cost comparison/);
  assert.match(result.output, /gpt-6\.3-astra readings clean to dirty/);
  assert.match(result.output, /totalCostUSD/);
});

test("an increase in a single model's estimate fails the separate cost gate", t => {
  const dir = safeFixture(t, {
    file: "normal-gpt-6.3-astra.jsonl",
    edit(rows) { rows[1].request[0].estimated = 0.0009; return rows; },
  }, {
    file: "long-gpt-6.3-astra.jsonl",
    edit(rows) { rows[1].request[0].estimated = 0.00105; return rows; },
  });
  const behavior = run("--verify", dir);
  assert.equal(behavior.status, 0, behavior.output);
  assert.match(behavior.output, /PASS behavior/);
  assert.match(behavior.output, /gpt-6\.3-astra long cost rose/);
  assert.doesNotMatch(behavior.output, /gpt-6\.3-astra normal cost rose/);
  const cost = run("--check-cost", dir);
  assert.equal(cost.status, 1);
  assert.match(cost.output, /FAIL cost comparison/);
});

for (const [name, file, edit, message] of [
  ["the installed arm did not do the task", "normal-glm-5.3-flash.jsonl",
    rows => { rows[0].steps[1].correct = false; return rows; }, /deployed exact reply or effect mismatch/],
  ["an Astra receipt reports a different model", "normal-gpt-6.3-astra.jsonl",
    rows => { rows[1].request[0].responseModel = "gpt-6.2-sol"; return rows; }, /unexpected response model/],
  ["the GLM stream has no model ID", "normal-glm-5.3-flash.jsonl",
    rows => { rows[1].request[0].responseModel = null; return rows; }, /missing or unexpected response model/],
  ["the Astra tail is misplaced", "normal-gpt-6.3-astra.jsonl",
    rows => { rows[1].request[0].viaInstructions = false; return rows; }, /missing from instructions/],
  ["the Sol input prefix changes in a continuation", "normal-gpt-6.2-sol.jsonl",
    rows => { rows[1].request[1].changedBytes = 50; return rows; }, /Responses tail changed the input prefix/],
  ["too few receipts", "normal-gpt-6.3-astra.jsonl",
    rows => rows.slice(0, -1), /expected 12 receipts, got 11/],
  ["the long run reuses standard-size inventory", "long-gpt-6.2-sol.jsonl",
    rows => { rows[1].inventoryRows = 224; return rows; }, /long pair 1 candidate wrong inventory size/],
  ["the long run omits one arm", "long-gpt-6.2-sol.jsonl",
    rows => rows.slice(0, -1), /long expected 4 receipts, got 3/],
  ["the candidate was rebuilt within the suite", "normal-gpt-6.3-astra.jsonl",
    rows => { rows[1].digest = "f".repeat(64); return rows; }, /mixed Freehand versions/],
  ["a receipt describes an aborted runner", "normal-gpt-6.3-astra.jsonl",
    rows => { rows[1].request = []; rows[1].error = "Error"; return rows; }, /runner error/],
  ["the cache counter is impossible", "normal-gpt-6.2-sol.jsonl",
    rows => { rows[1].request[0].cache = rows[1].request[0].input + 1; return rows; }, /inconsistent token usage/],
  ["the installed cost appears free without provider evidence", "normal-glm-5.3-flash.jsonl",
    rows => { rows[0].request[0].estimated = 0; return rows; }, /missing pricing evidence/],
  ["the costing bases differ", "normal-gpt-6.3-astra.jsonl",
    rows => { for (const row of rows.filter(r => r.arm === "candidate")) {
      for (const request of row.request) request.pricedByProvider = true;
    } return rows; }, /no comparable cost totals/],
  ["recovery skipped its exact final reply", "image-gpt-6.3-astra.jsonl",
    rows => { rows[1].steps.at(-1).correct = false; return rows; }, /trace or recovery reply mismatch/],
  ["repair stale receipts show one stale marker", "stale-DeepSeek-Flash.jsonl",
    rows => { rows[1].request.at(-1).markers = ["stale"]; return rows; }, /stale draft not isolated/],
  ["the readings receipt belongs to the installed arm", "readings-DeepSeek-Flash.jsonl",
    rows => { rows[0].arm = "deployed"; return rows; }, /wrong receipt identity or order/],
  ["the final Git reading is stale", "readings-DeepSeek-Flash.jsonl",
    rows => { rows[0].request[2].gitState = "clean"; return rows; }, /missing Git state transition/],
  ["a headroom reading was not captured", "readings-gpt-6.2-sol.jsonl",
    rows => { rows[0].request[2].headroomTokens = null; return rows; }, /missing or inconsistent headroom evidence/],
  ["the reading answer is not exact", "readings-gpt-6.2-sol.jsonl",
    rows => { rows[0].steps[1].correct = false; return rows; }, /exact reading reply or effect mismatch/],
  ["a readings receipt persists metadata", "readings-gpt-6.3-astra.jsonl",
    rows => { rows[0].persistedTail = true; return rows; }, /unexpected file access or persisted request data/],
]) {
  test(`gate handles ${name}`, t => {
    const dir = safeFixture(t, { file, edit });
    const result = run("--check-cost", dir);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, message);
    assert.doesNotMatch(result.output, /\n    at /);
  });
}

test("malformed JSON identifies the receipt without echoing its contents", t => {
  const dir = safeFixture(t);
  const file = path.join(dir, "normal-gpt-6.3-astra.jsonl");
  const rows = fs.readFileSync(file, "utf8").trim().split("\n");
  rows[1] = "private text from a broken receipt";
  fs.writeFileSync(file, rows.join("\n") + "\n");
  const result = run("--verify", dir);
  assert.equal(result.status, 1);
  assert.match(result.output, /gpt-6\.3-astra normal pair 1 candidate invalid receipt JSON/);
  assert.doesNotMatch(result.output, /private text/);
});
