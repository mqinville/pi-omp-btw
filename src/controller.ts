/**
 * One pi session's side questions: asking, the panel and its keys, history, and what can be done with an
 * answer. Ported from oh-my-pi's btw-controller.ts (MIT, see LICENSE). pi loads the extension anew for every
 * session, so a controller lives exactly as long as its session.
 */
import { rmSync } from "node:fs";
import { basename } from "node:path";
import type { AssistantMessage, ImageContent, Message, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, type OverlayHandle, type TUI } from "@earendil-works/pi-tui";
import type { BtwConfig } from "./config.ts";
import { type InjectState, MarkdownCache } from "./draw.ts";
import { HistoryView } from "./history.ts";
import { type PanelAction, panelRows, type PanelView } from "./panel.ts";
import {
	beginTurn,
	type BtwRecord,
	type BtwTurn,
	isAnswered,
	isRunning,
	latestTurn,
	patchLatest,
	recordInject,
	turnKey,
	type TurnStart,
	turnsOf,
} from "./record.ts";
import { type Exec, openTab, shellCommand } from "./rex.ts";
import { branchAnswer, conversationLeaf, ensureOnDisk, exportTopic } from "./sessions.ts";
import { runSideTurn, type SideTurnArgs } from "./side-turn.ts";
import { mainMessages } from "./snapshot.ts";
import { HistoryStore, historyDirectory } from "./store.ts";
import { displayText, errorLine } from "./text.ts";

const WIDGET = "omp-btw";
/** `/btw` with this argument continues the shown answer as a branch: only a command may switch sessions. */
export const BRANCH_ARGUMENT = "\u2063branch";
const SAVE_TIMEOUT_MS = 10_000;
const SEND_TIMEOUT_MS = 15_000;
/** Rows kept free for the chatbox and what surrounds it. */
const RESERVED_ROWS = 9;

export interface ControllerDeps {
	pi: Pick<
		ExtensionAPI,
		"sendUserMessage" | "appendUsage" | "getThinkingLevel" | "getAllTools" | "getActiveTools" | "getSettings"
	>;
	ctx: ExtensionContext;
	config: BtwConfig;
	agentDir: string;
	copy(text: string): Promise<void>;
	exec: Exec;
	env?: NodeJS.ProcessEnv;
	runTurn?: typeof runSideTurn;
}

interface Request extends TurnStart {
	store: HistoryStore;
	question: string;
	images: readonly ImageContent[] | undefined;
	leafId: string | null;
	abort: AbortController;
	/** The model was asked for an instruction, so the answer may hold one. */
	inject: boolean;
	/** A save of this turn succeeded: a later failure would lose something. */
	saved: boolean;
	copied: boolean;
	completed?: { message: AssistantMessage; replyText: string };
}

/** What a run's prompt handlers decided about the main request, read when a side question copies it. */
export interface PromptOptions {
	hiddenTools?: readonly string[];
	forceSystemPrompt?: string;
}

interface EditorLike {
	getText(): string;
	isShowingAutocomplete?(): boolean;
}

/** pi's main editor or one extending it: only those carry the app's actions. */
function asEditor(component: unknown): EditorLike | undefined {
	const it = component as (EditorLike & { actionHandlers?: unknown }) | null | undefined;
	return typeof it?.getText === "function" && it.actionHandlers instanceof Map ? it : undefined;
}

/** Missing from pi's published TUI type. */
function focusedIn(tui: TUI | undefined): unknown {
	return (tui as { getFocusedComponent?(): unknown } | undefined)?.getFocusedComponent?.();
}

/**
 * Instructions drafted in this pi run, by turn: never sent, on their way, or sent. Kept across `/reload` and
 * session switches, and gone with the process.
 */
const INJECTS_KEY = Symbol.for("pi-omp-btw.injects.v1");
const injects = ((globalThis as Record<symbol, unknown>)[INJECTS_KEY] ??= new Map()) as Map<
	string,
	"ready" | "sending" | "sent"
>;

export class BtwController {
	private readonly deps: ControllerDeps;
	private readonly ctx: ExtensionContext;
	private readonly markdown = new MarkdownCache();
	private active: Request | undefined;
	private visible = false;
	private starting = false;
	private branching = false;
	private exporting = false;
	private switching = 0;
	private disposed = false;
	private tui: TUI | undefined;
	/** A key acted on: its repeats are swallowed until another key, so holding Esc does not reach the agent. */
	private heldKey = false;
	private store: Promise<HistoryStore> | undefined;
	private readonly writes = new Set<Promise<boolean>>();
	private readonly failed = new Map<Request, Error>();
	private history: { view: HistoryView; store: HistoryStore; close(): void } | undefined;
	/** The messages behind answers that needed lookups, by turn. Saved records hold only the text. */
	private readonly ran = new Map<string, readonly Message[]>();
	private sending: { key: string; text: string; settle(sent: boolean): void } | undefined;

	/** The main agent's reply while it streams. */
	streaming: AssistantMessage | undefined;
	promptOptions: PromptOptions | undefined;
	compacting = false;

	constructor(deps: ControllerDeps) {
		this.deps = deps;
		this.ctx = deps.ctx;
	}

	// ---- small helpers ------------------------------------------------------

	private hint(message: string): false {
		if (!this.disposed) this.ctx.ui.notify(message, "info");
		return false;
	}

	private error(message: string, error?: unknown): false {
		const text = error === undefined ? message : `${message}: ${errorLine(error)}`;
		if (!this.disposed) this.ctx.ui.notify(text, "error");
		return false;
	}

	private get busy(): boolean {
		return this.starting || this.branching || this.switching > 0;
	}

	private get answering(): boolean {
		return this.active !== undefined && isRunning(this.active.record);
	}

	private get live(): ExtensionContext["sessionManager"] {
		return this.ctx.sessionManager;
	}

	private refresh(): void {
		if (this.disposed) return;
		if (this.history) this.history.view.update(this.records(this.history.store));
		this.tui?.requestRender();
	}

	// ---- storage ------------------------------------------------------------

	private openStore(): Promise<HistoryStore> {
		const file = this.live.getSessionFile();
		const directory = file ? historyDirectory(this.deps.agentDir, this.live.getSessionId()) : undefined;
		const opening = (this.store ??= HistoryStore.open(directory));
		opening.catch(() => {
			if (this.store === opening) this.store = undefined;
		});
		return opening;
	}

	/** Topics as saved, with the active one as it is now. */
	private records(store: HistoryStore): readonly BtwRecord[] {
		const active = this.active?.record;
		return store.records().map((record) => (record.id === active?.id ? active : record));
	}

	private save(request: Request, retry = false): Promise<boolean> {
		const write = (retry ? request.store.retry(request.record) : request.store.upsert(request.record)).then(
			() => {
				request.saved = true;
				this.failed.delete(request);
				return true;
			},
			(error) => {
				if (request.saved) this.failed.set(request, error instanceof Error ? error : new Error(String(error)));
				return this.error("Could not save /btw history", error);
			},
		);
		this.writes.add(write);
		void write.finally(() => this.writes.delete(write));
		return write;
	}

	/** Wait until every answer is saved, trying failed ones once more; rejects when one cannot be. */
	async flush(): Promise<void> {
		const drain = async () => {
			for (const request of [...this.failed.keys()]) await this.save(request, true);
			while (this.writes.size > 0) await Promise.all(this.writes);
			const failure = this.failed.values().next().value;
			if (failure) {
				throw new Error(`BTW history could not be saved: ${errorLine(failure)}. Unsaved answers remain in /btw.`);
			}
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error("BTW history is still being saved; try again")), SAVE_TIMEOUT_MS);
		});
		try {
			await Promise.race([drain(), timeout]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** Copy topics into this session's history, for `/fork`. */
	async adopt(records: readonly BtwRecord[]): Promise<void> {
		try {
			const store = await this.openStore();
			for (const record of records) await store.upsert(record);
		} catch (error) {
			this.error("Could not copy /btw history to this session", error);
		}
	}

	// ---- asking -------------------------------------------------------------

	/** Ask a new question; without text, open the history. False when nothing started. */
	ask(question: string, images?: readonly ImageContent[]): Promise<boolean> {
		return this.start(question, { images });
	}

	private async start(
		text: string,
		options: { topic?: string; signal?: AbortSignal; images?: readonly ImageContent[] | undefined },
	): Promise<boolean> {
		const question = text.trim();
		if (this.disposed || options.signal?.aborted) return false;
		if (this.busy) return this.hint("A /btw action is in progress. Please wait.");
		if (question && this.answering) {
			return this.hint("A /btw question is still running. Open /btw to view it or cancel it first.");
		}
		this.starting = true;
		try {
			const store = await this.openStore();
			const stale = () => this.disposed || options.signal?.aborted === true;
			if (stale()) return false;
			if (!question) {
				this.openHistory(store);
				return true;
			}
			await this.flush();
			if (stale()) return false;
			const previous = options.topic ? store.records().find((it) => it.id === options.topic) : undefined;
			if (options.topic && (!previous || isRunning(previous))) {
				return this.hint("This side conversation is unavailable or still running.");
			}
			if (!this.ctx.model) return this.error("No active model available for /btw.");
			ensureOnDisk(this.live);
			if (!previous) this.history?.close();
			const leafId = conversationLeaf(this.live);
			const request: Request = {
				...beginTurn(question, leafId, previous, options.images),
				store,
				question,
				images: options.images,
				leafId,
				abort: new AbortController(),
				inject: this.deps.config.inject,
				saved: false,
				copied: false,
			};
			this.active = request;
			if (this.history) this.hidePanel();
			else this.showPanel();
			// Saved as running first: a crash then shows it as interrupted instead of losing it.
			if (!(await this.save(request))) {
				if (this.active === request) this.active = undefined;
				this.hidePanel();
				// What is on disk changed under us, or cannot be written: read it again next time.
				this.store = undefined;
				this.refresh();
				return false;
			}
			if (this.disposed || !isRunning(request.record)) return false;
			if (options.signal?.aborted) {
				this.cancel();
				await this.flush();
				return false;
			}
			this.refresh();
			void this.answer(request);
			return true;
		} catch (error) {
			return this.error("Cannot open /btw history", error);
		} finally {
			this.starting = false;
			this.refresh();
		}
	}

	private turnArguments(request: Request): SideTurnArgs {
		const { ctx, deps } = this;
		const model = ctx.model;
		if (!model) throw new Error("No active model available for /btw.");
		const settings = deps.pi.getSettings() as {
			transport?: SimpleStreamOptions["transport"];
			thinkingBudgets?: SimpleStreamOptions["thinkingBudgets"];
			retry?: { provider?: Pick<SimpleStreamOptions, "timeoutMs" | "maxRetries" | "maxRetryDelayMs"> };
			images?: { blockImages?: boolean };
		};
		const thinking = deps.pi.getThinkingLevel();
		const defined = <T extends object>(options: T) =>
			Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as Partial<T>;
		const main = mainMessages(
			{
				messages: this.live.buildSessionProjection().messages,
				streaming: this.streaming,
				initial: () => {
					const active = new Set(deps.pi.getActiveTools());
					const tools = deps.pi.getAllTools().filter((tool) => active.has(tool.name));
					return {
						prompt: ctx.getSystemPrompt(),
						tools: tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
					};
				},
				hiddenTools: this.promptOptions?.hiddenTools,
				forcedPrompt: this.promptOptions?.forceSystemPrompt,
				blockImages: settings.images?.blockImages,
			},
			model,
		);
		return {
			model,
			stream: (...args) => ctx.modelRegistry.streamSimple(...args),
			options: {
				sessionId: this.live.getSessionId(),
				// Never read or replace the provider-side state of the main conversation.
				disableContinuation: true,
				...defined({
					reasoning: thinking === "off" ? undefined : thinking,
					// Codex keeps the last request of a session on its WebSocket and ignores disableContinuation.
					transport: model.api === "openai-codex-responses" ? "sse" : settings.transport,
					thinkingBudgets: settings.thinkingBudgets,
					...settings.retry?.provider,
				}),
			} as SimpleStreamOptions,
			main,
			cwd: ctx.cwd,
			question: request.question,
			images: request.images,
			history: request.history,
			ran: request.history?.map((_, i) => this.ran.get(turnKey(request.record, i))),
			inject: request.inject,
			signal: request.abort.signal,
			onText: (delta) => {
				const latest = latestTurn(request.record);
				if (latest.status !== "running") return;
				this.update(request, { answer: latest.answer + delta });
			},
			onUsage: (message) => {
				if (this.disposed || !message.usage?.totalTokens) return;
				try {
					deps.pi.appendUsage({
						kind: "btw",
						provider: message.provider,
						model: message.model,
						usage: message.usage,
					});
				} catch {
					// Cost display only.
				}
			},
		};
	}

	private update(request: Request, patch: Partial<Omit<BtwTurn, "leafId">>): void {
		request.record = patchLatest(request.record, { ...patch, updatedAt: Date.now() });
		if (this.active === request) this.refresh();
	}

	private async answer(request: Request): Promise<void> {
		try {
			const { replyText, message, ran } = await (this.deps.runTurn ?? runSideTurn)(this.turnArguments(request));
			if (!isRunning(request.record)) return;
			request.completed = { message, replyText };
			if (ran) this.ran.set(turnKey(request.record), ran);
			this.update(request, { answer: replyText, status: "complete" });
			if (request.inject && recordInject(request.record)) injects.set(turnKey(request.record), "ready");
		} catch (error) {
			if (!isRunning(request.record)) return;
			this.update(request, { status: "error", error: error instanceof Error ? error.message : String(error) });
		}
		void this.save(request);
		this.refresh();
	}

	/** Cancel the running question and keep what it had. */
	private cancel(): boolean {
		const request = this.active;
		if (!request || !isRunning(request.record)) return false;
		this.update(request, { status: "cancelled" });
		request.abort.abort();
		void this.save(request);
		return true;
	}

	// ---- acting on an answer ------------------------------------------------

	private canCopy(): boolean {
		return this.active?.completed !== undefined && isAnswered(latestTurn(this.active.record));
	}

	private async copy(text: string, done: () => void): Promise<void> {
		try {
			await this.deps.copy(displayText(text).trim());
		} catch (error) {
			this.error("Could not copy the /btw answer", error);
			return;
		}
		if (this.disposed) return;
		this.hint("Copied /btw answer to clipboard");
		done();
		this.refresh();
	}

	private canFollowUp(record: BtwRecord): boolean {
		return !this.busy && !this.answering && !isRunning(record);
	}

	private branchRefusal(): string | undefined {
		const request = this.active;
		if (this.branching) return "a branch is already in progress";
		if (this.sending) return "a /btw prompt is still sending";
		if (this.busy) return "a session operation is in progress";
		if (!request?.completed || !this.canCopy()) return "the answer is not ready";
		if (request.history?.length) return "multi-turn side conversations remain in BTW history";
		if (!this.live.getSessionFile()) return "the session is not saved";
		if (!request.leafId) return "the session has no branch point";
		if (request.leafId !== conversationLeaf(this.live)) return "the session changed since /btw started";
		if (!this.ctx.isIdle()) return "a turn is still running";
		return undefined;
	}

	private branch(): void {
		const refusal = this.branchRefusal();
		if (refusal) return void this.hint(`/btw branch unavailable: ${refusal}`);
		this.branching = true;
		this.refresh();
		// Should the command never arrive, the panel must not stay stuck.
		this.branchTimer = setTimeout(() => this.endBranch(), 5000);
		this.deps.pi.sendUserMessage(`/btw ${BRANCH_ARGUMENT}`, { expandPromptTemplates: true });
	}

	private branchTimer: ReturnType<typeof setTimeout> | undefined;

	private endBranch(): void {
		clearTimeout(this.branchTimer);
		this.branching = false;
		this.refresh();
	}

	/** The command half of `branch`, with the context that may switch sessions. */
	async runBranch(command: Pick<ExtensionCommandContext, "switchSession">): Promise<void> {
		if (!this.branching) return;
		clearTimeout(this.branchTimer);
		const request = this.active;
		let path: string | undefined;
		try {
			await this.flush();
			this.branching = false;
			const refusal = this.branchRefusal();
			this.branching = true;
			if (refusal || !request?.completed || !request.leafId) throw new Error(refusal ?? "the answer is unavailable");
			const { message, replyText } = request.completed;
			path = branchAnswer(this.live, request.leafId, request.question, request.images, message, replyText);
			const created = path;
			const { cancelled } = await command.switchSession(created, {
				withSession: async (ctx) => ctx.ui.notify(`Branched /btw to ${basename(created)}`, "info"),
			});
			if (cancelled) rmSync(created, { force: true });
		} catch (error) {
			if (path && !this.disposed) rmSync(path, { force: true });
			this.error("Cannot branch /btw", error);
		} finally {
			this.endBranch();
		}
	}

	private canExport(record: BtwRecord): boolean {
		return !this.exporting && !this.busy && !isRunning(record) && turnsOf(record).some(isAnswered);
	}

	async export(record: BtwRecord): Promise<void> {
		const model = this.ctx.model;
		if (!this.canExport(record)) return;
		if (!model) return void this.error("Cannot export /btw: no model selected");
		this.exporting = true;
		try {
			const { path, name } = exportTopic(this.live, record, model, this.deps.pi.getThinkingLevel());
			try {
				await openTab(this.deps.exec, name, this.live.getCwd(), path, this.deps.env);
				this.hint(`Exported to a new tab: ${name}`);
			} catch (error) {
				const command = shellCommand(path);
				const copied = await this.deps.copy(command).then(
					() => true,
					() => false,
				);
				if (this.disposed) return;
				const how = copied ? "The command that opens it is on your clipboard" : "Open it with";
				this.ctx.ui.notify(`Exported /btw, but no tab was opened: ${errorLine(error)}. ${how}: ${command}`, "warning");
			}
		} catch (error) {
			this.error("Cannot export /btw", error);
		} finally {
			this.exporting = false;
			this.refresh();
		}
	}

	// ---- the drafted instruction --------------------------------------------

	private canInject(record: BtwRecord): boolean {
		return (
			!this.busy && !this.sending && injects.get(turnKey(record)) === "ready" && recordInject(record) !== undefined
		);
	}

	/** How a turn's block shows: sent, pending on the latest turn, or as plain text. */
	private injectState(record: BtwRecord, index: number): InjectState | undefined {
		const latest = index === turnsOf(record).length - 1;
		if (turnsOf(record)[index]?.status === "running") {
			return this.active?.record.id === record.id && this.active.inject ? "pending" : undefined;
		}
		const state = injects.get(turnKey(record, index));
		return state === "sent" ? "sent" : state && latest ? "pending" : undefined;
	}

	private inject(record: BtwRecord): void {
		const text = recordInject(record);
		if (!text || !this.canInject(record)) return;
		// pi refuses these without telling the extension.
		if (this.compacting) return void this.hint("/btw prompt not sent: the session is being compacted");
		if (!this.ctx.model) return void this.error("Cannot inject /btw prompt: no model selected");
		const key = turnKey(record);
		injects.set(key, "sending");
		const timer = setTimeout(() => {
			settle(false);
			this.hint(`/btw prompt not sent · ${this.deps.config.injectKey} to retry`);
		}, SEND_TIMEOUT_MS);
		const settle = (sent: boolean) => {
			clearTimeout(timer);
			injects.set(key, sent ? "sent" : "ready");
			this.sending = undefined;
			this.refresh();
		};
		this.sending = { key, text, settle };
		try {
			// Never a command or a template: pi expands neither for an extension's message.
			this.deps.pi.sendUserMessage(text, { deliverAs: "steer" });
		} catch (error) {
			settle(false);
			this.error("Cannot inject /btw prompt", error);
		}
		this.refresh();
	}

	/** The instruction reached the agent: queued as a steer, or in the conversation as a new turn. */
	confirmSent(text: string): void {
		if (this.sending && this.sending.text === text.trim()) this.sending.settle(true);
	}

	// ---- panel --------------------------------------------------------------

	private showPanel(): void {
		this.visible = true;
		this.markdown.clear();
		this.ctx.ui.setWidget(WIDGET, (tui, theme) => {
			this.tui = tui;
			return {
				render: (width) => {
					const view = this.panelView();
					if (!view) return [];
					return panelRows(theme, this.markdown, view, width, Math.max(8, tui.terminal.rows - RESERVED_ROWS));
				},
				invalidate: () => this.markdown.clear(),
			};
		});
	}

	private hidePanel(): void {
		if (!this.visible) return;
		this.visible = false;
		this.ctx.ui.setWidget(WIDGET, undefined);
	}

	private editor(): EditorLike | undefined {
		return asEditor(focusedIn(this.tui));
	}

	/** What the panel's keys would do now. Letters type into a message that has begun. */
	private panelActions(): PanelAction[] {
		const request = this.active;
		const editor = this.editor();
		if (!request || !editor || editor.isShowingAutocomplete?.()) return [];
		const actions: PanelAction[] = [];
		if (this.canInject(request.record)) actions.push("inject");
		if (editor.getText().trim() !== "" || !this.canCopy()) return actions;
		actions.push("copy");
		if (!this.branchRefusal()) actions.push("branch");
		if (this.canFollowUp(request.record)) actions.push("follow-up");
		if (this.canExport(request.record)) actions.push("export");
		return actions;
	}

	private panelView(): PanelView | undefined {
		const request = this.active;
		if (!request) return undefined;
		return {
			turn: latestTurn(request.record),
			inject: this.injectState(request.record, turnsOf(request.record).length - 1),
			copied: request.copied,
			branching: this.branching,
			actions: this.panelActions(),
			injectKey: this.deps.config.injectKey,
		};
	}

	/** Keys for the panel; everything else goes on to the chatbox. */
	onTerminalInput(data: string): { consume: true } | undefined {
		if (isKeyRelease(data)) return undefined;
		if (isKeyRepeat(data)) return this.heldKey ? { consume: true } : undefined;
		this.heldKey = this.panelKey(data);
		return this.heldKey ? { consume: true } : undefined;
	}

	private panelKey(data: string): boolean {
		const request = this.active;
		const editor = this.editor();
		// Dialogs, the paste menu and open completions keep their keys.
		if (!this.visible || this.history || !request || !editor || editor.isShowingAutocomplete?.()) return false;
		if (matchesKey(data, "escape")) {
			if (this.branching) this.hint("/btw branch is in progress");
			else if (!this.cancel()) this.hidePanel();
			return true;
		}
		const actions = this.panelActions();
		if (matchesKey(data, this.deps.config.injectKey) && actions.includes("inject")) {
			this.inject(request.record);
			return true;
		}
		if (matchesKey(data, "c") && actions.includes("copy")) {
			void this.copy(latestTurn(request.record).answer, () => {
				request.copied = true;
			});
			return true;
		}
		// Like oh-my-pi, say why instead of typing a "b" that was meant for the panel.
		if (matchesKey(data, "b") && (this.branching || actions.includes("copy"))) {
			this.branch();
			return true;
		}
		if (matchesKey(data, "f") && actions.includes("follow-up")) {
			void this.openStore().then((store) => {
				if (!this.disposed) this.openHistory(store)?.openFollowUp(request.record.id);
			});
			return true;
		}
		if (matchesKey(data, "e") && actions.includes("export")) {
			void this.export(request.record);
			return true;
		}
		return false;
	}

	// ---- history ------------------------------------------------------------

	private openHistory(store: HistoryStore): HistoryView | undefined {
		if (this.history) {
			this.refresh();
			return this.history.view;
		}
		this.hidePanel();
		const { ctx } = this;
		const isActive = (record: BtwRecord) => record.id === this.active?.record.id;
		let finish: (() => void) | undefined;
		let handle: OverlayHandle | undefined;
		let watch: ReturnType<typeof setInterval> | undefined;
		const history = {
			store,
			view: undefined as unknown as HistoryView,
			close: () => {
				if (this.history !== history) return;
				this.history = undefined;
				clearInterval(watch);
				history.view.dispose();
				finish?.();
				// An answer still running goes back to the panel.
				if (!this.disposed && this.answering) this.showPanel();
			},
		};
		this.history = history;
		const shown = ctx.ui.custom<void>(
			(tui, theme, keys, done) => {
				this.tui = tui;
				finish = () => done();
				history.view = new HistoryView(this.records(store), theme, keys, {
					close: history.close,
					cancel: (record) => {
						if (isActive(record)) this.cancel();
					},
					copy: (record, text) => void this.copy(text, () => this.history?.view.markCopied(record.id, text)),
					canFollowUp: (record) => this.canFollowUp(record),
					followUp: (record, question, signal, images) => this.start(question, { topic: record.id, signal, images }),
					canBranch: (record) => isActive(record) && !this.branchRefusal(),
					branch: (record) => {
						if (isActive(record)) this.branch();
					},
					canExport: (record) => this.canExport(record),
					export: (record) => void this.export(record),
					injectState: (record, index) => this.injectState(record, index),
					canInject: (record) => this.canInject(record),
					inject: (record) => this.inject(record),
					injectKey: this.deps.config.injectKey,
					rows: () => tui.terminal.rows,
					requestRender: () => tui.requestRender(),
				});
				// A question from the agent opens under this view and takes the keys: step aside until it is answered.
				watch = setInterval(() => {
					const focused = focusedIn(tui);
					if (!handle || focused === history.view) return;
					if (!handle.isHidden() && !asEditor(focused)) handle.setHidden(true);
					else if (asEditor(focused)) {
						handle.setHidden(false);
						handle.focus();
					}
				}, 100);
				watch.unref();
				return history.view;
			},
			{
				// An overlay leaves the chatbox and its draft untouched.
				overlay: true,
				overlayOptions: { width: "100%", maxHeight: "100%", row: 0, col: 0 },
				onHandle: (it) => {
					handle = it;
				},
			},
		);
		shown.catch((error) => {
			history.close();
			this.error("Cannot show /btw history", error);
		});
		return history.view;
	}

	// ---- end of the session -------------------------------------------------

	/** Before `/new`, `/resume` and `/fork`: cancel, and save. False stops the switch rather than lose an answer. */
	async prepareSwitch(): Promise<boolean> {
		this.switching++;
		try {
			this.cancel();
			await this.flush();
			return true;
		} catch (error) {
			return this.error("The session was not changed", error);
		} finally {
			this.switching--;
			this.refresh();
		}
	}

	/** Save and close everything. With `keep`, returns the topics, for a fork to take along. */
	async dispose(keep = false): Promise<readonly BtwRecord[]> {
		this.cancel();
		this.sending?.settle(false);
		clearTimeout(this.branchTimer);
		try {
			await this.flush();
		} catch (error) {
			this.error("A /btw answer was lost", error);
		}
		let topics: readonly BtwRecord[] = [];
		try {
			if (keep) topics = (await this.openStore()).records();
		} catch {
			// Unreadable history was reported when it was opened.
		}
		this.history?.close();
		this.hidePanel();
		this.disposed = true;
		return topics;
	}
}
