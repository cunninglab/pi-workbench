import { canonicalJSON, hash, type Transcript, type ViewMessage } from "./transcript.ts";
import { projectWorkMessages, type WorkMessage } from "./vault.ts";

export type PendingRecord = { revision: string } & ({ keep: number[] } | { healthy: WorkMessage[] });

function* groups(rows: readonly WorkMessage[]) {
  for (let start = 0; start < rows.length;) {
    let end = start + 1;
    while (rows[end]?.role === "toolResult") end++;
    const key = hash(canonicalJSON(rows.slice(start, end)));
    yield { key, start, end };
    start = end;
  }
}

// A rollback can only select complete groups from the submitted view. Consume
// occurrences once so deleting one of two equal groups stays effective.
export function retainedRows(accepted: readonly WorkMessage[], submitted: readonly WorkMessage[]) {
  const available = new Map<string, number[]>();
  for (const { key, start } of groups(submitted)) {
    const positions = available.get(key) ?? [];
    positions.push(start);
    available.set(key, positions);
  }
  const keep: number[] = [];
  for (const { key, start, end } of groups(accepted)) {
    const offset = available.get(key)?.pop();
    if (offset === undefined) continue;
    for (let i = 0; i < end - start; i++) keep.push(offset + i);
  }
  return keep;
}

export function preparePendingView(candidate: Transcript["messages"], suffix: Transcript["messages"],
  healthy: Transcript["messages"], unchanged: number) {
  const submitted = candidate.concat(suffix);
  const retained = retainedRows(projectWorkMessages(healthy), projectWorkMessages(submitted));
  const positions = new Map<number, number>();
  const messages: Transcript["messages"] = [];
  for (const [index, row] of submitted.entries()) {
    // Opaque reasoning depends on its original prefix. Do not replay it after an edit
    // changes that prefix. Match the original groups before dropping the stale blocks.
    if (index >= unchanged && index < candidate.length && row.role === "assistant") {
      const content = row.content.filter(block => block.type !== "thinking");
      if (content.length === 0 && row.content.length > 0) continue;
      positions.set(index, messages.length);
      messages.push(content.length === row.content.length ? row : { ...row, content });
    } else {
      positions.set(index, messages.length);
      messages.push(row);
    }
  }
  const keep = retained.flatMap(index => {
    const position = positions.get(index);
    return position === undefined ? [] : [position];
  });
  return { messages, keep };
}

export function fallback(record: PendingRecord, rows: WorkMessage[], messages: Transcript["messages"]) {
  const keep = "keep" in record ? record.keep : retainedRows(record.healthy, rows);
  if (new Set(keep).size !== keep.length) throw new Error("Repeated rollback row");
  return keep.map(index => {
    if (!Number.isSafeInteger(index) || index < 0 || index >= messages.length) throw new Error("Invalid rollback row");
    return messages[index]!;
  });
}

type Reply = { provider: string; api: string; errorMessage?: string };

const unrelatedError = /quota|billing|payment|subscription|api[_ -]?key|authentication|unauthorized|permission denied|model[_ -]not[_ -]found|rate[_ -]?limit|(?:insufficient|credit|account)[_ -]balance|insufficient[_ -](?:credits?|funds)|余额不足|额度不足|(?:token|credentials?)\b.{0,30}\bexpired|expired.{0,30}\b(?:token|credentials?)/i;

function rejectionDetail(status: number, error: string) {
  const envelope = /^(?:[\w.-]+ API error \((\d{3})\):\s*)?(?:(\d{3})(?:\s*:\s*|\s+))?/i.exec(error)!;
  if ([envelope[1], envelope[2]].some(code => code !== undefined && Number(code) !== status)) return;
  const detail = error.slice(envelope[0].length);
  if (!detail.startsWith("{")) return detail;
  try {
    const body = JSON.parse(detail);
    const problem: { message?: unknown; type?: unknown; code?: unknown; param?: unknown } | undefined =
      body?.error ?? body;
    if (typeof problem?.message !== "string" || unrelatedError.test(String(problem.type)) ||
        unrelatedError.test(String(problem.code))) return;
    if (problem.param != null && (typeof problem.param !== "string" ||
        !/^(?:messages|input)(?:$|\.|\[)/i.test(problem.param))) return;
    const field = typeof problem.param === "string" && /[.\[]\d/.test(problem.param) ? problem.param + ": " : "";
    return field + problem.message.trim();
  } catch {
    return;
  }
}

function hasImage(rows: ViewMessage[], userOnly = false) {
  return rows.some(row => (!userOnly || row.role === "user") && "content" in row &&
    Array.isArray(row.content) && row.content.some(block => block.type === "image"));
}

function toolExchange(rows: ViewMessage[], id: string | undefined, api: string) {
  const matches = (value: string) => !id || (api === "openai-responses" ? value.split("|", 1)[0] : value) === id;
  const exchange: unknown[] = [];
  for (const row of rows) {
    if (row.role === "assistant") {
      for (const block of row.content) {
        if (block.type === "toolCall" && matches(block.id)) exchange.push(block);
      }
    }
    if (row.role === "toolResult" && matches(row.toolCallId)) {
      exchange.push({ id: row.toolCallId, name: row.toolName, content: row.content, isError: row.isError });
    }
  }
  return canonicalJSON(exchange);
}

function messageContent(rows: ViewMessage[]) {
  return canonicalJSON(rows.flatMap(row => {
    if (!("content" in row)) return [];
    const content = row.role === "assistant" ? row.content.filter(block => block.type === "text") : row.content;
    if (Array.isArray(content) && !content.length) return [];
    return [{ role: row.role, content }];
  }));
}

const transcriptField = /^(?:messages|input)(?:\.?\[\d+\]|\.[\w]+)+\s*:\s*/i;
const imageErrors = [
  /^(?:invalid|malformed|unsupported|corrupt(?:ed)?) image\b/i,
  /^(?:could not|unable to|failed to|cannot) (?:parse|decode|read) (?:the )?image\b/i,
  /^error (?:while |when )?(?:parsing|decoding|reading) (?:the )?image\b/i,
  /^image (?:decode|decoding|parsing) (?:error|failed)\b/i,
  /^(?:the )?(?:request|message) contains (?:an? )?invalid image\b/i,
  /^(?:the )?image (?:could not be decoded|cannot be decoded|is too large)\b/i,
  /^decode image(?: content| data)? (?:error|failed)\b/i,
  /^(?:您的|输入的|该)?图片.{0,20}(?:解析|格式|解码).{0,20}(?:错误|失败|无效)/,
  /^(?:(?:解析|解码)图片.{0,20}(?:错误|失败)|(?:不支持|无效的?)图片格式|(?:错误|失败)[:：]\s*图片(?:解析|解码|格式))/,
];
const responsesImageError = /^(?:(?:Error Code )?(?:[a-z_]*image[a-z_]*|invalid_request_error|invalid_value|unknown):\s*)?(?:input_image image_url )?could not parse image: unexpected end of file$/i;
const toolError = /^(?:invalid (?:tool call|tool result|tool_use|tool_result)\b|unexpected (?:tool_use|tool_result)(?:_id)?\b|tool_use ids? (?:was|were) found without (?:a )?corresponding tool_result\b)/i;

export function protocolRejection(
  status: number | undefined, reply: Reply, submitted: ViewMessage[], retained: ViewMessage[],
): status is number {
  const error = reply.errorMessage?.trim() ?? "";
  if (status === 200) {
    return reply.provider === "openai" && reply.api === "openai-responses" &&
      responsesImageError.test(error) &&
      hasImage(submitted, true) && !hasImage(retained);
  }
  if (status === undefined || ![400, 413, 415, 422].includes(status)) return false;
  const detail = rejectionDetail(status, error);
  if (!detail || unrelatedError.test(detail)) return false;
  const reason = detail.replace(/^(?:invalid request(?: error)?|invalid param|请求错误|参数错误)\s*[:：]\s*/i, "");
  const field = transcriptField.exec(reason)?.[0] ?? "";
  const problem = reason.slice(field.length);
  if (imageErrors.some(pattern => pattern.test(problem))) {
    return hasImage(submitted) && !hasImage(retained);
  }
  if (field) return false;
  const call = /^(?:no tool output found for function call |unexpected tool_use_id found in tool_result blocks:\s*)([\w-]+)\b/i.exec(problem);
  if (call || toolError.test(problem)) {
    return toolExchange(submitted, call?.[1], reply.api) !== toolExchange(retained, call?.[1], reply.api);
  }
  if (/^(?:invalid|malformed|unsupported) (?:message content|content block)\b/i.test(problem)) {
    return messageContent(submitted) !== messageContent(retained);
  }
  if (/^(?:messages? (?:must|should) alternate\b|(?:invalid|malformed) (?:message order|message sequence)\b)/i.test(problem)) {
    return submitted.map(row => row.role).join(",") !== retained.map(row => row.role).join(",");
  }
  return false;
}
