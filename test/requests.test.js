import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { refuseRedirects } from "../src/shared/requests.js";

test("a redirect is never followed, however the request is made", async (t) => {
  const reached = [];
  const server = createServer((req, res) => {
    reached.push(`${req.method} ${req.url}`);
    const status = Number(req.url.slice(1));
    res.writeHead(status || 200, status ? { location: "/elsewhere" } : {});
    res.end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = refuseRedirects(fetch);
  const post = { method: "POST", body: "Made-up words." };
  for (const status of [301, 302, 303, 307, 308])
    for (const make of [
      () => [`${base}/${status}`],
      () => [`${base}/${status}`, { ...post, redirect: "follow" }],
      () => [new Request(`${base}/${status}`, post)],
      // How the sign-in library sends its own.
      () => [new Request(`${base}/${status}`, post), { redirect: "follow" }],
    ]) {
      reached.length = 0;
      await assert.rejects(send(...make()), TypeError, `${status}`);
      assert.equal(reached.length, 1, `${status} went on to ${reached[1]}`);
    }
  assert.equal((await send(`${base}/fine`, post)).status, 200);
  assert.deepEqual(reached.slice(-1), ["POST /fine"]);
});
