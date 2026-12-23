/** The history view: topics beside the selected one's questions and answers. Ported from oh-my-pi's btw-history-panel*.ts (MIT, see LICENSE). */
import type { ImageContent } from "@earendil-works/pi-ai";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	getNativeClipboard,
	Input,
	isKeyRelease,
	type KeyId,
	matchesKey,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { answerRows, fit, type InjectState, MarkdownCache, pad, SYMBOL, wrap } from "./draw.ts";
import { imageFile } from "./images.ts";
import { type BtwRecord, copyText, isRunning, latestTurn, turnsOf, type TurnStatus } from "./record.ts";
import { displayLine, errorLine } from "./text.ts";

const SPLIT_AT = 96;
const LIST_RATIO = 0.42;
const LIST_MAX = 46;
const PASTE = /^\x1b\[200~([\s\S]*)\x1b\[201~$/;

const STATUS: Record<TurnStatus, { label: string; color: "accent" | "success" | "warning" | "error" }> = {
	running: { label: "Running", color: "accent" },
	complete: { label: "Complete", color: "success" },
	cancelled: { label: "Cancelled", color: "warning" },
	error: { label: "Error", color: "error" },
	interrupted: { label: "Interrupted", color: "warning" },
};

const TIME = new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const DATE = new Intl.DateTimeFormat("en", {
	month: "short",
	day: "numeric",
	year: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
});
const DAY = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });
const YEAR_DAY = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" });

function listStamp(timestamp: number, now: number): string {
	const [date, today] = [new Date(timestamp), new Date(now)];
	if (date.toDateString() === today.toDateString()) return TIME.format(date);
	return (date.getFullYear() === today.getFullYear() ? DAY : YEAR_DAY).format(date);
}

export interface HistoryHost {
	close(): void;
	cancel(record: BtwRecord): void;
	copy(record: BtwRecord, text: string): void;
	canFollowUp(record: BtwRecord): boolean;
	/** Start a follow-up; false, or a rejection, keeps the draft. */
	followUp(record: BtwRecord, question: string, signal: AbortSignal, images: ImageContent[]): Promise<boolean>;
	canBranch(record: BtwRecord): boolean;
	branch(record: BtwRecord): void;
	canExport(record: BtwRecord): boolean;
	export(record: BtwRecord): void;
	injectState(record: BtwRecord, turnIndex: number): InjectState | undefined;
	canInject(record: BtwRecord): boolean;
	inject(record: BtwRecord): void;
	injectKey: KeyId;
	rows(): number;
	requestRender(): void;
	now?(): number;
}

interface Composer {
	readonly recordId: string;
	readonly input: Input;
	readonly abort: AbortController;
	readonly images: ImageContent[];
	notice?: string;
}

type Scroll = "up" | "down" | "pageUp" | "pageDown" | "home" | "end";
const SCROLL_KEYS: readonly Scroll[] = ["up", "down", "pageUp", "pageDown", "home", "end"];

/** `rows`, with a scrollbar in the last column when `total` rows overflow them. */
function scrollbar(theme: Theme, rows: readonly string[], width: number, total: number, offset: number): string[] {
	const height = rows.length;
	if (total <= height || height === 0) return rows.map((row) => fit(row, width));
	const size = Math.max(1, Math.floor((height * height) / total));
	const max = total - height;
	const start = Math.round((Math.max(0, Math.min(offset, max)) / max) * (height - size));
	return rows.map((row, i) => {
		const bar = i >= start && i < start + size ? theme.fg("accent", "█") : theme.fg("muted", "│");
		return `${pad(row, width - 1, "…")}${bar}`;
	});
}

export class HistoryView implements Component, Focusable {
	selectedId: string | undefined;
	pane: "list" | "answer" = "list";
	composer: Composer | undefined;
	/** A follow-up is being sent. */
	sending = false;
	private records: readonly BtwRecord[];
	private copied: { id: string; text: string } | undefined;
	/** Keep the reader at its end, after opening or sending a follow-up, until a scroll key. */
	private followEnd = false;
	private listTop = 0;
	private listPage = 1;
	private readerTop = 0;
	private readerRows = 0;
	private readerPage = 1;
	private isFocused = false;
	private readonly markdown = new MarkdownCache();
	private readonly theme: Theme;
	private readonly keys: Pick<KeybindingsManager, "matches">;
	private readonly host: HistoryHost;

	constructor(records: readonly BtwRecord[], theme: Theme, keys: Pick<KeybindingsManager, "matches">, host: HistoryHost) {
		this.records = records;
		this.theme = theme;
		this.keys = keys;
		this.host = host;
		this.selectedId = records[0]?.id;
		if (records.length === 1) this.pane = "answer";
	}

	get focused(): boolean {
		return this.isFocused;
	}

	set focused(value: boolean) {
		this.isFocused = value;
		if (this.composer) this.composer.input.focused = value;
	}

	// ---- state --------------------------------------------------------------

	update(records: readonly BtwRecord[]): void {
		this.records = records;
		if (this.composer && !records.some((it) => it.id === this.composer!.recordId)) this.composer = undefined;
		if (!records.some((it) => it.id === this.selectedId)) {
			this.selectedId = records[0]?.id;
			this.listTop = this.readerTop = 0;
			this.followEnd = false;
		}
		// One topic leaves nothing to pick: its answer keeps the arrow keys.
		if (records.length === 1) this.pane = "answer";
		this.host.requestRender();
	}

	markCopied(id: string, text: string): void {
		this.copied = { id, text };
		this.host.requestRender();
	}

	private isCopied(record: BtwRecord): boolean {
		return this.copied?.id === record.id && copyText(record) === this.copied.text;
	}

	private selectedIndex(): number {
		return Math.max(0, this.records.findIndex((it) => it.id === this.selectedId));
	}

	selected(): BtwRecord | undefined {
		return this.records[this.selectedIndex()];
	}

	private select(index: number): void {
		const record = this.records[Math.max(0, Math.min(index, this.records.length - 1))];
		if (!record || record.id === this.selectedId) return;
		this.selectedId = record.id;
		this.followEnd = false;
		this.readerTop = 0;
	}

	openFollowUp(id: string): boolean {
		const record = this.records.find((it) => it.id === id);
		if (this.composer || !record || this.sending || !this.host.canFollowUp(record)) return false;
		this.select(this.records.indexOf(record));
		const input = new Input({ prompt: "" });
		input.focused = this.isFocused;
		this.composer = { recordId: id, input, abort: new AbortController(), images: [] };
		this.pane = "answer";
		this.followEnd = true;
		this.host.requestRender();
		return true;
	}

	private discard(): void {
		this.composer?.abort.abort();
		this.composer = undefined;
	}

	/** The view closed: a follow-up still starting must not run unseen. */
	dispose(): void {
		this.discard();
	}

	async submit(): Promise<void> {
		const composer = this.composer;
		if (!composer || this.sending) return;
		const question = composer.input.getValue().trim();
		const record = this.records.find((it) => it.id === composer.recordId);
		if (!question || !record || !this.host.canFollowUp(record)) {
			composer.notice = question
				? "A BTW request is busy. Try again when it finishes."
				: "Enter a follow-up question.";
			this.host.requestRender();
			return;
		}
		this.sending = true;
		composer.notice = "Starting follow-up…";
		this.host.requestRender();
		// Images whose marker was deleted from the draft are left out.
		const kept = composer.images.flatMap((image, i) => (question.includes(`[Image #${i + 1}]`) ? [{ image, i }] : []));
		const text = question.replace(/\[Image #(\d+)\]/g, (marker, n) => {
			const at = kept.findIndex(({ i }) => i === Number(n) - 1);
			return at === -1 ? marker : `[Image #${at + 1}]`;
		});
		let accepted = false;
		try {
			accepted = await this.host.followUp(record, text, composer.abort.signal, kept.map(({ image }) => image));
		} catch {
			// The host reported it; the draft stays.
		}
		this.sending = false;
		if (this.composer === composer) {
			if (accepted) {
				this.composer = undefined;
				this.followEnd = true;
			} else composer.notice = "Follow-up was not started. Your draft is kept; enter to retry.";
		}
		this.host.requestRender();
	}

	// ---- keys ---------------------------------------------------------------

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (this.composer) this.composerKey(this.composer, data);
		else this.viewKey(data);
		this.host.requestRender();
	}

	private isEscape(data: string): boolean {
		return matchesKey(data, "escape") || this.keys.matches(data, "tui.select.cancel");
	}

	private composerKey(composer: Composer, data: string): void {
		if (this.isEscape(data)) return this.discard();
		if (this.sending) return;
		if (this.keys.matches(data, "tui.input.submit")) return void this.submit();
		if (this.keys.matches(data, "app.clipboard.pasteImage")) return void this.pasteClipboard(composer);
		const pasted = PASTE.exec(data)?.[1];
		if (pasted !== undefined) {
			const image = imageFile(pasted.trim().replace(/^'(.*)'$/s, "$1").replace(/\\(.)/g, "$1"));
			if (image) return this.attach(composer, image);
		}
		const scroll = SCROLL_KEYS.slice(0, 4).find((key) => matchesKey(data, key));
		if (scroll) this.scroll(scroll);
		else composer.input.handleInput(data);
	}

	private attach(composer: Composer, image: ImageContent): void {
		const number = composer.images.push(image);
		composer.input.handleInput(`\x1b[200~[Image #${number}]\x1b[201~`);
		this.host.requestRender();
	}

	private async pasteClipboard(composer: Composer): Promise<void> {
		try {
			const clipboard = getNativeClipboard();
			const bytes = await clipboard?.getImage();
			if (this.composer !== composer) return;
			if (bytes) return this.attach(composer, { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" });
			const text = await clipboard?.getText();
			if (text && this.composer === composer) composer.input.handleInput(`\x1b[200~${text}\x1b[201~`);
		} catch (error) {
			composer.notice = errorLine(error);
		}
		this.host.requestRender();
	}

	private viewKey(data: string): void {
		const record = this.selected();
		if (this.isEscape(data)) {
			if (record && isRunning(record)) this.host.cancel(record);
			else this.host.close();
			return;
		}
		if (matchesKey(data, this.host.injectKey)) {
			if (record && this.host.canInject(record)) this.host.inject(record);
			return;
		}
		if (matchesKey(data, "f") || matchesKey(data, "enter")) {
			if (record) this.openFollowUp(record.id);
		} else if (matchesKey(data, "c")) {
			const text = record && copyText(record);
			if (record && text) this.host.copy(record, text);
		} else if (matchesKey(data, "b")) {
			if (record && this.host.canBranch(record)) this.host.branch(record);
		} else if (matchesKey(data, "e")) {
			if (record && this.host.canExport(record)) this.host.export(record);
		} else if ((["tab", "shift+tab", "ctrl+/", "ctrl+_"] as KeyId[]).some((key) => matchesKey(data, key))) {
			if (this.records.length > 1) this.pane = this.pane === "list" ? "answer" : "list";
		} else if (matchesKey(data, "right")) this.pane = "answer";
		else if (matchesKey(data, "left")) {
			if (this.records.length > 1) this.pane = "list";
		} else {
			const scroll = SCROLL_KEYS.find((key) => matchesKey(data, key));
			if (scroll && this.pane === "answer") this.scroll(scroll);
			else if (scroll) {
				const steps = { up: -1, down: 1, pageUp: -this.listPage, pageDown: this.listPage, home: -Infinity, end: Infinity };
				this.select(Math.max(0, Math.min(this.records.length - 1, this.selectedIndex() + steps[scroll])));
			}
		}
	}

	private scroll(key: Scroll): void {
		const page = Math.max(1, this.readerPage - 1);
		const steps = { up: -1, down: 1, pageUp: -page, pageDown: page, home: -Infinity, end: Infinity };
		const max = Math.max(0, this.readerRows - this.readerPage);
		this.readerTop = Math.max(0, Math.min(max, this.readerTop + steps[key]));
		this.followEnd = key === "end";
	}

	// ---- drawing ------------------------------------------------------------

	invalidate(): void {
		this.markdown.clear();
	}

	private paneLabel(pane: "list" | "answer"): string {
		const label = pane === "list" ? `History (${this.records.length})` : "Details";
		return this.pane === pane
			? this.theme.bold(this.theme.fg("accent", `${SYMBOL.cursor} ${label}`))
			: this.theme.fg("muted", `  ${label}`);
	}

	private listView(width: number, height: number): string[] {
		const { theme, records } = this;
		if (records.length === 0) {
			const text = "No side questions yet.\n\nUse /btw QUESTION to start one.";
			return wrap(theme.fg("muted", text), width).slice(0, height);
		}
		const span = width < 36 && height >= 2 ? 2 : 1;
		this.listPage = Math.max(1, Math.floor(height / span));
		const selected = this.selectedIndex();
		if (selected < this.listTop) this.listTop = selected;
		else if (selected >= this.listTop + this.listPage) this.listTop = selected - this.listPage + 1;
		this.listTop = Math.max(0, Math.min(this.listTop, records.length - this.listPage));
		const total = records.length * span;
		const inner = Math.max(1, width - (total > height ? 1 : 0));
		const now = this.host.now?.() ?? Date.now();
		const rows: string[] = [];
		for (let i = this.listTop; i < Math.min(records.length, this.listTop + this.listPage); i++) {
			const record = records[i]!;
			const picked = i === selected;
			const status = STATUS[latestTurn(record).status];
			const cursor = picked ? theme.fg(this.pane === "list" ? "accent" : "muted", SYMBOL.cursor) : " ";
			const prefix = `${cursor} ${theme.fg("dim", listStamp(record.createdAt, now))} ${theme.fg(status.color, status.label)} `;
			const snippet = fit(displayLine(record.question), inner - (span === 2 ? 2 : visibleWidth(prefix)));
			const question = picked ? theme.bold(snippet) : snippet;
			for (const row of span === 2 ? [prefix, `  ${question}`] : [prefix + question]) {
				rows.push(picked ? theme.bg("selectedBg", pad(row, inner)) : fit(row, inner));
			}
		}
		while (rows.length < height) rows.push("");
		return scrollbar(theme, rows.slice(0, height), width, total, this.listTop * span);
	}

	private readerText(width: number): string[] {
		const { theme } = this;
		const record = this.selected();
		if (!record) return wrap(theme.fg("muted", "No side questions yet. Use /btw QUESTION to start one."), width);
		const rows: string[] = [];
		if (this.isCopied(record)) rows.push(...wrap(theme.fg("success", "✓ Copied to clipboard"), width), "");
		turnsOf(record).forEach((turn, i) => {
			if (i > 0) rows.push("", theme.fg("dim", "─".repeat(width)), "");
			const status = STATUS[turn.status];
			const key = `${record.id}:${i}`;
			const running = turn.status === "running";
			rows.push(
				...wrap(theme.fg(status.color, `${status.label} · ${DATE.format(turn.createdAt)}`), width),
				"",
				theme.bold(theme.fg("accent", "Question")),
				...this.markdown.rows(`${key}:question`, turn.question, width),
				"",
				theme.bold(theme.fg("accent", "Answer")),
			);
			if (turn.answer.trim()) {
				const inject = this.host.injectState(record, i);
				rows.push(...answerRows(theme, this.markdown, key, turn.answer, width, inject, running));
			} else rows.push(...wrap(theme.fg("dim", running ? "Waiting for response…" : "No answer text."), width));
			if (turn.error) rows.push("", ...wrap(theme.fg("error", errorLine(turn.error)), width));
			if (turn.status === "interrupted") rows.push("", ...wrap(theme.fg("muted", "Not resumed in this view."), width));
		});
		return rows;
	}

	private readerView(text: readonly string[], width: number, height: number): string[] {
		const max = Math.max(0, text.length - height);
		this.readerRows = text.length;
		this.readerPage = height;
		this.readerTop = this.followEnd ? max : Math.max(0, Math.min(this.readerTop, max));
		const rows = Array.from({ length: height }, (_, i) => text[this.readerTop + i] ?? "");
		return scrollbar(this.theme, rows, width, text.length, this.readerTop);
	}

	private hint(keys: string, label: string): string {
		return `${this.theme.fg("dim", keys)}${this.theme.fg("muted", ` ${label}`)}`;
	}

	private hints(inner: number): string {
		const { theme, host } = this;
		if (this.composer) return [this.hint("enter", this.sending ? "starting…" : "send"), this.hint("esc", "cancel")].join(" · ");
		const record = this.selected();
		const parts = [this.hint("esc", record && isRunning(record) ? "cancel" : "close")];
		if (this.records.length > 1) parts.push(this.hint("tab", "switch pane"));
		if (record) {
			const short = inner < 40;
			if (!this.sending && host.canFollowUp(record)) parts.push(this.hint("f/enter", "follow up"));
			if (host.canInject(record)) parts.push(this.hint(host.injectKey, "inject"));
			if (this.isCopied(record)) parts.push(theme.fg("success", "✓ copied · c to copy again"));
			else if (copyText(record)) parts.push(this.hint("c", short ? "copy" : "copy answer"));
			if (host.canBranch(record)) parts.push(this.hint("b", short ? "branch" : "branch to chat"));
			if (host.canExport(record)) parts.push(this.hint("e", short ? "export" : "export to tab"));
		}
		return parts.join(" · ");
	}

	private composerRows(width: number, room: number): string[] {
		const { theme, composer } = this;
		if (!composer) return [];
		const prompt = "Follow up: ";
		const rows: string[] = [];
		if (room >= 2) rows.push(theme.fg("dim", fit(`Topic: ${displayLine(this.selected()?.question ?? "")}`, width)));
		if (composer.notice && room >= 3) rows.push(theme.fg(this.sending ? "dim" : "warning", fit(composer.notice, width)));
		const input = composer.input.render(Math.max(2, width - prompt.length))[0] ?? "";
		rows.push(`${theme.fg("accent", prompt)}${input}`);
		return rows;
	}

	render(width: number): string[] {
		const height = Math.max(1, this.host.rows());
		const { theme } = this;
		const framed = width >= 12 && height >= 8;
		const inner = Math.max(1, width - (framed ? 4 : 0));
		const wide = framed && width >= SPLIT_AT;
		const listWidth = wide ? Math.min(LIST_MAX, Math.floor(width * LIST_RATIO)) : inner;
		const readerWidth = wide ? width - 7 - listWidth : inner;

		const actions = wrap(this.hints(inner), inner).slice(0, framed ? 3 : 1);
		const chrome = framed ? 3 + actions.length : height >= 3 ? 2 : 0;
		const composer = this.composerRows(inner, height - chrome - 1);
		let bodyHeight = Math.max(1, height - chrome - composer.length);
		const showReader = wide || this.pane === "answer";
		const text = showReader ? this.readerText(Math.max(1, readerWidth - 1)) : [];
		const navigation = framed && !this.composer && bodyHeight > 1 && (this.pane === "list" || text.length > bodyHeight);
		if (navigation) bodyHeight--;
		const reader = showReader ? this.readerView(text, readerWidth, bodyHeight) : [];
		const list = wide || this.pane === "list" ? this.listView(listWidth, bodyHeight) : [];

		if (!framed) {
			const rows = height >= 3 ? [this.paneLabel(this.pane)] : [];
			const body = this.pane === "list" ? list : reader;
			for (let i = 0; i < bodyHeight; i++) rows.push(body[i] ?? "");
			rows.push(...composer);
			if (height >= 3) rows.push(actions[0] ?? "");
			return rows.slice(0, height).map((row) => pad(row, width));
		}
		const edge = (it: string) => theme.fg("border", it);
		const row = (it: string) => `${edge("│")} ${pad(it, inner)} ${edge("│")}`;
		const split = (left: string, right: string) =>
			`${edge("│")} ${pad(left, listWidth)} ${edge("│")} ${pad(right, readerWidth)} ${edge("│")}`;
		const title = fit(" BTW history ", width - 4);
		const rows = [
			`${edge("╭─")}${theme.bold(theme.fg("accent", title))}${edge(`${"─".repeat(Math.max(0, width - 3 - visibleWidth(title)))}╮`)}`,
			wide ? split(this.paneLabel("list"), this.paneLabel("answer")) : row(this.paneLabel(this.pane)),
		];
		for (let i = 0; i < bodyHeight; i++) {
			rows.push(wide ? split(list[i] ?? "", reader[i] ?? "") : row((this.pane === "list" ? list[i] : reader[i]) ?? ""));
		}
		rows.push(...composer.map(row));
		if (navigation) rows.push(row(this.hint("↑/↓", this.pane === "list" ? "select" : "scroll")));
		rows.push(...actions.map(row), edge(`╰${"─".repeat(width - 2)}╯`));
		return rows.slice(0, height);
	}
}

