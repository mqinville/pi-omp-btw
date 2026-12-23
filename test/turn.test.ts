import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { AssistantMessage, Message, Model, ToolCall } from "@earendil-works/pi-ai";
import { runSideTurn, sideContext, type SideTurnArgs, takesNewTools } from "../src/side-turn.ts";
import { type AgentMessages, mainMessages } from "../src/snapshot.ts";
import { model, reply, streamOf, tempDir, turn, user } from "./helpers.ts";

const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
const system = (...names: string[]) =>
	({ role: "system", content: "Prompt", toolsAdded: names.map(tool), timestamp: 0 }) as unknown as Message;
const call = (id: string, name: string, args: ToolCall["arguments"]) => ({ type: "toolCall" as const, id, name, arguments: args });

function run(main: Message[], replies: AssistantMessage[], extra: Partial<SideTurnArgs> = {}) {
	const requests: Message[][] = [];
	let text = "";
	const usages: number[] = [];
	const args: SideTurnArgs = {
		model,
		stream: (_model, context) => {
			requests.push(structuredClone(context.messages));
			return streamOf(replies.shift()!);
		},
		options: {},
		main,
		cwd: tempDir(),
		question: "What?",
		inject: true,
		signal: new AbortController().signal,
		onText: (delta) => (text += delta),
		onUsage: (message) => usages.push(message.usage.totalTokens),
		...extra,
	};
	return { result: runSideTurn(args), requests, usages, cwd: args.cwd, text: () => text };
}

test("looks a fact up with read, and refuses every other tool", async () => {
	const cwd = tempDir();
	writeFileSync(join(cwd, "a.txt"), "the port is 4123\n");
	const it = run(
		[system("read", "bash", "write")],
		[
			reply(
				[
					{ type: "text", text: "Checking." },
					call("1", "read", { path: "a.txt" }),
					call("2", "write", { path: "a.txt", content: "gone" }),
					call("3", "bash", { command: "rm a.txt" }),
					call("4", "read", { path: "missing.txt" }),
				],
				{ stopReason: "toolUse" },
			),
			reply("4123."),
		],
		{ cwd },
	);
	assert.equal((await it.result).replyText, "Checking.\n\n4123.");
	assert.equal(it.text(), "Checking.\n\n4123.");
	assert.deepEqual(it.usages, [10, 10]);
	const results = it.requests[1]!.filter((message) => message.role === "toolResult");
	assert.match((results[0]!.content[0] as any).text, /the port is 4123/);
	assert.equal((results[1]!.content[0] as any).text, "write does not run in a side turn; only read do.");
	assert.match((results[2]!.content[0] as any).text, /bash does not run/);
	assert.deepEqual(results.map((it) => it.isError), [false, true, true, true]);
	assert.equal(readFileSync(join(cwd, "a.txt"), "utf8"), "the port is 4123\n");
	// A follow-up replays the lookups, so the model stands by its answer.
	const { ran } = await it.result;
	assert.deepEqual(ran!.map((message) => message.role), ["assistant", "toolResult", "toolResult", "toolResult", "toolResult", "assistant"]);
	const next = run([system("read")], [reply("8246")], { history: [turn("What?", "4123."), turn("Sure?", "Yes")], ran: [ran, undefined] });
	assert.equal((await next.result).ran, undefined);
	assert.deepEqual(next.requests[0]!.slice(2, 8), ran);
	assert.equal((next.requests[0]!.at(-2)!.content as any)[0].text, "Yes");
	// The first request stays a prefix of the second.
	assert.deepEqual(it.requests[1]!.slice(0, it.requests[0]!.length), it.requests[0]);
});

test("never runs calls of a reply cut off by the token limit, nor any without lookup tools", async () => {
	const cut = run([system("read")], [reply([{ type: "text", text: "So" }, call("1", "read", {})], { stopReason: "length" })]);
	assert.equal((await cut.result).replyText, "So");
	const none = run([system("bash")], [reply([{ type: "text", text: "No" }, call("1", "read", {})], { stopReason: "toolUse" })]);
	assert.equal((await none.result).replyText, "No");
	assert.match((none.requests[0]!.at(-1)!.content as any)[0].text, /tools NOT available/);
});

test("adds missing lookup tools only where the cached prefix survives it", () => {
	const args = { main: [system("read")], cwd: "/", question: "q", inject: false } as unknown as SideTurnArgs;
	const plain = sideContext({ ...args, model });
	assert.deepEqual(plain.tools, ["read"]);
	assert.deepEqual(plain.messages.map((it) => it.role), ["system", "user"]);
	const able = { ...model, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } } as Model<any>;
	const added = sideContext({ ...args, model: able });
	assert.deepEqual(added.tools, ["read", "grep", "find"]);
	assert.deepEqual(added.messages.map((it) => it.role), ["system", "system", "user"]);
	assert.deepEqual((added.messages[1] as any).toolsAdded.map((it: any) => it.name), ["grep", "find"]);
	assert.equal(takesNewTools({ ...able, api: "openai-responses" } as Model<any>), false);
});

test("a provider error and a cancel reject", async () => {
	const failing = run([system()], [], {
		stream: () =>
			(async function* () {
				yield { type: "error", reason: "error", error: reply("", { errorMessage: "overloaded" }) };
			})() as never,
	});
	await assert.rejects(failing.result, /overloaded/);
	const abort = new AbortController();
	abort.abort();
	await assert.rejects(run([system()], [], { signal: abort.signal }).result);
});

const state = (messages: unknown[], extra = {}) => ({
	messages: messages as AgentMessages,
	initial: () => ({ prompt: "Fresh", tools: [] }),
	...extra,
});

test("the snapshot is the main conversation plus the finished part of the streaming reply", () => {
	const main = [system("read"), user("go")];
	const streaming = reply(
		[
			{ type: "thinking", thinking: "signed", thinkingSignature: "s" },
			{ type: "thinking", thinking: "unsigned" },
			{ type: "text", text: "Half an ans" },
			call("9", "bash", {}),
		],
		{ stopReason: "pending" as never, timestamp: 77 },
	);
	const messages = mainMessages(state(main, { streaming }), model);
	assert.deepEqual(messages.slice(0, 2), main);
	assert.deepEqual((messages[2] as AssistantMessage).content.map((it: any) => it.thinking ?? it.text), ["signed", "Half an ans"]);
	assert.equal((messages[2] as AssistantMessage).stopReason, "stop");
	// Already saved, or nothing but thinking so far.
	assert.equal(mainMessages(state([...main, reply("Done", { timestamp: 77 })], { streaming }), model).length, 3);
	assert.equal(mainMessages(state(main, { streaming: { ...streaming, content: [streaming.content[0]!] } }), model).length, 2);
});

test("a tool still running is said to be, and a new session declares its prompt", () => {
	const main = [system(), user("go"), reply([call("1", "bash", {}), call("2", "read", {})], { stopReason: "toolUse" })];
	const result = { role: "toolResult", toolCallId: "2", toolName: "read", content: [], isError: false, timestamp: 6 };
	const messages = mainMessages(state([...main, result]), model);
	assert.equal(messages.length, 5);
	assert.equal((messages[4] as any).toolCallId, "1");
	assert.equal((messages[4] as any).content[0].text, "This call has not finished yet.");
	assert.equal((mainMessages(state([]), model)[0] as any).content, "Fresh");
});

test("hidden tools, a forced prompt and blocked images match the main request", () => {
	const image = { type: "image", data: "AA", mimeType: "image/png" };
	const main = [system("read", "codemode_x"), { role: "user", content: [image, image], timestamp: 1 }];
	const messages = mainMessages(state(main, { hiddenTools: ["codemode_x"], forcedPrompt: "Forced", blockImages: true }), model);
	assert.equal((messages[0] as any).content, "Forced");
	assert.deepEqual((messages[0] as any).toolsAdded.map((it: any) => it.name), ["read"]);
	assert.deepEqual(messages[1]!.content, [{ type: "text", text: "Image reading is disabled." }]);
});
