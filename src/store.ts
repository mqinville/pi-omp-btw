/** Saved topics, one private file each. Ported from oh-my-pi's btw-history.ts (MIT, see LICENSE). */
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { acquireLock, type Lock } from "./lock.ts";
import { type BtwRecord, type BtwTurn, latestTurn } from "./record.ts";

const MAX_DATE = 8.64e15;
const STATUSES = new Set(["running", "complete", "cancelled", "error", "interrupted"]);
const TURN_KEYS = new Set(["question", "images", "answer", "status", "createdAt", "updatedAt", "error", "leafId"]);
const RECORD_KEYS = new Set([...TURN_KEYS, "id", "followUps"]);

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const isDate = (value: unknown): boolean => typeof value === "number" && value >= 0 && value <= MAX_DATE;
const isImage = (value: unknown): boolean =>
	isObject(value) && value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string";

function checkTurn(value: unknown, keys: ReadonlySet<string>): string | undefined {
	if (!isObject(value)) return "not an object";
	const unknown = Object.keys(value).find((key) => !keys.has(key));
	if (unknown) return `unknown field ${unknown}`;
	if (typeof value.question !== "string") return "question must be a string";
	if (typeof value.answer !== "string") return "answer must be a string";
	if (!STATUSES.has(value.status as string)) return "status is invalid";
	if (!isDate(value.createdAt) || !isDate(value.updatedAt)) return "dates are out of range";
	if (value.error !== undefined && typeof value.error !== "string") return "error must be a string";
	if (value.leafId !== undefined && value.leafId !== null && typeof value.leafId !== "string") return "leafId is invalid";
	if (value.images !== undefined && !(Array.isArray(value.images) && value.images.every(isImage))) return "images are invalid";
	return undefined;
}

export function parseRecord(value: unknown): BtwRecord {
	let problem = checkTurn(value, RECORD_KEYS);
	const record = value as BtwRecord;
	if (!problem && record.leafId === undefined) problem = "leafId is missing";
	if (!problem && record.followUps !== undefined) {
		problem = Array.isArray(record.followUps)
			? record.followUps.map((turn) => checkTurn(turn, TURN_KEYS)).find(Boolean)
			: "followUps must be a list";
	}
	if (problem) throw new Error(`Invalid BTW history record: ${problem}`);
	if (typeof record.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(record.id)) {
		throw new Error("Invalid BTW history record id");
	}
	return record;
}

/** A frozen copy; `recover` shows turns a dead process left running as interrupted. */
function snapshot(record: BtwRecord, recover = false): BtwRecord {
	const status = (turn: BtwTurn) => (recover && turn.status === "running" ? "interrupted" : turn.status);
	return Object.freeze({
		...record,
		status: status(record),
		...(record.followUps
			? { followUps: Object.freeze(record.followUps.map((turn) => Object.freeze({ ...turn, status: status(turn) }))) }
			: {}),
	});
}

const fileName = (id: string) => `entry-${id}.json`;
const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const toError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));

async function readRecord(path: string): Promise<{ record: BtwRecord; revision: string } | undefined> {
	try {
		if (!(await lstat(path)).isFile()) throw new Error("Expected a regular file");
		const bytes = await readFile(path);
		const record = parseRecord(JSON.parse(bytes.toString("utf8")));
		if (basename(path) !== fileName(record.id)) throw new Error("Record id does not match its filename");
		return { record, revision: sha256(bytes) };
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw new Error(`Failed to read BTW history ${path}: ${toError(error).message}`, { cause: error });
	}
}

/** Replace `path` in one step, readable only by the user. */
export async function writeAtomically(path: string, content: string): Promise<void> {
	const staged = `${path}.${randomUUID()}.tmp`;
	try {
		const file = await open(staged, "wx", 0o600);
		try {
			await file.writeFile(content);
			await file.sync();
		} finally {
			await file.close();
		}
		await rename(staged, path);
	} catch (error) {
		await rm(staged, { force: true });
		throw error;
	}
}

/** The history folder of a session; an id never escapes the history root. */
export function historyDirectory(agentDir: string, sessionId: string): string {
	return join(agentDir, "btw-history", /^[\w-]+$/.test(sessionId) ? sessionId : sha256(sessionId));
}

/** The topic on disk is missing or was rewritten since this store read it. */
export class HistoryConflictError extends Error {
	constructor(id: string) {
		super(`BTW history conflict for ${id}; reopen history before retrying`);
		this.name = "HistoryConflictError";
	}
}

/** Topics of one session. Never touches the session file. */
export class HistoryStore {
	private readonly directory: string | undefined;
	private readonly topics = new Map<string, BtwRecord>();
	private readonly revisions = new Map<string, string>();
	private readonly locks = new Map<string, Lock>();
	private view: readonly BtwRecord[] = Object.freeze([]);
	private pending: Promise<void> = Promise.resolve();
	private writeError: Error | undefined;

	private constructor(directory: string | undefined) {
		this.directory = directory;
	}

	/** Without a directory, history stays in memory. */
	static async open(directory: string | undefined): Promise<HistoryStore> {
		const store = new HistoryStore(directory);
		if (directory === undefined) return store;
		let names: string[];
		try {
			names = await readdir(directory);
		} catch (error) {
			if (isMissing(error)) return store;
			throw error;
		}
		for (const name of names.sort()) {
			if (!name.endsWith(".json")) continue;
			const stored = await readRecord(join(directory, name));
			if (!stored) continue;
			// Recovery is only a view: writes compare the bytes on disk, and a live writer keeps its lock.
			store.topics.set(stored.record.id, snapshot(stored.record, true));
			store.revisions.set(stored.record.id, stored.revision);
		}
		store.refresh();
		return store;
	}

	/** Newest first. */
	records(): readonly BtwRecord[] {
		return this.view;
	}

	/** Save a topic. After a failure every save fails until `retry` succeeds, so data loss cannot go unnoticed. */
	upsert(record: BtwRecord): Promise<void> {
		return this.write(record, false);
	}

	/** Save again against the revision first read, never over someone else's changes. */
	retry(record: BtwRecord): Promise<void> {
		return this.write(record, true);
	}

	private async write(record: BtwRecord, retry: boolean): Promise<void> {
		if (this.writeError && !retry) throw this.writeError;
		// Copied now: callers keep changing their streaming record.
		const saved = snapshot(parseRecord(record));
		const directory = this.directory;
		if (directory === undefined) {
			this.topics.set(saved.id, saved);
			this.refresh();
			return;
		}
		const content = `${JSON.stringify(saved)}\n`;
		const write = this.pending.then(async () => {
			if (retry) this.writeError = undefined;
			if (this.writeError) throw this.writeError;
			await mkdir(directory, { recursive: true, mode: 0o700 });
			await chmod(join(directory, ".."), 0o700);
			await chmod(directory, 0o700);
			const path = join(directory, fileName(saved.id));
			// Held from the first save of a turn to its last, so no other process can touch a running topic.
			let lock = this.locks.get(saved.id);
			if (!lock) {
				lock = await acquireLock(path);
				this.locks.set(saved.id, lock);
			}
			const stored = await readRecord(path);
			if (stored?.revision !== this.revisions.get(saved.id)) throw new HistoryConflictError(saved.id);
			await writeAtomically(path, content);
			this.revisions.set(saved.id, sha256(content));
			this.topics.set(saved.id, saved);
			this.refresh();
			if (latestTurn(saved).status !== "running") {
				this.locks.delete(saved.id);
				lock.release();
			}
		});
		this.pending = write.catch((error) => {
			this.writeError ??= toError(error);
			for (const lock of this.locks.values()) lock.release();
			this.locks.clear();
		});
		await write;
	}

	private refresh(): void {
		this.view = Object.freeze(
			[...this.topics.values()].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
		);
	}
}
