import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const routes = {
  "glm-5.3-flash": "zai-coding-cn",
  "DeepSeek-Flash": "minimax-cn",
  "gpt-6.2-sol": "openai",
  "gpt-6.3-astra": "openai",
};
const [mode, installed, id, count = "1", parallel = "1"] = process.argv.slice(2);
const offline = mode === "--synthetic";
assert.ok(installed && (offline ? !id : mode === "--live" && Object.hasOwn(routes, id)));
assert.ok(Number.isInteger(+count) && +count >= 1 && +count <= 12 && ["1", "2", "3"].includes(parallel));
process.umask(0o077);
const scenarios = ["code", "context", "edit", "fault"];
const tasks = Array.from({length: +count}, (_, i) => scenarios.map(scenario =>
  ({scenario, pair: i + 1, seed: randomBytes(8).toString("hex")}))).flat();

async function trial(config) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-long-"));
  const start = Date.now();
  let state = {run: config};
  try {
    for (;;) {
      const worker = fork(fileURLToPath(new URL("./freehand-long-worker.mjs", import.meta.url)), [],
        {stdio: ["ignore", "ignore", offline ? "inherit" : "ignore", "ipc"]});
      let phase = "starting";
      const timer = setTimeout(() => worker.kill("SIGKILL"), 300_000);
      worker.on("message", message => {
        state = message.state;
        phase = message.phase;
        if (phase === "cut") worker.kill("SIGKILL");
      });
      const exit = new Promise(resolve => worker.once("exit", (code, signal) => resolve({code, signal})));
      worker.send({cwd, installed: path.resolve(installed), state, offline});
      const {code, signal} = await exit;
      clearTimeout(timer);
      if (phase === "cut" && signal === "SIGKILL" && !state.run.killed) {
        state.run.killed = true;
        continue;
      }
      if (phase !== "finished" || code !== 0) state.run.error = signal ?? "worker failed";
      return {...state.run, elapsedMs: Date.now() - start};
    }
  } finally {
    fs.rmSync(cwd, {recursive:true, force:true});
  }
}

async function lane() {
  while (tasks.length) {
    const task = tasks.shift();
    const arms = task.pair % 2 ? ["deployed", "candidate"] : ["candidate", "deployed"];
    for (const [order, arm] of arms.entries()) {
      const run = await trial({...task, arm, order, id: id ?? "offline", provider: routes[id] ?? "local-fixture"});
      console.log(JSON.stringify(run));
      if (run.error || run.requests?.some(r => [401,403,429].includes(r.status))) {
        tasks.length = 0;
        process.exitCode = 1;
        return;
      }
    }
  }
}
await Promise.all(Array.from({length: +parallel}, lane));
