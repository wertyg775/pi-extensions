/**
 * Clean copy for fullscreen mouse selection.
 *
 * Pi pads the transcript on the left (`outputPad`) and indents code blocks
 * (`markdown.codeBlockIndent`). Its fullscreen selection copies what is drawn,
 * so pasted text starts with those spaces. This extension keeps the padding on
 * screen but leaves it out of copied text, like Claude Code's `noSelect` gutter.
 *
 * How it works:
 * 1. `Box`, `Text` and `Markdown` renders wrap their left margin, and Markdown
 *    wraps its code-block indent, in two zero-width APC markers. Pi-tui already
 *    measures APC sequences as zero width (its cursor marker is one).
 * 2. `applyLineResets`, which every frame passes through before it is written,
 *    removes the markers, so the terminal never receives them.
 * 3. The fullscreen copy deletes the marked cells before stripping escape codes.
 * 4. The selection highlight skips the marked cells and trailing spaces, so it
 *    covers exactly the text that will be copied.
 *
 * It patches pi-tui internals. If a pi update renames them, the affected patch
 * is skipped and copying falls back to pi's own behavior.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as piTui from "@earendil-works/pi-tui";

const MARK_START = "\x1b_pi-ns\x07";
const MARK_END = "\x1b_pi-ne\x07";
const MARK_PREFIX = "\x1b_pi-n";
const STATE_KEY = Symbol.for("pi-extensions.clean-copy");
/** Lets other extensions mark their own margins: globalThis[API_KEY]?.markMargin(line, cells). */
const API_KEY = Symbol.for("pi-extensions.clean-copy.api");
/** The last frame before its markers were stripped, for copying selections made over overlays. */
const RAW_SCREEN = Symbol.for("pi-extensions.clean-copy.raw-screen");

type AnyProto = Record<string, any>;
type Restore = () => void;

/** Replace `proto[name]`; returns a function that undoes it. Skips missing methods. */
function patchMethod(proto: AnyProto | undefined, name: string, make: (orig: Function) => Function): Restore {
	const orig = proto?.[name];
	if (!proto || typeof orig !== "function") return () => {};
	const own = Object.prototype.hasOwnProperty.call(proto, name);
	proto[name] = make(orig);
	return () => {
		if (own) proto[name] = orig;
		else delete proto[name];
	};
}

/** Length of the escape sequence at `pos` (CSI, OSC or APC), or 0. Mirrors pi-tui's parser. */
function escapeLength(str: string, pos: number): number {
	if (str.charCodeAt(pos) !== 0x1b) return 0;
	const next = str[pos + 1];
	if (next === "[") {
		for (let j = pos + 2; j < str.length; j++) {
			const c = str.charCodeAt(j);
			if (c === 0x6d || c === 0x47 || c === 0x4b || c === 0x48 || c === 0x4a) return j + 1 - pos;
		}
		return 0;
	}
	if (next === "]" || next === "_") {
		for (let j = pos + 2; j < str.length; j++) {
			if (str.charCodeAt(j) === 0x07) return j + 1 - pos;
			if (str.charCodeAt(j) === 0x1b && str[j + 1] === "\\") return j + 2 - pos;
		}
	}
	return 0;
}

function isImageLine(line: string): boolean {
	return line.includes("\x1b_G") || line.includes("\x1b]1337;File=");
}

/** Wrap the first `cells` columns of `line` in markers when they are margin spaces. */
function markMargin(line: string, cells: number): string {
	if (cells <= 0 || typeof line !== "string" || line.length === 0 || isImageLine(line)) return line;
	let i = 0;
	let seen = 0;
	while (i < line.length && seen < cells) {
		if (line.charCodeAt(i) === 0x1b) {
			const len = escapeLength(line, i);
			if (len === 0) return line;
			i += len;
			continue;
		}
		if (line[i] !== " ") return line;
		seen++;
		i++;
	}
	if (seen < cells) return line;
	// Leave blank lines alone: callers sometimes test rendered lines for blankness.
	if (piTui.stripTerminalSequences(line.slice(i)).trim() === "") return line;
	return MARK_START + line.slice(0, i) + MARK_END + line.slice(i);
}

/** Wrap a component's render so its left margin is marked. Keeps array identity stable per input array. */
function patchRender(proto: AnyProto | undefined, marginOf: (self: any, width: number) => number, before?: (self: any) => void): Restore {
	const marked = new WeakMap<string[], string[]>();
	return patchMethod(proto, "render", (orig) =>
		function (this: any, width: number) {
			before?.(this);
			const lines = orig.call(this, width);
			const cells = marginOf(this, width);
			if (!Array.isArray(lines) || !(cells > 0)) return lines;
			const hit = marked.get(lines);
			if (hit) return hit;
			let changed = false;
			const out = lines.map((line: string) => {
				const next = markMargin(line, cells);
				if (next !== line) changed = true;
				return next;
			});
			const result = changed ? out : lines;
			marked.set(lines, result);
			return result;
		},
	);
}

/** Remove marked spans from a selection slice. Handles markers cut off by the selection edges. */
function removeMarked(text: string): string {
	if (!text.includes(MARK_PREFIX)) return text;
	const firstEnd = text.indexOf(MARK_END);
	const firstStart = text.indexOf(MARK_START);
	// The selection began inside a margin: its start marker was before the selected range.
	if (firstEnd !== -1 && (firstStart === -1 || firstEnd < firstStart)) text = text.slice(firstEnd + MARK_END.length);
	let out = "";
	let i = 0;
	for (;;) {
		const start = text.indexOf(MARK_START, i);
		if (start === -1) return out + text.slice(i);
		out += text.slice(i, start);
		const end = text.indexOf(MARK_END, start + MARK_START.length);
		// The selection ended inside a margin.
		if (end === -1) return out;
		i = end + MARK_END.length;
	}
}

type Segment = { text: string; margin: boolean };

/** Split a selection slice into margin and content segments. Handles markers cut off by the selection edges. */
function splitMarked(text: string): Segment[] {
	const segments: Segment[] = [];
	const firstEnd = text.indexOf(MARK_END);
	const firstStart = text.indexOf(MARK_START);
	let i = 0;
	if (firstEnd !== -1 && (firstStart === -1 || firstEnd < firstStart)) {
		i = firstEnd + MARK_END.length;
		segments.push({ text: text.slice(0, i), margin: true });
	}
	for (;;) {
		const start = text.indexOf(MARK_START, i);
		if (start === -1) {
			if (i < text.length) segments.push({ text: text.slice(i), margin: false });
			return segments;
		}
		if (start > i) segments.push({ text: text.slice(i, start), margin: false });
		const end = text.indexOf(MARK_END, start + MARK_START.length);
		const stop = end === -1 ? text.length : end + MARK_END.length;
		segments.push({ text: text.slice(start, stop), margin: true });
		i = stop;
	}
}

/** Index just past the last visible non-space character of `text`, or -1 when it has none. */
function contentEnd(text: string): number {
	let last = -1;
	let i = 0;
	while (i < text.length) {
		const len = escapeLength(text, i);
		if (len > 0) {
			i += len;
			continue;
		}
		if (text[i] !== " ") last = i + 1;
		i++;
	}
	return last;
}

/**
 * Highlight only what the copy will contain: skip margins and trailing spaces, which the copy
 * trims from every row. Margin text keeps its markers, which applyLineResets removes later.
 */
function highlightContentOnly(text: string, highlight: (s: string) => string): string {
	const segments = splitMarked(text);
	let lastIndex = -1;
	let lastCut = -1;
	segments.forEach((segment, index) => {
		if (segment.margin) return;
		const cut = contentEnd(segment.text);
		if (cut !== -1) {
			lastIndex = index;
			lastCut = cut;
		}
	});
	if (lastIndex === -1) return text;
	let out = "";
	segments.forEach((segment, index) => {
		if (segment.margin || index > lastIndex) out += segment.text;
		else if (index < lastIndex) out += piTui.visibleWidth(segment.text) > 0 ? highlight(segment.text) : segment.text;
		else out += highlight(segment.text.slice(0, lastCut)) + segment.text.slice(lastCut);
	});
	return out;
}

function findScrollViewBox(frame: any, scrollView: unknown): any {
	const visit = (box: any): any => {
		if (!box) return undefined;
		if (box.scrollView === scrollView) return box;
		for (const child of box.children ?? []) {
			const match = visit(child);
			if (match) return match;
		}
		return undefined;
	};
	return visit(frame?.root);
}

function install(): Restore {
	const restores: Restore[] = [];
	const markedThemes = new Map<any, unknown>();
	const { Box, Text, Markdown, TuiAltScreen, TuiMainScreen } = piTui as any;

	// 1. Mark margins.
	restores.push(patchRender(Box?.prototype, (self) => self.paddingX ?? 0));
	restores.push(
		patchRender(Text?.prototype, (self, width) => Math.min(self.paddingX ?? 0, Math.max(0, Math.floor((width - 1) / 2)))),
	);
	restores.push(
		patchRender(
			Markdown?.prototype,
			(self) => self.paddingX ?? 0,
			(self) => {
				const theme = self.theme;
				if (!theme || typeof theme !== "object") return;
				const indent = theme.codeBlockIndent ?? "  ";
				if (typeof indent !== "string" || indent === "" || indent.startsWith(MARK_START)) return;
				if (!markedThemes.has(theme)) markedThemes.set(theme, theme.codeBlockIndent);
				theme.codeBlockIndent = MARK_START + indent + MARK_END;
			},
		),
	);
	restores.push(() => {
		for (const [theme, indent] of markedThemes) {
			if (indent === undefined) delete theme.codeBlockIndent;
			else theme.codeBlockIndent = indent;
		}
	});

	// 2. Never let markers reach the terminal. Both screens inherit applyLineResets from TuiBase.
	const stripMarkers = (orig: Function) =>
		function (this: any, lines: string[]) {
			this[RAW_SCREEN] = lines.slice();
			for (let i = 0; i < lines.length; i++) {
				const line = lines[i];
				if (typeof line === "string" && line.includes(MARK_PREFIX)) {
					lines[i] = line.replaceAll(MARK_START, "").replaceAll(MARK_END, "");
				}
			}
			return orig.call(this, lines);
		};
	restores.push(patchMethod(TuiAltScreen?.prototype, "applyLineResets", stripMarkers));
	restores.push(patchMethod(TuiMainScreen?.prototype, "applyLineResets", stripMarkers));

	// 3. Copy without the marked cells. Same steps as pi's getActiveSelectionText, plus removeMarked.
	const alt = TuiAltScreen?.prototype;
	if (alt && typeof alt.getSelectionBounds === "function" && typeof alt.getSelectionColumns === "function") {
		restores.push(
			patchMethod(alt, "getActiveSelectionText", (orig) =>
				function (this: any) {
					try {
						const selection = this.getSelectionBounds();
						if (!selection) return undefined;
						// Selections made while an overlay is open use screen rows: read them with markers intact.
						const raw: string[] | undefined = this[RAW_SCREEN];
						let sourceLines: string[] =
							raw && raw.length === this.previousScreen?.length ? raw : this.previousScreen;
						if (selection.start.scrollView) {
							if (!this.currentLayout) return undefined;
							const box = findScrollViewBox(this.currentLayout, selection.start.scrollView);
							if (!box?.scrollContentLines) return undefined;
							sourceLines = box.scrollContentLines;
						}
						const lines: string[] = [];
						for (let row = selection.start.row; row <= selection.end.row; row++) {
							const line = sourceLines[row] ?? "";
							const columns = this.getSelectionColumns(line, row, selection);
							const slice = piTui.sliceByColumn(line, columns.start, Math.max(0, columns.end - columns.start), true);
							lines.push(piTui.stripTerminalSequences(removeMarked(slice)).trimEnd());
						}
						const text = lines.join("\n");
						return text.length === 0 ? undefined : text;
					} catch {
						return orig.call(this);
					}
				},
			),
		);
	}

	// 4. Highlight the same cells the copy takes.
	restores.push(
		patchMethod(alt, "applySelectionHighlight", (orig) =>
			function (this: any, text: string) {
				try {
					return highlightContentOnly(text, (part) => orig.call(this, part));
				} catch {
					return orig.call(this, text);
				}
			},
		),
	);

	const g = globalThis as any;
	g[API_KEY] = { markMargin };
	restores.push(() => {
		delete g[API_KEY];
	});

	return () => {
		for (const restore of restores.reverse()) restore();
	};
}

export default function (_pi: ExtensionAPI) {
	// On /reload the module runs again: undo the previous install first so patches never stack.
	const g = globalThis as any;
	g[STATE_KEY]?.();
	g[STATE_KEY] = install();
}
