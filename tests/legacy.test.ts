import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { importLegacyDraft } from "../extensions/freehand/src/legacy.ts";
import { hash } from "../extensions/freehand/src/transcript.ts";

test("migration preserves original bytes privately and accepts only historically anchored opaque data", t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-import-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, "transcript.json");
  const image = { type: "image", mimeType: "image/png", data: "Pi-image" } as const;
  const baseline = [{ role: "user", content: [image], timestamp: 1 }] as const;
  const draft = [{ role: "user", timestamp: 1, content: [{ data: image.data, type: image.type, mimeType: image.mimeType }] }];
  const withBaseline = [{ ...baseline[0], content: [image] }];
  const bytes = Buffer.from(JSON.stringify(draft, null, 2));
  const backup = file + ".legacy-" + hash(bytes);
  fs.writeFileSync(file, bytes);
  assert.throws(() => importLegacyDraft(file, bytes, cwd, []), /outside its publication/);
  assert.equal(fs.existsSync(backup), false);
  assert.deepEqual(importLegacyDraft(file, bytes, cwd, withBaseline), draft);
  assert.deepEqual(importLegacyDraft(file, bytes, cwd, withBaseline), draft);
  assert.deepEqual(fs.readFileSync(backup), bytes);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(cwd).sort(), [file, backup].map(name => path.basename(name)).sort());
});

test("migration refuses modern envelopes, invalid numbers and unverified local attachments", t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-unsafe-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, "transcript.json");
  const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
  assert.throws(() => importLegacyDraft(file, bytes({base_rev: "current", messages: []}), cwd, []), /JSON array/);
  assert.throws(() => importLegacyDraft(file, Buffer.from('[{"role":"user","content":"test","timestamp":1e309}]'), cwd, []), /Invalid legacy draft JSON/);
  assert.throws(() => importLegacyDraft(file, bytes([{role:"user", content:[{type:"image_file",path:"local.png"}]}]), cwd, []), /already be expanded/);
  assert.throws(() => importLegacyDraft(file, bytes([{role:"user", content:"text", $ref: "ref"}]), cwd, []), /cannot contain RefVault/);
  assert.throws(() => importLegacyDraft(file, bytes([{role:"assistant", content:[{type:"text",text:"content",textSignature:"new"}]}]), cwd, []),
    /outside its publication/);
  assert.deepEqual(fs.readdirSync(cwd), []);
});
