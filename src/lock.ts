/**
 * A lock file per topic, so that two pi processes never write the same one at once.
 * Node has no flock(), so the file names its owner; the lock of a process that is gone is taken over.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { link, rmdir, mkdir, stat, unlink, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

interface Owner {
	pid: number;
	/** When the process started, so a reused pid does not look like the owner. */
	started: string;
	token: string;
}

export interface Lock {
	release(): void;
}

/** Tokens this process holds; shared across `/reload`. */
const HELD_KEY = Symbol.for("pi-omp-btw.locks.v1");
const held = ((globalThis as Record<symbol, unknown>)[HELD_KEY] ??= new Set<string>()) as Set<string>;

const GUARD_MAX_AGE_MS = 10_000;

function startTime(pid: number): string {
	try {
		return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
			encoding: "utf8",
			env: { ...process.env, LC_ALL: "C" },
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2000,
		}).trim();
	} catch {
		return "";
	}
}

let ownStart: string | undefined;

function readOwner(path: string): Owner | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as Owner;
	} catch {
		return undefined;
	}
}

function isLive(owner: Owner): boolean {
	if (owner.pid === process.pid) return held.has(owner.token);
	try {
		process.kill(owner.pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
	}
	const started = startTime(owner.pid);
	return !started || !owner.started || started === owner.started;
}

/** Remove a dead owner's lock. Only one process does so at a time, and it looks again first. */
async function reclaim(path: string): Promise<void> {
	const guard = `${path}.reclaim`;
	try {
		await mkdir(guard);
	} catch {
		const age = await stat(guard).then((it) => Date.now() - it.mtimeMs, () => 0);
		if (age > GUARD_MAX_AGE_MS) await rmdir(guard).catch(() => {});
		return;
	}
	try {
		const owner = readOwner(path);
		if (owner && !isLive(owner)) await unlink(path);
	} finally {
		await rmdir(guard).catch(() => {});
	}
}

/** Lock `target`; rejects when a live owner keeps it. */
export async function acquireLock(target: string, attempts = 10, delayMs = 50): Promise<Lock> {
	const path = `${target}.lock`;
	const token = randomUUID();
	ownStart ??= startTime(process.pid);
	const staged = `${path}.${token}`;
	await writeFile(staged, JSON.stringify({ pid: process.pid, started: ownStart, token } satisfies Owner), {
		mode: 0o600,
		flag: "wx",
	});
	held.add(token);
	try {
		for (let attempt = 0; attempt < attempts; attempt++) {
			try {
				// A link appears with its content, unlike a file being written.
				await link(staged, path);
				return {
					release() {
						held.delete(token);
						if (readOwner(path)?.token === token) unlinkSync(path);
					},
				};
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const owner = readOwner(path);
			if (owner && !isLive(owner)) await reclaim(path);
			else if (attempt < attempts - 1) await sleep(delayMs);
		}
	} catch (error) {
		held.delete(token);
		throw error;
	} finally {
		await unlink(staged).catch(() => {});
	}
	held.delete(token);
	throw new Error("Failed to acquire lock: another pi is using this side conversation");
}
