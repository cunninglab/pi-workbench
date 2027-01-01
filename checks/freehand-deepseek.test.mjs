import assert from "node:assert/strict";
import test from "node:test";
import { appendTelemetryTail, compactTailFor, estimatePayload, TurnTelemetry } from "../extensions/freehand/src/tail.ts";
import { EnvironmentSampler } from "../extensions/freehand/src/environment.ts";
import { buildFreehandSystemPrompt } from "../extensions/freehand/src/transcript.ts";

const route = { provider: "minimax-cn", id: "DeepSeek-Flash", api: "anthropic-messages", contextWindow: 128_000 };
const cwd = '/tmp/project "one"';
const section = `<cwd>\n${cwd}\n</cwd>`;
const cached = { type: "ephemeral", ttl: "1h" };

function result(system, lastBlock) {
  const input = {
    system,
    messages: [
      { role: "user", content: "Previous prompt" },
      { role: "assistant", content: "Previous answer" },
      { role: "user", content: [lastBlock] },
    ],
  };
  const meter = new TurnTelemetry();
  const sampler = new EnvironmentSampler();
  return { meter, input, send: (model = route) => appendTelemetryTail(input, model, meter, sampler, cwd) };
}

test("DeepSeek compact reading preserves the cache marker and original request", () => {
  for (const system of [section, [{ type: "text", text: section, cache_control: cached }]]) {
    for (const block of [
      { type: "text", text: "Current report", cache_control: cached },
      { type: "tool_result", tool_use_id: "id", content: "OK", cache_control: cached },
    ]) {
      const { meter, input, send } = result(system, block);
      const bytes = JSON.stringify(input);
      const output = send();
      const headroom = route.contextWindow - estimatePayload(input);
      const expected = `[turn 1 ${headroom}/128000 ? ?]\n[Freehand environment |<cwd> ? ? ?]`;
      assert.deepEqual(output, {
        ...input,
        messages: [
          ...input.messages.slice(0, -1),
          { ...input.messages.at(-1), content: [block, { type: "text", text: expected }] },
        ],
      });
      assert.equal(JSON.stringify(input), bytes);
      meter.record({
        input: 20, cacheRead: 50, cacheWrite: 0, output: 5, totalTokens: 75,
        cost: { input: 0.01, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
      });
      const next = send().messages.at(-1).content;
      assert.strictEqual(next[0].cache_control, cached);
      assert.match(next[1].text, /^\[turn 2 \d+\/128000 71\.42% est \$0\.0100 70 70\/5\/50 \d+s\]\n\[Freehand environment \|<cwd> \? \? \?\]$/);
      assert.equal(next.length, 2);
    }
  }
});

test("DeepSeek cwd alias requires the exact section in a system text block", () => {
  const last = { type: "text", text: section, cache_control: cached };
  for (const system of [undefined, [{ type: "image", text: section }], section.replace(cwd, cwd + "-other")]) {
    const { send } = result(system, last);
    assert.ok(send().messages.at(-1).content[1].text.includes(
      `[Freehand environment |${JSON.stringify(cwd)} ? ? ?]`,
    ));
  }
});

test("Only the target route uses this compact Messages reading and matching prompt", () => {
  assert.equal(compactTailFor(route), true);
  assert.match(buildFreehandSystemPrompt("work/transcript.json", "bash", false, compactTailFor(route)),
    /Turn gives ~free\/window, hit%, cost, last input, in\/out\/cached, elapsed/);
  const otherRoutes = [
    { ...route, id: "Another-Flash" },
    { ...route, provider: "another-provider" },
    { ...route, api: "openai-completions" },
  ];
  for (const other of otherRoutes) assert.equal(compactTailFor(other), false);
  const { send } = result(section, { type: "text", text: "Current report" });
  for (const other of otherRoutes.slice(0, 2)) {
    assert.match(send(other).messages.at(-1).content[1].text,
      /^\[turn 1 \| last request input unavailable/);
  }
});
