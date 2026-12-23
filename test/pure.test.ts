import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.ts";
import { splitInject, stripInjectTags } from "../src/inject.ts";
import { takeImages } from "../src/images.ts";
import { parseShortcut, questionPrompt, sideMessages, toolReminder } from "../src/prompt.ts";
import { beginTurn, copyText, latestTurn, patchLatest, recordInject, turnsOf } from "../src/record.ts";
import { collapseRepeats, displayText, errorLine, shortQuestion } from "../src/text.ts";
import { model, record, turn } from "./helpers.ts";

test("? asks, a bare ? and ?? do not", () => {
	assert.equal(parseShortcut("? why"), "why");
	assert.equal(parseShortcut("  ?why\nnow "), "why\nnow");
	for (const text of ["?", " ?  ", "??", "?? what", "why?", ""]) assert.equal(parseShortcut(text), undefined, text);
});

test("the inject block is the last opener with a close after it", () => {
	assert.equal(splitInject("plain"), undefined);
	assert.deepEqual(splitInject("a <inject>do x</inject> b"), { before: "a ", inject: "do x", after: " b", closed: true });
	// Tags mentioned in prose before or after the block do not capture it.
	assert.equal(splitInject("The <inject> tag: <inject>real</inject>")?.inject, "real");
	assert.equal(splitInject("<inject>real</inject> uses <inject> tags")?.inject, "real");
	assert.deepEqual(splitInject("a <inject>half"), { before: "a ", inject: "half", after: "", closed: false });
	assert.equal(splitInject("</inject>"), undefined);
	assert.equal(splitInject("</inject><inject>x")?.closed, false);
	assert.equal(stripInjectTags("Ok.\n<inject>do x</inject>"), "Ok.\ndo x");
});

test("only a completed latest turn offers its instruction, as shown", () => {
	const answer = "Sure.\n<inject>\n\tUse\u001b[31m tabs\u0007\n</inject>";
	assert.equal(recordInject(record("a", { answer })), "Use tabs");
	assert.equal(recordInject(record("a", { answer, status: "cancelled" })), undefined);
	assert.equal(recordInject(record("a", { answer: "<inject> </inject>" })), undefined);
	assert.equal(recordInject(record("a", { answer: "<inject>open" })), undefined);
	assert.equal(recordInject(record("a", { answer, followUps: [turn("q", "none")] })), undefined);
});

test("a follow-up appends to its topic and remembers where it was asked", () => {
	const first = beginTurn("one", "leaf-1", undefined, undefined, 10);
	assert.equal(first.record.leafId, "leaf-1");
	assert.equal(first.history, undefined);
	const done = patchLatest(first.record, { status: "complete", answer: "1" });
	const next = beginTurn("two", "leaf-2", done, undefined, 20);
	assert.deepEqual(next.history, [done]);
	assert.equal(next.record.leafId, "leaf-1");
	assert.equal(latestTurn(next.record).leafId, "leaf-2");
	const patched = patchLatest(next.record, { answer: "2" });
	assert.deepEqual(turnsOf(patched).map((it) => it.answer), ["1", "2"]);
});

test("copies the last nonblank answer without stripping its whitespace", () => {
	const followUps = [turn("a", "\n Follow-up \n"), turn("b", " \t\n", "cancelled"), turn("c", "", "running")];
	assert.equal(copyText(record("r", { followUps })), "\n Follow-up \n");
	assert.equal(copyText(record("r", { answer: "\t", followUps: followUps.slice(1) })), undefined);
});

test("the prompt asks for an instruction only when that is on", () => {
	assert.match(questionPrompt("Why?", true), /Steer decision[\s\S]*<inject>[\s\S]*Question:\nWhy\?\n<\/btw>$/);
	assert.doesNotMatch(questionPrompt("Why?", false), /inject/);
	assert.match(toolReminder(["read", "find"]), /Only these tools run this turn, read-only: read, find\./);
	assert.match(toolReminder([]), /tools NOT available this turn/);
});

test("earlier turns are replayed as dialogue after one reminder, never as a system message", () => {
	const history = [turn("one", "1"), turn("two", "partial", "cancelled"), turn("three", "", "error")];
	const image = { type: "image" as const, data: "AA", mimeType: "image/png" };
	const messages = sideMessages({ question: "four", images: [image], history, inject: true, tools: ["read"], model });
	assert.deepEqual(messages.map((it) => it.role), ["user", "assistant", "user", "assistant", "user", "user"]);
	const texts = messages.map((it) => (it.content as any[])[0].text as string);
	assert.deepEqual(texts.map((it) => it.includes("<system-reminder>")), [true, false, false, false, false, false]);
	assert.match(texts[5]!, /Question:\nfour\n/);
	assert.deepEqual((messages[5]!.content as any[])[1], image);
});

test("text is made safe to draw", () => {
	assert.equal(displayText("a\u001b[2J\u001b]0;title\u0007b\r\nc\td\u0000\u009b"), "ab\nc   d");
	assert.equal(errorLine(new Error(`${process.env.HOME}/x\nfailed\u001b[31m`)), "~/x failed");
	assert.equal(shortQuestion(`Which ${"long ".repeat(20)}question?`, 20), "Which long long lon…");
	assert.doesNotMatch(errorLine("x".repeat(500)), /[\x00-\x1f]/);
	assert.equal(collapseRepeats("a\nx\nx\nx\nx\nb\nb"), "a\nx\n[…4×]\nb\nb");
});

test("config falls back on bad values, and refuses a bare letter as key", () => {
	assert.deepEqual(parseConfig(undefined).config, { inject: true, injectKey: "alt+i" });
	assert.deepEqual(parseConfig({ inject: false, injectKey: "ctrl+shift+g" }), {
		config: { inject: false, injectKey: "ctrl+shift+g" },
		warnings: [],
	});
	for (const injectKey of ["i", "shift+i", 3]) {
		const { config, warnings } = parseConfig({ injectKey });
		assert.equal(config.injectKey, "alt+i");
		assert.equal(warnings.length, 1);
	}
});

test("image chips that the chatbox turned into paths become images again", () => {
	const key = Symbol.for("pi-omp-chatbox.registry.v1");
	const path = "/tmp/a (1).png";
	(globalThis as any)[key] = {
		items: new Map([
			[258, { kind: "image", path, data: "QUJD", mimeType: "image/png" }],
			[3, { kind: "paste", n: 2, text: "long\ntext", wrapped: true }],
		]),
	};
	try {
		assert.deepEqual(takeImages(`what is ${path} and ${path}? not /tmp/b.png`), {
			text: "what is [Image #1] and [Image #1]? not /tmp/b.png",
			images: [{ type: "image", data: "QUJD", mimeType: "image/png" }],
		});
		const chips = "\u{F03E}\u2800\u2801\u2802 and \u{F15C}\u2800\u2800\u2803 and \u{F03E}\u2800\u2800\u2809";
		assert.deepEqual(takeImages(chips, 1), {
			text: '[Image #2] and <attachment id="2">\nlong\ntext\n</attachment> and \u{F03E}\u2800\u2800\u2809',
			images: [{ type: "image", data: "QUJD", mimeType: "image/png" }],
		});
	} finally {
		delete (globalThis as any)[key];
	}
	assert.deepEqual(takeImages("no images"), { text: "no images", images: [] });
});
