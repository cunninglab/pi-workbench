import { sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type BodyPoint = { row: number; col: number; boundary?: true };

export function selectionRange(anchor: BodyPoint, focus: BodyPoint) {
	if (anchor.row === focus.row && anchor.col === focus.col) return undefined;
	const forward = anchor.row < focus.row || (anchor.row === focus.row && anchor.col < focus.col);
	return forward ? { start: anchor, end: focus } : { start: focus, end: anchor };
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const words = new Intl.Segmenter(undefined, { granularity: "word" });

export function clickRange(line: string, point: BodyPoint, wholeLine: boolean) {
	const width = visibleWidth(line);
	if (point.col < 0 || point.col >= width) return undefined;
	if (wholeLine) return { start: { row: point.row, col: 0 }, end: { row: point.row, col: width, boundary: true as const } };
	let start = 0;
	for (const { segment } of words.segment(stripTerminalSequences(line))) {
		const end = start + visibleWidth(segment);
		if (point.col < end) {
			return { start: { row: point.row, col: start }, end: { row: point.row, col: end, boundary: true as const } };
		}
		start = end;
	}
	return undefined;
}

function cellEdge(text: string, column: number, trailing: boolean) {
	if (column < 0) return 0;
	let start = 0;
	for (const { segment } of graphemes.segment(stripTerminalSequences(text))) {
		const end = start + visibleWidth(segment);
		if (column < end) return trailing ? end : start;
		start = end;
	}
	return start;
}

export function selectedColumns(line: string, row: number, range: NonNullable<ReturnType<typeof selectionRange>>) {
	if (row < range.start.row || row > range.end.row) return undefined;
	const start = row === range.start.row ? cellEdge(line, range.start.col, false) : 0;
	const width = visibleWidth(line);
	const end = row !== range.end.row ? width : range.end.boundary ? Math.min(width, range.end.col) : cellEdge(line, range.end.col, true);
	return { start, end };
}

export function selectedText(lines: readonly string[], width: number, anchor: BodyPoint, focus: BodyPoint) {
	const range = selectionRange(anchor, focus);
	if (!range) return "";
	return lines.slice(range.start.row, range.end.row + 1).map((line, index) => {
		const clipped = truncateToWidth(line, width);
		const columns = selectedColumns(clipped, range.start.row + index, range)!;
		return sliceByColumn(stripTerminalSequences(clipped), columns.start, columns.end - columns.start, true).trimEnd();
	}).join("\n");
}
