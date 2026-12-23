import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { MarkdownCache } from "../src/draw.ts";
import { type HistoryHost, HistoryView } from "../src/history.ts";
import { panelRows, type PanelView } from "../src/panel.ts";
import type { BtwRecord } from "../src/record.ts";
import { plainTheme, record, tick, turn } from "./helpers.ts";

const WIDTHS = [40, 80, 200];
const HOSTILE = "日本語の質問 👩‍👩‍👧 \u001b[2J\u001b]0;x\u0007 \u009b31m tab\there `code` averyveryveryverylongwordwithoutanyspacesthatmustbreaksomewhereorotherinthepanel";
const LONG = `${HOSTILE}\n\n| a | b |\n|---|---|\n| 日本 | ${"x".repeat(120)} |\n\n\`\`\`ts\nconst x = "${"y".repeat(150)}";\n\`\`\`\n\n- item https://example.com/${"z".repeat(90)}`;
const INJECT = `Fine.\n<inject>Use tabs in ${"src/".repeat(40)}index.ts</inject>\nDone.`;

const text = (rows: readonly string[]) => stripVTControlCharacters(rows.join("\n"));
function assertFits(rows: readonly string[], width: number, exact = false): void {
	for (const row of rows) {
		assert.ok(visibleWidth(row) <= width, `${visibleWidth(row)} > ${width}: ${row}`);
		if (exact) assert.equal(visibleWidth(row), width);
		assert.doesNotMatch(row.replace(/\x1b\[[\d;:]*m|\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/g, ""), /[\x00-\x1f\x7f-\x9f]/);
	}
}

const view = (overrides: Partial<PanelView> = {}): PanelView => ({
	turn: turn(HOSTILE, LONG),
	inject: undefined,
	copied: false,
	branching: false,
	actions: ["copy", "branch", "follow-up", "export"],
	injectKey: "alt+i",
	...overrides,
});
const panel = (it: PanelView, width = 80, rows = 30) => panelRows(plainTheme, new MarkdownCache(), it, width, rows);

test("the panel fits every width and height, whatever the text", () => {
	const states: PanelView[] = [
		view(),
		view({ turn: turn("q", "", "running") }),
		view({ turn: turn("q", LONG, "running") }),
		view({ turn: turn("q", INJECT), inject: "pending", actions: ["inject", "copy"] }),
		view({ turn: turn("q", INJECT), inject: "sent", copied: true }),
		view({ turn: { ...turn("q", "", "error"), error: HOSTILE.repeat(5) } }),
		view({ branching: true }),
	];
	for (const width of [...WIDTHS, 8, 12]) {
		for (const it of states) {
			const rows = panel(it, width, 16);
			assertFits(rows, width, true);
			// A footer wrapped at a tiny width may need more, never the answer.
			if (width >= 40) assert.ok(rows.length <= 16, `${rows.length} rows at ${width}`);
		}
	}
	assert.deepEqual(panel(view(), 7), []);
});

test("the panel's footer lists what works now", () => {
	assert.match(text(panel(view())), /c to copy · b to branch · f to follow up · e to export · esc to close/);
	assert.match(text(panel(view({ actions: [] }))), /│ esc to close +│/);
	assert.match(text(panel(view({ turn: turn("q", "x", "running") }))), /│ esc to cancel +│/);
	assert.match(text(panel(view({ turn: turn("q", "kept text", "cancelled") }))), /kept text[\s\S]*⚠ Cancelled · esc to close/);
	assert.match(text(panel(view({ copied: true, actions: ["copy"] }))), /✓ Copied to clipboard · c to copy again/);
	assert.match(text(panel(view({ turn: turn("q", "", "running") }))), /⏳ Waiting for response…/);
});

test("a long answer shows its end while it streams, then its beginning", () => {
	const answer = Array.from({ length: 80 }, (_, i) => `Row ${i + 1}.`).join("\n\n");
	const streaming = text(panel(view({ turn: turn("q", answer, "running") })));
	assert.match(streaming, /↑ \d+ more lines[\s\S]*Row 80\./);
	assert.doesNotMatch(streaming, /Row 1\./);
	const done = text(panel(view({ turn: turn("q", answer) })));
	assert.match(done, /Row 1\.[\s\S]*↓ \d+ more lines · \/btw shows all/);
	const drafted = text(panel(view({ turn: turn("q", `${answer}\n<inject>Use tabs</inject>`), inject: "pending" })));
	assert.match(drafted, /↑ \d+ more lines · \/btw shows all[\s\S]*Use tabs[\s\S]*Send as steer/);
});

test("an instruction shows apart from the prose, and as plain text when it cannot be sent", () => {
	const pending = text(panel(view({ turn: turn("q", INJECT), inject: "pending" })));
	assert.match(pending, /Fine\.[\s\S]*─{70}[\s\S]*Use tabs in[\s\S]*Send as steer[\s\S]*Done\./);
	assert.doesNotMatch(pending, /<inject>/);
	assert.match(text(panel(view({ turn: turn("q", INJECT), inject: "sent" }))), /➤ Sent to main/);
	assert.doesNotMatch(text(panel(view({ turn: turn("q", INJECT) }))), /Send as steer/);
});

function history(records: BtwRecord[], host: Partial<HistoryHost> = {}, rows = 30) {
	const calls: string[] = [];
	const log = (name: string) => (it?: any) => void calls.push(it?.id ? `${name} ${it.id}` : name);
	const it = new HistoryView(records, plainTheme, { matches: (data: string, key: string) => data === "\r" && key === "tui.input.submit" } as never, {
		close: log("close"),
		cancel: log("cancel"),
		copy: log("copy"),
		canFollowUp: () => true,
		followUp: async () => true,
		canBranch: () => true,
		branch: log("branch"),
		canExport: () => true,
		export: log("export"),
		injectState: () => undefined,
		canInject: () => false,
		inject: log("inject"),
		injectKey: "alt+i",
		rows: () => rows,
		requestRender() {},
		now: () => 5,
		...host,
	});
	it.focused = true;
	const press = (...keys: string[]) => {
		for (const key of keys) {
			it.handleInput(key);
			it.render(120);
		}
	};
	return { it, calls, press, text: (width = 120) => text(it.render(width)) };
}
const [UP, DOWN, RIGHT, LEFT, PAGE_UP, ESC, END] = ["\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D", "\x1b[5~", "\x1b", "\x1b[F"];

test("the history fills the screen exactly at every size", () => {
	const topics = [
		record("a", { question: HOSTILE, answer: LONG, followUps: [turn(HOSTILE, INJECT), { ...turn("f", "", "error"), error: HOSTILE }] }),
		record("b", { status: "interrupted" }),
		...Array.from({ length: 40 }, (_, i) => record(`n${i}`)),
	];
	for (const width of [...WIDTHS, 10, 12, 95, 96]) {
		for (const height of [1, 2, 7, 8, 24, 60]) {
			for (const records of [topics, topics.slice(0, 1), []]) {
				const h = history(records, { injectState: () => "pending", canInject: () => true }, height);
				for (const key of ["", RIGHT, "f"]) {
					if (key) h.it.handleInput(key);
					const rows = h.it.render(width);
					assert.equal(rows.length, height, `${width}x${height}`);
					assertFits(rows, width, true);
				}
			}
		}
	}
});

test("two panes when wide, the focused one when narrow", () => {
	const h = history([record("a"), record("b")]);
	assert.match(h.text(), /❯ History \(2\)[\s\S]*Details[\s\S]*Question a[\s\S]*Question b/);
	assert.match(h.text(), /Answer a/);
	assert.doesNotMatch(h.text(80), /Answer a/);
	h.press("\t");
	assert.match(h.text(80), /❯ Details[\s\S]*Answer a/);
	assert.match(history([]).text(), /No side questions yet/);
});

test("omp's keys: select, switch pane, act, close", () => {
	const h = history([record("a"), record("b"), record("c")]);
	h.press(DOWN, "c", "b", "e", DOWN, DOWN, "c", UP, UP, UP, "c");
	h.press(RIGHT, DOWN, "c", LEFT, DOWN, "\x1f", "c", ESC);
	assert.deepEqual(h.calls, ["copy b", "branch b", "export b", "copy c", "copy a", "copy a", "copy b", "close"]);
	const running = history([record("r", { status: "running" })]);
	running.press(ESC);
	assert.deepEqual(running.calls, ["cancel r"]);
	const refused = history([record("a")], { canBranch: () => false, canExport: () => false });
	refused.press("b", "e", "\x1bi");
	assert.deepEqual(refused.calls, []);
	assert.doesNotMatch(refused.text(), /branch to chat|export to tab|inject/);
	const inject = history([record("a")], { canInject: () => true });
	inject.press("\x1bi");
	assert.deepEqual(inject.calls, ["inject a"]);
});

test("a follow-up's letters are text, and Esc cancels only the draft", async () => {
	const asked: string[] = [];
	const h = history([record("a"), record("b")], { followUp: async (it, question) => asked.push(`${it.id}: ${question}`) > 0 });
	h.press("\r", "\r");
	assert.match(h.text(), /Enter a follow-up question\./);
	h.press("f", "c", "x", "b", "e");
	assert.match(h.text(), /Topic: Question a[\s\S]*Follow up: fcxbe/);
	h.press(ESC);
	assert.deepEqual(h.calls, []);
	h.press("f", "\x1b[200~why\nnot\x1b[201~", "\r");
	await tick();
	assert.equal(asked.length, 1);
	assert.match(asked[0]!, /^a: why ?not$/);
	assert.equal(h.it.composer, undefined);
});

test("a refused follow-up keeps its draft, and Enter sends once while pending", async () => {
	let release = (_: boolean) => {};
	let asked = 0;
	const h = history([record("a")], {
		followUp: () => {
			asked++;
			return new Promise((resolve) => (release = resolve));
		},
	});
	h.press("f", "h", "i", "\r", "\r");
	assert.equal(asked, 1);
	release(false);
	await tick();
	assert.match(h.text(), /Follow-up was not started\. Your draft is kept[\s\S]*Follow up: hi/);
	h.press("\r");
	assert.equal(asked, 2);
	release(true);
	await tick();
	assert.equal(h.it.composer, undefined);
});

test("a long answer scrolls while composing, and opens a follow-up at its end", () => {
	const answer = Array.from({ length: 80 }, (_, i) => `Answer row ${i + 1}.`).join("\n\n");
	const h = history([record("a", { answer })]);
	assert.match(h.text(), /Answer row 1\./);
	h.press("f", "d");
	assert.match(h.text(), /Answer row 80\./);
	h.press(...Array(12).fill(PAGE_UP));
	assert.match(h.text(), /Answer row 1\.[\s\S]*Follow up: d/);
	h.press(ESC, END);
	assert.match(h.text(), /Answer row 80\./);
});

test("copied is shown until the answer changes", () => {
	const topic = record("a");
	const h = history([topic]);
	h.it.markCopied("a", topic.answer);
	assert.match(h.text(), /✓ Copied to clipboard/);
	h.it.update([{ ...topic, followUps: [turn("more", "new")] }]);
	assert.doesNotMatch(h.text(), /Copied/);
});
