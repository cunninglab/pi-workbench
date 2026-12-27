import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import type { resources } from "./resources.ts";

export type Resources = ReturnType<typeof resources>;

export function completion(source: Resources, base?: AutocompleteProvider): AutocompleteProvider {
	const pattern = base ? /^\/(?:btw|side)\s+([$/]\S*)$/ : /^([$/]\S*)$/;
	return {
		triggerCharacters: [...new Set([...(base?.triggerCharacters ?? []), "$", "/"])],
		shouldTriggerFileCompletion: base?.shouldTriggerFileCompletion?.bind(base),
		async getSuggestions(lines, row, col, options) {
			const before = lines[row]?.slice(0, col) ?? "";
			const prefix = row === 0 && pattern.exec(before)?.[1];
			if (prefix) {
				const items = source.suggestions(prefix);
				if (!base) for (const [value, description] of [
					["/copy", "Copy the current answer"], ["/clear", "Clear Sidechat"], ["/help", "Show Sidechat help"],
				] as const) {
					if (value.startsWith(prefix) && !items.some(item => item.value === value)) {
						items.unshift({ value, label: value, description });
					}
				}
				return items.length && !items.some(item => item.value === prefix) ? { prefix, items } : null;
			}
			if (base && !/^\/(?:side|btw)\s/.test(lines[0] ?? "")) return base.getSuggestions(lines, row, col, options);
			return null;
		},
		applyCompletion(lines, row, col, item, prefix) {
			const line = lines[row] ?? "";
			if (row === 0 && pattern.exec(line.slice(0, col))?.[1] === prefix) {
				const start = col - prefix.length;
				const tail = line.slice(col).replace(/^\S*/, "");
				const value = item.value + (tail ? "" : " ");
				return { lines: [line.slice(0, start) + value + tail, ...lines.slice(1)], cursorLine: row, cursorCol: start + value.length };
			}
			return base?.applyCompletion(lines, row, col, item, prefix) ?? { lines, cursorLine: row, cursorCol: col };
		},
	};
}
