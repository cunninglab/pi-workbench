import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const [dir] = process.argv.slice(2);
const read = file => fs.readFileSync(path.join(dir, file), "utf8");
const parse = text => text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
const marks = JSON.parse(read("markers.json"));
const wires = parse(read("payloads.jsonl"));
const phases = [];
for (let i = 0; i < wires.length; i++) {
  const w = wires[i];
  const text = JSON.stringify(w);
  const providerRows = w.input ?? w.messages;
  const toolNames = [...(w.tools ?? []), ...providerRows.filter(row => row.type === "additional_tools").flatMap(row => row.tools)]
    .map(t => t.name ?? t.function?.name);
  assert.deepEqual(toolNames, ["bash"]);
  phases.push({
    seq: i + 1,
    old: text.includes(marks.old),
    next: text.includes(marks.next),
    pending: text.includes(marks.pending),
    repairDiagnostic: providerRows.some(row => row.role === "user" &&
      (typeof row.content === "string" ? row.content : row.content?.map(item => item.text ?? "").join(""))
        ?.startsWith("Freehand repair ")),
    representedRows: providerRows.length,
    bytes: Buffer.byteLength(text),
  });
}
const journal = parse(fs.readFileSync(read("session-path"), "utf8"));
const native = journal.filter(entry => entry.type === "message").map(entry => entry.message);
const effects = native.filter(row => row.role === "assistant").flatMap(row => row.content)
  .filter(row => row.type === "toolCall" && row.arguments.command === "python3 -I fixture.py effect");
assert.equal(effects.length, 1);
const results = native.filter(row => row.role === "toolResult" && row.toolCallId === effects[0].id);
assert.equal(results.length, 1);
assert.equal(results[0].isError, false);
assert.equal(read("effect.count"), "effect\n");
const repairStarted = journal.findIndex(entry => entry.type === "custom" && entry.customType === "she_pi_draft_repair");
const repairFinished = journal.findIndex((entry, i) =>
  i > repairStarted && entry.type === "custom" && entry.customType === "she_pi_transcript_override");
let repairCallCount;
if (repairStarted >= 0 && repairFinished > repairStarted) {
  const repairCalls = journal.slice(repairStarted, repairFinished)
    .filter(entry => entry.type === "message" && entry.message.role === "assistant")
    .flatMap(entry => entry.message.content.filter(block => block.type === "toolCall"));
  const ids = repairCalls.map(c => c.id.split("|")[0]);
  repairCallCount = ids.length;
  for (const wire of wires) {
    const payload = JSON.stringify(wire);
    for (const id of ids) assert.ok(!payload.includes(id), "Repair call escaped into a later provider payload");
  }
}
const usage = native.filter(row => row.role === "assistant").reduce((totals, row) => ({
  input: totals.input + row.usage.input,
  output: totals.output + row.usage.output,
  cacheRead: totals.cacheRead + row.usage.cacheRead,
  cacheWrite: totals.cacheWrite + row.usage.cacheWrite,
  reportedCostUSD: totals.reportedCostUSD + row.usage.cost.total,
}), {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reportedCostUSD: 0});
console.log(JSON.stringify({
  phases, statuses: parse(read("status.jsonl")), edits: parse(read("edits.jsonl")),
  journalEffects: effects.length, journalResults: results.length, effectCounter: 1, repairCallCount, usage,
}, null, 2));
