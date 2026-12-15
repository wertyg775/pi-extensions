/**
 * /sysprompt: how big the system prompt is, in tokens, and which files make it up.
 *
 * Counts are exact when the current model is served by a local llama.cpp server
 * (its /tokenize endpoint uses the model's own tokenizer). Otherwise they are
 * estimates of about 4 characters per token. Text is only sent to a server on
 * this machine or the local network, never to a remote provider.
 *
 * Each part is rebuilt in the format pi uses (see core/system-prompt.js) and is
 * only listed when it is found in the actual prompt text. Whatever is left is
 * pi's built-in text: intro, tool list, rules, docs pointers and cwd.
 *
 * The report opens as a temporary screen and is never sent to the model:
 * Esc closes it, p toggles full file paths, the wheel and arrow/page keys scroll it.
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CONFIG_DIR_NAME, type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** `path` is the full file path, shown instead of `label` when full paths are on. */
type Row = { label: string; path?: string; tokens: number; depth: number };
type Report = {
	total: number;
	exact: boolean;
	model: string;
	rows: Row[];
	tools?: { count: number; tokens: number };
	note?: string;
};

const estimate = (text: string) => Math.ceil(text.length / 4);

function isLocalHost(host: string): boolean {
	const h = host.replace(/^\[|\]$/g, "");
	return (
		h === "localhost" ||
		h === "::1" ||
		/^127\./.test(h) ||
		/^10\./.test(h) ||
		/^192\.168\./.test(h) ||
		/^172\.(1[6-9]|2\d|3[01])\./.test(h)
	);
}

/** A counter using llama.cpp's /tokenize when the model is served locally by it, else an estimate. */
async function makeCounter(baseUrl: string | undefined): Promise<{ count: (text: string) => Promise<number>; exact: boolean }> {
	const fallback = { count: async (text: string) => estimate(text), exact: false };
	if (!baseUrl) return fallback;
	let url: URL;
	try {
		url = new URL(baseUrl);
	} catch {
		return fallback;
	}
	if (!isLocalHost(url.hostname)) return fallback;
	const endpoint = `${url.origin}${url.pathname.replace(/\/v1\/?$/, "").replace(/\/$/, "")}/tokenize`;
	const tokenize = async (text: string): Promise<number> => {
		const res = await fetch(endpoint, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: text, add_special: false }),
			signal: AbortSignal.timeout(5000),
		});
		if (!res.ok) throw new Error(`tokenize: HTTP ${res.status}`);
		const body = (await res.json()) as { tokens?: unknown[] };
		if (!Array.isArray(body.tokens)) throw new Error("tokenize: no tokens in response");
		return body.tokens.length;
	};
	try {
		await tokenize("probe");
	} catch {
		return fallback;
	}
	return { count: tokenize, exact: true };
}

/** File names, with the parent folder added where two files share a name (e.g. two AGENTS.md). */
function fileLabels(paths: string[]): string[] {
	const names = paths.map((p) => basename(p));
	return paths.map((p, i) =>
		names.filter((n) => n === names[i]).length > 1 ? `${basename(dirname(p))}/${names[i]}` : names[i],
	);
}

function readIfExists(path: string): string | undefined {
	try {
		return existsSync(path) ? readFileSync(path, "utf8") : undefined;
	} catch {
		return undefined;
	}
}

const escapeXml = (s: string) =>
	s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

type Theme = { bold(s: string): string; fg(color: any, s: string): string };

function renderReport(r: Report, theme: Theme, showPaths: boolean, width: number): string[] {
	const fmt = (n: number) => n.toLocaleString("en-US");
	const tag = r.exact ? `exact, ${r.model}` : `estimate ~4 chars/token, ${r.model}`;
	const rows = r.rows.map((row) => ({
		label: `${"  ".repeat(row.depth)}${showPaths && row.path ? row.path : row.label}`,
		value: fmt(row.tokens),
		depth: row.depth,
	}));
	if (r.tools) rows.push({ label: `Tool definitions (${r.tools.count}, sent separately)`, value: fmt(r.tools.tokens), depth: 0 });
	const labelWidth = Math.max(...rows.map((row) => row.label.length), 0);
	const valueWidth = Math.max(...rows.map((row) => row.value.length), 0);
	const lines = ["", `${theme.bold("System prompt:")} ${theme.bold(fmt(r.total))} tokens ${theme.fg("dim", `(${tag})`)}`];
	for (const row of rows) {
		const text = `  ${row.label.padEnd(labelWidth)}  ${row.value.padStart(valueWidth)}`;
		lines.push(row.depth > 0 ? theme.fg("dim", text) : text);
	}
	if (r.note) lines.push("", theme.fg("dim", r.note));
	return lines.map((line) => truncateToWidth(line, width));
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("sysprompt", {
		description: "Show the system prompt size in tokens and the files it is built from",
		handler: async (_args, ctx) => {
			const prompt = ctx.getSystemPrompt();
			const options = ctx.getSystemPromptOptions();
			const model = ctx.model;
			const { count, exact } = await makeCounter(model?.baseUrl);
			const cwd = ctx.cwd;

			// Parts to count, each with its exact text as it appears in the prompt.
			type Part = { label: string; path?: string; text: string; depth: number };
			const parts: Part[] = [];
			const present = (text: string) => text.length > 0 && prompt.includes(text);

			if (options.forceSystemPrompt === undefined) {
				// Custom preamble: SYSTEM.md (project, then agent dir) or --system-prompt.
				const custom = options.customPrompt;
				if (custom && present(custom)) {
					const candidates = [
						...(ctx.isProjectTrusted() ? [join(cwd, CONFIG_DIR_NAME, "SYSTEM.md")] : []),
						join(getAgentDir(), "SYSTEM.md"),
					];
					const source = candidates.find((p) => {
						const content = readIfExists(p)?.trim();
						return content && custom.includes(content);
					});
					parts.push({ label: `Custom prompt (${source ? basename(source) : "--system-prompt"})`, path: source ? `Custom prompt (${source})` : undefined, text: custom, depth: 0 });
				}

				// Appended text: APPEND_SYSTEM.md files and --append-system-prompt.
				const append = options.appendSystemPrompt;
				const addendum = append ? `<addendum>\n${append}\n</addendum>` : "";
				if (present(addendum)) {
					parts.push({ label: "Appended instructions", text: addendum, depth: 0 });
					const files = [
						...(ctx.isProjectTrusted() ? [join(cwd, CONFIG_DIR_NAME, "APPEND_SYSTEM.md")] : []),
						join(getAgentDir(), "APPEND_SYSTEM.md"),
					];
					for (const file of files) {
						const content = readIfExists(file)?.trim();
						if (content && append.includes(content)) parts.push({ label: basename(file), path: file, text: content, depth: 1 });
					}
				}

				// Context files (AGENTS.md and similar).
				const contextFiles = options.contextFiles ?? [];
				const blocks = contextFiles.map(
					(f) => `<project_instructions path="${f.path}">\n${f.content}\n</project_instructions>`,
				);
				const contextSection = blocks.length
					? `<project_context>\n${["Project-specific instructions and guidelines:", ...blocks].join("\n\n")}\n</project_context>`
					: "";
				if (present(contextSection)) {
					parts.push({ label: `Context files (${contextFiles.length})`, text: contextSection, depth: 0 });
					const names = fileLabels(contextFiles.map((f) => f.path));
					contextFiles.forEach((f, i) => parts.push({ label: names[i], path: f.path, text: blocks[i], depth: 1 }));
				}

				// Skills: only names, descriptions and paths are in the prompt.
				const skills = (options.skills ?? []).filter((s) => !s.disableModelInvocation);
				const skillsStart = prompt.indexOf("<skills>\n");
				const skillsEnd = prompt.indexOf("\n</skills>", skillsStart);
				if (skills.length && skillsStart !== -1 && skillsEnd !== -1) {
					parts.push({
						label: `Skills (${skills.length})`,
						text: prompt.slice(skillsStart, skillsEnd + "\n</skills>".length),
						depth: 0,
					});
					for (const s of skills) {
						const block = [
							"  <skill>",
							`    <name>${escapeXml(s.name)}</name>`,
							`    <description>${escapeXml(s.description)}</description>`,
							`    <location>${escapeXml(s.filePath)}</location>`,
							"  </skill>",
						].join("\n");
						if (present(block)) parts.push({ label: `/${s.name}`, path: s.filePath, text: block, depth: 1 });
					}
				}

				// Sections added by extensions.
				for (const [name, content] of Object.entries(options.sections ?? {})) {
					const text = content ? `<${name}>\n${content}\n</${name}>` : "";
					if (present(text)) parts.push({ label: `Extension section <${name}>`, text, depth: 0 });
				}
			}

			let counts: number[];
			let total: number;
			let usedExact = exact;
			try {
				[total, ...counts] = await Promise.all([count(prompt), ...parts.map((p) => count(p.text))]);
			} catch {
				// The server went away mid-count: fall back to estimates for everything.
				usedExact = false;
				total = estimate(prompt);
				counts = parts.map((p) => estimate(p.text));
			}

			const topLevel = counts.reduce((sum, n, i) => (parts[i].depth === 0 ? sum + n : sum), 0);
			const rows: Row[] = [];
			if (options.forceSystemPrompt === undefined) {
				rows.push({ label: "Pi built-in (intro, tools, rules, docs, cwd)", tokens: Math.max(0, total - topLevel), depth: 0 });
			}
			parts.forEach((p, i) => rows.push({ label: p.label, path: p.path, tokens: counts[i], depth: p.depth }));

			// Tool declarations are sent next to the prompt and also use context.
			const active = new Set(pi.getActiveTools());
			const declared = pi.getAllTools().filter((t) => active.has(t.name) && (t.exposure ?? "direct") === "direct");
			const toolsText = declared.map((t) => JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }));
			let toolTokens = 0;
			try {
				toolTokens = (await Promise.all(toolsText.map((t) => (usedExact ? count(t) : Promise.resolve(estimate(t)))))).reduce((a, b) => a + b, 0);
			} catch {
				toolTokens = toolsText.reduce((sum, t) => sum + estimate(t), 0);
			}

			const report: Report = {
				total,
				exact: usedExact,
				model: model ? `${model.provider}/${model.id}` : "no model",
				rows,
				tools: declared.length ? { count: declared.length, tokens: toolTokens } : undefined,
				note:
					options.forceSystemPrompt !== undefined
						? "An extension replaced the whole prompt, so there is no breakdown."
						: "Tool definitions are approximate: providers format them differently.",
			};

			if (ctx.mode !== "tui") {
				ctx.ui.notify(`System prompt: ${total} tokens${usedExact ? "" : " (estimate)"}`, "info");
				return;
			}

			await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
				let showPaths = false;
				let offset = 0; // first body line shown
				let body: { width: number; lines: string[] } | undefined;
				const getBody = (width: number) => {
					if (body?.width !== width) body = { width, lines: renderReport(report, theme, showPaths, width) };
					return body.lines;
				};
				// The last row holds the key hints; the rest shows the report.
				const viewHeight = () => Math.max(1, tui.terminal.rows - 1);
				const maxOffset = (width: number) => Math.max(0, getBody(width).length - viewHeight());
				const scroll = (delta: number) => {
					const width = body?.width ?? tui.terminal.columns;
					const next = Math.min(Math.max(0, offset + delta), maxOffset(width));
					if (next === offset) return;
					offset = next;
					(tui as any).resetTextSelection?.(); // a selection would no longer match the moved text
					tui.requestRender();
				};
				const pad = (line: string, width: number) => line + " ".repeat(Math.max(0, width - visibleWidth(line)));

				return {
					// Fill the whole terminal so nothing of the conversation shows through.
					render(width: number): string[] {
						const lines = getBody(width);
						const height = viewHeight();
						offset = Math.min(offset, maxOffset(width));
						const view = lines.slice(offset, offset + height);
						while (view.length < height) view.push("");
						const canScroll = lines.length > height;
						const hint = `Esc to close · p to ${showPaths ? "hide" : "show"} full paths${canScroll ? " · ↑↓ to scroll" : ""}`;
						// With clean-copy loaded, the row indent is left out of selections like pi's own padding.
						const cleanCopy = (globalThis as any)[Symbol.for("pi-extensions.clean-copy.api")];
						const marked = cleanCopy ? view.map((line) => cleanCopy.markMargin(line, 2)) : view;
						return [...marked, truncateToWidth(theme.fg("dim", hint), width)].map((line) => pad(line, width));
					},
					// The wheel scrolls this view, never the conversation underneath. Other mouse events
					// fall through to pi's own text selection, which works over overlays.
					handleMouse(event: { type: string; wheelDelta?: number }) {
						if (event.type !== "wheel") return undefined;
						if (event.wheelDelta) scroll(event.wheelDelta);
						return { handled: true };
					},
					handleInput(data: string): void {
						if (matchesKey(data, "escape") || keybindings.matches(data, "tui.select.cancel")) {
							done();
						} else if (matchesKey(data, "p")) {
							showPaths = !showPaths;
							body = undefined;
							(tui as any).resetTextSelection?.();
							tui.requestRender();
						} else if (matchesKey(data, "up")) scroll(-1);
						else if (matchesKey(data, "down")) scroll(1);
						else if (matchesKey(data, "pageUp")) scroll(-viewHeight());
						else if (matchesKey(data, "pageDown")) scroll(viewHeight());
					},
					invalidate() {
						body = undefined;
					},
				};
			}, { overlay: true, overlayOptions: { row: 0, col: 0, width: "100%", maxHeight: "100%" } });
		},
	});
}
