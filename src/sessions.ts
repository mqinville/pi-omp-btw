/** New session files made from a side conversation. The live session is only read. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, AssistantMessage, ImageContent, Model } from "@earendil-works/pi-ai";
import {
	type ExtensionContext,
	type FileEntry,
	parseSessionEntries,
	type SessionEntry,
	type SessionHeader,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { stripInjectTags } from "./inject.ts";
import { answerMessage } from "./prompt.ts";
import { type BtwRecord, isAnswered, turnsOf } from "./record.ts";
import { shortQuestion } from "./text.ts";

type LiveSession = ExtensionContext["sessionManager"];

export const EXPORT_NOTE_TYPE = "btw-export";
export const EXPORT_NOTE = `This is now a separate conversation, continued from a side question about the conversation above.
The original session is still open and is handling the earlier work. Do NOT continue that work, finish its tool calls or act on its open tasks unless the user asks you to here.
What follows are the user's side questions and your answers. Some answers rest on file lookups that are not shown. Go on from those.`;

/** Entries of a session file and, after them, of the sessions it was forked from. */
function* lineage(live: LiveSession): Generator<{ entries: SessionEntry[]; file: string | undefined }> {
	const file = live.getSessionFile();
	yield { entries: live.getEntries(), file: file && existsSync(file) ? file : undefined };
	const seen = new Set([file]);
	let parent = live.getHeader()?.parentSession;
	while (parent && !seen.has(parent) && existsSync(parent)) {
		seen.add(parent);
		const all: FileEntry[] = parseSessionEntries(readFileSync(parent, "utf8"));
		yield { entries: all.filter((it): it is SessionEntry => it.type !== "session"), file: parent };
		parent = all.find((it): it is SessionHeader => it.type === "session")?.parentSession;
	}
}

/** An in-memory copy of the conversation up to `leafId`, under a new session id. */
function copyUpTo(live: LiveSession, leafId: string | null): { copy: SessionManager; parent: string | undefined } {
	const cwd = live.getCwd();
	if (leafId !== null) {
		// After a /fork, a copied topic may point at an entry that only the original session has.
		for (const { entries, file } of lineage(live)) {
			if (!entries.some((entry) => entry.id === leafId)) continue;
			const copy = SessionManager.inMemory(cwd, undefined, [
				{ type: "session", version: 3, id: "source", timestamp: new Date().toISOString(), cwd },
				...entries,
			]);
			copy.createBranchedSession(leafId);
			return { copy, parent: file };
		}
		throw new Error("the point in the conversation where it was asked no longer exists");
	}
	const { file } = lineage(live).next().value!;
	return { copy: SessionManager.inMemory(cwd), parent: file };
}

/** Write a finished session next to the live one; the file appears complete or not at all. */
function save(live: LiveSession, copy: SessionManager, parent: string | undefined): string {
	const directory = live.getSessionDir() || SessionManager.create(live.getCwd()).getSessionDir();
	const { parentSession: _none, ...header } = copy.getHeader()!;
	const path = join(directory, `${header.timestamp.replace(/[:.]/g, "-")}_${header.id}.jsonl`);
	const lines = [{ ...header, ...(parent ? { parentSession: parent } : {}) }, ...copy.getEntries()];
	mkdirSync(directory, { recursive: true });
	writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, { flag: "wx", mode: 0o600 });
	return path;
}

function keepSettings(copy: SessionManager, model: Model<Api>, thinking: string): void {
	const now = copy.buildSessionProjection();
	if (now.model?.provider !== model.provider || now.model.modelId !== model.id) {
		copy.appendModelChange(model.provider, model.id);
	}
	if (now.thinkingLevel !== thinking || !copy.getBranch().some((entry) => entry.type === "thinking_level_change")) {
		copy.appendThinkingLevelChange(thinking);
	}
}

const userContent = (question: string, images: readonly ImageContent[] | undefined) => [
	{ type: "text" as const, text: question },
	...(images ?? []),
];

export interface NewSession {
	path: string;
	name: string;
}

/** The main conversation up to the topic's latest answered question, then its questions and answers. */
export function exportTopic(live: LiveSession, record: BtwRecord, model: Model<Api>, thinking: string): NewSession {
	const turns = turnsOf(record).filter(isAnswered);
	const latest = turns.at(-1);
	if (!latest) throw new Error("no question of this side conversation was answered");
	const { copy, parent } = copyUpTo(live, latest.leafId === undefined ? record.leafId : latest.leafId);
	const name = `btw: ${shortQuestion(record.question)}`;
	keepSettings(copy, model, thinking);
	copy.appendCustomMessageEntry(EXPORT_NOTE_TYPE, EXPORT_NOTE, false);
	for (const turn of turns) {
		copy.appendMessage({ role: "user", content: userContent(turn.question, turn.images), timestamp: turn.createdAt });
		copy.appendMessage(answerMessage(stripInjectTags(turn.answer), model, turn.updatedAt));
	}
	copy.appendSessionInfo(name);
	return { path: save(live, copy, parent), name };
}

/** The main conversation with one question and answer appended, for continuing in this pane. */
export function branchAnswer(
	live: LiveSession,
	leafId: string,
	question: string,
	images: readonly ImageContent[] | undefined,
	answer: AssistantMessage,
	replyText: string,
): string {
	const { copy, parent } = copyUpTo(live, leafId);
	copy.appendMessage({ role: "user", content: userContent(question, images), timestamp: Date.now() });
	// Reasoning is signed for the request it came from, which was not this conversation.
	const { responseId: _id, ...rest } = answer;
	copy.appendMessage({ ...rest, content: [{ type: "text", text: replyText }] });
	return save(live, copy, parent);
}

/** The entry the conversation is at. Usage entries only count cost, so asking a question does not move it. */
export function conversationLeaf(live: Pick<LiveSession, "getLeafId" | "getEntry">): string | null {
	let id = live.getLeafId();
	while (id !== null) {
		const entry = live.getEntry(id);
		if (entry?.type !== "usage") return id;
		id = entry.parentId;
	}
	return null;
}

/**
 * pi creates a session file only at the first message, so a session holding nothing but side questions could
 * not be resumed and its history would be lost with it. Like oh-my-pi, write the file when a question is asked.
 * Private API: `flushed` and `_rewriteFile` of SessionManager; without them nothing happens.
 */
export function ensureOnDisk(live: LiveSession): void {
	const file = live.getSessionFile();
	const it = live as unknown as { flushed?: unknown; _rewriteFile?: () => void };
	if (!file || existsSync(file) || it.flushed !== false || typeof it._rewriteFile !== "function") return;
	it._rewriteFile();
	it.flushed = true;
}
