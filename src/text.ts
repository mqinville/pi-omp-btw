/** Making model and user text safe to draw. */
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { truncateToWidth } from "@earendil-works/pi-tui";

/** Control sequences and characters stripped, tabs expanded; line breaks stay. */
export function displayText(text: string): string {
	return stripVTControlCharacters(text.toWellFormed().replace(/\r\n?/g, "\n"))
		.replace(/\t/g, "   ")
		.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

/** The same on one line. */
export function displayLine(text: string): string {
	return displayText(text).replace(/\s+/g, " ").trim();
}

/** At most `width` columns of plain text: `truncateToWidth` puts color resets around its ellipsis. */
const cut = (text: string, width: number): string => stripVTControlCharacters(truncateToWidth(text, width, "…"));

/** One bounded line for an error, with the home folder shortened. */
export function errorLine(error: unknown, max = 200): string {
	const message = error instanceof Error ? error.message : String(error);
	const home = homedir();
	const line = displayLine(message);
	return cut((home.length > 1 ? line.replaceAll(home, "~") : line) || "Unknown error", max);
}

/** A question short enough for a tab or session name. */
export function shortQuestion(question: string, max = 48): string {
	return cut(displayLine(question), max);
}

/** Collapse runs of more than three identical lines (oh-my-pi's dedupeEphemeralReply, without its size cap). */
export function collapseRepeats(text: string): string {
	const lines = text.split("\n");
	const out: string[] = [];
	for (let i = 0; i < lines.length; ) {
		let j = i + 1;
		while (j < lines.length && lines[j] === lines[i]) j++;
		if (j - i > 3) out.push(lines[i]!, `[…${j - i}×]`);
		else out.push(...lines.slice(i, j));
		i = j;
	}
	return out.join("\n");
}
