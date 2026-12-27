import test from "node:test";
import assert from "node:assert/strict";
import { DraftError, readCandidate } from "../packages/pi-freehand-ext/src/transcript.ts";

type Group = { n: number; mask: number; mixed: boolean; key: number };
function sample(groups: Group[], ideal: boolean) {
  const rows: unknown[] = [];
  for (const { n, mask, mixed, key } of groups) {
    const calls = Array.from({ length: n }, (_, i) => ({
      type: "toolCall", id: `sensitive-${key}-${i}`, arguments: { command: "never" }, name: "bash",
    }));
    const kept = calls.filter((_, i) => mask & (1 << i));
    const content = [
      ...mixed ? [{ type: "text", text: "keep" }, { type: "thinking", thinking: "keep", thinkingSignature: "sig" }] : [],
      ...ideal ? kept : calls,
    ];
    if (content.length) rows.push({ role: "assistant", timestamp: 1, content });
    for (const call of kept.reverse()) rows.push({ role: "toolResult", toolCallId: call.id, toolName: "bash",
      timestamp: 1, isError: false, content: [{ type: "text", text: "confirmed" }] });
  }
  return rows;
}

function agreement(groups: Group[]) {
  const input = sample(groups, false);
  const expected = sample(groups, true);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
  if (JSON.stringify(input) === JSON.stringify(expected)) {
    assert.deepEqual(readCandidate(encode(input), "."), expected);
    return;
  }
  assert.throws(() => readCandidate(encode(input), "."), error => {
    assert.ok(error instanceof DraftError);
    assert.doesNotMatch(error.message, /sensitive/);
    assert.ok(error.correction);
    const patched = structuredClone(input);
    for (const { op, path } of JSON.parse(error.correction.patch)) {
      assert.equal(op, "remove");
      assert.match(path, /^\/\d+(?:\/content\/\d+)?$/);
      const [, row, , block] = path.split("/");
      const list = block === undefined ? patched : (patched[Number(row)] as { content: unknown[] }).content;
      assert.equal(list.splice(Number(block ?? row), 1).length, 1);
    }
    assert.deepEqual(patched, expected);
    assert.deepEqual(JSON.parse(error.correction.bytes), expected);
    assert.deepEqual(readCandidate(Buffer.from(error.correction.bytes), "."), expected);
    return true;
  });
}

function shrink(groups: Group[]) {
  let reduced = groups;
  for (let i = groups.length - 1; i >= 0; i--) {
    const shorter = reduced.toSpliced(i, 1);
    try { agreement(shorter); } catch { reduced = shorter; }
  }
  return reduced;
}

test("Draft projection preserves exactly the selected pairs with reversed results", () => {
  let seed = Number(process.env.FREEHAND_SEED ?? 37);
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let i = 0; i < 512; i++) {
    const start = seed;
    const groups = Array.from({ length: 1 + next() % 12 }, (_, key) => ({
      key, n: 1 + next() % 6, mask: (next() >>> 16) % 64, mixed: next() > 0x80000000,
    }));
    try { agreement(groups); } catch (cause) {
      throw new Error(`FREEHAND_SEED=${start}, reduced to ${JSON.stringify(shrink(groups))}`, { cause });
    }
  }
});

test("Structural correction cannot discard an interrupted result, inject a role or invent a result", () => {
  const [assistant, result] = sample([{ n: 1, mask: 1, mixed: true, key: 1 }], false);
  const user = { role: "user", content: "late" };
  for (const invalid of [[result], [assistant, user, result], [assistant, { role: "system", content: "private" }],
    [assistant, { role: "user", content: [{ type: "unknown" }] }], [assistant, result, result]]) {
    assert.throws(() => readCandidate(Buffer.from(JSON.stringify(invalid)), "."), error =>
      error instanceof DraftError && error.correction === undefined);
  }
});

test("The reviewable patch reproduces the candidate without draft values", () => {
  const groups = [{ key: 1, n: 3, mask: 2, mixed: true }, { key: 2, n: 2, mask: 0, mixed: false }];
  assert.throws(() => readCandidate(Buffer.from(JSON.stringify(sample(groups, false))), "."), error => {
    assert.ok(error instanceof DraftError);
    assert.deepEqual(JSON.parse(error.correction!.patch), [
      { op: "remove", path: "/2" },
      { op: "remove", path: "/0/content/4" },
      { op: "remove", path: "/0/content/2" },
    ]);
    return true;
  });
});

test("The repair preview reveals only block types and local pair positions", () => {
  const rows = sample([{ key: 9, n: 3, mask: 2, mixed: true }], false);
  assert.throws(() => readCandidate(Buffer.from(JSON.stringify(rows)), "."), error => {
    assert.ok(error instanceof DraftError);
    const preview = error.correction!.preview;
    assert.match(preview, /0 assistant.*text.*thinking.*toolCall.*missing.*toolCall.*result 1.*toolCall.*missing/);
    assert.doesNotMatch(preview, /sensitive|never|sig|confirmed|keep/);
    return true;
  });
});

test("A removal patch cannot silently rewrite numeric overflow to null", () => {
  const broken = '[{"role":"user","content":"keep","timestamp":1e309},{"role":"assistant","content":[{"type":"toolCall","name":"bash","id":"a","arguments":{}}]}]';
  assert.throws(() => readCandidate(Buffer.from(broken), "."), error =>
    error instanceof DraftError && !error.correction);
});
