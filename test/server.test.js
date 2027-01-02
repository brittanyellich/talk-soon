import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import test from "node:test";
import { readAdmins } from "../src/admins.js";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { ADMIN, PEOPLE } from "../src/people.js";
import { createPretendSignIn, testRoutes } from "../src/pretend.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";
import { startApp, startHost } from "../src/server.js";
import { PRESETS } from "../src/shared/dates.js";

async function start(t, admins = new Set([ADMIN]), pick = (senders) => senders) {
  const senders = pick(createFakeSenders({ people: PEOPLE, now: Date.now }));
  const reminders = createReminders({ startOn: true, ledger: openLocalLedger({ now: Date.now }).ledger, db: openDatabase(), now: Date.now, senders, appUrl: "http://localhost:1" });
  const server = await startApp({ reminders, signIn: createPretendSignIn(PEOPLE), admins, clock: {}, port: 0, hostUrl: "http://localhost:1" });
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
  return Object.assign(call, { base, reminders });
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

test("imported letters have their own total", async (t) => {
  const call = await start(t);
  await call("POST", "/api/imported", PEOPLE[0].did);
  const { totals } = (await call("GET", "/api/admin", ADMIN)).body;
  assert.deepEqual([totals.imported, totals.sealed_browser, totals.waiting], [1, 0, 0]);
});

test("link previews are the same everywhere and the image is served", async (t) => {
  const admins = new Set();
  const reminders = { canSend: { dm: true, email: true } };
  const server = await startApp({ reminders, signIn: createPretendSignIn(PEOPLE), admins, clock: {}, port: 0, hostUrl: "http://localhost:1" });
  t.after(() => server.close());
  const base = `http://localhost:${server.address().port}`;
  const html = await (await fetch(base)).text();
  assert.match(html, /property="og:image" content="https:\/\/talksoon\.at\/preview\.png"/);
  const image = await fetch(`${base}/preview.png`);
  assert.equal(image.headers.get("content-type"), "image/png");
  const bytes = Buffer.from(await image.arrayBuffer());
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [1200, 630]);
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

// Sends a request whose body stops partway, runs `meanwhile`, then finishes it.
async function slowly(call, [method, path, did, input], meanwhile) {
  const text = JSON.stringify(input);
  let slow;
  const answer = new Promise((resolve, reject) => {
    slow = request({ port: new URL(call.base).port, host: "localhost", method, path,
      headers: { authorization: `Pretend ${did}`, "content-length": text.length } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    slow.on("error", reject);
  });
  slow.write(text.slice(0, 3));
  await new Promise((resolve) => setTimeout(resolve, 50));
  await meanwhile();
  slow.end(text.slice(3));
  return answer;
}

test("a slow request can't undo a newer off or deletion", async (t) => {
  const did = PEOPLE[0].did;
  const letter = "3kabcdefghij2";
  const when = { letter, opensOn: "2099-01-01", timeZone: "UTC" };
  const on = { on: true };
  const off = { on: false };
  const email = { email: "robin@example.com" };
  for (const [slow, newer, still] of [
    [["PUT", "/api/delivery", did, on], ["DELETE", "/api/me", did], { chosen: false }],
    [["PUT", "/api/email", did, email], ["DELETE", "/api/me", did], { chosen: false, email: null }],
    [["PUT", "/api/delivery", did, on], ["PUT", "/api/delivery", did, off], { delivery: false }],
    [["PUT", "/api/dm", did, on], ["PUT", "/api/dm", did, off], { dm: false }],
    [["PUT", "/api/email", did, email], ["DELETE", "/api/email", did], { email: null }],
  ]) {
    const call = await start(t);
    await call("PUT", "/api/dm", did, on);
    assert.equal(await slowly(call, slow, () => call(...newer)), 409, `${slow[1]} after ${newer[1]}`);
    const now = (await call("GET", "/api/settings", did)).body;
    for (const [name, value] of Object.entries(still)) assert.equal(now[name], value, `${slow[1]}: ${name}`);
  }
  // Delivery turned off, then back on, still outdates a DM choice from before.
  {
    const call = await start(t);
    await call("PUT", "/api/dm", did, off);
    assert.equal(await slowly(call, ["PUT", "/api/dm", did, on], async () => {
      await call("PUT", "/api/delivery", did, off);
      await call("PUT", "/api/delivery", did, on);
    }), 409);
    assert.equal((await call("GET", "/api/settings", did)).body.dm, false);
  }
  // One letter's reminder.
  for (const [slow, newer, left] of [
    [["PUT", "/api/reminder/on", did, { ...when, on: true }], ["PUT", "/api/reminder/on", did, { ...when, on: false }], [true]],
    [["PUT", "/api/reminder", did, when], ["DELETE", "/api/reminder", did, { letter }], []],
    [["PUT", "/api/reminder", did, when], ["DELETE", "/api/reminder/waiting", did, when], []],
  ]) {
    const call = await start(t);
    await call("PUT", "/api/dm", did, on);
    await call("PUT", "/api/reminder", did, when);
    assert.equal(await slowly(call, slow, () => call(...newer)), 409);
    assert.deepEqual((await call("GET", "/api/reminders", did)).body.reminders.map((r) => r.done), left);
  }
});

test("a newer off leaves unrelated, later and other people's requests alone", async (t) => {
  const call = await start(t);
  const [did, , , other] = PEOPLE.map((p) => p.did);
  const on = { on: true };
  const deliveryOff = () => call("PUT", "/api/delivery", did, { on: false });
  // Someone else's.
  assert.equal(await slowly(call, ["PUT", "/api/dm", other, on], deliveryOff), 200);
  // A different setting, and an off.
  assert.equal(await slowly(call, ["PUT", "/api/delivery", did, on], () => call("PUT", "/api/dm", did, { on: false })), 200);
  assert.equal(await slowly(call, ["PUT", "/api/dm", did, { on: false }], deliveryOff), 200);
  // A fresh choice afterwards.
  assert.equal((await call("PUT", "/api/delivery", did, on)).status, 200);
  assert.equal((await call("PUT", "/api/dm", did, on)).status, 200);
  const now = (await call("GET", "/api/settings", did)).body;
  assert.deepEqual([now.delivery, now.dm], [true, true]);
});

test("every icon the page and manifest name is served at the size they say", async (t) => {
  const { base } = await start(t);
  const html = await (await fetch(base)).text();
  const named = [...html.matchAll(/sizes="(\d+)x\d+" href="([^"]+)"/g)].map(([, size, href]) => [href, Number(size)]);
  const manifest = await fetch(`${base}/site.webmanifest`);
  assert.equal(manifest.headers.get("content-type"), "application/manifest+json");
  for (const { src, sizes } of (await manifest.json()).icons) named.push([src, parseInt(sizes)]);
  assert.deepEqual(named.map(([, size]) => size), [16, 32, 48, 180, 192, 512]);
  for (const [href, size] of named) {
    const bytes = Buffer.from(await (await fetch(base + href)).arrayBuffer());
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [size, size], href);
  }
  const ico = await fetch(`${base}/favicon.ico`);
  assert.deepEqual([ico.status, ico.headers.get("content-type")], [200, "image/x-icon"]);
});

test("the look chosen in Settings is applied before the page is drawn", async (t) => {
  const { base } = await start(t);
  const html = await (await fetch(base)).text();
  // A plain script in the head holds up drawing. A module wouldn't.
  assert.ok(html.indexOf('<script src="/start.js"></script>') < html.indexOf("</head>"));
  for (const path of ["/start.js", "/ernest-wave.webp", "/ernest-smile.webp"])
    assert.equal((await fetch(base + path)).status, 200, path);
});

test("browsers without light-dark() get the same colours", async (t) => {
  const { base } = await start(t);
  const css = await (await fetch(`${base}/style.css`)).text();
  const pairs = [...css.matchAll(/(--[\w-]+): light-dark\((#\w+), (#\w+)\);/g)];
  assert.equal(pairs.length, css.match(/: light-dark\(/g).length - 1, "every colour but the one in @supports");
  const fallback = /@supports not \(color: light-dark\(red, red\)\) {([^]*?)\n}/.exec(css)[1];
  const colours = (selector) => {
    const rule = fallback.split("\n").find((line) => line.trim().startsWith(`${selector} {`));
    return [...rule.matchAll(/(--[\w-]+): (#\w+);/g)].map(([, name, colour]) => [name, colour]);
  };
  const light = pairs.map(([, name, colour]) => [name, colour]);
  const dark = pairs.map(([, name, , colour]) => [name, colour]);
  assert.deepEqual(colours(":root"), light);
  assert.deepEqual(colours(':root[data-theme="dark"]'), dark);
  assert.deepEqual(colours(':root:not([data-theme="light"])'), dark);
  assert.match(fallback, /@media \(prefers-color-scheme: dark\) {\s*:root:not/);
});

test("the write page says a letter isn't saved until it's sealed", async (t) => {
  const { base } = await start(t);
  const app = await (await fetch(`${base}/app.js`)).text();
  const page = /async function writePage\([^]*?\n}/.exec(app)[0];
  assert.match(page, /"aria-describedby": "not-saved"/);
  assert.match(page, /id: "not-saved" }, "Not saved until you seal it\."/);
});

test("the home page can be read without running the app", async (t) => {
  const { base } = await start(t);
  const html = await (await fetch(base)).text();
  const home = html.slice(html.indexOf('<main id="home"'), html.indexOf('<main id="main"'));
  for (const words of ["Write to your future self", "How soon is soon?", "Who can read my letters?", "we never see the words"])
    assert.ok(home.includes(words), words);
  assert.ok(html.includes("Dear friend,"));
  // Every stamp and "pick your own date" leads to a choice the write page has.
  const stamps = [...home.matchAll(/#\/write\/(\w+)/g)].map(([, id]) => id);
  assert.deepEqual(stamps, [...PRESETS.map((p) => p.id), "custom"]);
  for (const path of ["/home.css", "/home.js"]) assert.equal((await fetch(base + path)).status, 200, path);
  // Until app.js knows who's signed in, nothing leads to their letters or settings.
  const links = [...html.matchAll(/<a [^>]*href="#\/(letters|settings)[^>]*>/g)];
  assert.equal(links.length, 2);
  for (const [link] of links) assert.match(link, / hidden>$/);
});

test("anyone can read the privacy page, and it's linked from every page and from signing in", async (t) => {
  const { base } = await start(t);
  const html = await (await fetch(`${base}/`)).text();
  const words = /<template id="privacy">([^]*?)<\/template>/.exec(html)[1];
  assert.match(words, /<h1>Privacy and contact<\/h1>/);
  assert.match(words, /Write to hello@talksoon\.at/);
  // Written for the people who read it, so nothing unfinished or for us is left in.
  assert.doesNotMatch(words, /\[|\*\*|<!--/);
  assert.deepEqual([...words.matchAll(/href="([^"]*)"/g)].map(([, link]) => link), ["https://www.cloudflare.com/privacypolicy/"]);
  assert.match(/<footer>[^]*<\/footer>/.exec(html)[0], /<a href="#\/privacy">Privacy and contact<\/a>/);
  const app = await (await fetch(`${base}/app.js`)).text();
  assert.match(/function signInPage\(\)[^]*?\n}/.exec(app)[0], /href: "#\/privacy"/);
  assert.match(/const signInFirst = .*/.exec(app)[0], /"privacy"/);
  assert.match(app, /privacy: privacyPage,/);
});

test("until app.js has loaded, the page says so and how to try again", async (t) => {
  const { base } = await start(t);
  const html = await (await fetch(`${base}/`)).text();
  assert.match(/<main id="main"[^]*?<\/main>/.exec(html)[0], /<p>Loading… If this takes a while, reload the page\.<\/p>/);
});

test("without the made-up parts, there are no test controls and nobody can pretend to be someone", async (t) => {
  const reminders = createReminders({ startOn: true, ledger: openLocalLedger({ now: Date.now }).ledger,
    db: openDatabase(), now: Date.now, senders: createFakeSenders({ people: PEOPLE, now: Date.now }), appUrl: "http://localhost:1" });
  const refuse = () => { throw Object.assign(new Error("Sign in first."), { status: 401 }); };
  const server = await startApp({
    reminders, signIn: { caller: refuse, files: {} }, admins: new Set([PEOPLE[0].did]), clock: { now: Date.now }, port: 0, hostUrl: "http://localhost:1" });
  t.after(() => { server.close(); reminders.close(); });
  const status = async (method, path) =>
    (await fetch(`http://localhost:${server.address().port}${path}`, { method, headers: { authorization: `Pretend ${PEOPLE[0].did}` } })).status;
  for (const route of Object.keys(testRoutes({}))) assert.equal(await status(...route.split(" ")), 404, route);
  assert.equal(await status("GET", "/session.js"), 404);
  assert.equal(await status("GET", "/pretend.js"), 404);
  assert.equal(await status("GET", "/api/settings"), 401);
  assert.equal(await status("GET", "/api/admin"), 404);
});

test("refusing a large request doesn't hold up the next one on the same connection", async (t) => {
  const { base } = await start(t);
  const { host, port } = new URL(base);
  const put = (path, size, headers = "") =>
    `PUT ${path} HTTP/1.1\r\nhost: ${host}\r\n${headers}content-type: application/json\r\ncontent-length: ${size}\r\n\r\n${"x".repeat(size)}`;
  for (const [first, status] of [
    [put("/nothing-here", 2_000_000), 404],
    [put("/api/delivery", 2_000_000), 401],
    [put("/api/delivery", 2_000_000, "origin: https://example.com\r\n"), 403],
    [put("/api/delivery", 5), 401],
  ]) {
    const socket = connect(port, "127.0.0.1");
    let answers = "";
    socket.on("data", (data) => (answers += data));
    socket.write(first);
    socket.write(`GET /style.css HTTP/1.1\r\nhost: ${host}\r\nconnection: close\r\n\r\n`);
    await once(socket, "close", { signal: AbortSignal.timeout(3000) });
    assert.deepEqual(answers.match(/HTTP\/1\.1 \d+/g), [`HTTP/1.1 ${status}`, "HTTP/1.1 200"]);
  }
});

test("a body that's only null is refused, not an error of ours", async (t) => {
  const { base } = await start(t);
  for (const path of ["/api/delivery", "/api/dm", "/api/email"]) {
    const response = await fetch(base + path, {
      method: "PUT", headers: { authorization: `Pretend ${PEOPLE[0].did}`, "content-type": "application/json" }, body: "null" });
    assert.equal(response.status, 400, path);
  }
});

test("the page says which reminders the site can send, and stays as it is when it can send both", async (t) => {
  const file = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  for (const [pick, mark] of [
    [(all) => all, null],
    [() => ({}), ""],
    [({ dm }) => ({ dm }), "dm"],
    [({ email }) => ({ email }), "email"],
  ]) {
    const call = await start(t, undefined, pick);
    for (const path of ["/", "/admin"]) {
      const html = await (await fetch(`${call.base}${path}`)).text();
      assert.equal(html, mark === null ? file : file.replace("<html", `<html data-reminders="${mark}"`));
    }
  }
});

test("a site that can't send refuses DMs and email, and its admin can still add a test letter", async (t) => {
  const call = await start(t, undefined, () => ({}));
  const { did } = PEOPLE[0];
  for (const [path, input] of [["/api/dm", { on: true }], ["/api/email", { email: "robin@example.com" }]]) {
    const { status, body } = await call("PUT", path, did, input);
    assert.deepEqual([status, /can't send/.test(body.message)], [409, true]);
  }
  for (const [method, path, input] of [["PUT", "/api/dm", { on: false }], ["DELETE", "/api/email"], ["PUT", "/api/delivery", { on: false }], ["DELETE", "/api/me"]])
    assert.equal((await call(method, path, did, input)).status, 200);
  assert.equal((await call("POST", "/api/admin/test", ADMIN, { letter: "3kabcdefghij2", timeZone: "UTC" })).status, 200);
  const { body } = await call("GET", "/api/admin", ADMIN);
  assert.deepEqual([body.pretend, body.tests.length], [true, 1]);
  assert.equal((await (await start(t))("GET", "/api/admin", ADMIN)).body.pretend, false);
});

test("until the database and the ledger agree, only our own files are answered", async (t) => {
  const { reminders, base } = await start(t);
  reminders.ready = async () => { throw Object.assign(new Error("Closed"), { status: 503, code: "TryLater" }); };
  for (const path of ["/api/settings", "/api/admin", "/mcp", "/api/nothing"]) assert.equal((await fetch(`${base}${path}`)).status, 503, path);
  for (const path of ["/", "/app.js"]) assert.equal((await fetch(`${base}${path}`)).status, 200, path);
});

test("the page learns how much room is left, and why there was none", async (t) => {
  const call = await start(t);
  const did = PEOPLE[0].did;
  const when = { opensOn: "2099-06-30", timeZone: "UTC" };
  const key = (n) => `3kabcdefgh${[n >> 10, (n >> 5) & 31, n & 31].map((i) => "abcdefghijklmnopqrstuvwxyz234567"[i]).join("")}`;
  await call("PUT", "/api/dm", did, { on: true });
  for (let n = 0; n < 499; n++) await call.reminders.set(did, key(n), when);
  assert.equal((await call("GET", "/api/reminders", did)).body.room, 1);
  await call.reminders.set(did, key(499), when);
  const { status, body } = await call("PUT", "/api/reminder", did, { letter: key(500), ...when });
  assert.deepEqual([status, body.error], [409, "TooManyReminders"]);
  assert.equal((await call("GET", "/api/reminders", did)).body.room, 0);
});

test("requests can be up to 16 KB, and ones to the made-up host can hold a letter", async (t) => {
  const call = await start(t);
  const did = PEOPLE[0].did;
  const MOST = 16 * 1024;
  const sized = (size) => { const empty = JSON.stringify({ on: false, pad: "" }); return JSON.stringify({ on: false, pad: "x".repeat(size - empty.length) }); };
  const headers = { authorization: `Pretend ${did}`, "content-type": "application/json" };
  // In pieces, and without saying how long it is.
  const inPieces = (text) => new ReadableStream({
    start(c) { for (let i = 0; i < text.length; i += 1000) c.enqueue(new TextEncoder().encode(text.slice(i, i + 1000))); c.close(); },
  });
  for (const [size, status] of [[MOST - 1, 200], [MOST, 200], [MOST + 1, 413], [MOST * 3, 413]])
    for (const body of [sized(size), inPieces(sized(size))])
      assert.equal((await fetch(`${call.base}/api/dm`, { method: "PUT", headers, body, duplex: "half" })).status, status, `${size}`);
  // A letter goes to the person's own account, which has a limit of its own.
  const server = await startHost({ host: { call: () => ({}) }, signIn: createPretendSignIn(PEOPLE), origin: call.base, port: 0 });
  t.after(() => server.close());
  const host = `http://localhost:${server.address().port}`;
  for (const [size, status] of [[MOST * 3, 200], [1_000_001, 413]])
    assert.equal((await fetch(`${host}/xrpc/com.atproto.repo.applyWrites`, { method: "POST", headers, body: sized(size) })).status, status, `${size}`);
});
