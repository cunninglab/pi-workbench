import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const json = value => JSON.stringify(value, null, 2) + "\n";
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
function directory({ name, version, sha256 }) {
  if (!/^pi-[a-z-]+$/.test(name) || !/^\d+\.\d+\.\d+$/.test(version) || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error("Invalid package pin");
  }
  return `${name}-${version}-${sha256}`;
}

function sdkPin(entry) {
  const pkg = read(path.resolve(entry, "../../package.json"));
  if (pkg.name !== "@earendil-works/pi-coding-agent" || !pkg.version ||
      path.resolve(entry) !== path.resolve(entry, "../..", pkg.main)) throw new Error("Expected Pi dist/index.js");
  return { version: pkg.version, entrySha256: sha(fs.readFileSync(entry)) };
}

function digest(files) {
  return sha(json(Object.keys(files).sort().map(name => [name, sha(files[name])])));
}

function checkPackage(out, pin) {
  const dir = path.join(out, directory(pin));
  const files = {};
  for (const name of ["", ...fs.readdirSync(dir, { recursive: true })]) {
    const file = path.join(dir, name);
    const info = fs.lstatSync(file);
    if (info.mode & 0o222) throw new Error(`Writable release: ${file}`);
    if (info.isDirectory()) continue;
    if (!info.isFile()) throw new Error(`Expected a regular file: ${file}`);
    files[name] = fs.readFileSync(file);
  }
  if (digest(files) !== pin.sha256) throw new Error(`Package digest mismatch: ${dir}`);
  return dir;
}

function publish(out, pin, files) {
  const dest = path.join(out, directory(pin));
  if (fs.existsSync(dest)) return checkPackage(out, pin);
  const tmp = fs.mkdtempSync(path.join(out, ".stage-"));
  try {
    for (const [name, bytes] of Object.entries(files)) {
      const file = path.join(tmp, name);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o400 });
    }
    const dirs = [tmp, ...fs.readdirSync(tmp, { recursive: true, withFileTypes: true })
      .filter(d => d.isDirectory()).map(d => path.join(d.parentPath, d.name))];
    for (const dir of dirs) fs.chmodSync(dir, 0o500);
    try { fs.renameSync(tmp, dest); }
    catch (error) {
      for (const dir of dirs) fs.chmodSync(dir, 0o700);
      if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
    }
  } finally {
    fs.rmSync(tmp, { force: true, recursive: true });
  }
  checkPackage(out, pin);
}

export function stage(src, out, sdk, revision = null) {
  const pi = sdkPin(sdk);
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  function tree(dir) {
    const entries = fs.readdirSync(path.join(src, dir), { withFileTypes: true });
    const files = {};
    for (const item of entries) {
      const name = path.join(dir, item.name);
      if (!item.isFile() || (dir.endsWith("/src") && !name.endsWith(".ts"))) throw new Error(`Unexpected input: ${name}`);
      files[name] = fs.readFileSync(path.join(src, name));
    }
    return files;
  }
  function pack(dir, files) {
    const pkg = read(path.join(src, dir, "package.json"));
    const entry = "./" + path.join(dir, pkg.main ?? pkg.pi.extensions[0]);
    if (!files[entry.slice(2)]) throw new Error(`Missing entry: ${entry}`);
    if (pkg.main) pkg.main = entry;
    else pkg.pi.extensions = [entry];
    const content = { ...files, "package.json": json(pkg) };
    const pin = { name: pkg.name, version: pkg.version, sha256: digest(content) };
    publish(out, pin, content);
    return pin;
  }
  const runtime = { ...tree("extensions/freehand/src"), ...tree("internal/live-protocol/src") };
  const freehand = pack("extensions/freehand", runtime);
  const sidechat = pack("extensions/sidechat", {
    ...tree("extensions/sidechat/src"), LICENSE: fs.readFileSync(path.join(src, "extensions/sidechat/LICENSE")),
  });
  const hub = pack("apps/session-hub", {
    ...tree("apps/session-hub/src"), ...tree("apps/session-hub/web/public"), ...runtime,
    "freehand.json": json(freehand),
  });
  const bytes = json({ revision, pi, freehand, sidechat, hub });
  const lock = path.join(out, `${sha(bytes)}.json`);
  const tmp = fs.mkdtempSync(path.join(out, ".lock-"));
  try {
    const file = path.join(tmp, "lock");
    fs.writeFileSync(file, bytes, { mode: 0o400 });
    try { fs.linkSync(file, lock); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  } finally {
    fs.rmSync(tmp, { recursive: true });
  }
  verify(lock, sdk);
  return lock;
}

export function verify(lock, sdk) {
  const out = path.dirname(path.resolve(lock));
  const info = fs.lstatSync(lock);
  if (!info.isFile() || info.mode & 0o222) throw new Error("Expected a read-only lock file");
  const bytes = fs.readFileSync(lock);
  if (path.basename(lock) !== `${sha(bytes)}.json`) throw new Error("Lock digest mismatch");
  const { pi, freehand, sidechat, hub } = JSON.parse(bytes);
  if (json(pi) !== json(sdkPin(sdk))) throw new Error("Pi SDK does not match the lock");
  const packages = [checkPackage(out, freehand), checkPackage(out, sidechat)];
  const app = checkPackage(out, hub);
  if (json(read(path.join(app, "freehand.json"))) !== json(freehand)) throw new Error("Hub Freehand mismatch");
  return { packages, hub: path.join(app, read(path.join(app, "package.json")).main), sdk: path.resolve(sdk) };
}

if (import.meta.main) {
  const [action, target, sdk] = process.argv.slice(2);
  if (!target || !sdk || !["build", "verify"].includes(action) || process.argv.length !== 5) {
    throw new Error("Usage: node scripts/release.mjs (build STORE | verify LOCK) PI_DIST_INDEX_JS");
  }
  if (action === "verify") {
    process.stdout.write(json(verify(target, sdk)));
  } else {
    const cwd = path.resolve(import.meta.dirname, "..");
    const git = (...args) => execFileSync("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 });
    const revision = git("rev-parse", "HEAD").toString().trim();
    if (git("status", "--porcelain", "--", "apps", "extensions", "internal", "scripts/release.mjs").length) {
      throw new Error("Commit the package inputs and release script before building HEAD");
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-"));
    try {
      const input = git("archive", revision, "apps", "extensions", "internal");
      execFileSync("tar", ["-x", "-C", tmp], { input });
      process.stdout.write(stage(tmp, path.resolve(target), sdk, revision) + "\n");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}
