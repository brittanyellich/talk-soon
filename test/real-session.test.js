import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { build } from "esbuild";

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

function browser(t) {
  const kept = new Map();
  const channels = [];
  const slow = {}; // How long each person's sign-in takes to come back.
  const wrong = {}; // "over" if their host has ended it, "busy" if it isn't answering.
  const b = { slow, wrong, arriving: null, notes: [] };
  const oauth = (did) => ({
    did,
    fetchHandler: async () => Response.json({ letters: did }),
    getTokenSet: async () => ({}),
    getTokenInfo: async () => ({ scope: "atproto" }), // Not enough.
    server: { revoke: async () => {} },
    signOut: async () => {},
  });
  Object.assign(globalThis, {
    localStorage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) },
    location: { hash: "#/letters" },
    history: { replaceState() {} },
    fetch: async () => Response.json({ clientId: "made-up", service: "made-up", local: true }),
    library: (Ended) => ({
      readCallbackParams: () => b.arriving,
      initCallback: async () => {
        await wait(50);
        return { session: oauth(b.arriving), state: "#/letters" };
      },
      async restore(did) {
        const what = wrong[did]; // As it was when this began.
        await wait(slow[did] ?? 0);
        if (what) throw what === "over" ? new Ended() : new Error("No answer");
        return oauth(did);
      },
      revoke: async () => {},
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
    open: () => createSession({ el() {}, render() {}, changed: (note) => b.notes.push(note), keepWriting: () => false }),
    // In another tab.
    signIn(did) {
      kept.set("talksoon.person", JSON.stringify({ did, name: did, id: `${did}-${++id}` }));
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
