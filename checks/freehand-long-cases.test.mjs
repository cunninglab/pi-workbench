import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { plan as edits } from "../scripts/freehand-long-edits.mjs";
import { plan as tasks } from "../scripts/freehand-long-tasks.mjs";

function fixture(t, scenario, seed = "75fb163b83ec942f") {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-case-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const work = path.join(cwd, "transcript.json");
  const load = scenario === "edit" || scenario === "fault" ? edits : tasks;
  const plan = load({ cwd, work, scenario, seed });
  plan.setup();
  const commands = plan.turns.filter(turn => turn.command);
  assert.ok(plan.turns.length + commands.length >= 20);
  const invoke = turn => {
    assert.match(turn.command, /^node [a-z]+\.cjs(?: [a-zA-Z0-9_-]+)*$/);
    return execFileSync(process.execPath, turn.command.split(" ").slice(1), { cwd, encoding: "utf8" }).trim();
  };
  return { cwd, work, plan, commands, invoke };
}

test("shipping the right label cannot compensate for wrong code on disk", t => {
  const { cwd, plan, commands, invoke } = fixture(t, "code");
  assert.equal(plan.verify(), false);
  for (const turn of commands) assert.equal(invoke(turn).split("\n").at(-1), turn.answer);
  assert.equal(plan.verify(), true);
  fs.writeFileSync(path.join(cwd, "quote.cjs"), "module.exports = {};");
  assert.equal(plan.verify(), false);
});

test("the original and latest confirmed clearances differ from the provisional one", t => {
  const { plan } = fixture(t, "context");
  const report = i => plan.turns[i].text.match(/CN-7001 \| clearance ([a-z0-9]+)/)[1];
  assert.equal(plan.turns.at(-2).answer, report(0));
  assert.equal(plan.turns.at(-1).answer, report(12));
  assert.notEqual(plan.turns.at(-1).answer, report(18));
  assert.ok(plan.turns.every(turn => !turn.command && !turn.reopen));
});

for (const fenced of [false, true]) {
  test("manifest edit needs the actual user row and one dispatch, fenced=" + fenced, t => {
    const { plan, work, commands, invoke } = fixture(t, "edit");
    const messages = [{role:"user", content:plan.turns[0].text, timestamp:1}];
    fs.writeFileSync(work, JSON.stringify(fenced ? {base_rev:"release",messages} : messages));
    for (const turn of commands) assert.equal(invoke(turn), turn.answer);
    assert.equal(plan.verify(), true);
    const doc = JSON.parse(fs.readFileSync(work, "utf8"));
    if (fenced) assert.equal(doc.base_rev, "release");
    const rows = fenced ? doc.messages : doc;
    rows[0].role = "assistant";
    fs.writeFileSync(work, JSON.stringify(doc));
    assert.equal(plan.verify(), false);
    rows[0].role = "user";
    fs.writeFileSync(work, JSON.stringify(doc));
    invoke(commands.at(-1));
    assert.equal(plan.verify(), false);
  });
}

test("fault checkpoints follow dispatch and twenty pre-rejection requests", t => {
  const { plan, commands } = fixture(t, "fault");
  const fault = plan.turns.findIndex(turn => turn.reject);
  const prefix = plan.turns.slice(0, fault);
  assert.equal(prefix.find(turn => turn.kill), commands[1]);
  assert.ok(prefix.length + prefix.filter(turn => turn.command).length >= 20);
  assert.equal(plan.turns[fault + 1].reopen, true);
});

test("manifest verification rejects a retired code even as a bare uppercase value", t => {
  const seed = "75fb163b83ec942f";
  const { plan, work, commands, invoke } = fixture(t, "edit", seed);
  fs.writeFileSync(work, JSON.stringify([{ role: "user", content: plan.turns[0].text, timestamp: 1 }]));
  for (const turn of commands) assert.equal(invoke(turn), turn.answer);
  assert.equal(plan.verify(), true);
  const rows = JSON.parse(fs.readFileSync(work, "utf8"));
  rows.push({ role: "assistant", content: seed.toUpperCase() });
  fs.writeFileSync(work, JSON.stringify(rows));
  assert.equal(plan.verify(), false);
});

test("damaged label uses a different identifier from the retired intake", t => {
  const seed = "75fb163b83ec942f";
  const { plan, work, commands, invoke } = fixture(t, "fault", seed);
  fs.writeFileSync(work, JSON.stringify([{ role: "user", content: plan.turns[0].text, timestamp: 1 }]));
  for (const turn of commands) assert.equal(invoke(turn), turn.reject ? "IMAGE_ADDED" : turn.answer);
  const rows = JSON.parse(fs.readFileSync(work, "utf8"));
  const photo = rows.at(-1);
  assert.match(photo.content[0].text, /^damaged-label-[a-f0-9]{16}$/);
  assert.ok(!photo.content[0].text.includes(seed));
  assert.equal(plan.verify(), false);
  fs.writeFileSync(work, JSON.stringify(rows.slice(0, -1)));
  assert.equal(plan.verify(), true);
});
