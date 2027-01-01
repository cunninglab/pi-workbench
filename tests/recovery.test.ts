import assert from "node:assert/strict";
import test from "node:test";
import { fallback, protocolRejection, retainedRows } from "../extensions/freehand/src/recovery.ts";
import type { Transcript } from "../extensions/freehand/src/transcript.ts";

test("old pending records cannot restore deleted rows or duplicate retained occurrences", () => {
  const a = { role: "user", content: "a", timestamp: 1 } as const;
  const b = { role: "user", content: "b", timestamp: 2 } as const;
  const rows = [b, { timestamp: 1, content: "a", role: "user" } as const];
  const healthy = [a, a, { ...b, content: "deleted" }, b];
  assert.deepEqual(retainedRows(healthy, rows), [1, 0]);
  assert.deepEqual(fallback({ revision: "old", healthy }, rows, rows), [a, b]);
  for (const keep of [[-1], [0, 0], [2]]) {
    assert.throws(() => fallback({ revision: "new", keep }, rows, rows), /rollback row/);
  }
});


const image = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" } as const;
const added = { role: "user" as const, timestamp: 1, content: [image] };
const text = { role: "user", timestamp: 1, content: "candidate" } as const;
const responses = { api: "openai-responses", provider: "openai" };
const chat = { api: "openai-completions", provider: "fixture" };

test("a recognized image diagnostic requires an image removed by recovery", () => {
  for (const status of [400, 413, 415, 422]) {
    for (const errorMessage of [
      "Malformed image",
      "Invalid image data",
      "Error while decoding image: unexpected end of file",
      "图片解析错误，图片格式无效",
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.0.content.0.image: invalid image data: decode failed"}}',
    ]) {
      if (errorMessage.startsWith("400 ") && status !== 400) continue;
      assert.ok(protocolRejection(status, { ...chat, errorMessage }, [added], []), errorMessage);
      assert.ok(!protocolRejection(status, { ...chat, errorMessage }, [added, text], [added]), errorMessage);
    }
  }
  const kept = { ...added, content: [{ ...image, data: "YWJj" }] };
  const targeted = { ...chat, errorMessage: '400 {"error":{"param":"messages[1].content[1].image_url","message":"Invalid image data"}}' };
  assert.ok(!protocolRejection(400, targeted, [kept, added], [kept]));
  const failure = { ...chat, errorMessage: "Invalid image data" };
  assert.ok(!protocolRejection(400, failure, [added, kept], [kept]));
  assert.ok(!protocolRejection(400, failure, [added], [{ ...added, timestamp: 2 }]));
  for (const status of [undefined, 401, 403, 404, 408, 429, 500]) {
    assert.ok(!protocolRejection(status, failure, [added], []));
  }
});

test("vague and unrelated failures remain pending even with changed images and text", () => {
  for (const errorMessage of [undefined, "", "bad edited context", "billing", "invalid_api_key", "model_not_found",
    "rate_limit_exceeded", "Your credit balance is too low", "Insufficient account balance",
    "account balance is insufficient", "余额不足", "Invalid image data: the access token has expired",
    "Request failed while loading credentials. Invalid image data", "401 Invalid image data",
    '400: {"message":"Invalid image data","param":"temperature"}',
    '400 {"error":{"message":"Invalid image data","code":"insufficient_quota"}}',
    '400 {"error":{"message":"Invalid image data"}',
  ]) {
    assert.ok(!protocolRejection(400, { ...chat, errorMessage }, [added, text], []), errorMessage);
  }
});

test("message content and role sequence errors require relevant changes", () => {
  const content = { ...chat, errorMessage: "Invalid message content" };
  assert.ok(protocolRejection(422, content, [text], []));
  assert.ok(!protocolRejection(422, content, [text], [{ ...text, timestamp: 2 }]));
  const sequence = { ...chat, errorMessage: "Messages must alternate between user and assistant roles" };
  assert.ok(protocolRejection(400, sequence, [text, text], [text]));
  assert.ok(!protocolRejection(400, sequence, [text], [{ ...text, content: "different" }]));
});

test("an identified tool call must be part of the changed exchange", () => {
  const exchange = (id: string): Transcript["messages"] => [
    { role: "assistant", timestamp: 1, provider: chat.provider, api: chat.api, model: "mock-local",
      stopReason: "toolUse", content: [{ type: "toolCall", id, name: "bash", arguments: { command: "true" } }] },
    { role: "toolResult", timestamp: 2, toolCallId: id, toolName: "bash", isError: false,
      content: [{ type: "text", text: "done" }] },
  ];
  const failure = { ...responses, errorMessage: "No tool output found for function call call_edit." };
  const pair = exchange("call_edit|fc_item");
  assert.ok(protocolRejection(400, failure, pair, []));
  assert.ok(!protocolRejection(400, failure, [...pair, ...exchange("other|fc_b")], pair));
  assert.ok(!protocolRejection(400, { ...chat, errorMessage: failure.errorMessage }, pair, []));
  const retained = exchange("unchanged");
  const submitted = [...exchange("edited"), ...retained];
  assert.ok(protocolRejection(400, { ...chat, errorMessage: "No tool output found for function call edited." }, submitted, retained));
  assert.ok(!protocolRejection(400, { ...chat, errorMessage: "No tool output found for function call unchanged." }, submitted, retained));
  assert.ok(!protocolRejection(400, { ...chat, errorMessage: "No tool output found for function call missing." }, submitted, retained));
});

test("a Responses stream can reject an added image after HTTP success", () => {
  const failure = { ...responses, errorMessage: "invalid_image: could not parse image: unexpected end of file" };
  const other = { ...added, content: [{ ...image, data: "YWJj" }] };
  assert.ok(protocolRejection(200, failure, [added, other], []));
  assert.ok(!protocolRejection(200, failure, [added, other], [other]));
  assert.ok(!protocolRejection(200, failure, [added], [added]));
  assert.ok(!protocolRejection(200, failure, [], []));
  assert.ok(!protocolRejection(200, { ...failure, provider: "custom" }, [added], []));
  assert.ok(!protocolRejection(200, { ...failure, api: "openai-completions" }, [added], []));
  for (const errorMessage of ["unexpected end of file", "connection reset", "could not parse image",
    "quota exceeded", "response stream closed", "could not parse image: unexpected end of file, retry",
    "server_error: could not parse image: unexpected end of file"]) {
    assert.ok(!protocolRejection(200, { ...failure, errorMessage }, [added], []));
  }
});

test("Messages reports the malformed image inside an invalid parameter envelope", () => {
  const reply = { provider: "minimax-cn", api: "anthropic-messages",
    errorMessage: '400 {"type":"error","error":{"type":"invalid_request_error","message":"invalid param: invalid image content: decode image error: unexpected EOF"}}' };
  assert.ok(protocolRejection(400, reply, [added], []));
  assert.ok(!protocolRejection(400, reply, [added], [added]));
  assert.ok(!protocolRejection(400, { ...reply, errorMessage: "Invalid param: temperature" }, [added], []));
});

test("Responses uses a field prefix for an image decoding failure over an accepted stream", () => {
  const reply = { provider: "openai", api: "openai-responses",
    errorMessage: "input_image image_url could not parse image: unexpected end of file" };
  assert.ok(protocolRejection(200, reply, [added], []));
  assert.ok(!protocolRejection(200, reply, [added], [added]));
  assert.ok(!protocolRejection(200, { ...reply, errorMessage: "authentication: " + reply.errorMessage }, [added], []));
});
