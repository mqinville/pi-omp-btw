/**
 * Images of a question. pi hands a command only its text, so the images are found again: pi-omp-chatbox turns
 * its chips into file paths for commands and keeps the pictures in a registry on globalThis, and pi's own
 * Ctrl+V types the path of a `pi-clipboard-…` file. Any other path stays text, which the model can `read`.
 */
import { readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import type { ImageContent } from "@earendil-works/pi-ai";

/** The part of pi-omp-chatbox's registry (its attachments.ts) used here. */
interface ChipRegistry {
	items?: Map<number, { kind?: string; path?: string; data?: string; mimeType?: string }>;
}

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

function chipImage(path: string): ImageContent | undefined {
	const registry = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-omp-chatbox.registry.v1")] as
		| ChipRegistry
		| undefined;
	for (const item of registry?.items?.values() ?? []) {
		if (item.kind === "image" && item.path === path && item.data && item.mimeType) {
			return { type: "image", data: item.data, mimeType: item.mimeType };
		}
	}
	return undefined;
}

function chipPaths(): string[] {
	const registry = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-omp-chatbox.registry.v1")] as
		| ChipRegistry
		| undefined;
	return [...(registry?.items?.values() ?? [])].flatMap((it) => (it.kind === "image" && it.path ? [it.path] : []));
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Replace the paths of pasted images by `[Image #N]`, and return the images in that order. */
export function takeImages(text: string): { text: string; images: ImageContent[] } {
	const known = [...new Set(chipPaths())].sort((a, b) => b.length - a.length).map(escapeRegExp);
	const clipboard = `${escapeRegExp(tmpdir())}/pi-clipboard-[\\w-]+\\.\\w+`;
	const images: ImageContent[] = [];
	const numbers = new Map<string, number>();
	const out = text.replace(new RegExp([...known, clipboard].join("|"), "g"), (path) => {
		let number = numbers.get(path);
		if (number === undefined) {
			const image = chipImage(path) ?? imageFile(path);
			if (!image) return path;
			number = images.push(image);
			numbers.set(path, number);
		}
		return `[Image #${number}]`;
	});
	return { text: out, images };
}
