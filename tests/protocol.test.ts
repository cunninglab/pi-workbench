import test from "node:test";
import assert from "node:assert/strict";
import {
  isSessionId,
  parseHubCommand,
  parseImageAttachment,
  parseSessionDescriptor,
  parseSessionId,
  resolveLiveSocketDir,
} from "../internal/live-protocol/src/index.ts";

test("SessionId brand guard rejects path traversal and accepts valid ids", () => {
  assert.equal(isSessionId("abc-123_45.6"), true);
  assert.equal(isSessionId("../escape"), false);
  assert.equal(isSessionId("a/b"), false);
  assert.equal(isSessionId(""), false);
  assert.equal(parseSessionId("valid-id-1"), "valid-id-1");
  assert.throws(() => parseSessionId("../bad"), TypeError);
});

test("parseHubCommand validates prompt, images, deliverAs, model, thinking level", () => {
  const okPrompt = parseHubCommand({ kind: "prompt", text: "hello", deliverAs: "steer" });
  assert.equal(okPrompt.ok, true);

  const okImageOnly = parseHubCommand({
    kind: "prompt",
    text: "",
    images: [{ mimeType: "image/png", dataBase64: "iVBORw0KGgo=", name: "shot.png" }],
  });
  assert.equal(okImageOnly.ok, true);

  const badEmpty = parseHubCommand({ kind: "prompt", text: "   " });
  assert.equal(badEmpty.ok, false);

  const badMime = parseImageAttachment({ mimeType: "image/svg+xml", dataBase64: "PHN2Zz4=" });
  assert.equal(badMime.ok, false);

  const okThinking = parseHubCommand({ kind: "set_thinking_level", level: "xhigh" });
  assert.equal(okThinking.ok, true);

  const badThinking = parseHubCommand({ kind: "set_thinking_level", level: "ultra" });
  assert.equal(badThinking.ok, false);

  const badKind = parseHubCommand({ kind: "shell_exec" });
  assert.equal(badKind.ok, false);
});

test("parseSessionDescriptor validates full descriptor boundary", () => {
  const ok = parseSessionDescriptor({
    id: "sess-1",
    cwd: "/tmp/work",
    name: "test",
    ownerKind: "tui-attached",
    socketPath: "/tmp/sess-1.sock",
    sessionFile: "/tmp/sess-1.jsonl",
    transcriptPath: "/tmp/transcript.json",
    model: "openai/gpt-6.3-astra",
    thinkingLevel: "high",
    isStreaming: false,
    updatedAt: 1700000000000,
    pid: 1234,
  });
  assert.equal(ok.ok, true);

  const bad = parseSessionDescriptor({ id: "../bad", cwd: "/tmp" });
  assert.equal(bad.ok, false);
});

test("resolveLiveSocketDir respects SHE_PI_RUNTIME_DIR then XDG_RUNTIME_DIR", () => {
  assert.equal(resolveLiveSocketDir({ SHE_PI_RUNTIME_DIR: "/tmp/custom" }), "/tmp/custom/live");
  assert.equal(resolveLiveSocketDir({ XDG_RUNTIME_DIR: "/run/user/1000" }), "/run/user/1000/she-pi/live");
});
