import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { BRANCH_ARGUMENT } from "../src/controller.ts";
import { HistoryStore, historyDirectory } from "../src/store.ts";
import { answered, lab, type Lab, reply, tick, until, user } from "./helpers.ts";

const ESC = "\x1b";
const ALT_I = "\x1bi";
const STEER = "Noted.\n<inject>/stop and use tabs</inject>";
const saved = async (it: Lab) =>
	(await HistoryStore.open(historyDirectory(it.agentDir, it.session.getSessionId()))).records();
const hold = () => Promise.withResolvers<void>();

test("a question is answered beside the main conversation, which never sees it", async () => {
	const it = lab();
	const before = it.session.buildSessionProjection().messages;
	await answered(it, "Why?");
	assert.match(it.panel(), /\/btw Why\?[\s\S]*Side answer[\s\S]*c to copy · b to branch · f to follow up · e to export/);
	assert.deepEqual(it.session.buildSessionProjection().messages, before);
	const { messages, options } = it.requests[0]!;
	assert.deepEqual(messages.slice(0, before.length), before);
	assert.equal(options.sessionId, it.session.getSessionId());
	assert.equal(options.disableContinuation, true);
	assert.equal(options.reasoning, "low");
	const [topic] = await saved(it);
	assert.equal(topic!.status, "complete");
	assert.equal(it.session.getEntries().filter((entry) => entry.type === "usage").length, 1);
});

test("new questions are independent; follow-ups carry their topic and the conversation as it is now", async () => {
	const it = lab();
	await answered(it, "First?", "One");
	await answered(it, "Second?", "Two");
	assert.doesNotMatch(JSON.stringify(it.requests[1]!.messages), /First\?|One/);
	it.session.appendMessage(user("Main moved on"));
	const leaf = it.session.getLeafId();
	assert.equal(it.press("f"), true);
	await until(() => it.history()?.composer, "the follow-up input");
	for (const key of "More?") it.history().handleInput(key);
	it.replies.push({ message: reply("Two more") });
	it.history().handleInput("\r");
	await until(() => it.requests.length === 3);
	const text = JSON.stringify(it.requests[2]!.messages);
	assert.match(text, /Main moved on[\s\S]*Second\?[\s\S]*Two[\s\S]*More\?/);
	assert.doesNotMatch(text, /First\?/);
	await tick(20);
	await it.controller.flush();
	const [topic] = await saved(it);
	assert.equal(topic!.followUps![0]!.answer, "Two more");
	assert.equal(topic!.followUps![0]!.leafId, leaf);
	assert.notEqual(topic!.leafId, leaf);
});

test("only one question runs at a time", async () => {
	const it = lab();
	const gate = hold();
	it.replies.push({ message: reply("Slow"), gate: gate.promise });
	assert.equal(await it.controller.ask("One?"), true);
	assert.equal(await it.controller.ask("Two?"), false);
	assert.equal(it.notes.at(-1), "A /btw question is still running. Open /btw to view it or cancel it first.");
	assert.equal(it.requests.length, 1);
	gate.resolve();
	await until(() => it.panel().includes("to copy"));
});

test("Esc cancels and keeps the partial answer, closes, then reaches the agent again", async () => {
	const it = lab();
	it.replies.push({ message: reply("Partial text"), gate: hold().promise });
	await it.controller.ask("Slow?");
	await until(() => it.panel().includes("Partial text"));
	it.editor.text = "a draft";
	assert.equal(it.press(ESC), true);
	assert.match(it.panel(), /Partial text[\s\S]*⚠ Cancelled · esc to close/);
	assert.equal(it.requests[0]!.options.signal.aborted, true);
	// Holding the key down is still that one press.
	assert.equal(it.press("\x1b[27;1:2u"), true);
	assert.notEqual(it.panel(), "");
	assert.equal(it.press(ESC), true);
	assert.equal(it.panel(), "");
	assert.equal(it.press(ESC), false);
	await it.controller.flush();
	const [topic] = await saved(it);
	assert.deepEqual([topic!.status, topic!.answer], ["cancelled", "Partial text"]);
});

test("letters act only in an empty chatbox that has the keys", async () => {
	const it = lab();
	await answered(it, "Why?");
	it.editor.text = "my message";
	for (const key of ["c", "b", "f", "e"]) assert.equal(it.press(key), false, key);
	assert.match(it.panel(), /│ esc to close +│/);
	it.editor.text = "";
	it.state.focus = "dialog";
	for (const key of ["c", ESC, ALT_I]) assert.equal(it.press(key), false);
	it.state.focus = "editor";
	it.editor.menu = true;
	assert.equal(it.press(ESC), false, "Esc closes the completions first");
	it.editor.menu = false;
	assert.equal(it.press("x"), false);
	assert.equal(it.press("c"), true);
	await until(() => it.copied.length);
	assert.deepEqual(it.copied, ["Side answer"]);
	assert.match(it.panel(), /✓ Copied/);
});

test("a failed question shows its error and offers nothing to copy", async () => {
	const it = lab();
	const gate = hold();
	it.replies.push({ message: reply("x"), gate: gate.promise });
	await it.controller.ask("Why?");
	gate.reject(new Error("overloaded\u001b[31m"));
	await until(() => it.panel().includes("Error"));
	assert.match(it.panel(), /overloaded[\s\S]*✘ Error · esc to close/);
	assert.equal(it.press("c"), false);
});

test("the instruction is sent once, as text, and confirmed", async () => {
	const it = lab();
	await answered(it, "Tell it to use tabs", STEER);
	assert.match(it.panel(), /Send as steer[\s\S]*alt\+i to steer/);
	it.editor.text = "draft";
	assert.equal(it.press(ALT_I), true);
	assert.deepEqual(it.sent, [{ text: "/stop and use tabs", options: { deliverAs: "steer" } }]);
	assert.equal(it.press(ALT_I), false, "not twice while on its way");
	it.controller.confirmSent("something else");
	assert.match(it.panel(), /Send as steer/);
	it.controller.confirmSent("/stop and use tabs");
	assert.match(it.panel(), /➤ Sent to main/);
	assert.equal(it.press(ALT_I), false);
	assert.equal(it.sent.length, 1);
});

test("no instruction with inject off, during compaction, or from an earlier pi run", async () => {
	const off = lab({ config: { inject: false } });
	await answered(off, "Tell it", STEER);
	assert.doesNotMatch(JSON.stringify(off.requests[0]!.messages), /Steer decision/);
	assert.equal(off.press(ALT_I), false);
	const it = lab();
	await answered(it, "Tell it", STEER);
	it.controller.compacting = true;
	it.press(ALT_I);
	assert.equal(it.sent.length, 0);
	await it.controller.dispose();
	(globalThis as any)[Symbol.for("pi-omp-btw.injects.v1")].clear();
	const later = lab({ agentDir: it.agentDir, session: SessionManager.open(it.session.getSessionFile()!) });
	await later.controller.ask("");
	assert.doesNotMatch(later.history().render(120).join("\n"), /Send as steer|alt\+i/);
	assert.match(later.history().render(120).join("\n"), /use tabs/);
});

test("b continues here only while nothing changed, the agent rests, and the topic has one turn", async () => {
	const it = lab();
	await answered(it, "Why?");
	it.state.idle = false;
	assert.doesNotMatch(it.panel(), /b to branch/);
	assert.equal(it.press("b"), true);
	assert.equal(it.notes.at(-1), "/btw branch unavailable: a turn is still running");
	it.state.idle = true;
	assert.equal(it.press("b"), true);
	assert.deepEqual(it.sent, [{ text: `/btw ${BRANCH_ARGUMENT}`, options: { expandPromptTemplates: true } }]);
	assert.match(it.panel(), /Branching to chat…/);
	assert.equal(it.press(ESC), true);
	let target = "";
	const command = (cancelled: boolean) => ({
		switchSession: async (path: string) => {
			target = path;
			assert.ok(existsSync(path));
			return { cancelled };
		},
	});
	await it.controller.runBranch(command(true));
	assert.equal(existsSync(target), false, "a refused switch leaves no file behind");
	it.press("b");
	await it.controller.runBranch(command(false));
	const texts = SessionManager.open(target).buildSessionProjection().messages.slice(-2).map((message: any) => message.content[0].text);
	assert.deepEqual(texts, ["Why?", "Side answer"]);
	it.session.appendMessage(user("Moved on"));
	it.press("b");
	assert.equal(it.notes.at(-1), "/btw branch unavailable: the session changed since /btw started");
	await it.controller.runBranch(command(false));
});

test("e opens a tab, and without Rex or on failure copies the command", async () => {
	const it = lab();
	await answered(it, "Why?");
	it.press("e");
	await until(() => it.execs.length);
	const { args } = it.execs[0]!;
	assert.deepEqual(args.slice(0, 4), ["window", "new", "--session", "block:me"]);
	assert.ok(existsSync(args.at(-1)!));
	await until(() => it.notes.at(-1)?.startsWith("Exported to a new tab: btw: Why?"));
	it.state.execCode = 3;
	await until(() => it.press("e"));
	await until(() => it.copied.length);
	assert.match(it.notes.at(-1)!, /no tab was opened: no such session/);
	const outside = lab({ env: {} });
	await answered(outside, "Why?");
	outside.press("e");
	await until(() => outside.copied.length);
	assert.match(outside.copied[0]!, /^pi --session '\/.*\.jsonl'$/);
	assert.ok(existsSync(outside.copied[0]!.slice("pi --session '".length, -1)));
	assert.match(outside.notes.at(-1)!, /this pi is not running in Rex\. The command that opens it is on your clipboard/);
});

test("switching sessions cancels, saves first, and stops if it cannot save", async () => {
	const it = lab();
	it.replies.push({ message: reply("Half"), gate: hold().promise });
	await it.controller.ask("Slow?");
	await until(() => it.panel().includes("Half"));
	const directory = historyDirectory(it.agentDir, it.session.getSessionId());
	const file = join(directory, readdirSync(directory).find((name) => name.endsWith(".json"))!);
	const bytes = readFileSync(file);
	writeFileSync(file, "broken");
	assert.equal(await it.controller.prepareSwitch(), false);
	assert.match(it.notes.at(-1)!, /The session was not changed/);
	writeFileSync(file, bytes);
	assert.equal(await it.controller.prepareSwitch(), true);
	assert.deepEqual((await saved(it)).map((topic) => [topic.status, topic.answer]), [["cancelled", "Half"]]);
	await it.controller.dispose();
	assert.equal(it.panel(), "");
	assert.equal(it.press(ESC), false);
	assert.equal(await it.controller.ask("Too late?"), false);
});

test("history survives a restart, and a fork takes a copy along", async () => {
	const it = lab();
	await answered(it, "Why?");
	const topics = await it.controller.dispose(true);
	const again = lab({ agentDir: it.agentDir, session: SessionManager.open(it.session.getSessionFile()!) });
	await again.controller.ask("");
	assert.match(again.history().render(120).join("\n"), /Question\s[\s\S]*Why\?[\s\S]*Side answer/);
	const fork = SessionManager.open(it.session.getSessionFile()!);
	fork.createBranchedSession(fork.getLeafId()!);
	const forked = lab({ agentDir: it.agentDir, session: fork });
	await forked.controller.adopt(topics);
	assert.deepEqual(await saved(forked), await saved(it));
	assert.notEqual(forked.session.getSessionId(), it.session.getSessionId());
});

test("closing the history brings a running answer back to the panel", async () => {
	const it = lab();
	const gate = hold();
	it.replies.push({ message: reply("Working"), gate: gate.promise });
	await it.controller.ask("Slow?");
	await it.controller.ask("");
	assert.equal(it.panel(), "");
	assert.equal(it.press("c"), false, "the history has the keys");
	it.history().handleInput(ESC);
	assert.match(it.history().render(120).join("\n"), /Cancelled/);
	it.history().handleInput(ESC);
	assert.equal(it.history(), undefined);
	it.replies.push({ message: reply("Again"), gate: gate.promise });
	await it.controller.ask("Next?");
	await it.controller.ask("");
	it.history().close?.();
	(it.controller as any).history.close();
	assert.match(it.panel(), /\/btw Next\?/);
});

test("without a session file, history stays in memory", async () => {
	const it = lab({ session: SessionManager.inMemory("/tmp") });
	await answered(it, "Why?");
	assert.equal(existsSync(join(it.agentDir, "btw-history")), false);
	await it.controller.ask("");
	assert.match(it.history().render(120).join("\n"), /Side answer/);
});
