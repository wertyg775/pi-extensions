/**
 * Tokens/s footer status.
 *
 * - While streaming: live estimate (chars/4) of decode speed + TTFT.
 * - On message end: exact decode tok/s from provider-reported usage.output,
 *   measured from first streamed token to end (excludes prefill/TTFT).
 * - Prefill tok/s ≈ uncached input tokens / TTFT.
 * - /tps toggles the display; also shows a session average.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const KEY = "tps";
	let enabled = true;

	let start = 0; // request/message start
	let firstToken = 0; // first delta
	let chars = 0; // streamed chars (for live estimate)
	let lastRender = 0;

	let totalOut = 0;
	let totalDecodeSec = 0;

	const fmt = (n: number) => (n >= 100 ? n.toFixed(0) : n.toFixed(1));

	pi.on("message_start", async (event) => {
		if (event.message.role !== "assistant") return;
		start = performance.now();
		firstToken = 0;
		chars = 0;
	});

	pi.on("message_update", async (event, ctx) => {
		if (!enabled) return;
		const e = event.assistantMessageEvent as { type: string; delta?: string };
		if (!e || !e.type.endsWith("_delta") || !e.delta) return;
		const now = performance.now();
		if (!firstToken) firstToken = now;
		chars += e.delta.length;

		if (now - lastRender < 250) return;
		lastRender = now;
		const sec = (now - firstToken) / 1000;
		if (sec < 0.3) return;
		const t = ctx.ui.theme;
		const ttft = ((firstToken - start) / 1000).toFixed(2);
		ctx.ui.setStatus(KEY, t.fg("dim", `~${fmt(chars / 4 / sec)} tok/s · TTFT ${ttft}s`));
	});

	pi.on("message_end", async (event, ctx) => {
		if (!enabled || event.message.role !== "assistant") return;
		const end = performance.now();
		const usage = (event.message as any).usage;
		const out: number = usage?.output ?? 0;
		if (!firstToken || out <= 0) return;

		const decodeSec = Math.max((end - firstToken) / 1000, 1e-3);
		const ttftSec = (firstToken - start) / 1000;
		const tps = out / decodeSec;
		totalOut += out;
		totalDecodeSec += decodeSec;

		const parts = [`${fmt(tps)} tok/s`, `${out} tok`, `TTFT ${ttftSec.toFixed(2)}s`];
		const uncachedIn: number = usage?.input ?? 0;
		if (uncachedIn > 0 && ttftSec > 0.05) parts.push(`prefill ~${fmt(uncachedIn / ttftSec)} tok/s`);
		if (totalDecodeSec > 0) parts.push(`avg ${fmt(totalOut / totalDecodeSec)}`);

		ctx.ui.setStatus(KEY, ctx.ui.theme.fg("dim", parts.join(" · ")));
	});

	pi.registerCommand("tps", {
		description: "Toggle tokens/s status",
		handler: async (_args, ctx) => {
			enabled = !enabled;
			if (!enabled) ctx.ui.setStatus(KEY, undefined);
			ctx.ui.notify(`tokens/s ${enabled ? "on" : "off"}`, "info");
		},
	});
}
