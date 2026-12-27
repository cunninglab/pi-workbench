#!/usr/bin/env bash
# One release per run. Use a separate HOME even for the discovery and browser tests.
set -euo pipefail
cd "$(dirname "$0")/.."
export SHE_PI_PI_DIST
SHE_PI_PI_DIST=$(realpath -e "${1:?Pass /path/to/pi-coding-agent/dist/index.js}")
pkg=$(dirname "$(dirname "$SHE_PI_PI_DIST")")
scratch=$(mktemp -d /tmp/she-pi.XXXXXXXX)
trap 'if [[ -d "$scratch/store" ]]; then chmod -R u+w -- "$scratch/store"; fi; rm -rf -- "$scratch"' EXIT
export TMPDIR="$scratch" HOME="$scratch" PI_CODING_AGENT_DIR="$scratch/agent" SHE_PI_RUNTIME_DIR="$scratch/runtime" PI_OFFLINE=1
unset SHE_PI_TRACE_DIR SHE_PI_TRACE SHE_PI_ENABLE_BRIDGE
mkdir "$PI_CODING_AGENT_DIR"
node --experimental-import-meta-resolve --input-type=module <<'JS'
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import {fileURLToPath,pathToFileURL} from "node:url";
import {resolvePiCodingAgentDist} from "./apps/session-hub/src/spawner.ts";

import {stage, verify} from "./scripts/release.mjs";

const file = resolvePiCodingAgentDist();
assert.equal(file, process.env.SHE_PI_PI_DIST);
const paths = {};
let version;
for (const name of ["pi-coding-agent", "pi-agent-core", "pi-ai", "pi-tui"]) {
  const key = "@earendil-works/" + name;
  const entry = name === "pi-coding-agent" ? file : fileURLToPath(import.meta.resolve(key, pathToFileURL(file)));
  const dir = path.resolve(entry, "../..");
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json")));
  version ??= pkg.version;
  assert.equal(pkg.version, version, key);
  assert.equal(pkg.name, key);
  paths[key] = [fs.realpathSync(path.resolve(dir, pkg.types))];
}
const lock = stage(process.cwd(), path.join(process.env.HOME, "store"), file);
const release = verify(lock, file);
fs.writeFileSync(path.join(process.env.HOME, "release.json"), JSON.stringify(release));
fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({ packages: release.packages }));
console.log({node: process.version, version, file, paths, lock});
fs.writeFileSync(path.join(process.env.HOME, "check.json"), JSON.stringify({
  extends: path.resolve("tsconfig.json"),
  compilerOptions: {paths, typeRoots: [path.resolve("node_modules/@types")], types: ["node"]},
}));
fs.writeFileSync(path.join(process.env.HOME, "sidechat.json"), JSON.stringify({
  extends: "./check.json",
  compilerOptions: {erasableSyntaxOnly: false},
  include: [path.resolve("extensions/sidechat/src/**/*.ts")],
}));
JS
node_modules/.bin/tsc --version
node_modules/.bin/tsc --project "$scratch/check.json"
node_modules/.bin/tsc --project "$scratch/sidechat.json"
npm test
python3 -E scripts/check-tui.py "$pkg/dist/bundle/cli.js" "$scratch/release.json"
