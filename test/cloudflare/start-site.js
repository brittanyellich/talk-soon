// Starts the built site on Cloudflare's runtime with the made-up internet, uses it
// for one step, and stops both. Our usual tests run on Node, whose database allows
// things Cloudflare's doesn't.
//
//   node test/cloudflare/start-site.js <step>
//
// Run `npm run build:site` and `node scripts/build-cloudflare-tests.js` first. It
// needs ports 4490 and 4491.
import "./by-hand.js";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("../..", import.meta.url)));
const step = process.argv[2] ?? "starts";
const { arch, platform } = process;
// Straight from its package, because we never run scripts when installing.
const workerd = createRequire(createRequire(import.meta.url).resolve("wrangler/package.json"))
  .resolve(`@cloudflare/workerd-${platform}-${arch === "x64" ? "64" : arch}/bin/workerd`);
const started = [];
const isUp = (port) => new Promise((resolve) => {
  const socket = connect(port, "127.0.0.1", () => (socket.destroy(), resolve(true)));
  socket.on("error", () => resolve(false));
});
async function start(port, command, ...args) {
  if (await isUp(port)) throw new Error(`Port ${port} is in use`);
  const child = spawn(command, args, { stdio: "inherit" });
  started.push(child);
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) break;
    if (await isUp(port)) return;
    await wait(100);
  }
  throw new Error(`Nothing answers on port ${port}`);
}

try {
  copyFileSync("test/cloudflare/site-services.js", "dist/tests/site-services.js");
  if (spawnSync(process.execPath, ["test/cloudflare/site-config.js", "."], { stdio: "inherit" }).status !== 0) throw new Error("No settings");
  await start(4491, process.execPath, "dist/tests/site-stand-in.mjs");
  await start(4490, workerd, "serve", "--experimental", "dist/tests/site.capnp");
  process.exitCode = spawnSync(process.execPath, ["test/cloudflare/site-steps.js", step], { stdio: "inherit" }).status ?? 1;
} finally {
  for (const child of started) child.kill();
}
