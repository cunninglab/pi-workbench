import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { EnvironmentSampler } from "../extensions/freehand/src/environment.ts";

function fixture(t: test.TestContext) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-probe-"));
  const sampler = new EnvironmentSampler();
  t.after(() => {
    sampler.dispose();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, sampler };
}

function git(cwd: string, ...args: string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

test("environment renders completed observations for this cwd and expires them", async t => {
  const { cwd, sampler } = fixture(t);
  git(cwd, "init", "-q");
  const refresh = sampler.prepare(cwd);
  assert.match(sampler.render(cwd), /Git unavailable .*sample age unavailable/);
  await refresh;
  assert.match(sampler.render(cwd), /Git clean .*sample age \d+ ms/);
  assert.match(sampler.render(path.dirname(cwd)), /Git unavailable .*sample age unavailable/);
  fs.writeFileSync(path.join(cwd, "fixture-private-name"), "fixture private contents");
  await sampler.prepare(cwd);
  const reading = sampler.render(cwd);
  assert.match(reading, /Git dirty .*sample age \d+ ms/);
  assert.doesNotMatch(reading, /fixture-private-name|fixture private contents/);
  assert.match(sampler.render(cwd, "<cwd>"), /^\[Freehand environment \|<cwd> dirty (?:\d+|\?) \d+ms\]$/);
  await sleep(2000);
  assert.match(sampler.render(cwd), /Git unavailable .*sample age unavailable/);
  assert.equal(sampler.render(cwd, "<cwd>"), "[Freehand environment |<cwd> ? ? ?]");

  const inFlight = sampler.prepare(cwd);
  sampler.dispose();
  await inFlight;
  await sampler.prepare(cwd);
  assert.match(sampler.render(cwd), /Git unavailable .*sample age unavailable/);
});

test("the Git probe declines repositories with external clean filters", async t => {
  const { cwd, sampler } = fixture(t);
  git(cwd, "init", "-q");
  fs.writeFileSync(path.join(cwd, "tracked"), "initial");
  git(cwd, "add", "tracked");
  fs.writeFileSync(path.join(cwd, ".gitattributes"), "tracked filter=external\n");
  git(cwd, "config", "filter.external.clean", "tee filter-observed");
  fs.writeFileSync(path.join(cwd, "tracked"), "changed");
  await sampler.prepare(cwd);
  assert.match(sampler.render(cwd), /Git unavailable/);
  assert.equal(fs.existsSync(path.join(cwd, "filter-observed")), false);
});

test("Linux observations count detached processes in the session cwd", { skip: process.platform !== "linux" }, async t => {
  const { cwd, sampler } = fixture(t);
  const count = () => sampler.render(cwd).match(/cwd background processes (\d+)/)?.[1];
  await sampler.prepare(cwd);
  const before = count();
  assert.equal(before, "0");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
    cwd, detached: true, stdio: "ignore",
  });
  await once(child, "spawn");
  try {
    await sampler.prepare(cwd);
    assert.equal(count(), "1");
  } finally {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  await sampler.prepare(cwd);
  assert.equal(count(), before);
});

test("each request drops completed and in-flight observations before reading new external effects", async t => {
  const { cwd, sampler } = fixture(t);
  git(cwd, "init", "-q");
  await sampler.prepare(cwd);
  assert.match(sampler.render(cwd), /Git clean/);

  const before = sampler.prepare(cwd);
  fs.writeFileSync(path.join(cwd, "changed"), "written by a command");
  const after = sampler.prepare(cwd);
  assert.match(sampler.render(cwd), /Git unavailable .*sample age unavailable/);

  await Promise.all([before, after]);
  assert.match(sampler.render(cwd), /Git dirty .*sample age \d+ ms/);
});

test("a cwd change replaces a pending refresh and clears the departed directory's sample", async t => {
  const { cwd, sampler } = fixture(t);
  const next = fs.mkdtempSync(path.join(cwd, "new-cwd-"));
  git(cwd, "init", "-q");
  git(next, "init", "-q");
  fs.writeFileSync(path.join(next, "changed"), "fixture");
  await sampler.prepare(cwd);

  const previous = sampler.prepare(cwd);
  const current = sampler.prepare(next);
  assert.match(sampler.render(cwd), /Git unavailable .*sample age unavailable/);
  await Promise.all([current, previous]);
  assert.match(sampler.render(cwd), /Git unavailable .*sample age unavailable/);
  assert.match(sampler.render(next), /Git dirty .*sample age \d+ ms/);
});

test("a timed-out Git read does not retain the previous request's Git state", { skip: process.platform === "win32" }, async t => {
  const { cwd, sampler } = fixture(t);
  git(cwd, "init", "-q");
  await sampler.prepare(cwd);
  assert.match(sampler.render(cwd), /Git clean/);
  const bin = path.join(cwd, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\nexec sleep 5\n", { mode: 0o700 });
  const original = process.env.PATH;
  process.env.PATH = bin + path.delimiter + original;
  try {
    const started = performance.now();
    await sampler.prepare(cwd);
    assert.ok(performance.now() - started < 1000, "request should not wait for the blocked child");
    assert.match(sampler.render(cwd), /Git unavailable/);
  } finally {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
  }
});
