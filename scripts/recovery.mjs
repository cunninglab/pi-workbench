import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [output, oldFile, newFile, ...sdkFiles] = process.argv.slice(2).map(arg => path.resolve(arg));
assert.ok(sdkFiles.length, "Usage: node scripts/recovery.mjs NEW_OUTPUT OLD_EXTENSION NEW_EXTENSION SDK_INDEX [SDK_INDEX...]");
fs.mkdirSync(output, { mode: 0o700 });
const sha256 = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const sdks = sdkFiles.map(file => ({
  file,
  version: JSON.parse(fs.readFileSync(path.resolve(file, "../../package.json"))).version,
  entryHash: sha256(file),
  sessionManagerHash: sha256(path.resolve(file, "../core/session-manager.js")),
}));
const orchestrator = fileURLToPath(import.meta.url);
const worker = fileURLToPath(new URL("./recovery-worker.mjs", import.meta.url));
const selection = new RegExp(process.env.RECOVERY_CASE ?? "");
const sources = [oldFile, newFile].flatMap(file => {
  const protocol = path.resolve(file, "../../../../internal/live-protocol/src");
  return [path.dirname(file), fs.existsSync(protocol) ? protocol : path.resolve(file, "../../../protocol/src")]
    .flatMap(dir => fs.readdirSync(dir).filter(name => name.endsWith(".ts")).map(name => path.join(dir, name)));
});
fs.writeFileSync(path.join(output, "environment.json"), JSON.stringify({
  sdks, oldFile, newFile, node: process.version, os: os.release(), arch: process.arch,
  startedAt: new Date().toISOString(), selection: selection.source,
  inputs: Array.from(new Set([orchestrator, worker, ...sources]), file => [file, sha256(file)]),
}, null, 2));

const afterEdit = '[{"role":"user","content":"KEEP_EDIT","timestamp":1}]';
const command = `node -e 'const fs = require("fs"), draft = JSON.parse(fs.readFileSync("transcript.json")), messages = ${afterEdit}; fs.writeFileSync("user-edit.tmp", JSON.stringify(Array.isArray(draft) ? messages : { ...draft, messages }))' && mv -- user-edit.tmp transcript.json && printf x >> effect && printf RESULT_ONCE`;
let requests = [];
let requestLog;
let truncated = false;
let repairing = false;
function messageText(row) {
  return typeof row.content === "string" ? row.content
    : Array.isArray(row.content) ? row.content.map(block => block.text ?? "").join("") : "";
}
function userSaid(row, message) {
  return row.role === "user" && messageText(row).split("\n", 1)[0] === message;
}
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  fs.appendFileSync(requestLog, Buffer.concat([raw, Buffer.from("\n")]));
  const body = JSON.parse(raw);
  requests.push(body);
  const edit = requests.length === 2 && body.messages?.some(row => userSaid(row, "RUN_EDIT"));
  const id = `chatcmpl-recovery-${requests.length}`;
  const text = requests.length === 1 && body.messages?.some(row => userSaid(row, "REMOVE_ME"))
    ? "OLD_REPLY" : "COMMITTED_REPLY";
  const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
    id, model: "offline", object: "chat.completion.chunk", created: 1,
    choices: [{ index: 0, delta, finish_reason }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
  })}\n\n`);
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const repair = repairing && body.messages.some(m => m.role === "user" && messageText(m).startsWith("Freehand repair"));
  if (edit || repair) {
    const damaged = JSON.stringify([...JSON.parse(afterEdit), { role: "assistant", content: [
      { type: "toolCall", id: "DRAFT_SECRET", name: "bash", arguments: { command: "false" } },
    ] }]);
    const action = repair ? messageText(body.messages.at(-1)).split("Approved Bash command:\n")[1]
      : repairing ? command.replace(afterEdit, damaged) : command;
    send({ role: "assistant" });
    send({ tool_calls: [{ index: 0, id: repair ? "fix" : "edit_once", type: "function",
      function: { name: "bash", arguments: JSON.stringify({ command: action }) } }] });
    send({}, truncated ? "length" : "tool_calls");
  } else {
    send({ role: "assistant", content: text });
    send({}, "stop");
  }
  res.end("data: [DONE]\n\n");
});
await new Promise((ok, fail) => {
  server.once("error", fail);
  server.listen(0, "127.0.0.1", ok);
});
const url = `http://127.0.0.1:${server.address().port}/v1`;

function run(dir, sdk, ext, phase, cut = "none", next = "", expectedSignal = null) {
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    XDG_CONFIG_HOME: path.join(dir, "config"),
    XDG_RUNTIME_DIR: path.join(dir, "runtime"),
    PI_CODING_AGENT_DIR: path.join(dir, "agent"),
    CI: "1",
  };
  const log = fs.openSync(path.join(dir, `${phase}.log`), "wx");
  const child = spawn(process.execPath, [worker, sdk.file, ext, url, phase, cut, next], {
    cwd: dir, env, stdio: ["ignore", log, log],
  });
  fs.closeSync(log);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => child.kill("SIGTERM"), 20000).unref();
    child.once("error", reject);
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      try {
        assert.equal(signal, expectedSignal, `${phase} signal`);
        assert.equal(code, expectedSignal ? null : 0, `${phase} code`);
        if (expectedSignal) assert.equal(fs.readFileSync(path.join(dir, "cut"), "utf8"), cut);
        resolve();
      } catch (error) { reject(error); }
    });
  });
}

function snapshot(dir, phase) {
  const journal = fs.readFileSync(path.join(dir, "session-path"), "utf8");
  fs.copyFileSync(journal, path.join(dir, `${phase}.journal.jsonl`));
  fs.copyFileSync(path.join(dir, "transcript.json"), path.join(dir, `${phase}.transcript.json`));
  const raw = fs.readFileSync(journal, "utf8");
  const lines = raw.trimEnd().split("\n");
  const entries = [];
  const malformed = [];
  lines.forEach((line, index) => {
    try {
      entries.push(JSON.parse(line));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      malformed.push({ line, index });
    }
  });
  return { entries, malformed, endedWithNewline: raw.endsWith("\n"), lines: lines.length };
}

function checkCut(dir, cut, journal) {
  const { entries, malformed, endedWithNewline, lines } = journal;
  const torn = cut.startsWith("torn-");
  assert.equal(malformed.length, torn ? 1 : 0);
  assert.equal(endedWithNewline, !torn);
  if (torn) assert.equal(malformed[0].index, lines - 1);
  const edit = entries.findLastIndex(row => row.customType === "she_pi_transcript_override");
  assert.equal(edit >= 0, !cut.endsWith("-result") && cut !== "torn-override");
  if (edit < 0) return;
  const point = entries[edit];
  const receipt = entries[edit + 1];
  const renamed = ["none", "after-rename", "after-confirmation", "torn-confirmation"].includes(cut);
  assert.equal(sha256(path.join(dir, "transcript.json")) === point.data.written, renamed);
  const confirmed = receipt?.customType === "she_pi_draft_published" && receipt?.data === point.data.written;
  assert.equal(confirmed, cut === "after-confirmation" || cut === "none");
}

function checkWire(body, cut, expectedEdit = "KEEP_EDIT") {
  assert.deepEqual(body.tools.map(tool => tool.function.name), ["bash"]);
  const wire = body.messages;
  const serialized = JSON.stringify(wire);
  assert.doesNotMatch(serialized, /REMOVE_ME|OLD_REPLY|UNCONFIRMED_EDIT/);
  assert.equal(wire.filter(row => userSaid(row, expectedEdit)).length, 1);
  const calls = wire.flatMap(row => row.tool_calls ?? []);
  assert.deepEqual(calls.map(call => [call.id, call.function.name]), [["edit_once", "bash"]]);
  const results = wire.filter(row => row.role === "tool");
  assert.deepEqual(results.map(row => row.tool_call_id), ["edit_once"]);
  if (cut === "before-result" || cut === "torn-result") {
    assert.match(messageText(results[0]), /outcome unknown/i);
    assert.doesNotMatch(messageText(results[0]), /RESULT_ONCE/);
  } else {
    assert.match(messageText(results[0]), /^RESULT_ONCE/);
  }
  assert.equal(wire.filter(row => userSaid(row, "RESUME_ME")).length, 1);
  if (cut === "none") assert.match(serialized, /COMMITTED_REPLY/);
}

const summary = [];
async function scenario(label, action) {
  if (!selection.test(label)) return;
  const dir = path.join(output, label);
  fs.mkdirSync(dir, { mode: 0o700 });
  requests = [];
  repairing = label.includes("_repair_");
  truncated = label.endsWith("_native-split");
  requestLog = path.join(dir, "wire.jsonl");
  const row = { label, pass: true };
  try { await action(dir); } catch (error) {
    row.pass = false;
    row.failure = error.stack;
  }
  row.requests = requests.length;
  summary.push(row);
  console.log(`${row.pass ? "PASS" : "FAIL"} ${label}${row.pass ? "" : ` — ${row.failure}`}`);
  fs.writeFileSync(path.join(output, "summary.json"), JSON.stringify(summary, null, 2));
}

try {
  for (const [i, from] of sdks.entries()) {
    for (const [j, to] of sdks.entries()) {
      if (j < i) continue;
      for (const cut of ["before-repair", "torn-repair", "after-repair", "repair-stage", "repair-rename", "after-fix", "after-override", "after-rename", "after-confirmation"]) {
        await scenario(`${i}-${from.version}_${j}-${to.version}_repair_${cut}`, async dir => {
          await run(dir, from, newFile, "create", cut, "", "SIGKILL");
          const before = snapshot(dir, "before");
          assert.equal(before.malformed.length, Number(cut === "torn-repair"));
          const entered = !["before-repair", "torn-repair"].includes(cut);
          assert.equal(before.entries.some(e => e.customType === "she_pi_draft_repair"), entered);
          await run(dir, to, newFile, "restore");
          const after = snapshot(dir, "after");
          const count = cut === "repair-stage" ? 5 : 4;
          assert.equal(requests.length, count);
          for (const request of requests.slice(2, -1)) {
            const wire = request.messages.filter(m => ["user", "assistant", "tool"].includes(m.role));
            assert.equal(wire.length, 1);
            assert.match(messageText(wire[0]), /^Freehand repair/);
            assert.doesNotMatch(JSON.stringify(wire), /DRAFT_SECRET|RESULT_ONCE|RESUME_ME/);
          }
          assert.doesNotMatch(JSON.stringify(requests.slice(2)), /REMOVE_ME|OLD_REPLY/);
          assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Approved Bash command|Freehand runtime approval/);
          checkWire(requests.at(-1), cut);
          assert.equal(after.entries.filter(e => e.message?.toolCallId === "fix").length, cut === "repair-rename" ? 0 : 1);
          assert.equal(fs.readFileSync(path.join(dir, "effect"), "utf8"), "x");
        });
      }
      const upgrades = i === j ? [[oldFile, oldFile, "old-old"], [oldFile, newFile, "old-new"], [newFile, newFile, "new-new"]]
        : [[oldFile, newFile, "old-new"], [newFile, newFile, "new-new"]];
      for (const [fromExt, toExt, name] of upgrades) {
        for (const mode of ["none", "before-result", "after-override", "after-rename", "after-confirmation", "torn-result", "torn-override", "torn-confirmation", "conflict"]) {
          const cut = mode === "conflict" ? "after-override" : mode;
          await scenario(`${i}-${from.version}_${j}-${to.version}_${name}_${mode}`, async dir => {
            await run(dir, from, fromExt, "create", cut, "", cut === "none" ? null : "SIGKILL");
            const before = snapshot(dir, "before");
            checkCut(dir, cut, before);
            const result = before.entries.filter(row => row.message?.role === "toolResult");
            assert.equal(result.length, cut.endsWith("-result") ? 0 : 1);
            const preCrashRequests = cut === "none" ? 3 : 2;
            assert.equal(requests.length, preCrashRequests);
            const draft = path.join(dir, "transcript.json");
            const bytes = fs.readFileSync(draft, "utf8");
            const unfenced = name === "old-new" && Array.isArray(JSON.parse(bytes)) &&
              ["before-result", "torn-result", "torn-override"].includes(cut);
            if (mode === "conflict") {
              fs.writeFileSync(draft, fs.readFileSync(draft, "utf8").replace("KEEP_EDIT", "UNCONFIRMED_EDIT"));
              await run(dir, to, toExt, "blocked");
              snapshot(dir, "blocked");
              assert.equal(requests.length, preCrashRequests, "conflicting draft must block provider requests");
              assert.match(fs.readFileSync(path.join(dir, "blocked.log"), "utf8"),
                /Unresolved draft conflict|Draft recovery blocked/i);
              assert.match(fs.readFileSync(draft, "utf8"), /UNCONFIRMED_EDIT/);
              fs.renameSync(draft, path.join(dir, "unresolved-transcript.json"));
            }
            await run(dir, to, toExt, "restore");
            if (unfenced) {
              const digest = createHash("sha256").update(bytes).digest("hex");
              assert.equal(fs.readFileSync(draft + ".legacy-" + digest, "utf8"), bytes);
              assert.equal(typeof JSON.parse(fs.readFileSync(draft, "utf8")).base_rev, "string");
            }
            const after = snapshot(dir, "after");
            if (before.malformed.length && after.malformed.length) {
              assert.deepEqual(after.malformed, before.malformed);
              assert.ok(after.lines > after.malformed[0].index + 1);
            } else {
              assert.equal(after.malformed.length, 0);
            }
            assert.equal(after.entries.filter(row => row.message?.role === "toolResult").length, result.length);
            assert.equal(requests.length, preCrashRequests + 1);
            checkWire(requests.at(-1), cut);
            assert.ok(after.entries.some(row => row.message?.role === "user" &&
              /RESUME_ME/.test(JSON.stringify(row.message.content))));
            assert.equal(fs.readFileSync(path.join(dir, "effect"), "utf8"), "x");
          });
        }
      }
    }
    await scenario(`${i}-${from.version}_native-split`, async dir => {
      // Pi aborts truncated calls, writes their results and plans a continuation.
      // The first process dies before that continuation. The restore then dies
      // between the individual assistant and result omissions Pi writes.
      await run(dir, from, oldFile, "truncate", "after-truncated-result", "", "SIGKILL");
      const before = snapshot(dir, "truncated").entries;
      const assistant = before.findLast(row => row.message?.role === "assistant");
      const result = before.findLast(row => row.message?.role === "toolResult");
      assert.equal(assistant.message.stopReason, "length");
      assert.equal(result.message.toolCallId, "edit_once");
      assert.equal(requests.length, 2);
      await run(dir, from, oldFile, "native-recovery", "after-native-omit", "", "SIGKILL");
      const omission = snapshot(dir, "split").entries.filter(row => row.type === "context_edit");
      assert.deepEqual(omission.map(row => [row.targetId, row.replacement]), [[assistant.id, null]]);
      assert.equal(requests.length, 2);
      await run(dir, from, newFile, "blocked");
      snapshot(dir, "blocked");
      assert.equal(requests.length, 2, "do not send an orphaned Bash result");
      assert.match(fs.readFileSync(path.join(dir, "blocked.log"), "utf8"), /tool result/i);
      await run(dir, from, newFile, "repair-native");
      const repaired = snapshot(dir, "after").entries;
      assert.ok(repaired.some(row => row.id === result.id), "preserve the native journal");
      assert.equal(requests.length, 3);
      await run(dir, from, newFile, "verify-native");
      snapshot(dir, "verified");
      assert.equal(requests.length, 4);
      for (const body of requests.slice(2)) {
        assert.deepEqual(body.tools.map(tool => tool.function.name), ["bash"]);
        assert.ok(body.messages.some(row => userSaid(row, "REPAIRED_VIEW")));
        assert.ok(body.messages.some(row => userSaid(row, "RESUME_ME")));
        assert.ok(!body.messages.some(row => row.role === "tool" || row.tool_calls?.length));
        assert.doesNotMatch(JSON.stringify(body.messages), /REMOVE_ME|OLD_REPLY/);
      }
      assert.ok(requests.at(-1).messages.some(row => userSaid(row, "VERIFY_REPAIRED")));
      assert.ok(!fs.existsSync(path.join(dir, "effect")));
    });
    for (const cut of ["after-override", "after-rename"]) {
      await scenario(`${i}-${from.version}_migration_${cut}`, async dir => {
        await run(dir, from, oldFile, "create", "before-result", "", "SIGKILL");
        const draft = path.join(dir, "transcript.json");
        const digest = sha256(draft);
        const bytes = fs.readFileSync(draft);
        await run(dir, from, newFile, "restore", cut, "", "SIGKILL");
        const backup = draft + ".legacy-" + digest;
        assert.deepEqual(fs.readFileSync(backup), bytes);
        assert.equal(requests.length, 2);
        await run(dir, from, newFile, "resume-migration");
        assert.equal(requests.length, 3);
        assert.deepEqual(fs.readFileSync(backup), bytes);
        assert.equal(typeof JSON.parse(fs.readFileSync(draft, "utf8")).base_rev, "string");
        checkWire(requests.at(-1), "before-result");
        assert.equal(fs.readFileSync(path.join(dir, "effect"), "utf8"), "x");
        const journal = snapshot(dir, "after").entries;
        assert.equal(journal.filter(row => row.customType === "she_pi_transcript_override").length, 1);
      });
    }
    await scenario(`${i}-${from.version}_reload_old-new`, async dir => {
      await run(dir, from, oldFile, "reload", "none", newFile);
      snapshot(dir, "after");
      assert.equal(requests.length, 4);
      checkWire(requests.at(-1), "none", "KEEP_RELOAD");
      assert.equal(fs.readFileSync(path.join(dir, "effect"), "utf8"), "x");
    });
  }
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
assert.ok(summary.length, "RECOVERY_CASE matched no scenarios");
if (summary.some(row => !row.pass)) process.exitCode = 1;
