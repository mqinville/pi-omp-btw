/** pi-omp-btw: oh-my-pi's `/btw` for pi, with export to a Rex tab. */
import { copyToClipboard, type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.ts";
import { BRANCH_ARGUMENT, BtwController, type PromptOptions } from "./controller.ts";
import { takeImages } from "./images.ts";
import { parseShortcut } from "./prompt.ts";
import type { BtwRecord } from "./record.ts";

/** Topics on their way from a session to its fork: pi loads the extension anew in between. */
const FORK_KEY = Symbol.for("pi-omp-btw.fork.v1");
const shared = globalThis as Record<symbol, unknown>;

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.flatMap((part) => (part?.type === "text" ? [part.text] : [])).join("\n")
			: "";

export default function ompBtw(pi: ExtensionAPI) {
	let controller: BtwController | undefined;

	pi.on("session_start", async (event, ctx) => {
		const forked = shared[FORK_KEY] as readonly BtwRecord[] | undefined;
		delete shared[FORK_KEY];
		if (ctx.mode !== "tui") return;
		const agentDir = getAgentDir();
		const { config, warnings } = loadConfig(agentDir);
		if (warnings.length > 0) ctx.ui.notify(`omp-btw.json: ${warnings.join("; ")}`, "warning");
		const current = new BtwController({
			pi,
			ctx,
			config,
			agentDir,
			copy: copyToClipboard,
			exec: (command, args, options) => pi.exec(command, args, options),
		});
		controller = current;
		ctx.ui.onTerminalInput((data) => current.onTerminalInput(data));
		if (event.reason === "fork" && forked?.length) await current.adopt(forked);
	});

	pi.on("session_shutdown", async (event) => {
		const closing = controller;
		controller = undefined;
		const topics = await closing?.dispose(event.reason === "fork");
		if (topics?.length) shared[FORK_KEY] = topics;
	});

	const beforeSwitch = async () => (controller && !(await controller.prepareSwitch()) ? { cancel: true } : undefined);
	pi.on("session_before_switch", beforeSwitch);
	pi.on("session_before_fork", beforeSwitch);

	const ask = (question: string, images: Parameters<BtwController["ask"]>[1] = []) => {
		const taken = takeImages(question, images.length);
		// Not awaited: pi waits for the handler, and the agent must not wait for the answer.
		void controller?.ask(taken.text, [...images, ...taken.images]);
	};

	pi.registerCommand("btw", {
		description: "Ask a side question, or browse this session's BTW history",
		handler: async (args, ctx) => {
			if (args === BRANCH_ARGUMENT) await controller?.runBranch(ctx);
			else ask(args);
		},
	});

	pi.on("input", (event) => {
		if (event.source === "extension") {
			// Queued into the running turn: nothing can refuse it from here on.
			if (event.streamingBehavior) controller?.confirmSent(event.text);
			return { action: "continue" };
		}
		if (!controller || event.source !== "interactive") return { action: "continue" };
		// pi reads a command's name up to the first space, so `/btw` followed by a line break ends up here.
		const question = /^\/btw\s+(\S[\s\S]*)$/.exec(event.text)?.[1] ?? parseShortcut(event.text);
		if (!question) return { action: "continue" };
		ask(question, event.images);
		return { action: "handled" };
	});

	pi.on("message_start", (event) => {
		if (event.message.role === "user") controller?.confirmSent(textOf(event.message.content));
	});
	pi.on("message_update", (event) => {
		if (controller && event.message.role === "assistant") controller.streaming = event.message;
	});
	pi.on("message_end", (event) => {
		if (controller && event.message.role === "assistant") controller.streaming = undefined;
	});
	pi.on("before_agent_start", (event) => {
		if (controller) controller.promptOptions = event.systemPromptOptions as PromptOptions;
	});
	pi.on("agent_settled", () => {
		if (!controller) return;
		controller.streaming = undefined;
		const hiddenTools = controller.promptOptions?.hiddenTools;
		controller.promptOptions = hiddenTools ? { hiddenTools } : undefined;
	});
	pi.on("session_before_compact", () => {
		if (controller) controller.compacting = true;
	});
	for (const event of ["session_compact", "session_compact_failed"] as const) {
		pi.on(event as "session_compact", () => {
			if (controller) controller.compacting = false;
		});
	}
}
