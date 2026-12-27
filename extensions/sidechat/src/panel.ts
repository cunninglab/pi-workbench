import { copyToClipboard, getMarkdownTheme, getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
	Editor, Markdown, getKeybindings, matchesKey, sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi,
	type Component, type Focusable, type TUI, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { cleanText, type Exchange, type SideThread } from "./thread.ts";
import { completion, type Resources } from "./complete.ts";
import { clickRange, selectedColumns, selectedText, selectionRange, type BodyPoint } from "./selection.ts";

const BODY_ROW = 2;
const SIDE_PADDING = 1;
const INDENT = " ".repeat(SIDE_PADDING);
const TITLE = "Sidechat";
const NO_TOOLS = " · No tools";
const MAIN_CONTEXT = " · Main context";
const HINT_SEPARATOR = " · ";
type BodyFrame = { lines: readonly string[]; offset: number; columns: number; rows: number; width: number };
type BodySelection = { frame: BodyFrame; anchor: BodyPoint; focus: BodyPoint; dragging: boolean };

const STATUS = {
	streaming: "Answering · Ctrl+C cancel",
	cancelled: "Cancelled · Alt+R restore",
	error: "Request failed · Alt+R restore",
	overflow: "Context too long · Alt+R restore",
	unconfirmed: "Main changed · Alt+R restore",
	limited: "Answer length limit reached",
	complete: "",
};

const UNSENT = {
	busy: "Answering · Draft kept",
	unconfirmed: "Main unconfirmed · Draft kept",
	incompatible: "Draft kept · Main context API missing",
};

function fitHint(hint: string, width: number) {
	const [first = "", ...rest] = hint.split(HINT_SEPARATOR);
	let line = truncateToWidth(first, width);
	for (const item of rest) {
		const next = line + HINT_SEPARATOR + item;
		if (visibleWidth(next) > width) break;
		line = next;
	}
	return line;
}

export class SideView {
	input?: Editor;
	readonly drafts: Editor[] = [];
	selected = -1;
	scroll = 0;
	readonly bookmarks = new WeakMap<Exchange, number>();
}

export function panelHeight(rows: number) {
	return Math.max(1, rows - (rows < 22 ? 2 : 5));
}

export class SidePanel implements Component, Focusable {
	readonly capturesViewportInput = true;
	private bodyHeight = 0;
	private bodyLines = 0;
	private notice = "";
	private input: Editor;
	private painted?: string;
	private markdown = new WeakMap<Exchange, { answer: string; md: Markdown }>();
	private inputRow = 0;
	private bodyFrame?: BodyFrame;
	private clickFrame?: BodyFrame;
	private selection?: BodySelection;

	constructor(
		private readonly view: SideView,
		private readonly thread: SideThread,
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly close: () => void,
		private readonly handoff: (text: string) => string | undefined,
		private readonly source: Resources,
		private readonly mainIdle: () => boolean,
		private readonly copyOnSelect: boolean,
	) {
		this.input = view.input ??= this.newInput();
	}

	private newInput() {
		const editor = new Editor(this.tui, {
			borderColor: s => this.theme.fg("accent", s),
			selectList: getSelectListTheme(),
		}, { paddingX: SIDE_PADDING, autocompleteMaxVisible: 4 });
		editor.setAutocompleteProvider(completion(this.source));
		editor.disableSubmit = true;
		return editor;
	}

	private resetInput(next = this.view.drafts.pop() ?? this.newInput()) {
		const focused = this.focused;
		this.painted = undefined;
		this.input = this.view.input = next;
		this.focused = focused;
	}

	get focused() { return this.input.focused; }
	set focused(value: boolean) {
		this.input.focused = value;
		if (!value) this.clearSelection();
	}

	start(seed: string, direct: boolean) {
		if (this.input.getText()) {
			this.view.drafts.push(this.input);
			this.resetInput(this.newInput());
		}
		this.input.setText(cleanText(seed));
		if (direct && this.usable()) this.submit(this.input.getExpandedText());
	}

	private submit(value: string, leave = false) {
		const question = cleanText(value).trim();
		if (!question) {
			if (this.view.drafts.length) this.resetInput();
			return;
		}
		if (question === "/clear") {
			this.clear();
			return;
		}
		if (question === "/copy") {
			if (!this.copyAnswer()) {
				this.notice = "No answer to copy";
				return;
			}
			this.resetInput();
			return;
		}
		if (question === "/help") {
			this.resetInput();
			this.notice = "Alt+C or /copy full answer · $skill · /skill:name · /template · /clear · Alt+M hand off draft";
			return;
		}
		const result = this.source.expand(question);
		if ("error" in result) {
			this.notice = result.error;
			return;
		}
		const status = this.thread.ask(question, result.prompt);
		if (status !== "sent") {
			this.notice = UNSENT[status];
			return;
		}
		this.remember();
		this.view.selected = this.thread.exchanges.length - 1;
		this.view.scroll = 0;
		this.resetInput();
		if (leave) this.close();
	}

	private clear() {
		this.thread.clear();
		this.view.drafts.length = 0;
		this.resetInput();
		this.view.selected = -1;
		this.view.scroll = 0;
	}

	refresh() { this.tui.requestRender(); }

	invalidate() {
		this.clearSelection();
		this.markdown = new WeakMap();
		this.input.invalidate();
	}

	private turn(exchange: Exchange, width: number) {
		let cached = this.markdown.get(exchange);
		if (cached?.answer !== exchange.answer) {
			const md = new Markdown(cleanText(exchange.answer), 0, 0, { ...getMarkdownTheme(), resolveLink: () => undefined });
			cached = { answer: exchange.answer, md };
			this.markdown.set(exchange, cached);
		}
		const question = wrapTextWithAnsi(exchange.question, width - 2);
		return [
			...question.map((line, i) => this.theme.fg("accent", i ? "  " : "› ") + this.theme.bold(line)),
			"",
			...cached.md.render(width),
		];
	}

	private header(width: number, count: string) {
		const available = width - 2 * SIDE_PADDING - visibleWidth(count) - 1;
		const base = visibleWidth(TITLE + NO_TOOLS);
		const subtitle = NO_TOOLS + (base + visibleWidth(MAIN_CONTEXT) <= available ? MAIN_CONTEXT : "");
		const left = visibleWidth(TITLE + subtitle);
		const main = this.mainIdle() ? "Main idle" : "Main running";
		const right = left + visibleWidth(main) + 3 <= available ? `${main}   ${count}` : count;
		const gap = Math.max(1, width - 2 * SIDE_PADDING - left - visibleWidth(right));
		const divider = gap >= 3 ? ` ${this.theme.fg("border", "─".repeat(gap - 2))} ` : " ".repeat(gap);
		return INDENT + this.theme.fg("accent", this.theme.bold(TITLE))
			+ this.theme.fg("muted", subtitle) + divider + this.theme.fg("muted", right) + INDENT;
	}

	render(width: number): string[] {
		if (this.selection && !this.sameGeometry(this.selection.frame)) this.clearSelection();
		const { selected } = this.view;
		const { exchanges } = this.thread;
		const count = `${selected + 1}/${exchanges.length}`;
		const inner = Math.max(1, width - 2 * SIDE_PADDING);
		if (width < 32 || !this.usable()) {
			this.painted = undefined;
			this.bodyFrame = undefined;
			const title = TITLE + NO_TOOLS;
			const summary = visibleWidth(`${title} ${count}`) <= inner
				? [this.header(width, count)]
				: [...wrapTextWithAnsi(title, inner), truncateToWidth(count, inner)].map(line => INDENT + line);
			return [...summary, INDENT + fitHint("Enlarge terminal · Esc close", inner)];
		}
		const height = panelHeight(this.tui.terminal.rows);
		const exchange = exchanges[selected];
		const input = this.input.render(width);
		this.painted = this.input.getExpandedText();
		const body = this.selection?.frame.lines ?? (exchange ? this.turn(exchange, inner) : [this.theme.fg("muted", fitHint("Ask a question · $ skills · / templates", inner))]);
		this.bodyHeight = Math.max(1, height - input.length - 3);
		this.bodyLines = body.length;
		this.scrollBy(0);
		const offset = this.view.scroll;
		this.bodyFrame = exchange ? { lines: body, offset, columns: width, rows: this.tui.terminal.rows, width: inner } : undefined;
		const status = exchange && STATUS[exchange.state];
		const more = this.bodyLines > this.bodyHeight ? `${offset + 1}–${Math.min(offset + this.bodyHeight, this.bodyLines)}/${this.bodyLines} Pg↑↓` : "";
		const help = this.input.getText() ? "Enter ask · Alt+Enter background · Alt+M hand off" : "Esc close · $ skills · / commands" + (exchanges.length > 1 ? " · Shift+Tab/Tab history" : "");
		const copyHint = exchange?.answer.trim() ? "Alt+C copy answer" : "";
		const selectHint = this.selection && !this.selection.dragging && !this.copyOnSelect ? "Ctrl+C copy selection" : "";
		const hint = this.notice || selectHint || status || (this.view.drafts.length ? "Draft saved · Send or clear, then Enter to restore" : "") || (exchange?.mainUpdated ? "Main changed · Sidechat started fresh" : [more, copyHint, help].filter(Boolean).join(HINT_SEPARATOR));
		const visible = body.slice(offset, offset + this.bodyHeight);
		const range = this.selection && selectionRange(this.selection.anchor, this.selection.focus);
		this.inputRow = visible.length + BODY_ROW;
		return [
			this.header(width, count),
			"",
			...visible.map((line, index) => {
				const clipped = truncateToWidth(line, inner);
				const columns = range && selectedColumns(clipped, offset + index, range);
				const mark = columns && columns.end > columns.start ? this.highlight(clipped, columns.start, columns.end) : clipped;
				return INDENT + mark;
			}),
			...input,
			this.theme.fg(this.notice ? "warning" : "muted", INDENT + fitHint(hint, inner)),
		];
	}

	private highlight(line: string, start: number, end: number) {
		return sliceByColumn(line, 0, start, true) + "\x1b[0m"
			+ this.theme.bg("selectedBg", stripTerminalSequences(sliceByColumn(line, start, end - start, true))) + "\x1b[0m"
			+ sliceByColumn(line, end, visibleWidth(line) - end, true);
	}

	private copy(text: string, status: string) {
		void copyToClipboard(text).then(() => { this.notice = status; },
			(error: unknown) => {
				this.notice = error instanceof Error && error.message.includes("OSC 52 size limit")
					? "Clipboard limit reached · Drag to copy in smaller parts" : "Copy failed · Select in your terminal";
			}).finally(() => this.refresh());
	}

	private copyAnswer() {
		const text = cleanText(this.thread.exchanges[this.view.selected]?.answer ?? "");
		if (!text.trim()) return false;
		this.copy(text, "Answer sent to clipboard");
		return true;
	}

	private copySelection(selection: BodySelection) {
		const text = selectedText(selection.frame.lines, selection.frame.width, selection.anchor, selection.focus);
		if (!text.trim()) return false;
		this.copy(text, "Selection sent to clipboard");
		return true;
	}

	private clearSelection() {
		this.selection = undefined;
		this.clickFrame = undefined;
	}

	private sameGeometry(frame: BodyFrame) {
		return frame.columns === this.tui.terminal.columns && frame.rows === this.tui.terminal.rows;
	}

	private bodyPoint(frame: BodyFrame, offset: number, event: TuiMouseEvent): BodyPoint {
		const last = Math.min(frame.lines.length - 1, offset + this.bodyHeight - 1);
		return {
			row: Math.max(offset, Math.min(last, offset + event.y - BODY_ROW)),
			col: Math.max(-1, Math.min(frame.width, event.x - SIDE_PADDING)),
		};
	}

	private finishSelection(selection: BodySelection) {
		selection.dragging = false;
		if (this.copyOnSelect) this.copySelection(selection);
		else this.selection = selection;
	}

	private scrollBy(amount: number) {
		this.view.scroll = Math.max(0, Math.min(this.bodyLines - this.bodyHeight, this.view.scroll + amount));
	}

	private remember() {
		const turn = this.thread.exchanges[this.view.selected];
		if (turn) this.view.bookmarks.set(turn, this.view.scroll);
	}

	private turnBy(amount: number) {
		this.remember();
		const next = this.view.selected + amount;
		const turn = this.thread.exchanges[next];
		if (!turn) return;
		this.view.selected = next;
		this.view.scroll = this.view.bookmarks.get(turn) ?? 0;
	}

	private usable() {
		return this.tui.terminal.columns >= 32 && this.tui.terminal.rows >= 12;
	}

	handleMouse(event: TuiMouseEvent) {
		if (this.selection && !this.sameGeometry(this.selection.frame)) this.clearSelection();
		const selection = this.selection;
		if (event.type === "wheel") {
			this.scrollBy(event.wheelDelta ?? 0);
			if (selection?.dragging) selection.focus = this.bodyPoint(selection.frame, this.view.scroll, event);
			return { handled: true, render: true };
		}
		if (selection?.dragging && event.type === "drag") {
			if (event.button === "left") {
				this.scrollBy(event.y < BODY_ROW ? -1 : event.y >= this.inputRow ? 1 : 0);
				selection.focus = this.bodyPoint(selection.frame, this.view.scroll, event);
			}
			return { handled: true, render: true };
		}
		if (selection?.dragging && event.type === "release") {
			this.selection = undefined;
			if (event.button === "left" || event.button === "none") {
				if (selectionRange(selection.anchor, selection.focus)) this.finishSelection(selection);
				else this.clickFrame = selection.frame;
			}
			return { handled: true, render: true };
		}
		if (event.type === "click" && this.clickFrame) {
			const frame = this.clickFrame;
			this.clickFrame = undefined;
			if ((event.clickCount ?? 0) >= 2 && this.sameGeometry(frame)) {
				const point = this.bodyPoint(frame, this.view.scroll, event);
				const line = truncateToWidth(frame.lines[point.row] ?? "", frame.width);
				const range = clickRange(line, point, event.clickCount === 3);
				if (range) this.finishSelection({ frame, anchor: range.start, focus: range.end, dragging: false });
			}
			return { handled: true, render: true };
		}
		if (event.type === "press") {
			this.clearSelection();
			const frame = this.bodyFrame;
			if (event.button === "left" && event.y >= BODY_ROW && event.y < this.inputRow && frame && this.sameGeometry(frame)) {
				const anchor = this.bodyPoint(frame, frame.offset, event);
				this.selection = { frame, anchor, focus: anchor, dragging: true };
				return { capture: true };
			}
			if (selection) this.refresh();
		}
		if (event.y >= this.inputRow) return this.input.handleMouse({ ...event, y: event.y - this.inputRow });
		return undefined;
	}

	handleInput(data: string) {
		const keys = getKeybindings();
		this.notice = "";
		const selection = this.selection;
		this.clearSelection();
		if (matchesKey(data, "alt+c")) {
			this.copyAnswer();
			this.refresh();
			return;
		}
		if (this.input.isShowingAutocomplete() && !matchesKey(data, "alt+/") && !matchesKey(data, "ctrl+c")) {
			this.input.handleInput(data);
		} else if (matchesKey(data, "escape") || matchesKey(data, "alt+/")) {
			this.close();
			return;
		} else if (matchesKey(data, "ctrl+c")) {
			if (!selection || selection.dragging || !this.copySelection(selection)) this.thread.cancel();
		}
		else if (!this.usable()) return;
		else if (keys.matches(data, "tui.input.submit") || matchesKey(data, "alt+enter")) {
			if (this.painted === this.input.getExpandedText()) this.submit(this.painted, matchesKey(data, "alt+enter"));
			else this.notice = "Review the draft · Enter to send";
		} else if (matchesKey(data, "alt+x")) this.clear();
		else if (matchesKey(data, "alt+r")) {
			const exchange = this.thread.exchanges[this.view.selected];
			if (this.input.getText()) this.notice = "Send or clear the current draft first";
			else if (exchange) this.input.setText(exchange.question);
		} else if (matchesKey(data, "alt+m")) {
			this.notice = this.painted === this.input.getExpandedText()
				? this.handoff(this.painted) ?? ""
				: "Review the draft · Alt+M to hand off";
		} else if (!this.input.getText() && matchesKey(data, "shift+tab")) this.turnBy(-1);
		else if (!this.input.getText() && matchesKey(data, "tab")) this.turnBy(1);
		else if (!this.input.getText() && matchesKey(data, "up")) this.scrollBy(-1);
		else if (!this.input.getText() && matchesKey(data, "down")) this.scrollBy(1);
		else if (matchesKey(data, "pageUp")) {
			if (!this.view.scroll) this.turnBy(-1);
			else this.scrollBy(-this.bodyHeight);
		} else if (matchesKey(data, "pageDown")) {
			if (this.view.scroll + this.bodyHeight >= this.bodyLines) this.turnBy(1);
			else this.scrollBy(this.bodyHeight);
		} else if (!this.input.getText() && matchesKey(data, "home")) this.view.scroll = 0;
		else if (!this.input.getText() && matchesKey(data, "end")) this.scrollBy(this.bodyLines);
		else this.input.handleInput(data);
		this.refresh();
	}
}
