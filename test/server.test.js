import assert from "node:assert/strict";
import test from "node:test";
import { ADMIN, PEOPLE } from "../src/people.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";
import { startApp } from "../src/server.js";

async function start(t) {
  const senders = createFakeSenders({ people: PEOPLE, now: Date.now });
  const reminders = createReminders({ now: Date.now, senders, appUrl: "http://localhost:1" });
  const server = await startApp({ reminders, people: PEOPLE, admin: ADMIN, clock: {}, test: {}, port: 0, hostUrl: "http://localhost:1" });
  t.after(() => server.close());
  return async (method, path, did, input) => {
    const res = await fetch(`http://localhost:${server.address().port}${path}`, {
      method,
      headers: { ...(did && { authorization: `Pretend ${did}` }), "content-type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(input ?? {}),
    });
    return { status: res.status, body: await res.json() };
  };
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
