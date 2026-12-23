import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { acquireLock } from "../src/lock.ts";
import { HistoryStore, historyDirectory } from "../src/store.ts";
import { record, tempDir, turn } from "./helpers.ts";

const lab = () => {
	const agentDir = tempDir();
	const directory = historyDirectory(agentDir, "session-1");
	return { agentDir, directory, open: () => HistoryStore.open(directory), path: (id: string) => join(directory, `entry-${id}.json`) };
};

test("keeps every topic, newest first, in private files", async () => {
	const { open, directory, path, agentDir } = lab();
	const store = await open();
	const old = record("old");
	const b = record("b", { createdAt: 10, updatedAt: 11 });
	const a = record("a", { createdAt: 10, updatedAt: 12, status: "error", error: "Connection lost", leafId: null });
	for (const it of [old, b, a]) await store.upsert(it);
	const followed = { ...old, followUps: [{ ...turn("more", "yes"), leafId: "leaf-9" }] };
	await store.upsert(followed);
	assert.deepEqual((await open()).records(), [a, b, followed]);
	assert.deepEqual(readdirSync(directory).sort(), ["entry-a.json", "entry-b.json", "entry-old.json"]);
	assert.equal(statSync(path("a")).mode & 0o777, 0o600);
	assert.equal(statSync(directory).mode & 0o777, 0o700);
	assert.equal(statSync(join(agentDir, "btw-history")).mode & 0o777, 0o700);
});

test("a recovered view cannot take over a running topic", async () => {
	const { open } = lab();
	const writer = await open();
	const running = record("t", { status: "running", answer: "Partial" });
	await writer.upsert(running);
	const other = await open();
	assert.deepEqual(other.records(), [{ ...running, status: "interrupted" }]);
	// Same process, so the lock is seen as live, exactly as from another one.
	await assert.rejects(other.upsert({ ...other.records()[0]!, followUps: [turn("mine", "", "running")] }), /Failed to acquire lock/);
	const done = { ...running, status: "complete" as const, answer: "Final" };
	await writer.upsert(done);
	assert.deepEqual((await open()).records(), [done]);
});

test("a stale view never overwrites a newer topic, a new one, or a deleted one", async () => {
	const { open, path } = lab();
	const owner = await open();
	const other = await open();
	await owner.upsert(record("same"));
	await assert.rejects(other.upsert(record("same", { question: "Different" })), /conflict/);
	await assert.rejects(other.retry(record("same", { question: "Different" })), /conflict/);
	const stale = await open();
	const committed = record("same", { followUps: [turn("owner", "yes")] });
	await owner.upsert(committed);
	await assert.rejects(stale.upsert(record("same", { followUps: [turn("stale", "no")] })), /conflict/);
	assert.deepEqual((await open()).records(), [committed]);
	rmSync(path("same"));
	await assert.rejects(owner.upsert(committed), /conflict/);
	assert.equal(existsSync(path("same")), false);
});

test("independent topics from two stores are both kept", async () => {
	const { open } = lab();
	const [left, right] = [await open(), await open()];
	await Promise.all([left.upsert(record("l", { status: "running" })), right.upsert(record("r", { status: "running" }))]);
	await Promise.all([left.upsert(record("l")), right.upsert(record("r"))]);
	assert.deepEqual((await open()).records(), [record("l"), record("r")]);
});

test("a crashed process leaves its topic interrupted, and its lock is taken over", async () => {
	const { open, directory, path } = lab();
	mkdirSync(directory, { recursive: true });
	const script = `
		import { HistoryStore } from ${JSON.stringify(join(import.meta.dirname, "../src/store.ts"))};
		const store = await HistoryStore.open(${JSON.stringify(directory)});
		await store.upsert(${JSON.stringify(record("crash", { status: "running", answer: "Half" }))});
		console.log("saved");
		setInterval(() => {}, 1000);`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: import.meta.dirname });
	await once(child.stdout, "data");
	const live = await open();
	const answer = { ...live.records()[0]!, followUps: [turn("continue", "yes")] };
	assert.equal(answer.status, "interrupted");
	await assert.rejects(live.upsert(answer), /Failed to acquire lock/, "a living owner keeps its topic");
	child.kill("SIGKILL");
	await once(child, "exit");
	assert.equal(existsSync(`${path("crash")}.lock`), true);
	const after = await open();
	await after.upsert(answer);
	assert.deepEqual((await open()).records(), [answer]);
	assert.deepEqual(readdirSync(directory), ["entry-crash.json"]);
});

test("a lock whose pid was reused by another process is stale", async () => {
	const { directory, path } = lab();
	mkdirSync(directory, { recursive: true });
	const parent = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(process.pid)], { encoding: "utf8" }));
	writeFileSync(`${path("x")}.lock`, JSON.stringify({ pid: parent, started: "Thu Jan  1 00:00:00 1970", token: "t" }));
	(await acquireLock(path("x"))).release();
	assert.deepEqual(readdirSync(directory), []);
});

test("malformed files are reported and left alone", async () => {
	const { open, path } = lab();
	await (await open()).upsert(record("ok"));
	const valid = JSON.stringify(record("bad"));
	for (const content of [
		'{"id":"bad",',
		JSON.stringify({ ...record("bad"), extra: 1 }),
		JSON.stringify({ ...record("bad"), status: "queued" }),
		JSON.stringify({ ...record("bad"), followUps: [{ question: "q" }] }),
		valid.replace('"createdAt":1', '"createdAt":1e999'),
		JSON.stringify(record("other-id")),
	]) {
		writeFileSync(path("bad"), content);
		await assert.rejects(open(), /Failed to read BTW history/);
		assert.equal(readFileSync(path("bad"), "utf8"), content);
	}
});

test("ids and session ids cannot leave the history folder", async () => {
	const { open, agentDir, directory } = lab();
	await assert.rejects((await open()).upsert(record("../../outside")), /record id/);
	assert.equal(existsSync(directory), false);
	assert.match(historyDirectory(agentDir, "../../etc"), /btw-history\/[0-9a-f]{64}$/);
});

test("a failed save stays an error until a retry succeeds", async () => {
	const { open, path } = lab();
	const store = await open();
	await store.upsert(record("t", { status: "running" }));
	renameSync(path("t"), `${path("t")}.away`);
	mkdirSync(path("t"));
	await assert.rejects(store.upsert(record("t")), /regular file/);
	await assert.rejects(store.upsert(record("later")), /regular file/);
	rmSync(path("t"), { recursive: true });
	renameSync(`${path("t")}.away`, path("t"));
	await assert.rejects(store.upsert(record("t")), /regular file/);
	await store.retry(record("t"));
	assert.deepEqual((await open()).records(), [record("t")]);
});

test("without a folder, topics stay in memory, as immutable snapshots", async () => {
	const store = await HistoryStore.open(undefined);
	const topic = record("m", { status: "running", answer: "Then" });
	await store.upsert(topic);
	const before = store.records();
	topic.answer = "Now";
	await store.upsert(topic);
	assert.equal(before[0]!.answer, "Then");
	assert.equal(store.records()[0]!.answer, "Now");
});
