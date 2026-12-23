import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, AssistantMessageEventStream, Model } from "@earendil-works/pi-ai";
import { type ExtensionContext, initTheme, SessionManager, type Theme } from "@earendil-works/pi-coding-agent";
import type { BtwConfig } from "../src/config.ts";
import { BtwController, type ControllerDeps } from "../src/controller.ts";
import type { BtwRecord, BtwTurn } from "../src/record.ts";

// Keep pi's default session folder out of the real one.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-omp-btw-agent-"));
initTheme("dark");

export const plainTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

export const tempDir = () => mkdtempSync(join(tmpdir(), "pi-omp-btw-"));
export const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(check: () => unknown, what = "condition"): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if (check()) return;
		await tick();
	}
	throw new Error(`timed out waiting for ${what}`);
}

export const model = {
	id: "mock",
	name: "Mock",
	api: "anthropic-messages",
	provider: "mock",
	input: ["text", "image"],
	contextWindow: 100_000,
	maxTokens: 1000,
	compat: {},
} as unknown as Model<Api>;

export const usage = (totalTokens = 10) => ({
	input: totalTokens,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

export function reply(content: AssistantMessage["content"] | string, extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: typeof content === "string" ? [{ type: "text", text: content }] : content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: usage(),
		stopReason: "stop",
		timestamp: 5,
		...extra,
	};
}

export const user = (text: string, timestamp = 1) => ({ role: "user" as const, content: text, timestamp });

export function record(id: string, overrides: Partial<BtwRecord> = {}): BtwRecord {
	return {
		id,
		question: `Question ${id}`,
		answer: `Answer ${id}`,
		status: "complete",
		createdAt: 1,
		updatedAt: 2,
		leafId: "main-leaf",
		...overrides,
	};
}

export function turn(question: string, answer: string, status: BtwTurn["status"] = "complete", at = 3): BtwTurn {
	return { question, answer, status, createdAt: at, updatedAt: at + 1 };
}

/** A stream that emits `message` in pieces, once `gate` opens. */
export function streamOf(message: AssistantMessage, gate?: Promise<unknown>, signal?: AbortSignal): AssistantMessageEventStream {
	async function* events() {
		for (const part of message.content) {
			if (part.type !== "text") continue;
			for (const delta of part.text.match(/[\s\S]{1,7}/g) ?? []) yield { type: "text_delta", delta };
		}
		await gate;
		if (signal?.aborted) yield { type: "error", reason: "aborted", error: { ...message, errorMessage: "aborted" } };
		else yield { type: "done", reason: message.stopReason, message };
	}
	return events() as unknown as AssistantMessageEventStream;
}

export interface Lab {
	controller: BtwController;
	session: SessionManager;
	agentDir: string;
	notes: string[];
	requests: { messages: any[]; options: any }[];
	sent: { text: string; options: any }[];
	copied: string[];
	execs: { command: string; args: string[] }[];
	editor: { text: string; menu: boolean };
	state: { idle: boolean; focus: "editor" | "dialog"; execCode: number };
	/** Replies of the side model, in order; a promise holds one back. */
	replies: { message: AssistantMessage; gate?: Promise<unknown> }[];
	panel(width?: number): string;
	history(): any;
	press(data: string): boolean;
}

export function lab(
	options: { agentDir?: string; session?: SessionManager; config?: Partial<BtwConfig>; env?: NodeJS.ProcessEnv } = {},
): Lab {
	const agentDir = options.agentDir ?? tempDir();
	const session = options.session ?? SessionManager.create(agentDir, join(agentDir, "sessions"));
	if (session.getLeafId() === null) {
		session.appendModelChange(model.provider, model.id);
		session.appendThinkingLevelChange("low");
		session.appendMessage({ role: "system", content: "You are pi.", toolsAdded: [], timestamp: 0 } as never);
		session.appendMessage(user("Main question"));
		session.appendMessage(reply("Main answer"));
	}
	const editor = { text: "", menu: false };
	const state: Lab["state"] = { idle: true, focus: "editor", execCode: 0 };
	const editorComponent = {
		getText: () => editor.text,
		isShowingAutocomplete: () => editor.menu,
		actionHandlers: new Map(),
	};
	let widget: { render(width: number): string[] } | undefined;
	let view: any;
	const tui = {
		terminal: { rows: 50, columns: 100 },
		requestRender() {},
		getFocusedComponent: () => view ?? (state.focus === "editor" ? editorComponent : {}),
	};
	const out: Pick<Lab, "notes" | "requests" | "sent" | "copied" | "execs" | "replies"> = {
		notes: [],
		requests: [],
		sent: [],
		copied: [],
		execs: [],
		replies: [],
	};
	const ctx = {
		mode: "tui",
		cwd: agentDir,
		model,
		sessionManager: session,
		isIdle: () => state.idle,
		getSystemPrompt: () => "You are pi.",
		modelRegistry: {
			streamSimple(_model: unknown, context: { messages: any[] }, options: any) {
				out.requests.push({ messages: structuredClone(context.messages), options });
				const next = out.replies.shift() ?? { message: reply("Side answer") };
				return streamOf(next.message, next.gate, options.signal);
			},
		},
		ui: {
			notify: (text: string) => out.notes.push(text),
			setWidget(_key: string, factory: any) {
				widget = factory?.(tui, plainTheme);
			},
			custom: (factory: any, custom: any) =>
				new Promise((resolve) => {
					view = factory(tui, plainTheme, { matches: (data: string, key: string) => key === "tui.input.submit" && data === "\r" }, (value: unknown) => {
						view = undefined;
						resolve(value);
					});
					custom.onHandle?.({ isHidden: () => false, setHidden() {}, focus() {} });
				}),
		},
	} as unknown as ExtensionContext;
	const deps: ControllerDeps = {
		ctx,
		agentDir,
		config: { inject: true, injectKey: "alt+i", ...options.config },
		env: options.env ?? { REX_BLOCK: "block:me" },
		pi: {
			sendUserMessage: (text: string, sendOptions: any) => out.sent.push({ text, options: sendOptions }),
			appendUsage: (it: any) => session.appendUsage(it.kind, it.provider, it.model, it.usage),
			getThinkingLevel: () => "low",
			getAllTools: () => [],
			getActiveTools: () => [],
			getSettings: () => ({}),
		} as unknown as ControllerDeps["pi"],
		copy: async (text) => {
			out.copied.push(text);
		},
		exec: async (command, args) => {
			out.execs.push({ command, args });
			return { stdout: "{}", stderr: state.execCode ? "no such session" : "", code: state.execCode, killed: false } as never;
		},
	};
	const controller = new BtwController(deps);
	return {
		...out,
		controller,
		session,
		agentDir,
		editor,
		state,
		panel: (width = 100) => widget?.render(width).join("\n") ?? "",
		history: () => view,
		press: (data) => controller.onTerminalInput(data)?.consume === true,
	};
}

/** Ask and wait for the answer. */
export async function answered(it: Lab, question: string, message: AssistantMessage | string = "Side answer"): Promise<void> {
	it.replies.push({ message: typeof message === "string" ? reply(message) : message });
	if (!(await it.controller.ask(question))) throw new Error(`refused: ${it.notes.at(-1)}`);
	await until(() => it.panel().includes("esc to close"), "the answer");
	await it.controller.flush();
}
