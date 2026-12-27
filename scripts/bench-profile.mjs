// Attribute sampled process time to the nearest Freehand stack frame.
import fs from "node:fs";

for (const filename of process.argv.slice(2)) {
  const { nodes, samples, timeDeltas } = JSON.parse(fs.readFileSync(filename, "utf8"));
  const byId = new Map(nodes.map(node => [node.id, node.callFrame]));
  const parents = new Map(nodes.flatMap(node => (node.children ?? []).map(child => [child, node.id])));
  const totals = new Map();
  for (let i = 0; i < samples.length; i++) {
    const leaf = byId.get(samples[i]);
    if (leaf.functionName === "(idle)" || leaf.functionName === "(program)") continue;
    for (let id = samples[i]; id !== undefined; id = parents.get(id)) {
      const frame = byId.get(id);
      const match = frame.url.match(/\/(?:pi-freehand-ext|freehand)\/src\/(.+\.ts)$/);
      if (!match) continue;
      const label = `${match[1]}:${frame.lineNumber + 1} ${frame.functionName || "(anonymous)"} → ${leaf.functionName || "(anonymous)"}`;
      totals.set(label, (totals.get(label) ?? 0) + timeDeltas[i] / 1000);
      break;
    }
  }
  console.log(filename, [...totals].sort((a, b) => b[1] - a[1]).map(([functionName, ms]) => ({
    functionName, sampledMs: Math.round(ms * 100) / 100,
  })));
}
