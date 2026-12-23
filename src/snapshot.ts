/** The main conversation as its next request would send it, so that the provider's prompt cache still matches. */
import { type Api, type AssistantMessage, getCurrentSystemMessage, type Message, type Model, type Tool } from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent";

export type AgentMessages = Parameters<typeof convertToLlm>[0];

export interface MainState {
	/** `sessionManager.buildSessionProjection().messages`. */
	messages: AgentMessages;
	/** The reply being streamed, not in the session yet. */
	streaming?: AssistantMessage | undefined;
	/** Prompt and tools, for a session whose first request has not declared them yet. */
	initial(): { prompt: string; tools: Tool[] };
	/** Declared tools that requests leave out (codemode). */
	hiddenTools?: readonly string[] | undefined;
	/** A prompt an extension forced for the current run. */
	forcedPrompt?: string | undefined;
	blockImages?: boolean | undefined;
}

/** The finished part of a streaming reply: its text, and thinking the provider would accept back. */
function streamedPart(streaming: AssistantMessage, model: Model<Api>): AssistantMessage | undefined {
	const text = streaming.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
	// Without text there is nothing to answer about, and providers refuse a message of thinking alone.
	if (!text.trim()) return undefined;
	const thinking = streaming.content.filter(
		(part) => part.type === "thinking" && (part.thinkingSignature?.trim() || model.api === "openai-completions"),
	);
	return { ...streaming, content: [...thinking, { type: "text", text }], stopReason: "stop" };
}

/** Say that a tool is still running, where pi would otherwise report "No result provided" as an error. */
function withRunningTools(messages: Message[]): Message[] {
	const at = messages.findLastIndex((message) => message.role === "assistant");
	const last = messages[at];
	if (last?.role !== "assistant") return messages;
	const done = new Set(messages.slice(at).flatMap((it) => (it.role === "toolResult" ? [it.toolCallId] : [])));
	const running = last.content.filter((part) => part.type === "toolCall" && !done.has(part.id));
	return [
		...messages,
		...running.flatMap((part): Message[] =>
			part.type !== "toolCall"
				? []
				: [
						{
							role: "toolResult",
							toolCallId: part.id,
							toolName: part.name,
							content: [{ type: "text", text: "This call has not finished yet." }],
							isError: false,
							timestamp: Date.now(),
						},
					],
		),
	];
}

const BLOCKED_IMAGE = "Image reading is disabled.";

/** pi's `images.blockImages` setting, applied as pi applies it. */
function withoutImages(message: Message): Message {
	if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) return message;
	if (!message.content.some((part) => part.type === "image")) return message;
	const content = message.content
		.map((part) => (part.type === "image" ? { type: "text" as const, text: BLOCKED_IMAGE } : part))
		.filter((part, i, all) => {
			const before = all[i - 1];
			return !(part.text === BLOCKED_IMAGE && before?.text === BLOCKED_IMAGE);
		});
	return { ...message, content } as Message;
}

export function mainMessages(state: MainState, model: Model<Api>): Message[] {
	let messages = convertToLlm(state.messages);
	if (!messages.some((message) => message.role === "system")) {
		const { prompt, tools } = state.initial();
		messages = [{ role: "system", content: prompt, toolsAdded: tools, timestamp: 0 }, ...messages];
	}
	if (state.forcedPrompt !== undefined) {
		const current = getCurrentSystemMessage(messages);
		messages = [
			{
				role: "system",
				content: state.forcedPrompt,
				...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
				timestamp: current?.timestamp ?? 0,
			},
			...messages.filter((message) => message.role !== "system"),
		];
	}
	const hidden = new Set(state.hiddenTools);
	if (hidden.size > 0) {
		messages = messages.map((message) => {
			if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
			const { toolsAdded, toolsRemoved, ...rest } = message;
			const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
			const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
			return {
				...rest,
				...(added.length > 0 ? { toolsAdded: added } : {}),
				...(removed.length > 0 ? { toolsRemoved: removed } : {}),
			};
		});
	}
	const { streaming } = state;
	const last = state.messages.at(-1);
	const saved = last?.role === "assistant" && last.timestamp === streaming?.timestamp;
	const part = streaming && !saved ? streamedPart(streaming, model) : undefined;
	messages = part ? [...messages, part] : withRunningTools(messages);
	return state.blockImages ? messages.map(withoutImages) : messages;
}
