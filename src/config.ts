import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { KeyId } from "@earendil-works/pi-tui";

export interface BtwConfig {
	/** Let side answers draft an instruction for the main agent. */
	inject: boolean;
	/** Key that sends it. */
	injectKey: KeyId;
}

export const DEFAULT_CONFIG: BtwConfig = { inject: true, injectKey: "alt+i" };

export function parseConfig(raw: unknown): { config: BtwConfig; warnings: string[] } {
	const config = { ...DEFAULT_CONFIG };
	if (raw === undefined) return { config, warnings: [] };
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { config, warnings: ["not a JSON object"] };
	const { inject, injectKey } = raw as Record<string, unknown>;
	const warnings: string[] = [];
	if (typeof inject === "boolean") config.inject = inject;
	else if (inject !== undefined) warnings.push("inject must be true or false");
	// A bare letter would be taken from every message typed while an instruction is waiting.
	if (typeof injectKey === "string" && /^((ctrl|alt|shift|super)\+)*((ctrl|alt|super)\+\S+|f\d+)$/.test(injectKey)) {
		config.injectKey = injectKey as KeyId;
	} else if (injectKey !== undefined) warnings.push('injectKey must look like "alt+i"');
	return { config, warnings };
}

export function loadConfig(agentDir: string): { config: BtwConfig; warnings: string[] } {
	let text: string;
	try {
		text = readFileSync(join(agentDir, "omp-btw.json"), "utf8");
	} catch {
		return parseConfig(undefined);
	}
	try {
		return parseConfig(JSON.parse(text));
	} catch {
		return { config: { ...DEFAULT_CONFIG }, warnings: ["invalid JSON"] };
	}
}
