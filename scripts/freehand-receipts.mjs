import { countCacheReads } from "../extensions/freehand/src/tail.ts";

export const environmentMarker = "[Freehand environment |";
const tailSeparator = "\n\n[turn ";
const counter = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function changedSuffixBytes(previous, next) {
  const before = Buffer.from(previous);
  const after = Buffer.from(next);
  let i = 0;
  while (i < before.length && before[i] === after[i]) i++;
  return before.length - i;
}

export function sampleAge(last) {
  const age = / (\d+) ?ms\]/.exec(last.slice(last.lastIndexOf(environmentMarker)))?.[1];
  return age === undefined ? null : Number(age);
}

export function requestHistory(payload, api) {
  return api === "openai-responses" ? payload.input : payload.messages;
}

export function declaredToolNames(payload, api) {
  const tools = payload.tools?.slice() ?? [];
  if (api === "openai-responses") {
    for (const item of payload.input) {
      if (item.type === "additional_tools" || item.type === "tool_search_output") tools.push(...(item.tools ?? []));
    }
  }
  return tools.map(tool => (tool.function?.name ?? tool.name ?? tool.type).toLowerCase());
}

export function requestView(messages, api, instructions) {
  const stable = messages.map(message => {
    if (!Array.isArray(message.content)) return message;
    const content = message.content.map(({cache_control, ...block}) => block);
    return { ...message, content };
  });
  if (api === "openai-responses" && typeof instructions === "string" &&
      instructions.startsWith("[turn ") && instructions.includes("\n" + environmentMarker)) {
    return { stable, tail: true };
  }
  const last = stable.at(-1);
  const field = api === "openai-responses" && last?.type === "function_call_output" ? "output" : "content";
  const body = last?.[field];
  const text = Array.isArray(body) ? body.at(-1)?.text : body;
  if (typeof text !== "string" || !text.includes(environmentMarker)) return {stable, tail: false};
  const standalone = text.startsWith("[turn ") || text.startsWith(tailSeparator);
  if (standalone && Array.isArray(body)) {
    const remaining = body.slice(0, -1);
    stable.splice(-1, 1, ...(remaining.length || field === "output" ? [{ ...last, [field]: remaining }] : []));
  } else if (last.role === "user" && text.startsWith("[turn ")) {
    stable.pop();
  } else if (typeof body === "string" && text.lastIndexOf(tailSeparator) !== -1) {
    stable[stable.length - 1] = { ...last, [field]: text.slice(0, text.lastIndexOf(tailSeparator)) };
  } else return {stable, tail: false};
  return {stable, tail: true};
}

export function observeUsage(current, api, data) {
  const model = api === "openai-responses" ? data.response?.model :
    api === "anthropic-messages" ? data.message?.model : data.model;
  if (typeof model === "string" && model.length) {
    current.responseModel = current.responseModel && current.responseModel !== model ? "inconsistent" : model;
  }
  if (api === "openai-responses") {
    if (data.type !== "response.completed" && data.type !== "response.incomplete") return;
    const usage = data.response?.usage;
    if (!usage) return;
    current.input = counter(usage.input_tokens);
    current.output = counter(usage.output_tokens);
    current.cache = counter(usage.input_tokens_details?.cached_tokens);
    current.cacheWrite = counter(usage.input_tokens_details?.cache_write_tokens);
    current.inputComplete = current.input !== null;
    return;
  }
  if (api === "anthropic-messages") {
    const usage = data.type === "message_start" ? data.message?.usage :
      data.type === "message_delta" ? data.usage : undefined;
    if (!usage) return;
    current.uncachedInput = counter(usage.input_tokens) ?? current.uncachedInput;
    current.output = counter(usage.output_tokens) ?? current.output;
    current.cache = counter(usage.cache_read_input_tokens) ?? current.cache;
    current.cacheWrite = counter(usage.cache_creation_input_tokens) ?? current.cacheWrite;
    if (current.uncachedInput != null) {
      current.input = current.uncachedInput + (current.cache ?? 0) + (current.cacheWrite ?? 0);
      current.inputComplete = current.cache !== null && current.cacheWrite !== null;
    }
    return;
  }
  const usage = data.usage ?? data.choices?.[0]?.usage;
  if (!usage) return;
  current.input = counter(usage.prompt_tokens) ?? current.input;
  current.output = counter(usage.completion_tokens) ?? current.output;
  current.cache = countCacheReads(usage) ?? current.cache;
  current.cacheWrite = counter(usage.prompt_tokens_details?.cache_write_tokens) ?? current.cacheWrite;
  current.inputComplete = current.input != null;
}
