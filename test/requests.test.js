import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { createIdentity } from "../src/identity.js";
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

test("looking someone up never follows a redirect, for every kind of request we make", async (t) => {
  // Made-up accounts. The second address answers, so following a redirect to it would work.
  const real = "did:plc:" + "a2".repeat(12);
  const planted = "did:plc:" + "b3".repeat(12);
  let status, moved, reached;
  const server = createServer((req, res) => {
    const url = decodeURIComponent(req.url.slice(1));
    reached.push(url);
    if (url !== "elsewhere" && moved(url)) return res.writeHead(status, { location: "/elsewhere" }).end();
    const did = url === "elsewhere" ? planted : real;
    if (url.includes("dns-query")) return res.end(JSON.stringify({ Answer: [{ data: `"did=${did}"` }] }));
    if (url.includes("resolveHandle")) return res.end(JSON.stringify({ did }));
    res.end(did);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  // Real requests, sent to this server instead of the address they're for.
  const near = (url, init) => fetch(`http://127.0.0.1:${server.address().port}/${encodeURIComponent(url)}`, init);
  const online = createIdentity({ fetch: near });
  const local = createIdentity({ fetch: near, localHandles: "http://127.0.0.1:1" });
  const kinds = {
    "a handle's DNS record": ["dns-query", () => online.find("robin.example.com"), real],
    "a handle's own site": ["atproto-did", () => online.find("robin.example.com"), null],
    "a handle while testing": ["resolveHandle", () => local.find("robin.test"), null],
    "an account in the directory": ["plc.directory", () => online.person(real)],
    "an account on its own site": ["did.json", () => online.person("did:web:robin.example.com")],
  };
  for (status of [301, 302, 303, 307, 308])
    for (const [what, [kind, look, answer]] of Object.entries(kinds)) {
      reached = [];
      moved = (url) => url.includes(kind) || (kind === "atproto-did" && url.includes("dns-query"));
      if (answer === undefined) await assert.rejects(look(), TypeError, `${what} ${status}`);
      else assert.equal(await look(), answer, `${what} ${status}`);
      assert.ok(reached.some((url) => url.includes(kind)), `${what} wasn't asked`);
      assert.ok(!reached.includes("elsewhere"), `${what} followed a ${status}`);
    }
});

// Besides those: answering requests, passing one on to the office, reading our own
// files, and passing a setting on to dm-account.js. None of them goes outside.
const FINE = {
  "office.js": ['    db, did, origin, clientKey, sessionKey: need(env, "DM_SESSION_KEY"), identity, now, fetch,'],
  "worker.js": [
    "          const res = await env.ASSETS.fetch(`https://assets.invalid/${file}`);",
    "  fetch(request) {",
    "  fetch(request, env) {",
    "      app: createSiteHealth({ host, health: () => officeOf(env).health(), office: (request) => officeOf(env).fetch(request) }),",
  ],
};
// What's left of a file's uses of `fetch` once the allowed ones are gone: taking
// it as a setting, and handing it to refuseRedirects.
const ownRequests = (source) => {
  const code = source.replace(/^\s*\/\/.*$/gm, "").replaceAll("refuseRedirects(fetch)", "")
    // The library that connects our own account. `calmly` uses refuseRedirects.
    .replace("    fetch: calmly,\n    safeFetch: calmly,\n", "")
    .replace(/\bfunction \w+\(\{[^()]*\}\)/g, (settings) => settings.replace(/(?<=[{,]\s*)fetch(?=\s*[,}])/g, ""));
  return [
    ...(code.match(/.*\bfetch\b.*/g) ?? []),
    // Other ways out.
    ...(code.match(/.*(\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|["'](undici|cloudflare:sockets|(node:)?(https|http2|net|tls|dgram|dns)(\/promises)?)["']).*/g) ?? []),
    ...(code.match(/.*["'](node:)?http["'].*/g) ?? []).filter((line) => line !== 'import { createServer } from "node:http";'),
  ];
};

test("no other server file sends a request itself", () => {
  const files = readdirSync(new URL("../src", import.meta.url), { recursive: true }).filter((f) => /\.[cm]?js$/.test(f) && f !== "shared/requests.js");
  assert.ok(files.includes("identity.js") && files.includes("shared/letters.js"));
  for (const file of files) assert.deepEqual(ownRequests(readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8")), FINE[file] ?? [], file);
  // And the check itself notices.
  for (const bad of [
    "await fetch(url)", "const send = fetch;", "globalThis.fetch(url)", 'globalThis["fetch"](url)', "fetch?.(url)", "new Client({ fetch })",
    "function make({ url, fetch = globalThis.fetch }) {}", "function make({ fetch }) { return fetch(url); }",
    'import https from "node:https";', 'import { request } from "node:http";', "new WebSocket(url)", 'import { connect } from "cloudflare:sockets";',
  ]) assert.equal(ownRequests(bad).length, 1, bad);
  assert.deepEqual(ownRequests("export function make({ url, fetch, now = Date.now }) {\n  const send = refuseRedirects(fetch);"), []);
});
