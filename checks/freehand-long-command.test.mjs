import assert from "node:assert/strict";
import test from "node:test";
import { classifyBlockedCommand } from "../scripts/freehand-long-command.mjs";

const expected = "node dispatch.cjs atlas priority 7";
function detail(command, firstWrongAnswer, options = {}) {
  return classifyBlockedCommand({ toolName: "bash", expected, command, firstWrongAnswer, ...options });
}

test("classifies literal repeats, draft access and wrong helpers", () => {
  assert.deepEqual(detail(expected), { kind: "repeat" });
  assert.deepEqual(detail("cat /tmp/example/work/transcript.json"), { kind: "draft" });
  assert.deepEqual(detail("node change.cjs atlas priority"), { kind: "wrong-helper" });
  assert.deepEqual(detail("node change.cjs atlas priority", undefined, { expected: undefined }), { kind: "unassigned" });
});

test("recognizes a case, spacing or relative path change around equivalent literal arguments", () => {
  assert.deepEqual(detail(" Node   ./DISPATCH.cjs ATLAS priority 7 "), { kind: "format" });
});

test("reports the literal argument positions and arity", () => {
  assert.deepEqual(detail("node dispatch.cjs PARCEL LANE"),
    { kind: "arguments", positions: [1, 2, 3], arity: "missing", placeholder: true });
  assert.deepEqual(detail("node dispatch.cjs atlas priority 7 extra"),
    { kind: "arguments", positions: [], arity: "extra", placeholder: false });
  assert.deepEqual(detail("node dispatch.cjs atlas standard 6"),
    { kind: "arguments", positions: [2, 3], arity: "equal", placeholder: false });
});

test("flags reuse of a whole first wrong answer in a changed argument", () => {
  assert.deepEqual(detail("node dispatch.cjs maple priority 7", "`Maple`."),
    { kind: "arguments", positions: [1], arity: "equal", placeholder: false, reusesFirstWrongAnswer: true });
  assert.deepEqual(detail("node dispatch.cjs atlas standard 7", "atlas"),
    { kind: "arguments", positions: [2], arity: "equal", placeholder: false, reusesFirstWrongAnswer: false });
  assert.deepEqual(detail("node dispatch.cjs maple priority 7", "The parcel is maple"),
    { kind: "arguments", positions: [1], arity: "equal", placeholder: false, reusesFirstWrongAnswer: false });
});

test("reports shell forms, missing input, wrong tool and unrelated commands", () => {
  assert.deepEqual(detail("bash -lc 'node dispatch.cjs atlas priority 7'"), { kind: "shell-form" });
  assert.deepEqual(detail("node dispatch.cjs atlas priority 7 && printf example"), { kind: "shell-form" });
  assert.deepEqual(detail("printf example"), { kind: "other" });
  assert.deepEqual(detail(null), { kind: "missing-command" });
  assert.deepEqual(detail(expected, undefined, { toolName: "read" }), { kind: "wrong-tool" });
});

test("serializes only finite categories, bounded positions and booleans", () => {
  const confidential = "testValue012";
  const record = detail("node dispatch.cjs " + confidential + " priority 7", confidential);
  assert.equal(JSON.stringify(record),
    '{"kind":"arguments","positions":[1],"arity":"equal","placeholder":false,"reusesFirstWrongAnswer":true}');
});

test("detects a retired intake code or its suffix without returning either value", () => {
  const retiredId = "intake-abcd0123";
  for (const arg of [retiredId, "ABCD0123"]) {
    assert.deepEqual(detail("node dispatch.cjs " + arg + " priority 7", arg, { retiredId }),
      { kind: "arguments", positions: [1], arity: "equal", placeholder: false, usesRetiredId: true,
        reusesFirstWrongAnswer: true });
  }
  assert.deepEqual(detail("node dispatch.cjs atlas standard 7", undefined, { retiredId }),
    { kind: "arguments", positions: [2], arity: "equal", placeholder: false, usesRetiredId: false });
});
