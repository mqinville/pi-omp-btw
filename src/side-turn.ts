/** One side question: the model request and its read-only lookups. Ported from oh-my-pi's #runEphemeralTurn (MIT, see LICENSE). */
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	getCurrentTools,
	type ImageContent,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type ToolCall,
	type ToolResultMessage,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import { createFindTool, createGrepTool, createReadTool } from "@earendil-works/pi-coding-agent";
import { sideMessages } from "./prompt.ts";
import type { BtwTurn } from "./record.ts";
import { collapseRepeats } from "./text.ts";

export type StreamFn = (
	model: Model<Api>,
	context: { messages: Message[] },
	options: SimpleStreamOptions,
) => AssistantMessageEventStream;

export interface SideTurnArgs {
	model: Model<Api>;
	stream: StreamFn;
	/** Session id, reasoning and transport settings of the main request. */
	options: SimpleStreamOptions;
	/** The main conversation. */
	main: Message[];
	cwd: string;
	question: string;
	images?: readonly ImageContent[] | undefined;
	history?: readonly BtwTurn[] | undefined;
	/** The messages behind earlier turns that looked something up in this pi run. */
	ran?: readonly (readonly Message[] | undefined)[] | undefined;
	inject: boolean;
	signal: AbortSignal;
	onText(delta: string): void;
	onUsage(message: AssistantMessage): void;
}

const LOOKUPS = { read: createReadTool, grep: createGrepTool, find: createFindTool };
type LookupName = keyof typeof LOOKUPS;
const LOOKUP_NAMES = Object.keys(LOOKUPS) as LookupName[];

/** Whether the model takes new tools in the middle of a conversation, which keeps the cached prefix intact. */
export function takesNewTools(model: Model<Api>): boolean {
	const compat = (model.compat ?? {}) as Record<string, unknown>;
	if (!compat.supportsMidConvoSystemMessages) return false;
	switch (model.api) {
		case "anthropic-messages":
			return compat.supportsMidConvoToolChanges === true;
		case "openai-completions":
			return compat.supportsMidConvoToolAdditions === true;
		case "openai-responses":
		case "azure-openai-responses":
		case "openai-codex-responses":
			return compat.supportsAdditionalTools === true;
		default:
			return false;
	}
}

function toolResult(call: ToolCall, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError: true,
		timestamp: Date.now(),
	};
}

async function lookUp(call: ToolCall, args: SideTurnArgs, names: readonly LookupName[]): Promise<ToolResultMessage> {
	const name = names.find((it) => it === call.name);
	if (!name) return toolResult(call, `${call.name} does not run in a side turn; only ${names.join(", ")} do.`);
	try {
		const tool = LOOKUPS[name](args.cwd);
		const result = await tool.execute(call.id, validateToolArguments(tool, call), args.signal);
		const content = result.content.filter((part) => part.type === "text" || args.model.input.includes("image"));
		return {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content,
			isError: false,
			timestamp: Date.now(),
		};
	} catch (error) {
		return toolResult(call, error instanceof Error ? error.message : String(error));
	}
}

/** The messages of the first request, and the tools that may run. */
export function sideContext(args: SideTurnArgs): { messages: Message[]; tools: LookupName[] } {
	const declared = new Set(getCurrentTools(args.main).map((tool) => tool.name));
	const missing = takesNewTools(args.model) ? LOOKUP_NAMES.filter((name) => !declared.has(name)) : [];
	const tools = LOOKUP_NAMES.filter((name) => declared.has(name) || missing.includes(name));
	const side = sideMessages({ ...args, history: args.history ?? [], ran: args.ran ?? [], images: args.images ?? [], tools });
	if (missing.length > 0) {
		const toolsAdded = missing.map((name) => {
			const { description, parameters } = LOOKUPS[name](args.cwd);
			return { name, description, parameters: JSON.parse(JSON.stringify(parameters)) };
		});
		side.unshift({ role: "system", content: "", toolsAdded, timestamp: 0 });
	}
	return { messages: [...args.main, ...side], tools };
}

export interface SideTurnResult {
	replyText: string;
	message: AssistantMessage;
	/** Everything the model wrote and looked up, for follow-ups; undefined when it looked nothing up. */
	ran: Message[] | undefined;
}

/** Rejects on failure or cancel; the text streamed until then has gone to `onText`. */
export async function runSideTurn(args: SideTurnArgs): Promise<SideTurnResult> {
	const { messages, tools } = sideContext(args);
	const start = messages.length;
	let text = "";
	let emitted = 0;
	const emit = () => {
		if (text.length === emitted) return;
		const delta = text.slice(emitted);
		emitted = text.length;
		args.onText(delta);
	};
	for (let round = 0; ; round++) {
		args.signal.throwIfAborted();
		if (round > 0 && text && !text.endsWith("\n\n")) text += "\n\n";
		let reply: AssistantMessage | undefined;
		const stream = args.stream(args.model, { messages }, { ...args.options, signal: args.signal });
		for await (const event of stream) {
			if (event.type === "text_delta") {
				if (args.signal.aborted) continue;
				text += event.delta;
				emit();
			} else if (event.type === "done") {
				reply = { ...event.message, content: Array.isArray(event.message.content) ? event.message.content : [] };
				args.onUsage(reply);
			} else if (event.type === "error") {
				args.onUsage(event.error);
				throw new Error(event.error.errorMessage || "The side question failed");
			}
		}
		if (!reply) throw new Error("The side question ended without a reply");
		const calls = reply.content.filter((part) => part.type === "toolCall");
		// A reply cut off by the token limit may carry truncated arguments: never run those.
		const runnable = reply.stopReason === "toolUse" || reply.stopReason === "stop";
		if (calls.length === 0 || !runnable || tools.length === 0) {
			const message = { ...reply, content: reply.content.filter((part) => part.type !== "toolCall") };
			const ran = messages.length > start ? [...messages.slice(start), message] : undefined;
			return { replyText: collapseRepeats(text.trim()), message, ran };
		}
		messages.push(reply, ...(await Promise.all(calls.map((call) => lookUp(call, args, tools)))));
	}
}
