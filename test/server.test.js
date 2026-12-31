import assert from "node:assert/strict";
import { request } from "node:http";
import test from "node:test";
import { readAdmins } from "../src/admins.js";
import { ADMIN, PEOPLE } from "../src/people.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";
import { startApp } from "../src/server.js";

async function start(t, admins = new Set([ADMIN])) {
  const senders = createFakeSenders({ people: PEOPLE, now: Date.now });
  const reminders = createReminders({ now: Date.now, senders, appUrl: "http://localhost:1" });
  const server = await startApp({ reminders, people: PEOPLE, admins, clock: {}, test: {}, port: 0, hostUrl: "http://localhost:1" });
  t.after(() => server.close());
  const base = `http://localhost:${server.address().port}`;
  const call = async (method, path, did, input) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(did && { authorization: `Pretend ${did}` }), "content-type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(input ?? {}),
    });
    return { status: res.status, body: await res.json() };
  };
  return Object.assign(call, { base });
}

test("the admin page answers only the admin, and hides itself from everyone else", async (t) => {
  const call = await start(t);
  const nowhere = await call("GET", "/api/nothing-here", PEOPLE[0].did);
  for (const did of [undefined, PEOPLE[0].did, "did:example:nobody"]) {
    assert.deepEqual(await call("GET", "/api/admin", did), nowhere);
    assert.deepEqual(await call("POST", "/api/admin/test", did, { letter: "3kabcdefghij2", timeZone: "UTC" }), nowhere);
  }
  const { status, body } = await call("GET", "/api/admin", ADMIN);
  assert.equal(status, 200);
  assert.ok(!JSON.stringify(body.totals).includes("did:"));
  assert.equal((await call("GET", "/api/settings", ADMIN)).body.admin, true);
  assert.equal((await call("GET", "/api/settings", PEOPLE[0].did)).body.admin, undefined);
});

test("a browser can only add to the browser total", async (t) => {
  const call = await start(t);
  assert.equal((await call("POST", "/api/sealed")).status, 401);
  await call("POST", "/api/sealed", PEOPLE[0].did, { where: "agent", letter: "3kabcdefghij2", text: "Made-up" });
  const { totals } = (await call("GET", "/api/admin", ADMIN)).body;
  assert.deepEqual([totals.sealed_browser, totals.sealed_agent], [1, 0]);
});

test("the admin list takes several DIDs and refuses anything else", () => {
  const plc = "did:plc:" + "a2".repeat(12);
  assert.deepEqual([...readAdmins(` ${plc} , did:web:example.com `)], [plc, "did:web:example.com"]);
  for (const blank of [undefined, "", "  "]) assert.equal(readAdmins(blank).size, 0);
  for (const bad of ["robin.example.com", `${plc},`, `${plc},,${plc}`, "did:plc:", plc.slice(0, -1), "*", `${plc} ${plc}`])
    assert.throws(() => readAdmins(bad), /isn't a DID/, bad);
});

test("each admin on the list gets in, and leaving the list takes effect at once", async (t) => {
  const [robin, sam] = PEOPLE.map((p) => p.did);
  const admins = new Set([robin, ADMIN]);
  const call = await start(t, admins);
  const status = async (did) => (await call("GET", "/api/admin", did)).status;
  assert.deepEqual([await status(robin), await status(ADMIN), await status(sam)], [200, 200, 404]);
  admins.delete(robin);
  assert.deepEqual([await status(robin), await status(ADMIN)], [404, 200]);
  admins.clear();
  assert.equal(await status(ADMIN), 404);
});

test("a request still arriving when the account is deleted can't bring it back", async (t) => {
  const call = await start(t);
  const did = PEOPLE[0].did;
  await call("PUT", "/api/dm", did, { on: true });
  const { port } = new URL(call.base);
  const text = JSON.stringify({ on: true });
  let slow;
  const answer = new Promise((resolve, reject) => {
    slow = request({ port, host: "localhost", method: "PUT", path: "/api/delivery",
      headers: { authorization: `Pretend ${did}`, "content-length": text.length } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    slow.on("error", reject);
  });
  slow.write(text.slice(0, 3));
  await new Promise((resolve) => setTimeout(resolve, 50));
  await call("DELETE", "/api/me", did);
  slow.end(text.slice(3));
  assert.equal(await answer, 409);
  assert.equal((await call("GET", "/api/settings", did)).body.chosen, false);
});
