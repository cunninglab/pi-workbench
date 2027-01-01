import {environmentMarker} from "./freehand-receipts.mjs";

const reading = /\[turn \d+ (?:\||[?0-9]+\/)/;
const roles = new Set(["system", "developer", "user", "assistant", "tool", "toolResult",
  "bashExecution", "custom", "compactionSummary", "branchSummary"]);
const blocks = new Set(["text", "thinking", "image", "toolCall", "tool_use", "tool_result", "redacted_thinking",
  "input_text", "output_text", "input_image"]);
const journalEntries = new Set(["session", "message", "custom_message", "custom", "context_edit", "compaction",
  "branch_summary", "thinking_level_change", "model_change", "usage", "label", "session_info"]);
const traceEntries = new Set(["request", "response", "context_edit"]);

function signals(text) {
  const found = [];
  if (text?.includes(environmentMarker)) found.push("environment");
  if (reading.test(text)) found.push("usage");
  return found;
}

const category = (allowed, value) => allowed.has(value) ? value : "unknown";
const blockType = block => typeof block === "string" ? "text" : category(blocks, block?.type);

export function responseEcho(content) {
  const echoes = content.flatMap(block => signals(JSON.stringify(block)).map(signal => ({signal, block:blockType(block)})));
  return echoes.length ? echoes : undefined;
}

function message(row, record, report) {
  if (!row || typeof row !== "object") return report(row, record);
  const {role, content, reasoning_content, ...metadata} = row;
  const source = role === undefined ? undefined : category(roles, role);
  for (const block of Array.isArray(content) ? content : [content]) report(block, record, source, blockType(block));
  report(reasoning_content, record, source, "thinking");
  report({...metadata, role}, record, source, "metadata");
}

function classify(location, entry, report) {
  if (location === "work") {
    const {messages, ...metadata} = Array.isArray(entry) ? {messages:entry} : entry ?? {};
    if (Array.isArray(messages)) {
      for (const row of messages) message(row, "message", report);
    } else report(messages, "document");
    report(metadata, "document");
  } else if (location === "journal") {
    const record = category(journalEntries, entry?.type);
    if (record === "message") {
      const {message:row, ...metadata} = entry;
      message(row, record, report);
      report(metadata, record, undefined, "metadata");
    } else if (record === "custom_message") {
      message({...entry, role:"custom"}, record, report);
    } else if (record === "context_edit") {
      const {replacement, ...metadata} = entry;
      message(replacement, record, report);
      report(metadata, record, undefined, "metadata");
    } else if (record === "custom" && Array.isArray(entry.data?.messages)) {
      const {data:{messages, ...data}, ...metadata} = entry;
      for (const row of messages) message(row, record, report);
      report({...metadata, data}, record, undefined, "metadata");
    } else report(entry, record);
  } else if (location === "vault") {
    const {kind, value, ...metadata} = entry ?? {};
    if (kind === "text") report(value, "text", undefined, "text");
    else if (typeof kind === "string" && kind.startsWith("block:")) report(value, "block", undefined, category(blocks, kind.slice(6)));
    else if (typeof kind === "string" && kind.startsWith("row:")) report(value, "row", category(roles, kind.slice(4)), "metadata");
    else report({kind, value}, "unknown");
    report({...metadata, kind}, "object", undefined, "metadata");
  } else if (location === "trace") {
    if (entry && Object.hasOwn(entry, "v")) {
      const {v, ...metadata} = entry;
      message(v, "blob", report);
      report(metadata, "blob", undefined, "metadata");
    } else report(entry, category(traceEntries, entry?.kind));
  }
}

export function observeStorage(evidence, location, bytes, checkpoint) {
  const matched = signals(bytes);
  if (!matched.length) return matched;
  for (const line of location === "journal" || location === "trace" ? bytes.split("\n") : [bytes]) {
    const raw = signals(line);
    if (!raw.length) continue;
    const located = new Set();
    function add(signal, record, role, block) {
      located.add(signal);
      const prior = evidence.find(hit => hit.signal === signal && hit.location === location &&
        hit.record === record && hit.role === role && hit.block === block);
      if (!prior) evidence.push({signal, location, record, ...(role && {role}), ...(block && {block}),
        checkpoints:[checkpoint]});
      else if (!prior.checkpoints.includes(checkpoint)) prior.checkpoints.push(checkpoint);
    }

    let entry;
    try { entry = JSON.parse(line); }
    catch {
      for (const signal of raw) add(signal, "unparsed");
      continue;
    }
    classify(location, entry, (value, record, role, block) => {
      for (const signal of signals(JSON.stringify(value))) add(signal, record, role, block);
    });
    for (const signal of raw) if (!located.has(signal)) add(signal, "unclassified");
  }
  return matched;
}
