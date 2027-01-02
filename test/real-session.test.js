import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { build } from "esbuild";
import { createFakeHost } from "../src/fake-host.js";
import { createLetters } from "../src/shared/letters.js";
import { SERVICE, scopeFor } from "../src/shared/permissions.js";

// The page's side of real sign-in, run here with a made-up browser and a
// made-up sign-in library, so each answer can be as slow as a test needs.
const library = `
  export class TokenInvalidError extends Error {}
  export class TokenRefreshError extends Error {}
  export class TokenRevokedError extends Error {}
  export const BrowserOAuthClient = { load: async () => globalThis.library(TokenRefreshError) };`;
const { outputFiles } = await build({
  entryPoints: ["public/real-session.js"], bundle: true, format: "esm", write: false,
  plugins: [{
    name: "made-up-library",
    setup(b) {
      b.onResolve({ filter: /^@atproto\/oauth-client-browser$/ }, () => ({ path: "library", namespace: "made-up" }));
      b.onLoad({ filter: /.*/, namespace: "made-up" }, () => ({ contents: library }));
    },
  }],
});
const { createSession } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

const ALL = scopeFor(SERVICE).split(" ");
const PARTLY = ALL.filter((scope) => !scope.includes("at.talksoon.letter")).join(" ");

function browser(t) {
  const kept = new Map();
  const channels = [];
  const slow = {}; // How long each person's sign-in takes to come back.
  const wrong = {}; // "over" if their host has ended it, "busy" if it isn't answering.
  const b = { slow, wrong, arriving: null, scope: PARTLY, refused: null, asked: [], ended: [], writing: false, client: "made-up", host: null, kept: 0, notes: [] };
  const oauth = (did) => ({
    did,
    fetchHandler: async (...request) => b.host ? b.host(did, ...request) : Response.json({ letters: did }),
    getTokenSet: async () => ({ refresh_token: `refresh-${did}` }),
    getTokenInfo: async () => ({ scope: b.scope }),
    server: { revoke: async (token) => { b.ended.push(token); } },
    signOut: async () => {},
  });
  Object.assign(globalThis, {
    localStorage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) },
    location: { hash: "#/letters" },
    history: { replaceState() {} },
    fetch: async (path) => b.asked.push(path) && Response.json({ did: "robin", clientId: b.client, service: "made-up", local: true }),
    library: (Ended) => ({
      readCallbackParams: () => b.arriving,
      initCallback: async () => {
        await wait(50);
        if (b.refused) throw b.refused;
        return { session: oauth(b.arriving), state: "#/letters" };
      },
      async restore(did) {
        const what = wrong[did]; // As it was when this began.
        await wait(slow[did] ?? 0);
        if (what) throw what === "over" ? new Ended() : new Error("No answer");
        return oauth(did);
      },
      revoke: async () => {},
      signIn: async () => { throw b.refused; },
    }),
  });
  const tab = new BroadcastChannel("talksoon.sign-in");
  const Channel = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = class extends Channel {
    constructor(name) {
      super(name);
      channels.push(this);
    }
  };
  t.after(() => {
    globalThis.BroadcastChannel = Channel;
    for (const channel of [tab, ...channels]) channel.close();
  });
  let id = 0;
  return Object.assign(b, {
    remembered: () => JSON.parse(kept.get("talksoon.person") ?? "null")?.id,
    open: () => createSession({ el: () => ({ value: "robin.example.com" }), render() {}, changed: (note) => b.notes.push(note), keepWriting: () => b.writing && ++b.kept }),
    closeTabs: () => channels.splice(0).forEach((channel) => channel.close()),
    // In another tab.
    signIn(did) {
      kept.set("talksoon.person", JSON.stringify({ did, name: did, id: `${did}-${++id}`, client: b.client }));
      tab.postMessage("in");
    },
    signOut() {
      kept.clear();
      tab.postMessage("out");
    },
  });
}
async function shows(session, did) {
  const person = session.connect();
  assert.equal(person.did, did);
  if (did) assert.deepEqual(await person.host("GET", "list", {}), { letters: did });
}

test("signing out in another tab while this one is still loading", async (t) => {
  const b = browser(t);
  b.signIn("robin");
  b.slow.robin = 100;
  const opening = b.open();
  await wait(30);
  b.signOut();
  const session = await opening;
  await shows(session, null);
  await wait(150);
  await shows(session, null);
});

test("someone else signing in while this tab is still loading", async (t) => {
  const b = browser(t);
  b.signIn("robin");
  b.slow.robin = 100;
  const opening = b.open();
  await wait(30);
  b.signIn("sam");
  await shows(await opening, "sam");
});

test("signing in and straight out again in another tab", async (t) => {
  const b = browser(t);
  const session = await b.open();
  b.slow.robin = 100;
  b.signIn("robin");
  await wait(30);
  b.signOut();
  await wait(200);
  await shows(session, null);
});

test("two people signing in, one after the other, and the first is slower", async (t) => {
  const b = browser(t);
  const session = await b.open();
  Object.assign(b.slow, { robin: 150, sam: 5 });
  b.signIn("robin");
  await wait(30);
  b.signIn("sam");
  await wait(250);
  await shows(session, "sam");
});

for (const what of ["over", "busy"]) {
  test(`an older sign-in that's ${what} doesn't undo a newer one`, async (t) => {
    const b = browser(t);
    const session = await b.open();
    for (const next of ["sam", "robin"]) { // Someone else, then the same person again.
      b.slow.robin = 100;
      b.wrong.robin = what;
      b.signIn("robin");
      await wait(30);
      b.slow.robin = 0;
      delete b.wrong.robin;
      b.signIn(next);
      await wait(150);
      await shows(session, next);
      assert.ok(!b.notes.some(Boolean));
      // And it's still there after a reload.
      await shows(await b.open(), next);
      b.signOut();
      await wait(30);
    }
  });

  test(`signing out while a sign-in that's ${what} is being checked says nothing about it`, async (t) => {
    const b = browser(t);
    b.slow.robin = 100;
    b.wrong.robin = what;
    b.signIn("robin");
    const opening = b.open();
    await wait(30);
    b.signOut();
    const session = await opening;
    await shows(session, null);
    assert.equal(session.note, "");
    b.signIn("robin");
    await wait(30);
    b.signOut();
    await wait(150);
    await shows(session, null);
    assert.ok(!b.notes.some(Boolean));
  });

  test(`the same, while this tab is still loading and it's ${what}`, async (t) => {
    const b = browser(t);
    b.slow.robin = 100;
    b.wrong.robin = what;
    b.signIn("robin");
    const opening = b.open();
    await wait(30);
    delete b.wrong.robin;
    b.signIn("robin");
    const session = await opening;
    await shows(session, "robin");
    assert.equal(session.note, "");
  });
}

for (const [what, note] of [["over", /has ended/], ["busy", /couldn't reach your account host/]]) {
  test(`signing in again in another tab, but that sign-in is ${what}`, async (t) => {
    const b = browser(t);
    b.signIn("robin");
    const session = await b.open();
    const before = session.connect();
    assert.equal(before.did, "robin");
    b.wrong.robin = what;
    b.signIn("robin");
    await wait(30);
    // Nobody looks signed in, and the old sign-in can't be used.
    await shows(session, null);
    assert.match(b.notes.at(-1), note);
    await assert.rejects(before.host("GET", "list", {}));
    // One that may still be fine is there to try again.
    assert.equal(b.remembered(), what === "busy" ? "robin-2" : undefined);
    delete b.wrong.robin;
    await shows(await b.open(), what === "busy" ? "robin" : null);
  });

  test(`the same while they're writing: the letter stays, but nothing goes out (${what})`, async (t) => {
    const b = browser(t);
    b.signIn("robin");
    const session = await b.open();
    const before = session.connect();
    b.writing = true;
    b.wrong.robin = what;
    const said = b.notes.length;
    b.signIn("robin");
    await wait(30);
    assert.equal(b.notes.length, said); // The page wasn't cleared.
    assert.equal(b.kept, 1); // It says why, and what to do.
    assert.equal(b.remembered(), what === "busy" ? "robin-2" : undefined);
    before.check();
    await assert.rejects(before.host("GET", "list", {}), { code: "SignInEnded" });
    await assert.rejects(before.api("GET", "/api/settings"), { code: "SignInEnded" });
    // Signing in once more brings them back.
    delete b.wrong.robin;
    b.signIn("robin");
    await wait(30);
    await shows(session, "robin");
  });

  test(`the same while they're writing, then they leave or someone else signs in (${what})`, async (t) => {
    const b = browser(t);
    b.writing = true;
    for (const next of [null, "sam"]) {
      b.signIn("robin");
      const session = await b.open();
      b.wrong.robin = what;
      b.signIn("robin");
      await wait(30);
      const kept = session.connect();
      if (next) b.signIn(next);
      else session.drop();
      await wait(30);
      await shows(session, next);
      assert.throws(kept.check, { code: "PersonChanged" });
      delete b.wrong.robin;
      b.signOut();
      await wait(30);
    }
  });
}

test("an unsealed letter is only saved while they're signed in, whichever tab that ends in", async (t) => {
  const b = browser(t);
  b.writing = true;
  b.signIn("robin");
  const session = await b.open();
  const robin = session.connect();
  assert.equal(robin.mayKeep(), true);
  // Signed out in another tab. This one hasn't heard yet.
  b.signOut();
  assert.equal(robin.mayKeep(), false);
  await wait(50);
  assert.equal(session.connect().mayKeep(), false, "nobody is signed in");
  b.signIn("robin");
  await wait(50);
  const again = session.connect();
  assert.equal(again.mayKeep(), true);
  assert.equal(robin.mayKeep(), false, "the old page stays stopped");
  // Their host ends it while they're writing.
  b.wrong.robin = "over";
  b.signIn("robin");
  assert.equal(again.mayKeep(), false);
  await wait(50);
  assert.equal(b.kept, 1);
  assert.equal(session.connect().mayKeep(), false);
  b.wrong.robin = null;
  b.signIn("sam");
  await wait(50);
  assert.equal(session.connect().mayKeep(), true);
  assert.equal(again.mayKeep(), false);
});

test("a host that isn't answering doesn't sign anyone out", async (t) => {
  const b = browser(t);
  b.wrong.robin = "busy";
  b.signIn("robin");
  assert.match((await b.open()).note, /couldn't reach your account host/);
  delete b.wrong.robin;
  await shows(await b.open(), "robin");
});

test("a sign-in that fails says who's still signed in, if anyone", async (t) => {
  const b = browser(t);
  b.arriving = "robin";
  const alone = await b.open();
  await shows(alone, null);
  assert.match(alone.note, /needs all of those permissions/);

  const opening = b.open();
  await wait(20);
  b.signIn("sam");
  const session = await opening;
  await shows(session, "sam");
  assert.equal(session.note, "That sign-in didn't finish. You're signed in as sam.");
});

test("a page whose account was deleted somewhere else is signed out, and doesn't sign in again by itself", async (t) => {
  for (const [error, ends] of [["SignInEnded", true], ["SignInAgain", false]]) {
    const b = browser(t);
    b.signIn("robin");
    const session = await b.open();
    const asked = [];
    globalThis.fetch = async (path, { body }) => {
      if (path === "/api/session") asked.push(JSON.parse(body).again);
      return Response.json({ error: path === "/api/session" ? error : "SignInAgain", message: "Sign in again." }, { status: 401 });
    };
    await assert.rejects(session.connect().api("GET", "/api/settings"), ends ? /not signed in as the same person/ : /Sign in again/);
    assert.deepEqual(asked, [true]);
    assert.equal(session.connect().did, ends ? null : "robin");
    assert.deepEqual(b.notes, ends ? ["Your sign-in has ended. Sign in again."] : []);
    assert.deepEqual(b.ended, ends ? ["refresh-robin"] : [], "the sign-in is ended at the host too");
  }
});

test("someone who can't sign in is told why, and their sign-in is ended at the host too", async (t) => {
  const b = browser(t);
  Object.assign(b, { arriving: "robin", scope: scopeFor("made-up") });
  const { fetch } = globalThis;
  const message = "Talk Soon isn't taking new people right now.";
  globalThis.fetch = async (path, init) => {
    const answer = await fetch(path, init);
    return path === "/api/session" ? Response.json({ error: "NotOpen", message }, { status: 403 }) : answer;
  };
  const session = await b.open();
  await shows(session, null);
  assert.equal(session.note, message);
  assert.deepEqual([b.asked, b.ended, b.remembered()], [["/api/sign-in", "/api/session"], ["refresh-robin"], undefined]);
});

const NO_SPACES = /not signed in. Nothing was saved or sent.*may not support private Spaces yet/;

test("coming back from a host without Spaces says so, and doesn't sign them in", async (t) => {
  const b = browser(t);
  b.arriving = "robin";
  // What a host gives when it leaves out every permission it doesn't know.
  for (const scope of [ALL.filter((s) => !s.startsWith("space:")).join(" "), "atproto"]) {
    b.scope = scope;
    b.asked.length = b.ended.length = 0;
    const session = await b.open();
    await shows(session, null);
    assert.match(session.note, NO_SPACES);
    assert.deepEqual(b.asked, ["/api/sign-in"]); // Our server never hears who it was.
    assert.equal(b.remembered(), undefined);
    assert.deepEqual(b.ended, ["refresh-robin"], "the sign-in is ended at the host too");
  }
  b.refused = Object.assign(new Error("No"), { params: new URLSearchParams({ error: "invalid_scope" }) });
  assert.match((await b.open()).note, NO_SPACES);
});

test("coming back after any other trouble doesn't blame Spaces", async (t) => {
  const b = browser(t);
  b.arriving = "robin";
  for (const error of ["access_denied", "server_error", "temporarily_unavailable"]) {
    b.refused = Object.assign(new Error("No"), { params: new URLSearchParams({ error }) });
    assert.doesNotMatch((await b.open()).note, /Spaces/);
  }
  b.refused = null;
  assert.match((await b.open()).note, /needs all of those permissions/);
  assert.deepEqual(b.ended, ["refresh-robin"]);
});

test("only a host that refuses our permissions is said to have no Spaces", async (t) => {
  const b = browser(t);
  const { submit } = (await b.open()).signInForm();
  const refusal = (error) => Object.assign(new Error("No"), { error });
  b.refused = refusal("invalid_scope");
  await assert.rejects(submit(), NO_SPACES);
  for (const refused of [refusal("server_error"), refusal("invalid_client"), new TypeError("Failed to fetch")]) {
    b.refused = refused;
    await assert.rejects(submit(), (error) => /couldn't start signing you in.*Try again/.test(error.message) && !/Spaces/.test(error.message));
  }
});

const OLD = "https://talksoon.at/oauth/client-metadata.json";
const NEW = "https://talksoon.at/oauth-client-metadata.json";
// What the library throws when a host won't renew a sign-in. It only knows that
// "invalid_grant" is for good.
const refusals = (Ended) => ({
  invalid_grant: new Ended(),
  ...Object.fromEntries(["invalid_client", "invalid_client_metadata", "unauthorized_client", "server_error"].map((error) => [error, Object.assign(new Error("No"), { error })])),
});

test("a sign-in from our old address is over, whatever the host would say about it", async (t) => {
  const b = browser(t);
  for (const client of [OLD, undefined]) { // Sign-ins from before we kept it have none.
    for (const [what, error] of Object.entries(refusals(Error))) {
      b.client = client;
      b.signIn("robin");
      b.client = NEW;
      let asked = 0;
      b.host = async () => { asked++; throw error; };
      const session = await b.open();
      await shows(session, null);
      assert.equal(session.note, "Your sign-in has ended. Sign in again.", what);
      assert.equal(b.remembered(), undefined);
      assert.equal(asked, 0);
    }
  }
  // Signing in again is all it takes, and it's still there after a reload.
  Object.assign(b, { host: null, arriving: "robin", scope: scopeFor("made-up") });
  await shows(await b.open(), "robin");
  b.arriving = null;
  await shows(await b.open(), "robin");
  await wait(30); // Every tab above hears about it.
});

test("a sign-in from our address now only ends when the host says it's for good", async (t) => {
  const b = browser(t);
  let Ended;
  const { library } = globalThis;
  globalThis.library = (kind) => library(Ended = kind);
  await b.open();
  for (const [what, error] of Object.entries(refusals(Ended))) {
    b.signIn("robin");
    await wait(30);
    b.host = async () => { throw error; };
    const session = await b.open();
    const over = what === "invalid_grant";
    await assert.rejects(session.connect().host("GET", "list", {}), { code: over ? "PersonChanged" : "Unreachable" }, what);
    b.host = null;
    await shows(session, over ? null : "robin");
    await shows(await b.open(), over ? null : "robin");
  }
});

test("letters from before our address moved can still be read and deleted", async (t) => {
  const b = browser(t);
  const host = createFakeHost({ people: [{ did: "robin" }] });
  const sent = [];
  b.host = async (did, url, { method, body }) => {
    sent.push(url + (body ?? ""));
    const { pathname, searchParams } = new URL(url, "https://host.example.com");
    try {
      return Response.json(host.call(did, pathname.replace("/xrpc/", ""), method === "GET" ? Object.fromEntries(searchParams) : JSON.parse(body)));
    } catch (error) {
      return Response.json({ error: error.code, message: error.message }, { status: error.status });
    }
  };
  const open = async () => {
    await wait(30); // So news of signing in arrives first.
    const session = await b.open();
    const { did, host: call } = session.connect();
    return { did, letters: createLetters({ did, call }) };
  };
  const now = Date.now();
  b.client = OLD;
  b.signIn("robin");
  const { key } = await (await open()).letters.seal({ text: "Made-up words", opensOn: "2100-01-01", timeZone: "UTC", now });

  b.closeTabs();
  b.client = NEW;
  assert.equal((await open()).did, null);
  b.signIn("robin");
  const { letters } = await open();
  assert.deepEqual((await letters.list()).map((letter) => letter.key), [key]);
  assert.equal((await letters.open(key, { now, early: true })).text, "Made-up words");
  await letters.remove(key);
  assert.deepEqual(await letters.list(), []);
  assert.ok(!sent.some((request) => /client-metadata|talksoon\.at/.test(decodeURIComponent(request))), "nothing we save names our address");
});
