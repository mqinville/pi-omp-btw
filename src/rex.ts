/** Opening a saved session in a new tab of the Rex session this pane belongs to. */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExecResult } from "@earendil-works/pi-coding-agent";

export type Exec = (command: string, args: string[], options: { timeout: number }) => Promise<ExecResult>;

export function shellCommand(path: string): string {
	return `pi --session '${path.replaceAll("'", `'\\''`)}'`;
}

/** The pi that is running, by path: the new tab's PATH may lack it, or find another one first. */
export function piCommand(env: NodeJS.ProcessEnv = process.env): string[] {
	const launcher = env.PI_MANAGED_INSTALL_ROOT && join(dirname(env.PI_MANAGED_INSTALL_ROOT), "bin", "pi");
	if (launcher && existsSync(launcher)) return [launcher];
	return process.argv[1] ? [process.execPath, process.argv[1]] : ["pi"];
}

export function tabArguments(block: string, label: string, cwd: string, command: string[], env = process.env): string[] {
	const passed = ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"].filter((name) => env[name]);
	return [
		"window",
		"new",
		// A pane's id names the session that holds it now, whatever is focused.
		"--session",
		block,
		"--cwd",
		cwd,
		// ~/.zshrc too: extensions read keys and paths from it, as in a tab opened by hand.
		"--interactive",
		...passed.flatMap((name) => ["--env", name]),
		"--json",
		label,
		"--",
		...command,
	];
}

export async function openTab(exec: Exec, label: string, cwd: string, session: string, env = process.env): Promise<void> {
	if (!env.REX_BLOCK) throw new Error("this pi is not running in Rex");
	// A missing file would silently start an empty session.
	if (!existsSync(session)) throw new Error("the new session was not saved");
	const bundled = env.REX_BIN_DIR && join(env.REX_BIN_DIR, "rex");
	const rex = bundled && existsSync(bundled) ? bundled : "rex";
	const command = [...piCommand(env), "--session", session];
	const result = await exec(rex, tabArguments(env.REX_BLOCK, label, cwd, command, env), { timeout: 15_000 });
	if (result.code !== 0) {
		const reason = result.stderr.trim().split("\n")[0]?.replace(/^Error: /, "");
		throw new Error(reason || (result.killed ? "Rex did not answer" : `rex exited with code ${result.code}`));
	}
}
