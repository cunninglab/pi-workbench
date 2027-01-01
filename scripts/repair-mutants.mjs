import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sdk = fs.realpathSync(process.argv[2]);
const root = fileURLToPath(new URL("../", import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-mutants-"));
const mutations = [
  ["guard", "index", "if (!repairing) {\n        if (live.includes(event.toolName))", "if (true) {\n        if (live.includes(event.toolName))", "Freehand repair keeps", "true !== false"],
  ["late input", "index", "...after.filter", "...after.slice(0, 0).filter", "Freehand repair keeps", "QUEUED.*LATE"],
  ["privacy", "index", 'const content = `Freehand repair', 'const content = `${JSON.stringify(messages)} Freehand repair', "Freehand repair gives", "Freehand repair"],
  ["stale", "index", "diskSnapshot().generation === edit.generation", "true", "A newer draft", "NEW_VIEW"],
  ["pair", "transcript", "results.has(block.id)", "false", "Draft projection", "reduced to"],
  ["retry limit", "index", "++attempts > 3", "++attempts > 4", "Freehand repair keeps", "5 !== 4"],
];
try {
  for (const tree of ["tests", "extensions", "internal", "apps", "package.json"]) fs.cpSync(path.join(root, tree), path.join(dir, tree), { recursive: true });
  const run = pattern => spawnSync(process.execPath, ["--test", "--test-reporter=spec", "--test-name-pattern=" + pattern,
    "tests/draft-properties.test.ts", "tests/m1-ext.test.ts"], {
    cwd: dir, encoding: "utf8", timeout: 60000,
    env: { PATH: process.env.PATH, HOME: dir, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: dir + "/agent", SHE_PI_PI_DIST: sdk },
  });
  const green = run(mutations.map(row => row[4]).join("|"));
  assert.equal(green.status, 0, green.stdout + green.stderr);
  assert.match(green.stdout, /pass 4\b/);
  for (const [name, module, original, replacement, pattern, failure] of mutations) {
    const file = path.join(dir, "extensions/freehand/src", module + ".ts");
    const source = fs.readFileSync(file, "utf8");
    assert.equal(source.split(original).length, 2, name);
    fs.writeFileSync(file, source.replace(original, replacement));
    const result = run(pattern);
    fs.writeFileSync(file, source);
    assert.equal(result.status, 1, name);
    assert.match(result.stdout, /fail 1\b/);
    assert.ok(result.stdout.includes(failure), result.stdout.slice(-1024));
    console.log("Detected", name, result.stdout.match(/FREEHAND_SEED=.+/)?.[0] ?? failure);
  }
} finally {
  fs.rmSync(dir, { force: true, recursive: true });
}
