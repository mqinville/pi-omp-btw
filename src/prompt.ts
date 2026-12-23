/** What the side model reads. Wording from oh-my-pi's btw-user.md and side-channel-*.md (MIT, see LICENSE). */
import type { Api, ImageContent, Message, Model } from "@earendil-works/pi-ai";
import type { BtwTurn } from "./record.ts";

const INJECT_RULES = `Steer decision: does this message ask to do or change something in the work, state a correction, preference, or constraint it MUST account for, or ask for a steering instruction?
- No (status question, explanation, brainstorming, chit-chat): write NO \`<inject>\` block; answer directly.
- Yes: write ONE \`<inject>…</inject>\` block after a brief answer so the user can choose to send it as a steer (NEVER claim it was already sent).
Authoring the \`<inject>\` block (NEVER echo raw, vague, or conversational user phrasing verbatim):
- Rewrite as a clear, concrete, standalone imperative instruction addressed directly to the working agent.
- Ground references in conversation context: replace pronouns/shorthand ("this", "that box", "the error") with exact files, symbols, or behaviors already known in context.
- State the target outcome and constraints crisply; drop filler, hedging, and pleasantries.
- Preserve the user's exact intent and scope: NEVER drop constraints or invent unrequested work.
- NEVER repeat what an earlier \`<inject>\` block already sent.
Exact form — plain text inside the tags; NEVER quote markers, bullets, or code fences around or inside the block, and NEVER write \`<inject>\` anywhere else:
<inject>In btw-aside.css, replace the rounded card border on omp.btw.inject with 1px top and bottom hairline rules and no side borders or fill.</inject>
`;

/** The question in oh-my-pi's wrapper. */
export function questionPrompt(question: string, inject: boolean): string {
	return `<btw>
Ephemeral side question for the current interactive session.
Answer briefly and directly from the conversation context already provided.
Lookups (only where the turn's reminder lists tools) are ONLY for facts missing from context; NEVER to act.
NEVER ask follow-up questions.
${inject ? INJECT_RULES : ""}Question:
${question}
</btw>`;
}

/**
 * Which tools run this turn. The first rule is not oh-my-pi's: a request the main agent is still working on can
 * come right before the question, and models then went on with that request too. Nor is the one for follow-ups:
 * saved answers lack the lookups behind them, and models took them back as made up.
 */
export function toolReminder(tools: readonly string[], followUp = false): string {
	const rules =
		tools.length === 0
			? `Tool catalog attached only to keep prompt cache warm; tools NOT available this turn.
Do NOT emit tool calls; reply plain text only. Tool calls discarded without execution.`
			: `Only these tools run this turn, read-only: ${tools.join(", ")}. Every other tool call is refused.
Use them only when the conversation context cannot answer, then reply plain text.`;
	return `<system-reminder>
Ephemeral side-channel turn; reuses current conversation context.
Requests before this reminder belong to the main agent, which is handling them; NEVER answer or continue them here. Answer ONLY the <btw> question.
${followUp ? "Your earlier <btw> answers may rest on lookups that are not shown; NEVER retract them for that reason.\n" : ""}${rules}
</system-reminder>`;
}

export interface SidePrompt {
	question: string;
	images?: readonly ImageContent[];
	history?: readonly BtwTurn[];
	/** By position in `history`: the messages a turn's answer came from, where its lookups are still known. */
	ran?: readonly (readonly Message[] | undefined)[];
	inject: boolean;
	tools: readonly string[];
	model: Pick<Model<Api>, "api" | "provider" | "id">;
	now?: number;
}

/**
 * The side conversation that follows the main one: earlier turns as user and assistant messages, then the
 * question. oh-my-pi puts the reminder in a developer message ahead of them; here it opens the first user
 * message, because pi folds later system messages into the prompt on models without support for them, which
 * would lose the prompt cache.
 */
export function sideMessages(prompt: SidePrompt): Message[] {
	const messages: Message[] = [];
	let lead = `${toolReminder(prompt.tools, !!prompt.history?.length)}\n\n`;
	const ask = (question: string, images: readonly ImageContent[] | undefined, timestamp: number) => {
		messages.push({
			role: "user",
			content: [{ type: "text", text: lead + questionPrompt(question, prompt.inject) }, ...(images ?? [])],
			timestamp,
		});
		lead = "";
	};
	for (const [i, turn] of (prompt.history ?? []).entries()) {
		ask(turn.question, turn.images, turn.createdAt);
		const ran = prompt.ran?.[i];
		if (ran) messages.push(...ran);
		else if (turn.answer.trim()) messages.push(answerMessage(turn.answer, prompt.model, turn.updatedAt));
	}
	ask(prompt.question, prompt.images, prompt.now ?? Date.now());
	return messages;
}

/** A saved answer as an assistant message. Its cost was counted when it was asked. */
export function answerMessage(text: string, model: SidePrompt["model"], timestamp: number): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

/** The question after one leading `?`; undefined for a bare `?`, `??…` and anything else. */
export function parseShortcut(text: string): string | undefined {
	const trimmed = text.trimStart();
	if (trimmed[0] !== "?" || trimmed[1] === "?") return undefined;
	return trimmed.slice(1).trim() || undefined;
}
