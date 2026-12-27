import { resources } from "./resources.ts";
import { completion } from "./complete.ts";
import { CustomEditor, parseSkillBlock, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, isKeyRelease, matchesKey } from "@earendil-works/pi-tui";
import { panelHeight, SidePanel, SideView } from "./panel.ts";
import { cleanText, isMainView, SideThread } from "./thread.ts";

const INCOMPATIBLE = "Sidechat requires Pi's overlay and model APIs";

export default function sidechat(pi: ExtensionAPI) {
	const source = resources(pi);
	let clearStatus: (() => void) | undefined;
	let thread: SideThread | undefined;
	let view = new SideView();
	let closePanel: (() => void) | undefined;
	let endReturn: (() => void) | undefined;

	function readMain(ctx: ExtensionContext) {
		const replies: unknown[] = [];
		pi.events.emit("she-pi.read-context.v1", {
			sessionId: ctx.sessionManager.getSessionId(),
			accept: (view: unknown) => { replies.push(view); },
		});
		return replies.length === 1 ? replies[0] : undefined;
	}

	function reset() {
		endReturn?.();
		closePanel?.();
		clearStatus?.();
		if (thread) {
			thread.onChange = undefined;
			thread.clear();
			thread = undefined;
		}
		view = new SideView();
	}

	pi.on("session_shutdown", reset);
	pi.on("session_tree", reset);
	pi.on("model_select", reset);

	async function open(ctx: ExtensionContext, seed = "", pending: string[] = []) {
		if (ctx.mode !== "tui") {
			ctx.ui?.notify?.("Sidechat requires an interactive terminal", "warning");
			return;
		}
		if (closePanel) return;
		endReturn?.();
		if (typeof ctx.ui?.onTerminalInput !== "function") {
			ctx.ui?.notify?.(INCOMPATIBLE, "warning");
			return;
		}
		const release = ctx.ui.onTerminalInput(data => {
			pending.push(data);
			return { consume: true };
		});
		if (typeof ctx.ui.custom !== "function" || typeof ctx.modelRegistry?.streamSimple !== "function") {
			setTimeout(release, 0);
			ctx.ui?.notify?.(INCOMPATIBLE, "warning");
			return;
		}
		const model = ctx.model;
		if (!model || model.api === "pi-virtual") {
			setTimeout(release, 0);
			ctx.ui.notify("Select a non-virtual model for Sidechat", "warning");
			return;
		}
		const activeThread = thread ??= new SideThread(model, ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry), () => readMain(ctx), () => {
			const thinking = pi.getThinkingLevel();
			return {
				blockImages: pi.getSettings().images?.blockImages ?? false,
				reasoning: thinking === "off" ? undefined : thinking,
			};
		});
		let done: (() => void) | undefined;
		let overlay = false;
		let panel: SidePanel | undefined;
		let terminal: { columns: number; rows: number } | undefined;
		const close = () => {
			if (closePanel !== close) return;
			closePanel = undefined;
			if (activeThread.running) {
				ctx.ui.setStatus("sidechat", "Sidechat answering · Alt+/");
				activeThread.onChange = () => {
					if (activeThread.running) return;
					activeThread.onChange = undefined;
					const ok = activeThread.exchanges.at(-1)?.state === "complete";
					ctx.ui.setStatus("sidechat", ok ? "Sidechat answered · Alt+/" : "Sidechat stopped · Alt+/");
				};
			} else activeThread.onChange = undefined;
			done?.();
		};
		const returnToMain = () => {
			close();
			let closing = true;
			let paste = "";
			let flush: ReturnType<typeof setTimeout> | undefined;
			const release = ctx.ui.onTerminalInput(data => {
				if (isKeyRelease(data)) return;
				const keys = getKeybindings();
				const submit = keys.matches(data, "tui.input.submit") || keys.matches(data, "app.message.followUp");
				if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
					paste += data.slice(6, -6);
					clearTimeout(flush);
					flush = setTimeout(finish, 32);
					return { consume: true };
				}
				if ((closing && !matchesKey(data, "alt+/")) || (submit && paste)) {
					if (paste) {
						view.input?.handleInput(`\x1b[200~${paste}\x1b[201~`);
						ctx.ui.setStatus("sidechat", "Paste kept in Sidechat · Alt+/");
						paste = "";
					}
					return { consume: true };
				}
				finish();
			});
			function finish() {
				endReturn?.();
				if (paste) ctx.ui.pasteToEditor(paste);
			}
			endReturn = () => {
				release();
				clearTimeout(flush);
				endReturn = undefined;
			};
			queueMicrotask(() => { closing = false; });
		};
		clearStatus = () => ctx.ui.setStatus("sidechat", undefined);
		clearStatus();
		closePanel = close;
		let guard: ReturnType<typeof setTimeout> | undefined;
		try {
			const session = ctx.ui.custom<void>((tui, theme, _keys, finish) => {
				done = finish;
				if (!tui.terminal || typeof tui.requestRender !== "function") throw new Error(INCOMPATIBLE);
				terminal = tui.terminal;
				panel = new SidePanel(view, activeThread, tui, theme, returnToMain, (value) => {
					const line = cleanText(value).trim();
					if (!line || line.includes("\n")) return "Enter a one-line draft to hand off";
					if (typeof ctx.ui.getEditorText !== "function" || typeof ctx.ui.setEditorText !== "function") {
						return "Main editor unavailable";
					}
					try {
						if (ctx.ui.getEditorText() !== "") return "Clear the main editor first · Draft kept";
						ctx.ui.setEditorText(`[Sidechat] ${line}`);
					} catch {
						return "Couldn't fill the main editor · Draft kept";
					}
					returnToMain();
				}, source, () => ctx.isIdle(), pi.getSettings().fullscreenCopyOnSelect !== false);
				activeThread.onChange = () => panel?.refresh();
				return panel;
			}, {
				overlay: true,
				overlayOptions: {
					anchor: "bottom-center",
					width: "100%",
					get maxHeight() { return panelHeight(terminal?.rows ?? 0); },
				},
				onHandle: () => {
					overlay = true;
					if (seed) panel?.start(seed, pending.length === 0);
					release();
					for (const key of pending.splice(0)) {
						if (closePanel !== close) break;
						panel?.handleInput(key);
					}
				},
			});
			await Promise.race([session, new Promise<void>((resolve) => {
				guard = setTimeout(() => {
					if (overlay) return;
					close();
					resolve();
				}, 0);
			})]);
			if (!overlay) ctx.ui.notify(INCOMPATIBLE, "warning");
		} catch {
			ctx.ui.notify(INCOMPATIBLE, "warning");
		} finally {
			if (!overlay) release();
			clearTimeout(guard);
			close();
		}
	}

	const alias = /^\s*\/(?:btw|side)(?:\s+([\s\S]*))?$/;
	let batch: string[] | undefined;
	function protectBatch() {
		if (batch) return;
		batch = [];
		setTimeout(() => { batch = undefined; }, 0);
	}
	let removeListener: (() => void) | undefined;
	pi.on("session_start", (event, ctx) => {
		if (ctx.mode !== "tui" || !ctx.ui.onTerminalInput || !ctx.ui.getEditorText) return;
		removeListener?.();
		if (!ctx.ui.getEditorComponent()) {
			class MainEditor extends CustomEditor {
				override addToHistory(text: string) {
					if (!alias.test(text)) super.addToHistory(text);
				}
			}
			ctx.ui.setEditorComponent((tui, theme, keys) => {
				const editor = new MainEditor(tui, theme, keys, { embedWorkingStatus: true });
				if (event.reason === "reload" && pi.events) {
					const main = readMain(ctx);
					if (isMainView(main)) for (const message of main.messages) {
						if (message.role !== "user") continue;
						const text = typeof message.content === "string" ? message.content :
							message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
						const skill = parseSkillBlock(text);
						if (skill) editor.addToHistory(`/skill:${skill.name} ${skill.userMessage ?? ""}`.trimEnd());
						else if (text) editor.addToHistory(text);
					}
				}
				return editor;
			});
		}
		ctx.ui.addAutocompleteProvider?.(current => {
			const provider = completion(source, current);
			return {
				...provider,
				applyCompletion(...args) {
					const edit = provider.applyCompletion(...args);
					if (alias.test(edit.lines[0] ?? "")) protectBatch();
					return edit;
				},
			};
		});
		removeListener = ctx.ui.onTerminalInput(data => {
			if (closePanel) return;
			if (batch && !ctx.ui.getEditorText()) {
				batch.push(data);
				return { consume: true };
			}
			const keys = getKeybindings();
			if (!keys.matches(data, "tui.input.submit") && !keys.matches(data, "tui.select.confirm")
				&& !keys.matches(data, "app.message.followUp")) return;
			if (alias.test(ctx.ui.getEditorText())) protectBatch();
		});
	});
	pi.on("session_shutdown", () => {
		removeListener?.();
		removeListener = undefined;
		batch = undefined;
	});

	pi.on("input", (event, ctx) => {
		if (event.source !== "interactive" || ctx.mode !== "tui") return;
		const command = alias.exec(event.text);
		if (!command) return;
		void open(ctx, command[1], batch);
		return { action: "handled" };
	});

	for (const name of ["btw", "side"]) {
		pi.registerCommand(name, {
			description: "Open Sidechat or send a question with $skill",
			handler: (args, ctx) => open(ctx, args, batch),
		});
	}

	pi.registerShortcut("alt+/", { description: "Open Sidechat", handler: open });
}
