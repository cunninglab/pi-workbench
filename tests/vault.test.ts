import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { type ViewMessage, sdkMessages, validateAndNormalizeTranscript } from "../extensions/freehand/src/transcript.ts";
import { parseWorkDraft, references, RefVault } from "../extensions/freehand/src/vault.ts";

function setup(t: TestContext) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-vault-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const directory = path.join(cwd, "objects");
  return { cwd, directory, vault: new RefVault(directory) };
}

const big = "工具结果".repeat(400);
const rows = [
  { role: "user", content: [{ type: "text", text: "hello" }, { type: "image", mimeType: "image/png", data: "PNG_BYTES" }], timestamp: 1 },
  { role: "assistant", api: "openai-responses", provider: "openai", model: "mock", stopReason: "toolUse", timestamp: 2,
    content: [
      { type: "thinking", thinking: "THINKING_TEXT", thinkingSignature: "SIGNED_THINKING", redacted: true },
      { type: "text", text: "read this", textSignature: "SIGNED_TEXT" },
      { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "echo VAULT_COMMAND" }, thoughtSignature: "SIGNED_TOOL" },
    ] },
  { role: "toolResult", toolCallId: "call_1", toolName: "bash", isError: false, timestamp: 3,
    content: [{ type: "text", text: big }], details: { transcript: "VAULT_DETAILS" } },
  { role: "bashExecution", command: "printf '%s' test", output: big, cancelled: false, truncated: false, timestamp: 4 },
] as unknown as ViewMessage[];

test("RefVault publishes neutral work rows and hydrates the original context after reopen", t => {
  const { cwd, directory, vault } = setup(t);
  const work = vault.encode(rows);
  const bytes = Buffer.from(JSON.stringify({ base_rev: "r1", messages: work }));
  assert.doesNotMatch(bytes.toString(), /openai|SIGNED_|signature|VAULT_|THINKING_TEXT|PNG_BYTES|工具结果/);
  const handles = references(work);
  assert.equal(fs.readdirSync(directory).length, handles.length);
  assert.match(bytes.toString(), /hello.*read this.*call_1.*bash/);
  const parsed = parseWorkDraft(bytes, "r1");
  const reopened = new RefVault(directory);
  assert.deepEqual(validateAndNormalizeTranscript(reopened.decode(parsed.messages, handles), cwd), rows);
  assert.deepEqual(reopened.encode(rows), work);
  assert.equal(fs.readdirSync(directory).length, handles.length);
  for (const handle of handles) assert.equal(fs.statSync(path.join(directory, handle)).mode & 0o777, 0o600);
  assert.throws(() => parseWorkDraft(bytes, "r2"), /Stale base_rev/);
});

test("RefVault rejects forged metadata, out-of-scope objects, and corrupted bytes", t => {
  const { directory, vault } = setup(t);
  const work = vault.encode(rows);
  const handles = references(work);
  assert.throws(() => vault.decode([{ role: "assistant", provider: "fake", content: [] }], handles), /Unsupported draft field/);
  assert.throws(() => vault.decode([{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "inline" }] }], handles), /Unsupported draft field/);
  assert.throws(() => vault.decode(work, []), /unauthorized/);
  const foreign = vault.encode([{ role: "user", content: "PRIVATE".repeat(1200), timestamp: 1 }]);
  assert.throws(() => vault.decode(foreign, handles), /unauthorized/);
  assert.throws(() => vault.decode([{ role: "user", content: { $ref: "../etc/passwd" } }]), /Invalid/);

  const tampered = structuredClone(work);
  const signed = tampered.flatMap(row => Array.isArray(row.content) ? row.content : [])
    .find(block => block.type === "text" && block.$ref);
  assert(signed?.type === "text");
  signed.text = "replacements require dropping the original signature";
  assert.throws(() => vault.decode(tampered, handles), /differs from its signed/);
  delete signed.$ref;
  assert.doesNotThrow(() => vault.decode(tampered, handles));
  fs.writeFileSync(path.join(directory, handles[0]!), "corrupt");
  assert.throws(() => vault.decode(work, handles), /corrupt/);
});

test("image_file imports become references before publication", t => {
  const { cwd, vault } = setup(t);
  fs.writeFileSync(path.join(cwd, "fixture.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  const imported = [{ role: "user", content: [{ type: "image_file", path: "fixture.png" }], timestamp: 1 }];
  const hydrated = validateAndNormalizeTranscript(vault.decode(imported, []), cwd);
  const work = vault.encode(hydrated);
  assert.doesNotMatch(JSON.stringify(work), /fixture.png|image_file|data/);
  assert.deepEqual(vault.decode(work, references(work)), hydrated);
});

test("journal-backed payloads need no object files on publication, reopen or branch switch", t => {
  const { cwd, directory, vault } = setup(t);
  const entries = sdkMessages(rows).map((message, i) => ({
    id: String(i), parentId: i > 0 ? String(i - 1) : null,
    timestamp: new Date(i).toISOString(), type: "message" as const, message,
  }));
  const getEntry = (id: string) => entries.find(entry => entry.id === id);
  const journal = { getLeafEntry: () => entries.at(-1), getEntry };
  vault.indexJournal(journal);
  const work = vault.encode(rows);
  const handles = references(work);
  assert.equal(fs.existsSync(directory), false);
  assert.deepEqual(validateAndNormalizeTranscript(vault.decode(work, handles), cwd), rows);

  const reopened = new RefVault(directory);
  assert.throws(() => reopened.decode(work, handles), /Missing/);
  reopened.indexJournal(journal, "0");
  assert.throws(() => reopened.decode(work, handles), /Missing/);
  reopened.indexJournal(journal);
  assert.deepEqual(validateAndNormalizeTranscript(reopened.decode(work, handles), cwd), rows);
  assert.throws(() => reopened.decode(work, []), /unauthorized/);
  assert.equal(fs.existsSync(directory), false);

  const [local] = reopened.encode([{ role: "user", timestamp: 8, content: big + " view-only" }]);
  assert.equal(fs.readdirSync(directory).length, 1);
  assert.deepEqual(reopened.decode([local], references(local)), [{ role: "user", timestamp: 8, content: big + " view-only" }]);
  assert.throws(() => reopened.decode([local], handles), /unauthorized/);
});

test("native custom, summary and replacement payloads resolve without copying their bytes", t => {
  const { cwd, directory, vault } = setup(t);
  const timestamp = new Date(10).toISOString();
  const revised = "revised-" + big;
  const entries = [
    { id: "custom", parentId: null, timestamp, type: "custom_message" as const,
      customType: "fixture", display: false, details: { payload: big }, content: big },
    { id: "revised", parentId: "custom", timestamp, type: "context_edit" as const,
      targetId: "custom", replacement: { content: revised } },
    { id: "summary", parentId: "revised", timestamp, type: "compaction" as const,
      summary: big, firstKeptEntryId: "custom", tokensBefore: 100 },
  ];
  vault.indexJournal({ getLeafEntry: () => entries.at(-1), getEntry: id => entries.find(e => e.id === id) });
  const projected = [
    { role: "custom", customType: "fixture", display: false, details: { payload: big }, content: revised, timestamp: 10 },
    { role: "compactionSummary", summary: big, tokensBefore: 100, timestamp: 10 },
  ] as unknown as ViewMessage[];
  const work = vault.encode(projected);
  assert.equal(fs.existsSync(directory), false);
  assert.deepEqual(validateAndNormalizeTranscript(vault.decode(work, references(work)), cwd), projected);
});

test("journal references are scoped to the selected branch across switches", t => {
  const { directory, vault } = setup(t);
  const common = { role: "user" as const, content: big, timestamp: 1 };
  const left = { role: "user" as const, content: big + " private", timestamp: 2 };
  const right = { role: "user" as const, content: big + " current", timestamp: 3 };
  const entry = (id: string, parentId: string | null, message: typeof common) =>
    ({ id, parentId, type: "message" as const, timestamp: new Date().toISOString(), message });
  const entries = [entry("root", null, common), entry("left", "root", left), entry("right", "root", right)];
  const journal = { getLeafEntry: () => entries[2], getEntry: (id: string) => entries.find(e => e.id === id) };
  vault.indexJournal(journal, "left");
  const leftDraft = vault.encode([common, left]);
  assert.equal(fs.existsSync(directory), false);

  vault.indexJournal(journal);
  assert.throws(() => vault.decode(leftDraft, references(leftDraft)), /Missing/);
  assert.deepEqual(vault.decode(leftDraft.slice(0, 1), references(leftDraft)), [common]);
  const imported = vault.encode([left]);
  assert.equal(fs.readdirSync(directory).length, 1, "view-only object needs its own physical copy on this branch");
  assert.deepEqual(vault.decode(imported, references(imported)), [left]);
  const reopened = new RefVault(directory);
  reopened.indexJournal(journal);
  assert.deepEqual(reopened.decode(imported, references(imported)), [left]);
});

test("an obsolete block outside the active projection cannot block indexing newer objects", t => {
  const { directory, vault } = setup(t);
  const timestamp = new Date().toISOString();
  const current = { role: "user" as const, timestamp: 2, content: big };
  const historical = { role: "user" as const, timestamp: 1, content: [{type: "retired"}] };
  const entries = [
    { id: "old", parentId: null, type: "message" as const, timestamp, message: historical as unknown as typeof current },
    { id: "new", parentId: "old", type: "message" as const, timestamp, message: current },
    { id: "cut", parentId: "new", type: "compaction" as const, timestamp, firstKeptEntryId: "new", summary: "ok", tokensBefore: 500 },
  ];
  vault.indexJournal({ getLeafEntry: () => entries.at(-1), getEntry: id => entries.find(e => e.id === id) });
  const work = vault.encode([current]);
  assert.equal(fs.existsSync(directory), false);
  assert.deepEqual(vault.decode(work), [current]);
  assert.throws(() => vault.encode([historical as unknown as ViewMessage]), /Unsupported message block/);
});

test("Fork ancestry preserves membership and local corruption blocks fallback", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chain-vault-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const journal = (id: string) => path.join(root, id + ".jsonl");
  const directory = (id: string) => path.join(root, ".freehand", id);
  const header = (id: string, parent?: string) =>
    fs.writeFileSync(journal(id), JSON.stringify({ type: "session", id, parentSession: parent }) + "\n", { mode: 0o600 });
  header("grandparent");
  header("middle", journal("grandparent"));
  const grandparent = new RefVault(directory("grandparent"));
  const payload = [{ role: "user" as const, content: [{ type: "image" as const, mimeType: "image/png", data: "SYNTHETIC" }], timestamp: 1 }];
  const stored = grandparent.encode(payload);
  const handles = references(stored);
  assert.equal(handles.length, 1);
  const leaf = new RefVault(directory("leaf"), journal("middle"));

  assert.throws(() => leaf.decode(stored, []), /unauthorized/);
  assert.equal(fs.existsSync(directory("leaf")), false);
  fs.mkdirSync(directory("middle"), { mode: 0o700 });
  const shadow = path.join(directory("middle"), handles[0]!);
  fs.writeFileSync(shadow, "corrupt", { mode: 0o600 });
  assert.throws(() => leaf.decode(stored, handles), /corrupt/);
  assert.equal(fs.existsSync(directory("leaf")), false);
  fs.unlinkSync(shadow);
  fs.symlinkSync(path.join(directory("grandparent"), handles[0]!), shadow);
  assert.throws(() => leaf.decode(stored, handles), /corrupt/);
  assert.equal(fs.existsSync(directory("leaf")), false);
  fs.unlinkSync(shadow);
  header("middle", journal("middle"));
  assert.throws(() => leaf.decode(stored, handles), /corrupt/);
  assert.equal(fs.existsSync(directory("leaf")), false);

  header("middle", journal("grandparent"));
  assert.deepEqual(leaf.decode(stored, handles), payload);
  assert.equal(fs.statSync(path.join(directory("leaf"), handles[0]!)).mode & 0o777, 0o600);
  fs.renameSync(journal("middle"), journal("middle") + ".offline");
  fs.renameSync(journal("grandparent"), journal("grandparent") + ".offline");
  assert.deepEqual(new RefVault(directory("leaf"), journal("middle")).decode(stored, handles), payload);
});
