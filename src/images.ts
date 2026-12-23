/**
 * Images of a question. pi hands a command only its text, so pasted images are found again there:
 * - pi-omp-chatbox keeps its attachments in a registry on globalThis. For commands it turns chips into file
 *   paths and text; an `input` event still holds the chips when this extension loaded first.
 * - pi's own Ctrl+V types the path of a `pi-clipboard-…` file.
 * Any other path stays text, which the model can `read`.
 */
import { readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import type { ImageContent } from "@earendil-works/pi-ai";

/** An attachment of pi-omp-chatbox (its attachments.ts). */
interface Attachment {
	kind?: string;
	n?: number;
	path?: string;
	data?: string;
	mimeType?: string;
	text?: string;
	wrapped?: boolean;
}

/** A chip: a marker, then its attachment's id in base 256 as braille characters. */
const CHIP = /[\u{F03E}\u{F15C}]([\u2800-\u28FF]+)/gu;

const MIME: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
};
const MAX_BYTES = 20 * 1024 * 1024;

export function imageFile(path: string): ImageContent | undefined {
	const mimeType = MIME[path.split(".").at(-1)!.toLowerCase()];
	if (!mimeType) return undefined;
	try {
		const info = statSync(path);
		if (!info.isFile() || info.size > MAX_BYTES) return undefined;
		return { type: "image", data: readFileSync(path).toString("base64"), mimeType };
	} catch {
		return undefined;
	}
}

function attachments(): Map<number, Attachment> {
	const registry = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-omp-chatbox.registry.v1")];
	const items = (registry as { items?: unknown } | undefined)?.items;
	return items instanceof Map ? items : new Map();
}

/** Chips as the chatbox writes them for commands: an image's path, a paste's text. */
function withoutChips(text: string, items: Map<number, Attachment>): string {
	return text.replace(CHIP, (chip, digits: string) => {
		const item = items.get([...digits].reduce((id, digit) => id * 256 + digit.charCodeAt(0) - 0x2800, 0));
		if (item?.kind === "image") return item.path ?? chip;
		if (item?.text === undefined) return chip;
		return item.wrapped ? `<attachment id="${item.n}">\n${item.text}\n</attachment>` : item.text;
	});
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Replace pasted images by `[Image #N]`, numbered after the `already` attached ones, and return them in that order. */
export function takeImages(question: string, already = 0): { text: string; images: ImageContent[] } {
	const items = attachments();
	const byPath = new Map<string, ImageContent>();
	for (const { kind, path, data, mimeType } of items.values()) {
		if (kind === "image" && path && data && mimeType) byPath.set(path, { type: "image", data, mimeType });
	}
	const known = [...byPath.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
	const clipboard = `${escapeRegExp(tmpdir())}/pi-clipboard-[\\w-]+\\.\\w+`;
	const images: ImageContent[] = [];
	const numbers = new Map<string, number>();
	const text = withoutChips(question, items).replace(new RegExp([...known, clipboard].join("|"), "g"), (path) => {
		let number = numbers.get(path);
		if (number === undefined) {
			const image = byPath.get(path) ?? imageFile(path);
			if (!image) return path;
			number = already + images.push(image);
			numbers.set(path, number);
		}
		return `[Image #${number}]`;
	});
	return { text, images };
}
