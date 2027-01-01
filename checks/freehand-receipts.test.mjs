import assert from "node:assert/strict";
import test from "node:test";
import { declaredToolNames, observeUsage, requestHistory, requestView } from "../scripts/freehand-receipts.mjs";
import { appendEphemeralTail } from "../extensions/freehand/src/tail.ts";

const note = "[turn 3 | usage]\n[Freehand environment | cwd test]";
test("Responses can carry telemetry after input without changing any history item", () => {
  const history = [{ type: "function_call_output", call_id: "a", output: "result" }];
  assert.deepEqual(requestView(history, "openai-responses", note), { stable: history, tail: true });
  assert.deepEqual(requestView(history, "openai-responses", "other"), { stable: history, tail: false });
  assert.deepEqual(requestView(history, "openai-completions", note), { stable: history, tail: false });
});
for (const [api, last] of [
  ["openai-completions", {role: "tool", tool_call_id: "a", content: "tool\noutput"}],
  ["openai-completions", {role: "user", content: [{type:"text",text:"task"}]}],
  ["anthropic-messages", {role: "user", content: [{type:"tool_result", tool_use_id:"a", content:"result"}]}],
]) {
  test(`receipt comparison isolates metadata on ${api} ${last.role} input`, () => {
    const history = [{role:"user", content:"unchanged"}, last];
    const payload = structuredClone({messages:history});
    if (api === "anthropic-messages") payload.messages.at(-1).content[0].cache_control = { type: "ephemeral" };
    const wire = appendEphemeralTail(payload, api, note);
    const view = requestView(wire.messages);
    assert.deepEqual(view, {tail:true, stable:history});
    assert.equal(wire.messages.length, history.length);
    assert.deepEqual(requestView(history), {tail:false, stable:history});
    if (api === "anthropic-messages") assert.ok(wire.messages.at(-1).content[0].cache_control);
  });
}

test("Anthropic cache reads and writes update separately across stream events", () => {
  const row = {cache:null, cacheWrite:null};
  observeUsage(row, "anthropic-messages", {type:"message_start", message:{usage:{input_tokens:17,cache_read_input_tokens:42}}});
  assert.equal(row.input, 59);
  assert.equal(row.inputComplete, false);
  assert.equal(row.cacheWrite, null);
  observeUsage(row, "anthropic-messages", {type:"message_delta", usage:{cache_creation_input_tokens:9,output_tokens:3}});
  assert.equal(row.input, 68);
  assert.equal(row.cache, 42);
  assert.equal(row.inputComplete, true);
  assert.equal(row.output, 3);
});

test("Chat Completions prompt totals already include cache reads", () => {
  const row = {cache:null, cacheWrite:null};
  observeUsage(row, "openai-completions", {usage:{prompt_tokens:99}});
  assert.equal(row.cache, null);
  observeUsage(row, "openai-completions", {usage:{prompt_tokens:99,prompt_tokens_details:{cached_tokens:78}}});
  assert.equal(row.input, 99);
  assert.equal(row.cache, 78);
  assert.equal(row.inputComplete, true);
});

test("provider identity is checked even on chunks without usage and disagreement is sticky", () => {
  for (const [api, event] of [
    ["openai-completions", model => ({ model })],
    ["anthropic-messages", model => ({ type: "message_start", message: { model } })],
    ["openai-responses", model => ({ type: "response.created", response: { model } })],
  ]) {
    const row = {};
    observeUsage(row, api, event("expected"));
    assert.equal(row.responseModel, "expected");
    observeUsage(row, api, event("other"));
    observeUsage(row, api, event("expected"));
    assert.equal(row.responseModel, "inconsistent");
  }
});

test("Responses receipts cover inline tool declarations and remove the tail from user inputs and tool outputs", () => {
  const api = "openai-responses";
  const messages = [
    {role:"developer", content:[{type:"input_text",text:"rules"}]},
    {type:"additional_tools", tools:[{type:"function",name:"bash"}]},
    {role:"user", content:[{type:"input_text",text:"task"}]},
    {type:"function_call", call_id:"call_a", name:"bash", arguments:"{}"},
  ];
  for (const output of ["done", [{type:"input_text",text:"done"}]]) {
    const input = [...messages, {type:"function_call_output",call_id:"call_a",output}];
    const payload = appendEphemeralTail({input}, api, note);
    assert.deepEqual(requestView(requestHistory(payload, api), api), {tail:true, stable:input});
    assert.deepEqual(declaredToolNames(payload, api), ["bash"]);
  }
  const input = messages.slice(0, 3);
  const payload = appendEphemeralTail({input}, api, note);
  assert.deepEqual(requestView(requestHistory(payload, api), api), {tail:true, stable:input});
});

test("Responses receipts distinguish missing raw cache counters from zero and capture the provider model", () => {
  const row = {cache:null, cacheWrite:null};
  observeUsage(row, "openai-responses", {type:"response.created",response:{model:"gpt-6.2-sol"}});
  observeUsage(row, "openai-responses", {
    type:"response.completed", response:{usage:{input_tokens:750,output_tokens:3}},
  });
  assert.equal(row.responseModel, "gpt-6.2-sol");
  assert.equal(row.input, 750);
  assert.equal(row.cache, null);
  observeUsage(row, "openai-responses", {type:"response.completed",response:{usage:{
    input_tokens:750,output_tokens:3,input_tokens_details:{cached_tokens:0,cache_write_tokens:512},
  }}});
  assert.equal(row.cache, 0);
  assert.equal(row.cacheWrite, 512);
  assert.equal(row.input, 750);
});

test("wire comparison measures the previous suffix even when the normalized prefix matches", async () => {
  const { changedSuffixBytes, sampleAge } = await import("../scripts/freehand-receipts.mjs");
  assert.equal(changedSuffixBytes("ticket甲 🌞", "ticket甲 🌞 more"), 0);
  assert.equal(changedSuffixBytes("ticket甲 🌞", "ticket甲 🌟"), 1);
  assert.equal(changedSuffixBytes("first " + note, "first answer"), Buffer.byteLength(note));
  assert.equal(sampleAge("[Freehand environment |cwd x | sample age 42 ms]"), 42);
  assert.equal(sampleAge("[Freehand environment |<cwd> Git ? bg 0 age 43ms]"), 43);
  assert.equal(sampleAge("[Freehand environment |<cwd> Git ? bg ? age ?]"), null);
  assert.equal(sampleAge("[Freehand environment |<cwd> ? 0 16ms]"), 16);
  assert.equal(sampleAge("[Freehand environment |<cwd> ? ? ?]"), null);
});
