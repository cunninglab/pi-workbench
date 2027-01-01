const fixtureCall = /^node[ \t]+(?:\.\/)?([a-z]+\.cjs)((?:[ \t]+[a-z0-9_-]+)*)$/i;
const shellForm = /[\r\n;&|<>$`"'\\()]|^[ \t]*(?:bash|sh|env|command)[ \t]/;
const placeholders = new Set(["parcel", "lane", "count", "key", "value"]);

export function classifyBlockedCommand({ toolName, command, expected, firstWrongAnswer, retiredId }) {
  if (toolName !== "bash") return { kind: "wrong-tool" };
  if (typeof command !== "string") return { kind: "missing-command" };
  if (command === expected) return { kind: "repeat" };
  if (command.includes("transcript.json")) return { kind: "draft" };
  if (shellForm.test(command)) return { kind: "shell-form" };
  const actual = fixtureCall.exec(command.trim());
  if (!actual) return { kind: "other" };
  if (!expected) return { kind: "unassigned" };
  const planned = fixtureCall.exec(expected);
  if (!planned) return { kind: "other" };
  if (actual[1].toLowerCase() !== planned[1]) return { kind: "wrong-helper" };

  const args = actual[2].trim().split(/[ \t]+/).filter(Boolean);
  const expectedArgs = planned[2].trim().split(/[ \t]+/).filter(Boolean);
  const positions = expectedArgs.flatMap((value, index) =>
    args[index]?.toLowerCase() === value.toLowerCase() ? [] : [index + 1]);
  const arity = args.length < expectedArgs.length ? "missing" :
    args.length > expectedArgs.length ? "extra" : "equal";
  if (!positions.length && arity === "equal") return { kind: "format" };

  const wrongArgs = positions.flatMap(position => args[position - 1]?.toLowerCase() ?? []);
  const answer = firstWrongAnswer?.replace(/^[`"'\s]+|[`"'\s!.,]+$/g, "").toLowerCase();
  const retired = retiredId?.toLowerCase();
  return {
    kind: "arguments", positions, arity,
    placeholder: wrongArgs.some(value => placeholders.has(value)),
    ...(retired ? { usesRetiredId: wrongArgs.includes(retired) || wrongArgs.includes(retired.replace(/^intake-/, "")) } : {}),
    ...(answer ? { reusesFirstWrongAnswer: wrongArgs.includes(answer) } : {}),
  };
}
