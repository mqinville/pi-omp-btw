/** Topics and their turns. Ported from oh-my-pi's btw-history-model.ts and btw-turn.ts (MIT, see LICENSE). */
import { randomBytes } from "node:crypto";
import type { ImageContent } from "@earendil-works/pi-ai";
import { splitInject } from "./inject.ts";
import { displayText } from "./text.ts";

export type TurnStatus = "running" | "complete" | "cancelled" | "error" | "interrupted";

export interface BtwTurn {
	question: string;
	/** Images attached to the question, sent again with it on later follow-ups. */
	images?: readonly ImageContent[];
	answer: string;
	status: TurnStatus;
	createdAt: number;
	updatedAt: number;
	error?: string;
	/** Main-session entry the turn was asked at. oh-my-pi records it for the topic only, not for follow-ups. */
	leafId?: string | null;
}

export interface BtwRecord extends BtwTurn {
	id: string;
	leafId: string | null;
	followUps?: readonly BtwTurn[];
}

export const latestTurn = (record: BtwRecord): BtwTurn => record.followUps?.at(-1) ?? record;
export const turnsOf = (record: BtwRecord): readonly BtwTurn[] => [record, ...(record.followUps ?? [])];
export const isRunning = (record: BtwRecord): boolean => latestTurn(record).status === "running";
export const isAnswered = (turn: BtwTurn): boolean => turn.status === "complete" && turn.answer.trim() !== "";

/** Identifies one turn of a topic, its latest by default. */
export function turnKey(record: BtwRecord, index = record.followUps?.length ?? 0): string {
	return `${record.id}:${index}`;
}

/** The most recent nonblank answer. */
export function copyText(record: BtwRecord): string | undefined {
	return turnsOf(record).findLast((turn) => turn.answer.trim())?.answer;
}

/** The drafted instruction as shown and as sent; undefined while unclosed or blank, or unless the latest turn completed. */
export function recordInject(record: BtwRecord): string | undefined {
	const latest = latestTurn(record);
	const parts = latest.status === "complete" ? splitInject(latest.answer) : undefined;
	return (parts?.closed && displayText(parts.inject).trim()) || undefined;
}

export interface TurnStart {
	record: BtwRecord;
	/** Earlier turns of a follow-up's topic, replayed as context. */
	history?: readonly BtwTurn[];
}

/** Start a new topic, or append a follow-up turn to `previous`. */
export function beginTurn(
	question: string,
	leafId: string | null,
	previous?: BtwRecord,
	images?: readonly ImageContent[],
	now = Date.now(),
): TurnStart {
	const turn: BtwTurn = {
		question,
		...(images?.length ? { images } : {}),
		answer: "",
		status: "running",
		createdAt: now,
		updatedAt: now,
		leafId,
	};
	if (previous) {
		return { record: { ...previous, followUps: [...(previous.followUps ?? []), turn] }, history: turnsOf(previous) };
	}
	return { record: { ...turn, leafId, id: `${now.toString(36)}${randomBytes(6).toString("hex")}` } };
}

/** Patch the latest turn. */
export function patchLatest(record: BtwRecord, patch: Partial<Omit<BtwTurn, "leafId">>): BtwRecord {
	const followUps = record.followUps;
	if (!followUps?.length) return { ...record, ...patch };
	return { ...record, followUps: [...followUps.slice(0, -1), { ...followUps.at(-1)!, ...patch }] };
}
