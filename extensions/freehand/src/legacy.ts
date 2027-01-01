import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { canonicalJSON, DraftError, hash, validateAndNormalizeTranscript, type Transcript, type ViewMessage } from "./transcript.ts";
import { projectWorkMessages } from "./vault.ts";

function opaqueRefs(messages: readonly ViewMessage[]) {
  const ordered = JSON.parse(canonicalJSON(messages));
  return projectWorkMessages(ordered).flatMap(row => [
    ...(row.$ref ? [row.$ref] : []),
    ...(Array.isArray(row.content) ? row.content.flatMap(block => "$ref" in block ? [block.$ref] : []) : []),
  ]);
}

function preserveLegacyBytes(file: string, bytes: Buffer) {
  const backup = file + ".legacy-" + hash(bytes);
  const temp = backup + "." + randomUUID();
  try {
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(temp, backup);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = fs.openSync(backup, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(existing);
        if (!stat.isFile() || (stat.mode & 0o077) || stat.size !== bytes.length || !fs.readFileSync(existing).equals(bytes)) {
          throw new DraftError("Legacy draft backup conflicts with existing bytes");
        }
      } finally {
        fs.closeSync(existing);
      }
    }
    const directory = fs.openSync(path.dirname(file), "r");
    try {
      fs.fsyncSync(directory);
    } finally {
      fs.closeSync(directory);
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function importLegacyDraft(replacedFile: string | undefined, bytes: Buffer, cwd: string, baseline: readonly ViewMessage[]): Transcript["messages"] {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes), (_key, item: unknown) => {
      if (typeof item === "number" && !Number.isFinite(item)) throw new Error("Nonfinite number");
      return item;
    });
  } catch {
    throw new DraftError("Invalid legacy draft JSON");
  }
  const messages = validateAndNormalizeTranscript(value, cwd, "saved");
  for (const row of messages) {
    if (row.timestamp !== undefined && (typeof row.timestamp !== "number" || !Number.isFinite(row.timestamp))) {
      throw new DraftError("Invalid legacy draft timestamp");
    }
    if ("$ref" in row || ("content" in row && Array.isArray(row.content) && row.content.some(block => "$ref" in block))) {
      throw new DraftError("Legacy drafts cannot contain RefVault handles");
    }
  }
  const known = new Set(opaqueRefs(baseline));
  if (opaqueRefs(messages).some(ref => !known.has(ref))) {
    throw new DraftError("Legacy draft introduces opaque content outside its publication");
  }
  if (replacedFile) preserveLegacyBytes(replacedFile, bytes);
  return messages;
}
