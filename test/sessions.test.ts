import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { openTab, shellCommand, tabArguments } from "../src/rex.ts";
import { branchAnswer, conversationLeaf, ensureOnDisk, EXPORT_NOTE_TYPE, exportTopic } from "../src/sessions.ts";
import { model, record, reply, tempDir, turn, usage, user } from "./helpers.ts";

function live(persisted = true) {
	const cwd = tempDir();
	const session = persisted ? SessionManager.create(cwd, join(cwd, "sessions")) : SessionManager.inMemory(cwd);
	session.appendModelChange("mock", "mock");
	session.appendThinkingLevelChange("low");
	session.appendMessage(user("Build it"));
	const early = session.appendMessage(reply("Building"));
	session.appendMessage(user("Now test"));
	const toolCall = { type: "toolCall" as const, id: "1", name: "bash", arguments: { command: "npm test" } };
	const middle = session.appendMessage(reply([toolCall], { stopReason: "toolUse" }));
	session.appendMessage({ role: "toolResult", toolCallId: "1", toolName: "bash", content: [], isError: false, timestamp: 9 });
	session.appendMessage(reply("Tests pass"));
	return { cwd, session, early, middle };
}

const messagesOf = (path: string) =>
	SessionManager.open(path)
		.buildSessionProjection()
		.messages.map((it: any) => {
			const content = typeof it.content === "string" ? it.content : it.content.map((part: any) => part.text ?? `<${part.type}>`).join("");
			return `${it.role}: ${content.split("\n")[0]}`;
		});

test("exports the conversation up to the latest answered question, then the answers", () => {
	const { session, early, middle } = live();
	const before = readFileSync(session.getSessionFile()!, "utf8");
	const topic = record("t", {
		question: "Which\nport?",
		answer: "4123.\n<inject>Use port 4123</inject>",
		leafId: early,
		followUps: [
			{ ...turn("And the host?", "localhost"), leafId: middle },
			{ ...turn("Cancelled one", "partial", "cancelled"), leafId: middle },
			{ ...turn("Failed one", "", "error"), leafId: middle },
		],
	});
	const { path, name } = exportTopic(session, topic, model, "low");
	assert.equal(name, "btw: Which port?");
	assert.deepEqual(messagesOf(path), [
		"user: Build it",
		"assistant: Building",
		"user: Now test",
		"assistant: <toolCall>",
		"custom: This is now a separate conversation, continued from a side question about the conversation above.",
		"user: Which",
		"assistant: 4123.",
		"user: And the host?",
		"assistant: localhost",
	]);
	const saved = SessionManager.open(path);
	assert.equal(saved.getSessionName(), name);
	assert.notEqual(saved.getSessionId(), session.getSessionId());
	assert.equal(saved.getHeader()!.parentSession, session.getSessionFile());
	assert.equal(saved.getCwd(), session.getCwd());
	assert.deepEqual(saved.buildSessionProjection().model, { provider: "mock", modelId: "mock" });
	assert.equal(saved.buildSessionProjection().thinkingLevel, "low");
	const text = readFileSync(path, "utf8");
	assert.match(text, /4123\.\\nUse port 4123/);
	assert.doesNotMatch(text, /<btw>|<\/?inject>|partial|Failed one/);
	const note = saved.getEntries().find((it) => it.type === "custom_message");
	assert.equal(note?.type === "custom_message" && note.customType === EXPORT_NOTE_TYPE && note.display, false);
	// The live session is untouched, and a second export is another copy.
	assert.equal(readFileSync(session.getSessionFile()!, "utf8"), before);
	assert.notEqual(exportTopic(session, topic, model, "low").path, path);
	assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("the copy takes the model and thinking level in use now", () => {
	const { session, early } = live();
	const { path } = exportTopic(session, record("t", { leafId: early }), { ...model, provider: "p2", id: "m2" } as never, "high");
	const now = SessionManager.open(path).buildSessionProjection();
	assert.deepEqual([now.model, now.thinkingLevel], [{ provider: "p2", modelId: "m2" }, "high"]);
});

test("exports from memory: --no-session, and a session without messages or file", () => {
	const unsaved = live(false);
	const first = exportTopic(unsaved.session, record("t", { leafId: unsaved.early }), model, "low");
	try {
		assert.equal(messagesOf(first.path).length, 5);
		assert.equal(SessionManager.open(first.path).getHeader()!.parentSession, undefined);
	} finally {
		// Without a folder of its own, the session goes to pi's default one.
		assert.ok(existsSync(first.path));
		rmSync(first.path);
	}
	const cwd = tempDir();
	const fresh = SessionManager.create(cwd, join(cwd, "sessions"));
	assert.equal(existsSync(fresh.getSessionFile()!), false);
	assert.deepEqual(messagesOf(exportTopic(fresh, record("t", { leafId: null }), model, "low").path).length, 3);
});

test("a topic copied by /fork finds its place in the original session", () => {
	const { session, early, middle } = live();
	const fork = SessionManager.open(session.getSessionFile()!);
	fork.createBranchedSession(early);
	const topic = record("t", { leafId: middle });
	const { path } = exportTopic(fork, topic, model, "low");
	assert.equal(messagesOf(path)[3], "assistant: <toolCall>");
	assert.throws(() => exportTopic(session, record("t", { leafId: "nowhere" }), model, "low"), /no longer exists/);
	assert.throws(() => exportTopic(session, record("t", { status: "cancelled" }), model, "low"), /no question/);
});

test("a branch keeps the answer's cost but not its reasoning", () => {
	const { session } = live();
	const answer = reply([{ type: "thinking", thinking: "hm", thinkingSignature: "sig" }, { type: "text", text: "raw" }], {
		responseId: "r1",
	});
	const path = branchAnswer(session, session.getLeafId()!, "Why?", undefined, answer, "Because");
	assert.deepEqual(messagesOf(path).slice(-2), ["user: Why?", "assistant: Because"]);
	assert.doesNotMatch(readFileSync(path, "utf8"), /sig"|"r1"/);
});

test("counting cost does not move the conversation", () => {
	const { session } = live();
	const leaf = session.getLeafId();
	session.appendUsage("btw", "mock", "mock", usage());
	session.appendUsage("cache_warm", "mock", "mock", usage());
	assert.notEqual(session.getLeafId(), leaf);
	assert.equal(conversationLeaf(session), leaf);
	assert.equal(conversationLeaf(SessionManager.inMemory("/")), null);
});

test("a session with only side questions gets its file, and goes on growing", () => {
	const cwd = tempDir();
	const session = SessionManager.create(cwd, join(cwd, "sessions"));
	session.appendModelChange("mock", "mock");
	ensureOnDisk(session);
	session.appendMessage(user("Later"));
	assert.deepEqual(messagesOf(session.getSessionFile()!), ["user: Later"]);
	ensureOnDisk(SessionManager.inMemory(cwd));
});

test("the tab opens in the session of this pane, with every value its own argument", async () => {
	const session = join(tempDir(), "it's.jsonl");
	const env = { REX_BLOCK: "block:me", PI_CODING_AGENT_DIR: "/agent" };
	const label = "btw: $(rm -rf ~) `x` \"y\"";
	const args = tabArguments("block:me", label, "/my dir", ["/bin/pi", "--session", session], env);
	assert.deepEqual(args.slice(2, 6), ["--session", "block:me", "--cwd", "/my dir"]);
	assert.deepEqual(args.slice(args.indexOf("--") - 1), [label, "--", "/bin/pi", "--session", session]);
	assert.ok(args.includes("--interactive") && args.join(" ").includes("--env PI_CODING_AGENT_DIR"));
	assert.equal(shellCommand("/a/it's.jsonl"), `pi --session '/a/it'\\''s.jsonl'`);
	const never = async () => assert.fail("must not run");
	await assert.rejects(openTab(never, label, "/", session, {}), /not running in Rex/);
	await assert.rejects(openTab(never, label, "/", session, env), /not saved/);
});
