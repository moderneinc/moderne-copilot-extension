// Copies the two files of @moderneinc/code-graph that the moderne-code-graph canvas uses into
// com.github.copilot/extensions/moderne/vendor/: the page's script and the Node reader. A plugin has no install step,
// so the extension carries them.
// Usage: node scripts/vendor-code-graph.mjs <package folder>
// The folder is an installed package, such as node_modules/@moderneinc/code-graph, or a checkout
// of moderneinc/moderne-code-graph after npm run build.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [from] = process.argv.slice(2);
if (!from) {
    console.error("Usage: node scripts/vendor-code-graph.mjs <package folder>");
    process.exit(2);
}
const vendor = join(dirname(fileURLToPath(import.meta.url)), "..", "com.github.copilot", "extensions", "moderne", "vendor");
mkdirSync(vendor, { recursive: true });
const { version } = JSON.parse(readFileSync(join(from, "package.json"), "utf8"));
// The reader is an ES module. As .mjs, Node loads it as one without guessing, since the extension's
// package.json says no module type. The package's first builds named it .js.
const reader = existsSync(join(from, "dist", "code-graph-node.mjs")) ? "code-graph-node.mjs" : "code-graph-node.js";
const files = { "code-graph.iife.js": "code-graph.iife.js", [reader]: "code-graph-node.mjs" };
for (const [name, as] of Object.entries(files)) {
    // The source maps stay behind, so the line that names one goes too.
    const text = readFileSync(join(from, "dist", name), "utf8").replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n");
    writeFileSync(join(vendor, as), text);
    console.log(`copied ${name} from @moderneinc/code-graph ${version} as ${as}`);
}
