// Builds dist/ for Cloudflare, then lists each file with its hash, so what's
// live can be compared with what was approved.
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { FILES } from "../src/handler.js";

const root = fileURLToPath(new URL("..", import.meta.url));
process.chdir(root);
rmSync("dist", { recursive: true, force: true });
const common = { bundle: true, format: "esm", target: "es2022", logLevel: "warning" };
await build({ ...common, entryPoints: ["public/real-session.js"], outfile: "dist/session.js" });
await build({ ...common, entryPoints: ["src/worker.js"], outfile: "dist/worker.js", platform: "neutral", mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"], alias: { crypto: "node:crypto" }, external: ["cloudflare:*", "node:*"] });
// Only files the app answers with. The made-up sign-in isn't one of them.
for (const file of [...new Set(FILES.values()), "dist/session.js"]) {
  const to = join("dist/public", file);
  mkdirSync(dirname(to), { recursive: true });
  cpSync(file, to);
}
for (const file of readdirSync("dist", { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).sort())
  console.log(createHash("sha256").update(readFileSync(file)).digest("hex"), file);
