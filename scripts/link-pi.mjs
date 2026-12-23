// Link the pi packages of the installed pi into node_modules, for the tests.
// pi provides them at runtime; they are not dependencies of this package.
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

let source = process.env.PI_NODE_MODULES;
if (!source) {
	const agent = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	const version = readFileSync(join(agent, "install", "current-version"), "utf8").trim();
	source = join(agent, "install", "releases", version, "node_modules");
}
const from = join(source, "@earendil-works");
if (!existsSync(from)) {
	console.error(`pi packages not found in ${source}; set PI_NODE_MODULES to pi's node_modules`);
	process.exit(1);
}
mkdirSync("node_modules", { recursive: true });
const to = join("node_modules", "@earendil-works");
rmSync(to, { recursive: true, force: true });
symlinkSync(from, to, "dir");
console.log(`linked ${to} -> ${from}`);
