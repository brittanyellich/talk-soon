// Builds dist/ for Cloudflare, then lists each file with its hash, so what's
// live can be compared with what was approved.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { FILES } from "../src/handler.js";

const root = fileURLToPath(new URL("..", import.meta.url));
process.chdir(root);
rmSync("dist", { recursive: true, force: true });
const common = { bundle: true, format: "esm", target: "es2022", logLevel: "warning" };
await build({ ...common, entryPoints: ["public/real-session.js"], outfile: "dist/session.js" });
// The pages, scripts and pictures go inside the Worker, so a deploy is one upload
// and only needs access to one Worker. They're only files the app answers with.
// The made-up sign-in isn't one of them.
const files = {
  name: "site-files",
  setup({ onResolve, onLoad }) {
    onResolve({ filter: /^site:files$/ }, ({ path }) => ({ path, namespace: "site" }));
    onLoad({ filter: /./, namespace: "site" }, () => ({
      loader: "json",
      contents: JSON.stringify(Object.fromEntries([...new Set(FILES.values()), "dist/session.js"].map((file) => [file, readFileSync(file, "base64")]))),
    }));
  },
};
await build({ ...common, plugins: [files], entryPoints: ["src/worker.js"], outfile: "dist/worker.js", platform: "neutral", mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"], alias: { crypto: "node:crypto" }, external: ["cloudflare:*", "node:*"] });
for (const file of readdirSync("dist", { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).sort())
  console.log(createHash("sha256").update(readFileSync(file)).digest("hex"), file);
