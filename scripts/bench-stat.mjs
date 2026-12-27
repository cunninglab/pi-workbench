// Check whether filesystem metadata can detect every same-size draft rewrite.
import fs from "node:fs";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(process.argv[2] ?? os.tmpdir(), "shepi-stat-"));
const draft = path.join(dir, "transcript.json");
// atime records reads and is outside the proposed write fingerprint.
const snapshot = () => {
  const s = fs.statSync(draft, { bigint: true });
  return [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].map(String);
};
const sample = { node: process.version, release: os.release(), fsType: fs.statfsSync(dir).type, attempts: 10000, collisions: 0 };
try {
  for (let i = 0; i < sample.attempts; i++) {
    fs.writeFileSync(draft, '["AAAAAAAA"]');
    const before = snapshot();
    fs.writeFileSync(draft, '["BBBBBBBB"]');
    const after = snapshot();
    if (before.every((value, j) => value === after[j])) {
      assert.equal(fs.readFileSync(draft, "utf8"), '["BBBBBBBB"]');
      sample.collisions++;
      sample.firstCollision ??= { attempt: i + 1, before, after };
    }
  }
} finally {
  fs.rmSync(dir, { recursive: true });
}
console.log(JSON.stringify(sample, null, 2));
