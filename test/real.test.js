import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REAL = fileURLToPath(new URL("../src/real.js", import.meta.url));
async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

test("the app with real sign-in starts on a new database, and again on that one", { timeout: 20_000 }, async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "talk-soon-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  for (const which of ["new", "the same one"]) {
    const origin = `http://127.0.0.1:${await freePort()}`;
    const child = spawn(process.execPath, [REAL], {
      env: { PATH: process.env.PATH, DATA_DIR: join(folder, "data"), ORIGIN: origin, INVITED: "did:plc:abcdefghijklmnopqrstuvwx" },
    });
    t.after(() => child.kill());
    let said = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (words) => (said += words));
    await Promise.race([once(child.stdout, "data"), once(child, "exit")]);
    assert.match(said, /Talk Soon is running/, which);
    assert.equal((await fetch(origin)).status, 200);
    child.kill();
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
  }
});

test("nothing is drawn before we know who's signed in", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(app, /async function render\(\) {\n  if \(!current\) return;/);
});
