// Pi exposes a provider-specific object before serialization. Visit declaration
// sites only. Arguments, user data and tool results may also contain "tools".
export function filterDeclarations(payload: unknown, accept: (name: unknown) => boolean) {
  if (!payload || typeof payload !== "object") return payload;
  const body = payload as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  function filtered(tools: unknown) {
    if (!Array.isArray(tools)) return;
    const keep = tools.filter(t => accept(t?.function?.name ?? t?.toolSpec?.name ?? t?.name));
    if (keep.length !== tools.length) return keep;
  }
  const tools = filtered(body.tools);
  if (tools) patch.tools = tools;
  const bedrock = body.toolConfig as { tools?: unknown } | undefined;
  const specs = filtered(bedrock?.tools);
  if (specs) patch.toolConfig = { ...bedrock, tools: specs };
  const config = body.config as { tools?: unknown } | undefined;
  if (Array.isArray(config?.tools)) {
    const declarations = config.tools.flatMap(t => Array.isArray(t?.functionDeclarations) ? t.functionDeclarations : []);
    const keep = declarations.filter(t => accept(t?.name));
    if (keep.length !== declarations.length || config.tools.some(t => !Array.isArray(t?.functionDeclarations) || Object.keys(t).length !== 1)) {
      patch.config = { ...config, tools: keep.length ? [{ functionDeclarations: keep }] : [] };
    }
  }
  const context = body.context as { messages?: unknown } | undefined;
  for (const [field, items] of [["input", body.input], ["context", context?.messages], ["messages", body.messages]] as const) {
    if (!Array.isArray(items)) continue;
    const key = field === "context" ? "toolsAdded" : "tools";
    let updated;
    for (const [index, item] of items.entries()) {
      if (field === "input" ? item?.type !== "additional_tools" && item?.type !== "tool_search_output"
        : item?.role !== "system") continue;
      const keep = filtered(item[key]);
      const blocks = field === "messages" && Array.isArray(item.content) ? item.content : undefined;
      const content = blocks?.filter((block: { type?: string; tool?: { definition?: { name?: unknown } } }) =>
        block?.type !== "tool_addition" || accept(block.tool?.definition?.name));
      if (!keep && content?.length === blocks?.length) continue;
      const row = { ...item };
      if (keep) row[key] = keep;
      if (content) row.content = content;
      updated ??= items.slice();
      // Kimi and Anthropic may emit an entire system row just to add tools.
      // A Responses search output, even empty, still answers a search call.
      updated[index] = field === "messages" && !row.tools?.length && !row.content?.length ? undefined : row;
    }
    if (!updated) continue;
    if (field === "context") patch.context = { ...context, messages: updated };
    else patch[field] = field === "messages" ? updated.filter(row => row !== undefined) : updated;
  }
  return Object.keys(patch).length ? { ...body, ...patch } : payload;
}

const claudeNames = new Map([["bash", "Bash"], ["read", "Read"], ["grep", "Grep"]]);

// Pi's Anthropic OAuth adapter title-cases Claude Code tool names (leaving
// non-Claude-Code names such as find and ls lowercase) and converts them back
// on receipt. Custom betas can erase all OAuth markers. The adapter prepends
// its identity block even with custom betas.
export function allowedDeclarations(payload: unknown, api: string | undefined, allowed: readonly string[]) {
  const oauthAliases = allowed.flatMap(name => {
    const title = claudeNames.get(name);
    return title ? [title] : [];
  });
  const body = payload as { system?: unknown; tools?: unknown } | undefined;
  const titleCase = api === "anthropic-messages" && Array.isArray(body?.system)
    && body.system[0]?.text === "You are Claude Code, Anthropic's official CLI for Claude."
    && Array.isArray(body.tools) && body.tools.some(t => typeof t?.name === "string" && oauthAliases.includes(t.name));
  const names = titleCase ? allowed.map(name => claudeNames.get(name) ?? name) : allowed;
  return filterDeclarations(payload, name => typeof name === "string" && names.includes(name));
}
