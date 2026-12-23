/** The panel above the chatbox. Ported from oh-my-pi's btw-panel.tsx (MIT, see LICENSE). */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { answerRows, boxRows, type InjectState, type MarkdownCache, SYMBOL, wrap } from "./draw.ts";
import type { BtwTurn } from "./record.ts";
import { displayLine, errorLine } from "./text.ts";

export type PanelAction = "inject" | "copy" | "branch" | "follow-up" | "export";

export interface PanelView {
	turn: BtwTurn;
	inject: InjectState | undefined;
	copied: boolean;
	branching: boolean;
	/** What the keys would do right now, in footer order. */
	actions: readonly PanelAction[];
	injectKey: string;
}

const ACTION_HINTS: Record<Exclude<PanelAction, "inject">, string> = {
	copy: "c to copy",
	branch: "b to branch",
	"follow-up": "f to follow up",
	export: "e to export",
};

function footer(theme: Theme, view: PanelView): string {
	const { status } = view.turn;
	if (view.branching) return theme.fg("muted", `${SYMBOL.pending} Branching to chat…`);
	if (status === "running") return theme.fg("muted", "esc to cancel");
	if (status === "error") return theme.fg("error", `${SYMBOL.error} Error · esc to close`);
	if (status !== "complete") return theme.fg("warning", `${SYMBOL.warning} Cancelled · esc to close`);
	const hints = view.actions.map((action) => {
		if (action === "inject") return `${view.injectKey} to steer`;
		return action === "copy" && view.copied ? "c to copy again" : ACTION_HINTS[action];
	});
	const line = theme.fg("muted", [...hints, "esc to close"].join(" · "));
	return view.copied ? `${theme.fg("success", "✓ Copied to clipboard")}${theme.fg("muted", " · ")}${line}` : line;
}

/**
 * The panel in at most `maxRows` rows. pi redraws the whole screen when a row above the visible part changes,
 * so a long answer shows its end while it streams and its beginning once it is complete; the history has it all.
 */
export function panelRows(
	theme: Theme,
	markdown: MarkdownCache,
	view: PanelView,
	width: number,
	maxRows: number,
): string[] {
	if (width < 8) return [];
	const inner = width - 4;
	const { turn } = view;
	const streaming = turn.status === "running";
	let body: string[];
	if (turn.status === "error") body = wrap(theme.fg("error", errorLine(turn.error ?? "")), inner);
	else if (turn.answer.trim()) {
		body = answerRows(theme, markdown, "panel", turn.answer, inner, view.inject, streaming);
	} else {
		body = wrap(theme.fg("dim", streaming ? `${SYMBOL.pending} Waiting for response…` : "No text returned."), inner);
	}
	const foot = wrap(footer(theme, view), inner);
	const room = Math.max(1, maxRows - foot.length - 4);
	if (body.length > room) {
		const hidden = body.length - Math.max(1, room - 1);
		const note = (text: string) => wrap(theme.fg("dim", text), inner)[0]!;
		// An instruction closes the answer: never offer to send one that is out of sight.
		body = streaming || view.inject === "pending"
			? [note(`↑ ${hidden} more lines${streaming ? "" : " · /btw shows all"}`), ...body.slice(hidden)]
			: [...body.slice(0, body.length - hidden), note(`↓ ${hidden} more lines · /btw shows all`)];
	}
	const title = `/btw ${displayLine(turn.question)}${view.copied ? " ✓ Copied" : ""}`;
	return boxRows(theme, title, ["", ...body, "", ...foot], width);
}
