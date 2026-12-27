import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolvePiCodingAgentDist } from "../apps/session-hub/src/spawner.ts";
import { stage, verify } from "../scripts/release.mjs";

const sdk = resolvePiCodingAgentDist();
const root = path.resolve(import.meta.dirname, "..");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-releases-"));
  const src = path.join(dir, "repo");
  const out = path.join(dir, "store");
  for (const tree of ["apps", "extensions", "internal"]) {
    fs.cpSync(path.join(root, tree), path.join(src, tree), { recursive: true });
  }
  t.after(() => {
    for (const name of fs.readdirSync(dir, { recursive: true })) {
      const file = path.join(dir, name);
      if (fs.lstatSync(file).isDirectory()) fs.chmodSync(file, 0o700);
    }
    fs.rmSync(dir, { recursive: true });
  });
  return { src, out, build: () => stage(src, out, sdk) };
}

test("rebuilding reuses immutable packages; a Sidechat release can roll back on its own", t => {
  const { src, out, build } = fixture(t);
  const first = build();
  const before = verify(first, sdk);
  const [freehand, sidechat] = before.packages;
  const inode = fs.statSync(freehand).ino;
  assert.equal(first, build());
  assert.equal(fs.statSync(freehand).ino, inode);
  for (const name of fs.readdirSync(out, { recursive: true })) {
    const info = fs.lstatSync(path.join(out, name));
    assert.equal(info.isSymbolicLink(), false, name);
    assert.equal(info.mode & 0o222, 0, name);
    assert.doesNotMatch(name, /node_modules/);
  }
  assert.deepEqual(fs.readFileSync(path.join(sidechat, "LICENSE")), fs.readFileSync(path.join(src, "extensions/sidechat/LICENSE")));
  assert.deepEqual(fs.readdirSync(path.join(freehand, "extensions")), ["freehand"]);
  assert.deepEqual(fs.readdirSync(path.join(sidechat, "extensions")), ["sidechat"]);
  assert.equal(fs.existsSync(path.join(sidechat, "internal")), false);
  const panel = "extensions/sidechat/src/panel.ts";
  fs.appendFileSync(path.join(src, panel), "\n// test revision\n");
  const next = verify(build(), sdk);
  assert.notEqual(next.packages[1], sidechat);
  assert.equal(next.packages[0], freehand);
  assert.equal(next.hub, before.hub);
  fs.renameSync(src, src + "-offline");
  assert.deepEqual(verify(first, sdk), before);
  assert.notDeepEqual(fs.readFileSync(path.join(next.packages[1], panel)), fs.readFileSync(path.join(sidechat, panel)));
});

test("verification and restaging reject a changed artifact without repairing it in place", t => {
  const { build } = fixture(t);
  const lock = build();
  const { hub } = verify(lock, sdk);
  fs.chmodSync(hub, 0o600);
  fs.writeFileSync(hub, "broken");
  fs.chmodSync(hub, 0o400);
  assert.throws(() => verify(lock, sdk), /digest/);
  assert.throws(build, /digest/);
  assert.equal(fs.readFileSync(hub, "utf8"), "broken");
});

test("Hub embeds its Freehand revision and both include the private protocol", t => {
  const { src, build } = fixture(t);
  const lock = build();
  const before = verify(lock, sdk);
  const protocol = "internal/live-protocol/src/types.ts";
  fs.appendFileSync(path.join(src, protocol), "\n// protocol revision\n");
  const after = verify(build(), sdk);
  assert.notEqual(after.hub, before.hub);
  assert.notEqual(after.packages[0], before.packages[0]);
  assert.equal(after.packages[1], before.packages[1]);
  const file = path.join(before.packages[0], protocol);
  fs.chmodSync(path.dirname(file), 0o700);
  fs.unlinkSync(file);
  fs.chmodSync(path.dirname(file), 0o500);
  assert.throws(() => verify(lock, sdk), /digest/);
});

test("Pi discovers only Freehand and Sidechat from the repository package", async t => {
  const { src, out } = fixture(t);
  fs.copyFileSync(path.join(root, "package.json"), path.join(src, "package.json"));
  fs.writeFileSync(path.join(src, "extensions/future.ts"), "export default function () {}\n");
  const { DefaultResourceLoader, SettingsManager } = await import(sdk);
  const cwd = path.join(path.dirname(out), "project");
  const agentDir = path.join(path.dirname(out), "agent");
  fs.mkdirSync(cwd);
  fs.mkdirSync(agentDir);
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [src] }));

  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: SettingsManager.create(cwd, agentDir) });
  await loader.reload();
  const { errors, extensions } = loader.getExtensions();
  assert.deepEqual(errors, []);
  assert.deepEqual(extensions.map(e => path.relative(src, e.path)), [
    "extensions/freehand/src/index.ts",
    "extensions/sidechat/src/index.ts",
  ]);
  assert.deepEqual(extensions.flatMap(e => [...e.commands.keys()]).sort(), ["btw", "side"]);
  assert.deepEqual(extensions.flatMap(e => [...e.tools.keys()]), []);
});

test("Pi discovers each local package alone and in either order without the checkout", async t => {
  const { src, out, build } = fixture(t);
  const { packages: [freehand, sidechat] } = verify(build(), sdk);
  const { DefaultResourceLoader, SettingsManager } = await import(sdk);
  const cwd = path.join(path.dirname(out), "project");
  const agentDir = path.join(path.dirname(out), "agent");
  fs.renameSync(src, src + "-offline");
  fs.mkdirSync(cwd);
  fs.mkdirSync(agentDir);
  for (const packages of [[freehand], [sidechat], [sidechat, freehand], [freehand, sidechat]]) {
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages }));
    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: SettingsManager.create(cwd, agentDir) });
    await loader.reload();
    const { errors, extensions } = loader.getExtensions();
    assert.deepEqual(errors, []);
    const expected = packages.map(dir => path.join(dir, "extensions", dir === freehand ? "freehand" : "sidechat", "src/index.ts"));
    assert.deepEqual(extensions.map(e => e.path).sort(), expected.sort());
    assert.deepEqual(extensions.flatMap(e => [...e.commands.keys()]).sort(), packages.includes(sidechat) ? ["btw", "side"] : []);
    assert.deepEqual(extensions.flatMap(e => [...e.tools.keys()]), []);
  }
});
