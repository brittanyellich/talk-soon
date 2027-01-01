// Bundles the test files for Cloudflare's runtime, with stand-ins for the parts
// that only Node has. They go in dist/tests.
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = (file) => fileURLToPath(new URL(`../test/cloudflare/${file}`, import.meta.url));
const swaps = { "node:test": "node-test.js", "node:sqlite": "only-node.js", "node:fs": "only-node.js", "node:os": "only-node.js", "node:path": "only-node.js" };
for (const name of ["redirects", "shared-tests"])
  await build({
    entryPoints: [here(`${name}.worker.js`)], outfile: fileURLToPath(new URL(`../dist/tests/${name}.js`, import.meta.url)), bundle: true, format: "esm", target: "es2022", platform: "neutral", logLevel: "warning",
    mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"],
    plugins: [{ name: "stand-ins", setup(b) {
      b.onResolve({ filter: /^node:/ }, ({ path }) => (swaps[path] ? { path: here(swaps[path]) } : { path, external: true }));
      b.onResolve({ filter: /^crypto$/ }, () => ({ path: "node:crypto", external: true }));
      b.onResolve({ filter: /^cloudflare:/ }, ({ path }) => ({ path, external: true }));
      b.onResolve({ filter: /node-database\.js$/ }, () => ({ path: here("database.js") }));
      b.onResolve({ filter: /\/local-ledger\.js$/ }, () => ({ path: here("local-ledger.js") }));
    } }],
  });
// The made-up internet for site-steps.js. It runs on Node.
await build({
  entryPoints: [here("site-stand-in.js")], outfile: fileURLToPath(new URL("../dist/tests/site-stand-in.mjs", import.meta.url)), bundle: true, format: "esm", platform: "node", logLevel: "warning",
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});
// Where workerd keeps the database.
mkdirSync(new URL("../dist/tests/databases", import.meta.url), { recursive: true });
