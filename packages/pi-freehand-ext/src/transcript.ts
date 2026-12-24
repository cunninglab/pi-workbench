import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";

const imageTypes = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".webp", "image/webp"], [".gif", "image/gif"],
]);

function readImage(value: unknown, cwd: string): ImageContent {
  if (typeof value !== "string") throw new Error("image_file requires a path");
  const file = path.resolve(cwd, value);
  const mimeType = imageTypes.get(path.extname(file).toLowerCase());
  if (!mimeType) throw new Error("Unsupported image_file extension");
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 15 * 1024 * 1024) {
    throw new Error("image_file requires a regular file of at most 15MB");
  }
  const bytes = fs.readFileSync(file);
  const header = bytes.toString("latin1", 0, 12);
  const matches = (mimeType === "image/png" && header.startsWith("\x89PNG\r\n\x1a\n")) ||
    (mimeType === "image/jpeg" && header.startsWith("\xff\xd8\xff")) ||
    (mimeType === "image/webp" && bytes.length >= 12 && header.startsWith("RIFF") && header.slice(8, 12) === "WEBP") ||
    (mimeType === "image/gif" && /^GIF8[79]a/.test(header));
  if (!matches) throw new Error(`image_file does not match ${mimeType}`);
  return { type: "image", mimeType, data: bytes.toString("base64") };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateAndNormalizeTranscript(rawItems: unknown, cwd = process.cwd()): AgentMessage[] {
  if (!Array.isArray(rawItems)) throw new Error("Transcript must be a JSON array");
  const pending = new Set<string>();
  const messages = rawItems.map((item: unknown, index) => {
    if (!record(item) || typeof item.role !== "string" || !item.role.trim()) {
      throw new Error(`Missing role at message ${index}`);
    }
    if (item.role === "toolResult" &&
        (typeof item.toolCallId !== "string" || !pending.delete(item.toolCallId))) {
      throw new Error(`unpaired toolResult at message ${index}`);
    }
    if (!Array.isArray(item.content)) {
      if (item.role === "assistant" || item.role === "toolResult" ||
          (item.role === "user" && typeof item.content !== "string")) {
        throw new Error(`Invalid content at message ${index}`);
      }
      return item;
    }
    const content = item.content.map((block: unknown) => {
      if (!record(block) || typeof block.type !== "string") {
        throw new Error(`Invalid content block at message ${index}`);
      }
      if (block.type === "image_file") return readImage(block.path, cwd);
      if (block.type === "toolCall") {
        if (item.role !== "assistant" || typeof block.id !== "string" ||
            !block.id.trim() || pending.has(block.id)) {
          throw new Error(`unpaired or duplicate toolCall at message ${index}`);
        }
        pending.add(block.id);
      }
      return block;
    });
    return { ...item, content };
  });
  if (pending.size) throw new Error(`unpaired toolCall: ${[...pending].join(", ")}`);
  return messages as AgentMessage[];
}

export function buildFreehandSystemPrompt(transcriptPath: string): string {
  return `You are Freehand. Your only tool is bash.
Your editable context is the JSON message array in ${transcriptPath}. Edits apply on the next request. Keep tool calls paired with their results.
To view a local image, add { "type": "image_file", "path": "..." } to a user message's content array.`;
}
