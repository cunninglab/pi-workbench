import assert from "node:assert/strict";
const user = content => ({ role: "user", content });
const calls = [1, 2, 3].map(id => ({ type: "toolCall", id, name: "bash" }));
const assistant = { role: "assistant", content: [{ type: "text", text: "keep" }, ...calls] };
const result = toolCallId => ({ role: "toolResult", toolCallId, content: "removed" });
const old = [user("private"), assistant, ...calls.map(c => result(c.id)), user("next")];
const trim = [assistant, user("next")];
const cases = [
  ["incident", trim], ["partial", [assistant, result(1)]], ["orphan", [result(2)]],
  ["broken JSON", "{"], ["empty", []], ["reorder", [user("next"), user("keep")]],
  ["double failure", trim], ["unreadable", null], ["interrupted write", trim],
];
const diagnostic = [user("Repair the local candidate. Do not replay tools.")];
function paired(rows) {
  const pending = new Set();
  for (const m of rows) {
    if (m.role === "toolResult") {
      if (!pending.delete(m.toolCallId)) return false;
    } else if (pending.size) return false;
    if (m.role === "assistant") for (const c of m.content) if (c.type === "toolCall") pending.add(c.id);
  }
  return !pending.size;
}
function project(mode, candidate) {
  if (candidate === null) return;
  if (Array.isArray(candidate) && paired(candidate)) return candidate;
  if (mode === "rollback") return old;
  if (mode === "isolate") return diagnostic;
  if (mode === "render" && Array.isArray(candidate)) {
    return candidate.map(m => m.role === "user" ? m : user("Historical fragment " + JSON.stringify(m)));
  }
}
for (const mode of ["stop", "rollback", "render", "isolate"]) {
  const result = { mode, resumed: 0, restoredPrivate: 0, reinterpreted: 0, repairTurns: 0, bytes: 0 };
  for (const [label, draft] of cases) {
    const queue = [user("late")];
    let candidate = draft;
    for (let round = 0; round < 3; round++) {
      const view = project(mode, candidate);
      if (!view) break;
      const request = view === diagnostic ? view : [...view, ...queue];
      assert.ok(paired(request));
      const json = JSON.stringify(request);
      result.bytes += Buffer.byteLength(json);
      if (json.includes("private")) result.restoredPrivate++;
      if (view === diagnostic) {
        result.repairTurns++;
        if (label === "double failure" && round === 0) continue;
        if (label === "interrupted write" && round === 0) { candidate = "{"; continue; }
        candidate = [user("keep"), user("next")];
        continue;
      }
      if (json.includes("Historical fragment")) result.reinterpreted++;
      assert.equal(request.filter(m => m.content === "late").length, 1);
      result.resumed++;
      break;
    }
  }
  console.log(result);
}
