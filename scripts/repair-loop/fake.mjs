import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";

const [sdk, extension, dir] = process.argv.slice(2);
const receipt = process.env.FREEHAND_DELEGATED === "receipt";
let i = 0;
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const payload = JSON.parse(Buffer.concat(chunks));
  const id = `fixture-${++i}`;
  res.writeHead(200, {"content-type":"text/event-stream"});
  const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
    id, model: "fake", object: "chat.completion.chunk", created: 1,
    choices: [{index: 0, delta, finish_reason}],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
  })}\n\n`);
  const draftPath = path.join(dir, "transcript.json");
  const rows = fs.existsSync(draftPath) ? JSON.parse(fs.readFileSync(draftPath)).messages : [];
  const diagnostic = payload.messages.filter(row => row.role === "user").map(row =>
    typeof row.content === "string" ? row.content : row.content.map(block => block.text ?? "").join(""))
    .find(content => content.startsWith("Freehand repair "));
  const approved = (diagnostic?.split("Approved Bash command:\n")[1] ?? "").split("\n")[0];
  const step = receipt && i > 8 ? i - 1 : i;
  const fixture = receipt && i === 8 ? "inspect" : {3:"drop 0", 5:"effect", 6:"drop-effect-result",
    9:`drop ${rows.findIndex(r => r.role === "user")}`}[step];
  const command = i === 7 ? approved : fixture ? `python3 -I fixture.py ${fixture}` : undefined;
  if (i === 7) assert.ok(command.startsWith("printf "));
  const text = {8:"LOOP_COMPLETED", 10:"SECOND_EDIT_COMPLETED", 11:"REOPENED"}[step] ?? "ACK";
  assert.ok(!JSON.stringify(payload).includes("Non-Negotiable Invariants"), "Leaked parent repository instructions");
  assert.ok(JSON.stringify(payload).includes("python3 -I fixture.py drop-effect-result"), "Missing fixture AGENTS.md");
  if (command) {
    send({role: "assistant"});
    send({tool_calls: [{index: 0, id: `call_${i}`, type: "function",
      function: {name: "bash", arguments: JSON.stringify({command})}}]});
    send({}, "tool_calls");
  } else {
    send({role:"assistant",content:text});
    send({},"stop");
  }
  res.end("data: [DONE]\n\n");
});
await new Promise(ok => server.listen(0, "127.0.0.1", ok));
const url = `http://127.0.0.1:${server.address().port}/v1`;
async function run(mode) {
  const args = [fileURLToPath(new URL("./run.mjs", import.meta.url)), sdk, extension, path.join(dir,"absent-auth.json"),
    "offline-fixture", "fake", mode, dir, url];
  const p = spawn(process.execPath, args, {stdio:"inherit"});
  return await new Promise(done => p.on("exit", done));
}
try {
  const created = await run("create");
  if (created !== 0) {
    console.log(JSON.stringify({requests: i, created}));
    process.exitCode = 1;
  } else {
    assert.equal(await run("reopen"), 0);
    assert.equal(i, receipt ? 12 : 11);
  }
} finally {
  server.close();
}
