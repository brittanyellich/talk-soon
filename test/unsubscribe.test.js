import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createEmailSender } from "../src/email-sender.js";
import { createApp } from "../src/handler.js";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { PEOPLE } from "../src/people.js";
import { createPretendSignIn } from "../src/pretend.js";
import { createReminders } from "../src/reminders.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const SITE = "https://talksoon.at";
const ADDRESS = "robin@example.com";
const [robin, sam] = PEOPLE.map((p) => p.did);
const ONE_CLICK = "List-Unsubscribe=One-Click";
const FORM = "application/x-www-form-urlencoded";
const MADE_UP = "A".repeat(43);

// The whole app, with a made-up Cloudflare.
function setup({ appUrl = SITE, emailsPerDay, dm } = {}) {
  const s = { now: Date.parse("2027-01-04T20:00:00Z"), sent: [], log: [], letters: 0 };
  const now = () => s.now;
  s.db = openDatabase();
  s.ledger = openLocalLedger({ now }).ledger;
  const binding = { send: async (message) => { s.sent.push(message); return { messageId: "made-up" }; } };
  s.open = () => {
    s.reminders = createReminders({
    startOn: true,
      db: s.db, now, ledger: s.ledger, appUrl, canReach: () => true, keyed: (label, value) => createHash("sha256").update(`${label} ${value}`).digest("hex"),
      log: (line) => s.log.push(line), emailsPerDay,
      senders: { dm, email: createEmailSender({ binding, allowed: () => true }) },
    });
    s.handle = createApp({
      reminders: s.reminders, signIn: { ...createPretendSignIn(PEOPLE), origin: appUrl }, admins: new Set(), clock: { now }, hostUrl: "https://host.test",
      read: (file) => readFile(new URL(`../${file}`, import.meta.url)), allows: () => true, log: (line) => s.log.push(line) });
  };
  s.open();
  s.send = async (method, path, { headers, body, host = new URL(appUrl).host } = {}) => {
    const res = await s.handle(new Request(`${appUrl}${path}`, { method, headers: { host, ...headers }, body, ...(body && { duplex: "half" }) }), [new URL(appUrl).host]);
    return { status: res.status, headers: Object.fromEntries(res.headers), text: await res.text() };
  };
  s.click = (token, { headers, body = ONE_CLICK, ...more } = {}) =>
    s.send("POST", `/unsubscribe?t=${token}`, { headers: { "content-type": FORM, ...headers }, body, ...more });
  s.confirm = async (did, address) => {
    await s.reminders.setEmail(did, address);
    s.reminders.confirmEmail(s.sent.at(-1).text.match(/#\/confirm\/(\S+)/)[1]);
  };
  // Sends a reminder, and gives the token in it.
  s.remind = async (did) => {
    const letter = `3kabcdefghij${"234567abcdefg"[s.letters++]}`;
    await s.reminders.addTest(did, letter, "UTC");
    s.now += DAY;
    await s.reminders.tick();
    const message = s.sent.find((m) => m.text.includes(letter));
    return { message, token: message.text.match(/\/unsubscribe\?t=(\S+)/)[1] };
  };
  s.saved = () => JSON.stringify(s.db.all("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").map(({ name }) => [name, s.db.all(`SELECT * FROM ${name}`)]));
  s.address = (did) => s.reminders.settings(did).email;
  s.token = (did) => s.db.get("SELECT unsubscribe FROM people WHERE did = ?", did)?.unsubscribe ?? null;
  return s;
}
const ready = async (options) => {
  const s = setup(options);
  await s.confirm(robin, ADDRESS);
  return { s, ...(await s.remind(robin)) };
};
const DONE = [200, /You're unsubscribed/];
const GONE = [410, /This link isn't in use any more[^]*Sign in to see where your reminders go\./];
const NOT_NOW = [503, /didn't work just now[^]*Try again/];
const gives = ({ status, text }, [expected, words]) => {
  assert.equal(status, expected);
  assert.match(text, words);
};

test("the link is private, says nothing, and is the same in every reminder to an address", async () => {
  const { s, token, message } = await ready();
  assert.match(token, /^[\w-]{43}$/);
  const url = `${SITE}/unsubscribe?t=${token}`;
  assert.deepEqual(message.headers, { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": ONE_CLICK });
  assert.ok(message.html.includes(`href="${url.replace("&", "&#38;")}"`) || message.html.includes(url));
  assert.equal((await s.remind(robin)).token, token);
  await s.confirm(sam, "sam@example.com");
  assert.notEqual((await s.remind(sam)).token, token);
  // Only reminders have one.
  for (const m of s.sent.filter((m) => /Confirm/.test(m.subject))) assert.ok(!m.headers && !m.text.includes("unsubscribe?"));
});

test("an address gets its link when it's confirmed, before any reminder", async () => {
  const s = setup();
  await s.reminders.setEmail(robin, ADDRESS);
  const confirmation = s.sent.at(-1).text;
  assert.equal(s.token(robin), null);
  s.reminders.confirmEmail(confirmation.match(/#\/confirm\/(\S+)/)[1]);
  const token = s.token(robin);
  assert.match(token, /^[\w-]{43}$/);
  assert.ok(!confirmation.includes(token));
  s.open();
  assert.equal((await s.remind(robin)).token, token);
  // A new address gets a new one, but only once it's confirmed too.
  await s.reminders.setEmail(robin, "new@example.com");
  assert.equal(s.token(robin), null);
  s.reminders.confirmEmail(s.sent.at(-1).text.match(/#\/confirm\/(\S+)/)[1]);
  assert.match(s.token(robin), /^[\w-]{43}$/);
  assert.notEqual(s.token(robin), token);
  gives(await s.click(token), GONE);
  assert.equal(s.address(robin), "new@example.com");
});

test("addresses confirmed before that get a link once, when the site starts", async () => {
  const s = setup();
  await s.confirm(robin, ADDRESS);
  await s.confirm(sam, "sam@example.com");
  const kept = s.token(sam);
  const kit = "did:plc:kkkkkkkkkkkkkkkkkkkkkkkk";
  await s.reminders.setEmail(kit, "kit@example.com"); // Not confirmed.
  s.db.run("UPDATE people SET unsubscribe = NULL WHERE did = ?", robin);
  s.open();
  const token = s.token(robin);
  assert.match(token, /^[\w-]{43}$/);
  assert.deepEqual([s.token(sam), s.token(kit)], [kept, null]);
  s.open();
  assert.equal(s.token(robin), token);
  gives(await s.click(token), DONE);
  assert.deepEqual([s.address(robin), s.token(robin)], [null, null]);
});

test("on this computer there's a link but no header, which has to be https", async () => {
  const { s, message, token } = await ready({ appUrl: "http://localhost:1" });
  assert.ok(!("headers" in message));
  gives(await s.click(token), DONE);
});

test("using the link removes only that address", async () => {
  const { s, token } = await ready();
  await s.confirm(sam, "sam@example.com");
  const other = (await s.remind(sam)).token;
  const before = s.reminders.settings(robin);
  gives(await s.click(token), DONE);
  assert.deepEqual(s.reminders.settings(robin), { ...before, email: null, emailConfirmed: false });
  assert.equal(s.address(sam), "sam@example.com");
  assert.ok(!s.saved().includes(ADDRESS) && !s.saved().includes(token));
  gives(await s.click(token), GONE);
  gives(await s.click(other), DONE);
  // For good.
  s.open();
  await s.reminders.settleChanges();
  assert.equal(s.address(robin), null);
});

test("opening the link changes nothing, and the page is the same for every link", async () => {
  const { s, token } = await ready();
  const before = s.saved();
  const pages = [];
  for (const path of [`/unsubscribe?t=${token}`, `/unsubscribe?t=${MADE_UP}`, "/unsubscribe", "/unsubscribe?t=", `/unsubscribe?t=${token}&t=x&${ONE_CLICK}`, "/unsubscribe?t=<script>"])
    pages.push(await s.send("GET", path, { headers: { cookie: "session=made-up", authorization: `Pretend ${robin}` } }));
  for (const page of pages) assert.deepEqual(page, pages[0]);
  assert.equal(s.saved(), before);
  const [{ status, headers, text }] = pages;
  assert.equal(status, 200);
  assert.equal(headers["cache-control"], "no-store");
  assert.equal(headers["referrer-policy"], "no-referrer");
  assert.equal(headers["x-content-type-options"], "nosniff");
  assert.ok(!("set-cookie" in headers));
  const policy = headers["content-security-policy"];
  for (const rule of ["default-src 'none'", "form-action 'self'", "frame-ancestors 'none'", "base-uri 'none'"]) assert.ok(policy.split("; ").includes(rule), rule);
  // The page's own style is the only thing allowed.
  const style = createHash("sha256").update(text.match(/<style>([^]*)<\/style>/)[1]).digest("base64");
  assert.ok(policy.includes(`style-src 'sha256-${style}'`));
  assert.doesNotMatch(text, /<script|<img|<link|<a |style=|src=|https?:|@/i);
  assert.equal(text.match(/<form/g).length, 1);
  assert.equal(text.match(/<button/g).length, 1);
  // No other method does anything.
  for (const method of ["PUT", "DELETE", "PATCH"]) assert.equal((await s.send(method, `/unsubscribe?t=${token}`, { body: ONE_CLICK, headers: { "content-type": FORM } })).status, 405);
  assert.equal(s.saved(), before);
});

test("both kinds of form work, and nothing else does", async () => {
  const multipart = (value = "One-Click") => ({
    headers: { "content-type": "multipart/form-data; boundary=made-up" },
    body: `--made-up\r\nContent-Disposition: form-data; name="List-Unsubscribe"\r\n\r\n${value}\r\n--made-up--\r\n` });
  for (const good of [{}, multipart(), { headers: { "content-type": `${FORM}; charset=utf-8` } }, { headers: { "content-type": FORM.toUpperCase() } }]) {
    const { s, token } = await ready();
    gives(await s.click(token, good), DONE);
  }
  const { s, token } = await ready();
  const before = s.saved();
  for (const bad of [{ body: "" }, { body: "a=b" }, { body: "List-Unsubscribe=no" }, multipart("no"),
    { headers: { "content-type": "text/plain" } }, { headers: { "content-type": "application/json" }, body: '{"List-Unsubscribe":"One-Click"}' },
    { headers: { "content-type": "multipart/form-data" } }, { ...multipart(), body: "not a form" },
    { body: `${ONE_CLICK}&x=${"x".repeat(10_000)}` }]) {
    const { status, headers } = await s.click(token, bad);
    assert.equal(status, 400);
    assert.ok(!("location" in headers));
  }
  assert.equal(s.saved(), before);
});

test("it never reads a cookie or a sign-in, and never redirects", async () => {
  const { s, token } = await ready();
  for (const headers of [{ cookie: "session=made-up" }, { authorization: `Pretend ${robin}` }]) gives(await s.click(MADE_UP, { headers }), GONE);
  assert.equal(s.address(robin), ADDRESS);
  // Signed in as someone else makes no difference either.
  const answer = await s.click(token, { headers: { authorization: `Pretend ${sam}` } });
  gives(answer, DONE);
  assert.ok(!("location" in answer.headers) && !("set-cookie" in answer.headers));
  assert.equal(s.address(robin), null);
});

test("only using the link skips the check on where a request comes from", async () => {
  const elsewhere = ["null", "https://mail.example", "http://talksoon.at"];
  for (const origin of elsewhere) {
    const { s, token } = await ready();
    const headers = { origin, "content-type": FORM };
    for (const [method, path] of [["GET", "/unsubscribe"], ["PUT", "/unsubscribe?x"], ["DELETE", "/unsubscribe"], ["PATCH", "/unsubscribe"],
      ["POST", "/unsubscribe/"], ["POST", "/Unsubscribe"], ["POST", "//unsubscribe"], ["POST", "/unsubscribe/x"], ["POST", "/%75nsubscribe"], ["POST", "/"], ["POST", "/mcp"]])
      assert.equal((await s.send(method, `${path}${path.includes("?") ? "&" : "?"}t=${token}`, { headers, ...(method !== "GET" && { body: ONE_CLICK }) })).status, 403, `${method} ${path}`);
    // Every address the app answers under /api/.
    const code = await readFile(new URL("../src/handler.js", import.meta.url), "utf8");
    const routes = [...code.matchAll(/"(GET|POST|PUT|DELETE) (\/api\/[\w/-]+)"/g)];
    assert.ok(routes.length > 15);
    for (const [, method, path] of routes) assert.equal((await s.send(method, path, { headers, ...(method !== "GET" && { body: ONE_CLICK }) })).status, 403, `${method} ${path}`);
    // The address of the site itself is always checked.
    assert.equal((await s.click(token, { headers, host: "other.example" })).status, 403);
    assert.equal(s.address(robin), ADDRESS);
    gives(await s.click(token, { headers }), DONE);
  }
});

test("a link that never worked and one that stopped get the same answer", async () => {
  const { s, token } = await ready();
  await s.reminders.removeEmail(robin);
  const answers = [];
  for (const t of [token, MADE_UP, "", "x", "x".repeat(5000), "%00", "' OR 1=1 --"]) answers.push(await s.click(t));
  for (const answer of answers) assert.deepEqual(answer, answers[0]);
  gives(answers[0], GONE);
});

test("the link stops working whenever the address goes", async () => {
  const ways = {
    "changed": (s) => s.reminders.setEmail(robin, "new@example.com"),
    "changed and confirmed": (s) => s.confirm(robin, "new@example.com"),
    "removed": (s) => s.reminders.removeEmail(robin),
    "account deleted": (s) => s.reminders.forget(robin),
    "deleted and added again": async (s) => {
      await s.reminders.forget(robin);
      await s.confirm(robin, ADDRESS);
    },
    // An interrupted change: the ledger has it, but it isn't here.
    "removed by the daily job": async (s) => {
      const { record } = s.ledger;
      s.ledger.record = async (input) => { await record(input); throw new Error("made-up"); };
      await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), { status: 503 });
      s.ledger.record = record;
      assert.equal(s.address(robin), ADDRESS);
      s.now += HOUR;
      await s.reminders.settleChanges();
      assert.equal(s.address(robin), null);
    },
    // Never expected, since only a confirmed address gets a link.
    "unconfirmed and expired": async (s) => {
      s.db.run("UPDATE people SET confirmed = 0, token = 'x', token_ends = ? WHERE did = ?", s.now - 1, robin);
      await s.reminders.tick();
      assert.equal(s.address(robin), null);
    },
  };
  for (const [what, go] of Object.entries(ways)) {
    const { s, token } = await ready();
    await go(s);
    // An address that's confirmed after that has its own link.
    if (["changed and confirmed", "deleted and added again"].includes(what)) {
      assert.match(s.token(robin), /^[\w-]{43}$/, what);
      assert.notEqual(s.token(robin), token, what);
    } else assert.equal(s.token(robin), null, what);
    const address = s.address(robin);
    gives(await s.click(token), GONE);
    assert.equal(s.address(robin), address, what);
    // A new address gets a new link.
    if (s.reminders.settings(robin).emailConfirmed) assert.notEqual((await s.remind(robin)).token, token);
  }
});

test("it only says it worked once the ledger has agreed and the address is gone", async () => {
  // The ledger is down before or after saving it.
  for (const saves of [false, true]) {
    const { s, token } = await ready();
    const { record } = s.ledger;
    s.ledger.record = async (input) => {
      if (saves) await record(input);
      throw new Error(`made-up ${token}`);
    };
    const answer = await s.click(token);
    gives(answer, NOT_NOW);
    assert.equal(answer.headers["retry-after"], "60");
    assert.equal(s.address(robin), ADDRESS);
    s.ledger.record = record;
    gives(await s.click(token), DONE);
    assert.equal(s.address(robin), null);
    assert.ok(!s.log.join().includes(token) && !s.log.join().includes(ADDRESS) && !s.log.join().includes(robin));
  }
  // The database here fails after the ledger agreed.
  const { s, token } = await ready();
  s.db.exec("CREATE TRIGGER stuck BEFORE UPDATE OF email ON people BEGIN SELECT RAISE(ABORT, 'made-up'); END");
  gives(await s.click(token), NOT_NOW);
  assert.ok(s.log.some((line) => line.startsWith("unsubscribe failed")) && !s.log.join().includes("made-up"));
  s.db.exec("DROP TRIGGER stuck");
  gives(await s.click(token), DONE);
  // Something newer won, but the address is still here.
  const other = await ready();
  other.s.ledger.record = async () => ({ saved: false });
  gives(await other.s.click(other.token), NOT_NOW);
});

test("while the site is closed after a restore, no link says it worked or that it's gone", async () => {
  for (const state of [{ restore: 2, restoring: false }, { restore: 2, restoring: true }]) {
    const { s, token } = await ready();
    s.ledger.state = async () => state;
    s.open();
    const before = s.saved();
    for (const t of [token, MADE_UP]) gives(await s.click(t), NOT_NOW);
    assert.equal(s.saved(), before);
  }
  // Closed while it was running.
  const { s, token } = await ready();
  s.ledger.record = async () => ({ restore: 2 });
  gives(await s.click(token), NOT_NOW);
  assert.equal(s.address(robin), ADDRESS);
  // A new, empty database, with the old ledger.
  const lost = await ready();
  lost.s.ledger.state = async () => ({ restore: 2, restoring: false });
  lost.s.db = openDatabase();
  lost.s.open();
  gives(await lost.s.click(lost.token), NOT_NOW);
});

test("two clicks at once both work", async () => {
  const { s, token } = await ready();
  assert.deepEqual(await Promise.all([s.reminders.unsubscribe(token), s.reminders.unsubscribe(token)]), [true, true]);
  assert.equal(s.address(robin), null);
});

test("an old link leaves an address that's added at the same moment", async () => {
  const { s, token } = await ready();
  const { get } = s.db;
  s.db.get = (sql, ...rest) => {
    if (sql.startsWith("UPDATE office SET count")) s.db.run("UPDATE people SET email = 'new@example.com', unsubscribe = NULL WHERE did = ?", robin);
    return get(sql, ...rest);
  };
  assert.equal(await s.reminders.unsubscribe(token), true);
  assert.equal(s.address(robin), "new@example.com");
});

test("a request to change the address that's still arriving is stopped", async () => {
  const { s, token } = await ready();
  await s.reminders.during(robin, async ({ stopped }) => {
    await s.reminders.unsubscribe(token);
    assert.ok(stopped.has("email"));
  });
});

test("when the site has no confirmations left, it says DMs still work if they do", async () => {
  for (const [dm, words] of [[undefined, /for now\. Try again in 24 hours\.$/], [{ send: async () => {}, find: async () => false }, /Bluesky DMs still work\.$/]]) {
    const s = setup({ emailsPerDay: 2, dm });
    await s.reminders.setEmail(sam, "sam@example.com");
    await assert.rejects(s.reminders.setEmail(robin, ADDRESS), { status: 429, message: words });
  }
});

test("no confirmation goes out for an address change that someone unsubscribes from meanwhile", async () => {
  const { s, token } = await ready();
  const before = s.sent.length;
  const { record } = s.ledger;
  s.ledger.record = async (input) => {
    s.ledger.record = record;
    gives(await s.click(token), DONE);
    return record(input);
  };
  await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), { status: 409 });
  assert.equal(s.address(robin), null);
  assert.ok(s.sent.slice(before).every((m) => m.to !== "new@example.com"));
});

test("a confirmation over the limit changes nothing, and never reaches the ledger", async () => {
  const s = setup();
  for (const address of ["a@example.com", "b@example.com", ADDRESS]) await s.confirm(robin, address);
  const { record } = s.ledger;
  s.ledger.record = async (input) => assert.fail(`asked about ${input.kind}`);
  const before = s.sent.length;
  await assert.rejects(s.reminders.setEmail(robin, "d@example.com"), { status: 429, code: "TooManyTries" });
  // What's refused for free isn't counted.
  await assert.rejects(s.reminders.setEmail(sam, "not an address"), { status: 400 });
  assert.equal(s.db.get("SELECT count(*) AS n FROM confirmation_emails WHERE person <> ''").n, 3);
  s.ledger.record = record;
  assert.deepEqual([s.address(robin), s.reminders.settings(robin).emailConfirmed, s.sent.length], [ADDRESS, true, before]);
  // Starting again or deleting the account doesn't reset it.
  await s.reminders.forget(robin);
  s.open();
  await assert.rejects(s.reminders.setEmail(robin, "d@example.com"), { status: 429 });
  // The counts hold nobody's account or address, and go after a day.
  const rows = () => s.db.all("SELECT * FROM confirmation_emails");
  assert.ok(!/did:|@/.test(JSON.stringify(rows())));
  s.now += DAY;
  await s.reminders.tick();
  assert.equal(rows().length, 0);
});

test("a change that's refused doesn't stop a reminder that's on its way", async () => {
  const s = setup();
  for (const address of ["a@example.com", "b@example.com", ADDRESS]) await s.confirm(robin, address);
  const letter = "3kabcdefghij2";
  await s.reminders.addTest(robin, letter, "UTC");
  s.now += 6 * 60_000;
  const { claim } = s.ledger;
  let refused = 0;
  s.ledger.claim = async (input) => {
    await assert.rejects(s.reminders.setEmail(robin, "d@example.com"), { status: 429 });
    refused++;
    return claim(input);
  };
  await s.reminders.tick();
  await s.reminders.tick();
  assert.equal(refused, 1);
  assert.deepEqual(s.sent.filter((m) => m.text.includes(letter)).map((m) => m.to), [ADDRESS]);
  assert.equal(s.reminders.tests(robin)[0].deliveries[0].status, "sent");
  assert.equal(s.address(robin), ADDRESS);
});

test("a change that's allowed stops a reminder that's on its way, before the ledger answers", async () => {
  const s = setup();
  await s.confirm(robin, ADDRESS);
  s.db.run("INSERT INTO deliveries (did, letter, channel, status, next_try, attempt) VALUES (?, '3kabcdefghij2', 'email', 'sending', ?, 'made-up')", robin, s.now + DAY);
  s.ledger.record = async () => { throw new Error("made-up"); };
  await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), { status: 503 });
  assert.equal(s.db.get("SELECT status FROM deliveries").status, "stopping");
});

test("a real site needs a key for the limits", () => {
  const email = createEmailSender({ binding: { send() {} }, allowed: () => true });
  const make = (appUrl, senders = { email }) => createReminders({
    startOn: true,
    db: openDatabase(), now: Date.now, ledger: openLocalLedger({ now: Date.now }).ledger, appUrl,
    senders });
  assert.throws(() => make(SITE), /needs a key/);
  assert.throws(() => make(SITE, { dm: {} }), /needs a key/);
  make(SITE, {});
  make("http://localhost:1");
});
