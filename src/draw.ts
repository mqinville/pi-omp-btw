/** Drawing shared by the panel and the history view. Look and wording from oh-my-pi's btw.ts and btw-answer.tsx (MIT, see LICENSE). */
import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { splitInject } from "./inject.ts";
import { displayText } from "./text.ts";

/** A drafted instruction still to send, or sent. In neither state the block reads as plain text. */
export type InjectState = "pending" | "sent";

export const SYMBOL = { pending: "⏳", warning: "⚠", error: "✘", cursor: "❯", sent: "➤" } as const;

export const fit = (text: string, width: number, ellipsis = "…"): string =>
	width <= 0 ? "" : truncateToWidth(text, width, ellipsis);

/** `text` in exactly `width` columns. */
export const pad = (text: string, width: number, ellipsis = ""): string => {
	const row = fit(text, width, ellipsis);
	return row + " ".repeat(Math.max(0, width - visibleWidth(row)));
};

export const wrap = (text: string, width: number): string[] =>
	wrapTextWithAnsi(text, Math.max(1, width)).map((row) => fit(row, width, ""));

/** Markdown blocks that keep their layout between frames, by where they are drawn. */
export class MarkdownCache {
	private readonly blocks = new Map<string, Markdown>();

	rows(key: string, text: string, width: number): readonly string[] {
		const clean = displayText(text).trim();
		if (!clean) return [];
		let block = this.blocks.get(key);
		if (!block) this.blocks.set(key, (block = new Markdown(clean, 0, 0, getMarkdownTheme())));
		else block.setText(clean);
		return block.render(Math.max(1, width)).map((row) => fit(row, width, ""));
	}

	clear(): void {
		this.blocks.clear();
	}
}

/** An answer, with its drafted instruction apart from the prose while that is pending or sent. */
export function answerRows(
	theme: Theme,
	markdown: MarkdownCache,
	key: string,
	answer: string,
	width: number,
	state: InjectState | undefined,
	streaming: boolean,
): string[] {
	const parts = state ? splitInject(answer) : undefined;
	if (!parts || !(parts.closed || streaming)) return [...markdown.rows(key, answer, width)];
	const color = state === "sent" ? "success" : "customMessageLabel";
	const rule = theme.fg(color, "─".repeat(Math.max(1, width)));
	const rows = [...markdown.rows(`${key}:before`, parts.before, width)];
	if (rows.length > 0) rows.push("");
	rows.push(rule);
	for (const line of displayText(parts.inject).trim().split("\n")) rows.push(...wrap(line, width));
	rows.push(theme.fg(color, fit(state === "sent" ? `${SYMBOL.sent} Sent to main` : "Send as steer", width)), rule);
	const after = markdown.rows(`${key}:after`, parts.after, width);
	if (after.length > 0) rows.push("", ...after);
	return rows;
}

/** Rows in a rounded box with a title in its top edge. */
export function boxRows(theme: Theme, title: string, content: readonly string[], width: number): string[] {
	const inner = width - 4;
	const edge = (text: string) => theme.fg("border", text);
	const label = fit(` ${title} `, inner);
	const fill = Math.max(0, width - 3 - visibleWidth(label));
	return [
		`${edge("╭─")}${theme.bold(theme.fg("accent", label))}${edge(`${"─".repeat(fill)}╮`)}`,
		...content.map((row) => `${edge("│")} ${pad(row, inner)} ${edge("│")}`),
		edge(`╰${"─".repeat(width - 2)}╯`),
	];
}
