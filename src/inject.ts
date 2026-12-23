/** The `<inject>` block of a side answer. Ported from oh-my-pi's btw-inject.ts (MIT, see LICENSE). */

const OPEN = "<inject>";
const CLOSE = "</inject>";

export interface InjectParts {
	before: string;
	inject: string;
	after: string;
	/** False while no opener has a close: the block may still be streaming, so it runs to the end. */
	closed: boolean;
}

/**
 * Split an answer at its last closed `<inject>` block: the last opener that has a close after it, paired
 * with the first close after it, so a tag merely mentioned in prose cannot capture it. Without a closed
 * block, the last opener runs to the end (`closed: false`); show that only while the answer streams.
 */
export function splitInject(answer: string): InjectParts | undefined {
	const lastClose = answer.lastIndexOf(CLOSE);
	const open = lastClose < OPEN.length ? -1 : answer.lastIndexOf(OPEN, lastClose - OPEN.length);
	if (open !== -1) {
		const close = answer.indexOf(CLOSE, open + OPEN.length);
		return {
			before: answer.slice(0, open),
			inject: answer.slice(open + OPEN.length, close),
			after: answer.slice(close + CLOSE.length),
			closed: true,
		};
	}
	const streaming = answer.lastIndexOf(OPEN);
	if (streaming === -1) return undefined;
	return { before: answer.slice(0, streaming), inject: answer.slice(streaming + OPEN.length), after: "", closed: false };
}

/** The answer without `<inject>` tags; the text inside them stays. */
export function stripInjectTags(answer: string): string {
	return answer.replace(/<\/?inject>/g, "").trim();
}
