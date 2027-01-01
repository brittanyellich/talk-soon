import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RULES, createAgentGuide } from "../src/agent-guide.js";
import { TOOLS } from "../src/agent-tools.js";
import { createFakeHost } from "../src/fake-host.js";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { PEOPLE } from "../src/people.js";
import { createPretendSignIn } from "../src/pretend.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";
import { startApp } from "../src/server.js";
import { AGENT_ACCESS, AGENT_PRIVACY } from "../src/shared/agent-words.js";

const origin = "https://letters.example";
const connection = {
  origin,
  authorizationServer: origin,
  registration: { dcr: true, endpoint: `${origin}/oauth/register` },
  accessTokenLifetime: "1 hour",
  refresh: "made up for this test",
};
const robin = PEOPLE[0].did;

async function start(t, guide) {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  const now = () => Date.parse("2026-12-31T20:00:00Z");
  const reminders = createReminders({ startOn: true, ledger: openLocalLedger({ now }).ledger,
    db: openDatabase(join(dir, "r.db")), now, senders: createFakeSenders({ people: PEOPLE, now }), appUrl: "http://localhost:1" });
  const server = await startApp({
    reminders, signIn: createPretendSignIn(PEOPLE), admins: new Set(), clock: { now }, port: 0,
    hostUrl: "http://localhost:1", callHost: createFakeHost({ people: PEOPLE }).call, guide });
  t.after(() => { server.close(); reminders.close(); rmSync(dir, { recursive: true }); });
  const base = `http://localhost:${server.address().port}`;
  const get = async (path, headers = {}) => {
    const res = await fetch(base + path, { headers });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  const mcp = (query, headers) => fetch(`${base}/mcp${query}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
  return { base, reminders, get, mcp, token: (await reminders.addAgent(robin, "Helper")).token };
}

test("before the online sign-in exists, nothing says an agent can connect", async (t) => {
  const s = await start(t);
  const llms = await s.get("/llms.txt");
  assert.equal(llms.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.match(llms.text, /no online way to connect an agent yet/);
  assert.doesNotMatch(llms.text, /mcp|oauth/i);
  for (const path of ["/agents", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"])
    assert.equal((await s.get(path)).status, 404, path);
  const settings = JSON.parse((await s.get("/api/settings", { authorization: `Pretend ${robin}` })).text);
  assert.equal("agentPage" in settings, false);
});

test("a copy with made-up accounts says that nothing is really sent", async (t) => {
  const s = await start(t, createAgentGuide({ madeUp: true }));
  assert.match((await s.get("/llms.txt")).text, /^- This is a prototype with made-up accounts\. No reminders are really sent\.$/m);
});

test("before the online sign-in exists, the server refuses agents, even with a token that works later", async (t) => {
  const missing = { error: "NotFound", message: "Not found." };
  const s = await start(t);
  for (const headers of [{}, { authorization: `Bearer ${s.token}` }]) {
    const res = await s.mcp("", headers);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("www-authenticate"), null);
    assert.deepEqual(await res.json(), missing);
  }
  const person = { authorization: `Pretend ${robin}`, "content-type": "application/json" };
  for (const [method, body] of [["GET"], ["POST", { name: "Helper" }], ["DELETE", { id: "1" }]]) {
    const res = await fetch(`${s.base}/api/agents`, { method, headers: person, body: body && JSON.stringify(body) });
    assert.equal(res.status, 404, method);
  }
  assert.equal(s.reminders.agents(robin).length, 1);
  // They can't disconnect it one by one, but deleting the account still removes it.
  assert.equal((await fetch(`${s.base}/api/me`, { method: "DELETE", headers: person, body: "{}" })).status, 200);
  assert.equal(s.reminders.agents(robin).length, 0);
});

test("a connected agent gets every rule", async (t) => {
  const s = await start(t, createAgentGuide({ connection }));
  const { result } = await (await s.mcp("?codemode=false", { authorization: `Bearer ${s.token}` })).json();
  for (const rule of RULES) assert.ok(result.instructions.includes(rule), rule);
  assert.match(result.instructions, /never re-post a write/);
});

test("once it exists, llms.txt, the page and the sign-in details agree", async (t) => {
  const s = await start(t, createAgentGuide({ connection }));
  const llms = (await s.get("/llms.txt")).text;
  const page = await s.get("/agents");
  assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(page.headers.get("content-security-policy"), /script-src 'self'/);
  const plain = page.text.replace(/<\/?code>/g, "`").replaceAll("&#39;", "'").replaceAll("&quot;", '"');
  for (const rule of RULES) {
    assert.ok(llms.includes(rule), rule);
    assert.ok(plain.includes(rule), rule);
  }
  for (const words of [AGENT_ACCESS, ...AGENT_PRIVACY]) assert.ok(plain.includes(words), words);
  assert.ok(llms.includes(`${origin}/agents`));
  assert.ok(page.text.includes(`<code id="address">${origin}/mcp</code>`));
  assert.doesNotMatch(page.text, /preview/i);

  const roots = await Promise.all(["", "/mcp"].map((end) => s.get(`/.well-known/oauth-protected-resource${end}`)));
  assert.equal(roots[0].text, roots[1].text);
  assert.equal(JSON.parse(roots[0].text).resource, `${origin}/mcp`);

  const none = await s.mcp("", {});
  assert.equal(none.status, 401);
  assert.equal(none.headers.get("www-authenticate"),
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
  const wrong = await s.mcp("", { authorization: "Bearer Marmalade" });
  assert.equal(wrong.status, 401);
  assert.match(wrong.headers.get("www-authenticate"), /^Bearer error="invalid_token"/);
  assert.doesNotMatch(await wrong.text(), /Marmalade/);
});

test("the first call names a real tool that changes nothing", () => {
  const name = /First call: `(\w+)`/.exec(createAgentGuide({ connection }).instructions)[1];
  assert.equal(TOOLS.find((tool) => tool.name === name).annotations.readOnlyHint, true);
});

test("the guide refuses to start with lifetimes nobody has decided", () => {
  assert.throws(() => createAgentGuide({ connection: { ...connection, accessTokenLifetime: "{{ACCESS_TOKEN_LIFETIME}}" } }));
});
