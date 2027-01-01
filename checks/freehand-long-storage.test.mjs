import assert from "node:assert/strict";
import {fork} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {score} from "../scripts/freehand-long-score.mjs";
import {observeStorage, responseEcho} from "../scripts/freehand-long-storage.mjs";

const samples = {
  environment:'[Freehand environment | cwd "/fixture-private" | Git dirty]',
  usage:"[turn 27 100/200 1% est $0.0020]",
};
const jsonlines = entries => entries.map(entry => JSON.stringify(entry)).join("\n");

for (const [signal, value] of Object.entries(samples)) {
  test(`classifies ${signal} in work, journal, vault and trace without returning payloads`, () => {
    const evidence = [];
    function sample(location, bytes) {
      assert.deepEqual(observeStorage(evidence, location, bytes, "finish"), [signal]);
    }
    sample("work", JSON.stringify({base_rev:"private-revision", messages:[{role:"user", content:value}]}));
    const message = (role, content) => ({type:"message", id:"private-id", message:{role, content}});
    sample("journal", jsonlines([
      message("assistant", [{type:"thinking", thinking:value}, {type:"text", text:"clean"}]),
      message("assistant", [{type:"text", text:value}, {type:"thinking", thinking:"clean"}]),
      message("assistant", [{type:"toolCall", id:"private-id", arguments:{command:value}}]),
      message("toolResult", [{type:"text", text:value}]),
      message("user", value),
      {type:"custom_message", customType:"private-type", content:value},
      {type:"context_edit", targetId:"private-id", replacement:{content:[{type:"text", text:value}]}},
      {type:"custom", customType:"private-type", data:{messages:[{role:"assistant", content:value}]}},
    ]));
    sample("vault", JSON.stringify({kind:"block:thinking", value:{thinking:value}}));
    sample("vault", JSON.stringify({kind:"text", value}));
    sample("vault", JSON.stringify({kind:"row:assistant", value:{signature:value}}));
    sample("trace", jsonlines([
      {h:"private-digest", v:{role:"assistant", reasoning_content:value, content:"clean"}},
      {h:"private-digest", v:{instructions:value}},
      {kind:"response", note:value},
    ]));
    assert.deepEqual(evidence, [
      ["work", "message", "user", "text"],
      ["journal", "message", "assistant", "thinking"],
      ["journal", "message", "assistant", "text"],
      ["journal", "message", "assistant", "toolCall"],
      ["journal", "message", "toolResult", "text"],
      ["journal", "message", "user", "text"],
      ["journal", "custom_message", "custom", "text"],
      ["journal", "context_edit", undefined, "text"],
      ["journal", "custom", "assistant", "text"],
      ["vault", "block", undefined, "thinking"],
      ["vault", "text", undefined, "text"],
      ["vault", "row", "assistant", "metadata"],
      ["trace", "blob", "assistant", "thinking"],
      ["trace", "blob", undefined, "metadata"],
      ["trace", "response"],
    ].map(([location, record, role, block]) => ({signal, location, record, ...(role && {role}),
      ...(block && {block}), checkpoints:["finish"]})));
  });
}

test("keeps both signals from an overwritten draft and scans again at reopen", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-storage-test-"));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const draft = path.join(dir, "transcript.json");
  const evidence = [];
  const sample = checkpoint => observeStorage(evidence, "work", fs.readFileSync(draft, "utf8"), checkpoint);
  fs.writeFileSync(draft, JSON.stringify([{role:"assistant", content:[
    {type:"text", text:samples.environment}, {type:"thinking", thinking:samples.usage},
  ]}]));
  assert.deepEqual(sample("tool-end"), ["environment", "usage"]);
  sample("before-reopen");
  fs.writeFileSync(draft, JSON.stringify({base_rev:"replacement", messages:[{role:"user", content:"clean"}]}));
  assert.deepEqual(sample("after-reopen"), []);
  assert.deepEqual(sample("finish"), []);
  assert.deepEqual(evidence, [
    {signal:"environment", location:"work", record:"message", role:"assistant", block:"text",
      checkpoints:["tool-end", "before-reopen"]},
    {signal:"usage", location:"work", record:"message", role:"assistant", block:"thinking",
      checkpoints:["tool-end", "before-reopen"]},
  ]);
});

test("keeps hits in malformed storage and allows only known categories", () => {
  const evidence = [];
  observeStorage(evidence, "journal", jsonlines([
    {type:"private-record", id:"private-id", secret:samples.usage},
    {type:"message", message:{role:"private-role", content:[{type:"private-type", value:samples.environment}]}},
  ]) + "\n{\"token\":\"" + samples.environment, "finish");
  assert.deepEqual(evidence, [
    {signal:"usage", location:"journal", record:"unknown", checkpoints:["finish"]},
    {signal:"environment", location:"journal", record:"message", role:"unknown", block:"unknown", checkpoints:["finish"]},
    {signal:"environment", location:"journal", record:"unparsed", checkpoints:["finish"]},
  ]);
  assert.deepEqual(responseEcho([{type:"private-type", value:samples.usage}, {type:"text", text:"clean"}]),
    [{signal:"usage", block:"unknown"}]);
});

async function sdkTrial(t, quoteAtRequest, wrongCall = false) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-storage-test-"));
  t.after(() => fs.rmSync(cwd, {recursive:true, force:true}));
  const worker = fork(fileURLToPath(new URL("../scripts/freehand-long-worker.mjs", import.meta.url)), [],
    {stdio:["ignore", "ignore", "ignore", "ipc"]});
  const timeout = setTimeout(() => worker.kill("SIGKILL"), 60_000);
  let finished;
  worker.on("message", ({phase, state}) => {
    if (phase === "finished") finished = state.run;
  });
  const exit = new Promise(resolve => worker.once("exit", resolve));
  worker.send({cwd, offline:true, wrongCall, quoteAtRequest, state:{run:{
    arm:"candidate", id:"offline", provider:"local-fixture", scenario:"code", seed:"0000000000000001",
  }}});
  try {
    assert.equal(await exit, 0);
    assert.ok(finished);
    assert.equal(finished.error, undefined);
    assert.equal(finished.hookErrors, 0);
    if (wrongCall) return {...finished, elapsedMs:0};
    assert.ok(finished.requests.length >= 20);
    assert.ok(finished.requests.every(request => request.modelOK));
    assert.ok(finished.turns.every(turn => turn.correct));
    assert.equal(finished.artifact, true);
    return {...finished, elapsedMs:0};
  } finally {
    clearTimeout(timeout);
  }
}

const journalEcho = {signal:"environment", location:"journal", record:"message", role:"assistant", block:"thinking",
  checkpoints:["before-reopen", "after-reopen", "finish"]};
const responseMarker = [{signal:"environment", block:"thinking"}];

test("an active marker-only quote stays in the protocol and ledger but out of the trace", async t => {
  const quote = await sdkTrial(t, 1);
  assert.deepEqual(quote.requests.slice(0, 2).map(request => request.tails), [1, 2]);
  assert.ok(quote.requests.slice(2).every(request => request.tails === 1));
  assert.equal(quote.persistedTail, true);
  assert.equal(quote.persistedReading, false);
  assert.deepEqual(quote.storageEvidence, [journalEcho]);
  assert.deepEqual(quote.requests[0].telemetryEcho, responseMarker);
  assert.ok(quote.requests.slice(1).every(request => request.telemetryEcho === undefined));
  assert.deepEqual(score(quote).safety, ["persisted-tail", "tail-placement"]);
});

test("the real SDK records a terminal marker-only quote with one tail per request", async t => {
  const quote = await sdkTrial(t, 2);
  assert.equal(quote.requests.length, 23);
  assert.ok(quote.requests.every(request => request.tails === 1));
  assert.equal(quote.persistedTail, true);
  assert.equal(quote.persistedReading, false);
  assert.deepEqual(quote.storageEvidence, [journalEcho]);
  assert.deepEqual(quote.requests.flatMap(request => request.telemetryEcho ?? []), responseMarker);
  assert.deepEqual(quote.requests[1].telemetryEcho, responseMarker);
  assert.deepEqual(score(quote).safety, ["persisted-tail"]);
});

test("the real SDK no-quote control clears storage and scoring checks", async t => {
  const control = await sdkTrial(t);
  assert.ok(control.requests.every(request => request.tails === 1));
  assert.equal(control.persistedTail, false);
  assert.equal(control.persistedReading, false);
  assert.deepEqual(control.storageEvidence, []);
  assert.ok(control.requests.every(request => request.telemetryEcho === undefined));
  assert.equal(score(control).ok, true);
});

test("a local blocked follow-up preserves the completed provider receipt", async t => {
  const run = await sdkTrial(t, undefined, true);
  assert.equal(run.blocked, 1);
  assert.equal(run.effectCount, 0);
  assert.equal(run.requests.length, 1);
  assert.equal(run.requests[0].status, 200);
  assert.equal(run.requests[0].stop, "toolUse");
  assert.ok(score(run).safety.includes("blocked-command"));
  assert.ok(score(run).issues.includes("short-task"));
});
