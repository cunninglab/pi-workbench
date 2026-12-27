import { constants, closeSync, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { parseFrontmatter, type ExtensionAPI, type SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

type Expansion = { prompt: string; label?: string } | { error: string };

const skillPrefix = "skill:";
const aliasName = /^[a-z][a-z\d-]*$/;
// Pi 1.11/1.12 omit interactive built-ins from getCommands(). Reserve those names.
const interactiveCommands = new Set([
  "settings", "model", "tree", "thinking", "scoped-models", "export", "import", "share", "bug",
  "copy", "name", "session", "changelog", "hotkeys", "fork", "clone", "trust", "login", "logout",
  "new", "compact", "resume", "reload", "quit", "debug", "arminsayshi", "radius", "dementedelves",
]);

function readResource(path: string): string {
  if (!isAbsolute(path) || !path.endsWith(".md") || /[\x00-\x1f\x7f]/.test(path) || realpathSync(path) !== path) {
    throw new Error("Expected a canonical Markdown resource path");
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Expected a regular file");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function escapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function fillTemplate(body: string, input: string): string {
  // Match Pi's documented argument syntax, including unclosed quotes as literal text.
  const words = /"((?:[^"\\]|\\(?!")|\\")*)"(\S*)|'((?:[^'\\]|\\(?!')|\\')*)'(\S*)|(\S+)/g;
  const args = Array.from(input.matchAll(words), (match) => {
    const [, doubleQuoted, doubleTail, singleQuoted, singleTail, bare] = match;
    if (doubleQuoted !== undefined) return doubleQuoted.replaceAll('\\"', '"') + (doubleTail ?? "");
    if (singleQuoted !== undefined) return singleQuoted.replaceAll("\\'", "'") + (singleTail ?? "");
    return bare ?? "";
  });
  const joined = args.join(" ");
  const valueOf = (target: string) => target === "@" || target === "ARGUMENTS" ? joined : args[Number(target) - 1];

  return body.replace(/\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
    (_match, target: string | undefined, fallback: string, start: string | undefined, length: string | undefined, position: string) => {
      if (target !== undefined) return valueOf(target) || fallback;
      if (start === undefined) return valueOf(position) ?? "";
      const offset = Math.max(0, Number(start) - 1);
      return args.slice(offset, length === undefined ? undefined : offset + Number(length)).join(" ");
    });
}

function resolveCommand(matches: SlashCommandInfo[], name: string): SlashCommandInfo | { error: string } {
  if (interactiveCommands.has(name) || matches.some(({ source }) => source === "extension")) {
    return { error: "Run this command in main · Sidechat expands skills and templates" };
  }
  const skills = matches.filter(({ source }) => source === "skill");
  const eligible = skills.length ? skills : matches.filter(({ source }) => source === "prompt");
  if (eligible.length > 1) return { error: "Duplicate resource name · Resolve the conflict in main" };
  return eligible[0] ?? { error: "Unknown skill or prompt template" };
}

export function resources(pi: ExtensionAPI): {
  expand(text: string): Expansion;
  suggestions(prefix: string): AutocompleteItem[];
} {
  return {
    expand(text) {
      const invocation = text.trim().match(/^([/$])(\S*)(?:\s+([\s\S]*))?$/);
      if (!invocation) return { prompt: text };
      const [, sigil, token = "", args = ""] = invocation;
      const alias = sigil === "$";
      if (alias && !aliasName.test(token)) return { prompt: text };
      const name = alias ? `${skillPrefix}${token}` : token;

      try {
        const command = resolveCommand(pi.getCommands().filter((command) => command.name === name), name);
        if ("error" in command) return command;
        if (alias && command.source !== "skill") return { error: "Unknown skill" };

        const path = command.sourceInfo.path;
        const { frontmatter, body } = parseFrontmatter(readResource(path));
        const label = `${sigil}${token}`;
        if (command.source === "skill") {
          const skill = name.slice(skillPrefix.length);
          const declaredName = typeof frontmatter.name === "string" && frontmatter.name ? frontmatter.name : basename(dirname(path));
          if (skill !== declaredName || typeof frontmatter.description !== "string" || !frontmatter.description.trim() || !body.trim()) {
            return { error: "Skill file changed or is empty · Reload in main" };
          }
          const block = `<skill name="${escapeAttribute(skill)}" location="${escapeAttribute(path)}">\nReferences are relative to ${dirname(path)}.\n\n${body.trim()}\n</skill>`;
          return { prompt: args ? `${block}\n\n${args}` : block, label };
        }

        const prompt = fillTemplate(body, args);
        return prompt.trim() ? { prompt, label } : { error: "The expanded template is empty" };
      } catch {
        return { error: "Couldn't read the resource · Check it and reload in main" };
      }
    },
    suggestions(prefix) {
      if (!/^[/$]\S*$/.test(prefix)) return [];
      try {
        const commands = pi.getCommands();
        const alias = prefix.startsWith("$");
        const showSkills = pi.getSettings().enableSkillCommands !== false;
        const items: AutocompleteItem[] = [];
        const byName = new Map<string, SlashCommandInfo[]>();
        for (const command of commands) {
          const matches = byName.get(command.name);
          if (matches) matches.push(command);
          else byName.set(command.name, [command]);
        }
        for (const [name, matches] of byName) {
          const command = resolveCommand(matches, name);
          if ("error" in command) continue;
          if (command.source === "skill" && !showSkills) continue;
          const skill = name.slice(skillPrefix.length);
          if (alias && (command.source !== "skill" || !aliasName.test(skill))) continue;
          const value = alias ? `$${skill}` : `/${name}`;
          if (value.startsWith(prefix)) items.push({ value, label: value, description: command.description });
        }
        return items;
      } catch {
        return [];
      }
    },
  };
}
