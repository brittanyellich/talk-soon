import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import test from "node:test";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { readPasskeys } from "../src/passkey-setting.js";
import { CHALLENGE_LASTS, MOST_CHALLENGES, PASSKEY_TABLES, UNLOCKED_FOR, createPasskeys } from "../src/passkeys.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";
import { SESSION_LENGTH, createSessions } from "../src/sessions.js";
import { ORIGIN, createPasskey } from "./made-up/passkey.js";

// Made-up accounts.
const ROBIN = `did:plc:${"a2".repeat(12)}`;
const SAM = `did:plc:${"b3".repeat(12)}`;
const REFUSED = { status: 403, code: "PasskeyRefused", message: "That passkey didn't work. Try again." };
const text = (bytes) => Buffer.from(bytes).toString("base64url");

// Robin is signed in, with one passkey in the setting.
function setup() {
  const s = { now: Date.parse("2027-01-31T20:00:00Z"), db: openDatabase(), forceOff: undefined };
  const now = () => s.now;
  s.reminders = createReminders({ startOn: true, db: s.db, now, ledger: openLocalLedger({ now }).ledger, appUrl: ORIGIN, canReach: () => true, keyed: (label, value) => `${label} ${value}`,
    senders: createFakeSenders({ people: [{ did: ROBIN, dms: "all" }], now }), forceOff: () => s.forceOff });
  s.db.exec(PASSKEY_TABLES);
  s.sessions = createSessions({ db: s.db, now, service: "did:web:talksoon.at#talksoon" });
  s.passkey = createPasskey(ROBIN);
  s.setting = s.passkey.line;
  s.passkeys = createPasskeys({ db: s.db, now, origin: ORIGIN, setting: () => s.setting });
  s.cookie = s.sessions.open(ROBIN);
  // Each of these can be someone else's, or from another sign-in.
  s.unlock = ({ cookie = s.cookie, did = ROBIN, passkey = s.passkey, change, edit = (answer) => answer } = {}) =>
    s.passkeys.unlock(cookie, did, edit(passkey.answer(s.passkeys.start(cookie, did).challenge, change)));
  s.isOpen = (cookie = s.cookie, did = ROBIN) => s.passkeys.isUnlocked(cookie, did);
  s.count = (table) => s.db.get(`SELECT count(*) AS n FROM ${table}`).n;
  return s;
}
const refuses = (s, options, what) => {
  assert.throws(() => s.unlock(options), REFUSED, what);
  assert.equal(s.isOpen(), false, what);
};

test("a passkey opens Admin for the sign-in that used it", () => {
  const s = setup();
  assert.equal(s.isOpen(), false);
  s.unlock();
  assert.equal(s.isOpen(), true);
  // Not for another account, another sign-in of the same one, or nobody.
  const [other, sam] = [s.sessions.open(ROBIN), s.sessions.open(SAM)];
  for (const [cookie, did] of [[s.cookie, SAM], [other, ROBIN], [sam, SAM], [sam, ROBIN], [undefined, ROBIN], [null, ROBIN], ["", ROBIN], ["made-up", ROBIN], [s.cookie, "did:example:nobody"], [s.cookie, undefined], [s.cookie, {}]])
    assert.equal(s.passkeys.isUnlocked(cookie, did), false);
  // Not if what's saved says it was someone else's.
  s.db.run("UPDATE passkey_unlocks SET did = ?", SAM);
  assert.equal(s.isOpen(), false);
});

test("the hour starts at the unlock, and using Admin never extends it", () => {
  const s = setup();
  assert.equal(UNLOCKED_FOR, 60 * 60_000);
  s.unlock();
  const start = s.now;
  for (let minute = 1; minute < 60; minute++) {
    s.now = start + minute * 60_000;
    assert.equal(s.isOpen(), true);
  }
  s.now = start + UNLOCKED_FOR - 1;
  assert.equal(s.isOpen(), true);
  s.now = start + UNLOCKED_FOR;
  assert.equal(s.isOpen(), false);
  // The passkey opens it for another hour, from then.
  s.unlock();
  s.now += UNLOCKED_FOR - 1;
  assert.equal(s.isOpen(), true);
});

test("between two checks, anything that ends an unlock counts straight away", () => {
  const ends = {
    "the hour runs out": (s) => { s.now += UNLOCKED_FOR; },
    "signing out": (s) => s.sessions.close(s.cookie),
    "a new sign-in": (s) => {
      s.sessions.close(s.cookie);
      s.newer = s.sessions.open(ROBIN);
    },
    "deleting the account": (s) => s.sessions.closeAll(ROBIN),
    "the passkey is taken out": (s) => { s.setting = createPasskey(ROBIN).line; },
    "the setting is emptied": (s) => { s.setting = ""; },
    "the setting is deleted": (s) => { s.setting = undefined; },
    "the setting breaks": (s) => { s.setting += "x"; },
    "another entry is broken": (s) => { s.setting += " oops"; },
    "the passkey moves to someone else": (s) => { s.setting = s.setting.replace(ROBIN, SAM); },
    "its key changes": (s) => { s.setting = [...s.setting.split("/").slice(0, 2), text(createPasskey(ROBIN).key)].join("/"); },
  };
  for (const [what, end] of Object.entries(ends)) {
    const s = setup();
    s.unlock();
    // Straight away: not a promise.
    assert.equal(s.isOpen(), true, what);
    end(s);
    assert.equal(s.isOpen(), false, what);
    if (s.newer) assert.equal(s.isOpen(s.newer), false, what);
  }
});

test("an unlock can't outlast its sign-in", () => {
  const s = setup();
  s.now += SESSION_LENGTH - 60_000;
  s.unlock();
  assert.equal(s.isOpen(), true);
  s.now += 60_000;
  assert.equal(s.isOpen(), false);
});

test("an answer that's wrong in any way is refused, always the same way", () => {
  const change = (name, edit) => ({ edit: (answer) => ({ ...answer, [name]: edit(answer[name]) }) });
  const flip = (value) => {
    const bytes = Buffer.from(value, "base64url");
    bytes[bytes.length - 1] ^= 1;
    return text(bytes);
  };
  const said = (said) => ({ change: { said } });
  const wrong = {
    "for making a passkey": said({ type: "webauthn.create" }),
    "another type": said({ type: "webauthn.get " }),
    "no type": said({ type: undefined }),
    "another site": said({ origin: "https://example.com" }),
    "a name under ours": said({ origin: "https://www.talksoon.at" }),
    "our address with a port": said({ origin: `${ORIGIN}:8443` }),
    "our address without https": said({ origin: "http://talksoon.at" }),
    "our address with more": said({ origin: `${ORIGIN}/` }),
    "no address": said({ origin: undefined }),
    "a page inside another site": said({ crossOrigin: true }),
    "crossOrigin in words": said({ crossOrigin: "true" }),
    "a challenge we didn't give": said({ challenge: text(randomBytes(32)) }),
    "a short challenge": said({ challenge: "abcd" }),
    "a list of challenges": said({ challenge: [text(randomBytes(32))] }),
    "no challenge": said({ challenge: undefined }),
    "a passkey for another site": { change: { site: "example.com" } },
    "a passkey for a name under ours": { change: { site: "www.talksoon.at" } },
    "nobody there": { change: { flags: 0x04 } },
    "nobody verified": { change: { flags: 0x01 } },
    "no flags": { change: { flags: 0 } },
    "every other flag": { change: { flags: 0xfa } },
    "a changed signature": change("signature", flip),
    "a changed counter": change("authenticatorData", flip),
    "no signature": change("signature", () => undefined),
    "a blank signature": change("signature", () => ""),
    "a signature in another form": change("signature", () => text(randomBytes(64))),
    "changed words": change("clientData", (value) => text(`${Buffer.from(value, "base64url")} `)),
    "device data that's cut off": { change: { length: 36 } }, // Signed like that.
    "device data that stops before the flags": { change: { length: 32 } },
    "no device data": change("authenticatorData", () => null),
    "someone else's user handle": change("userHandle", () => text(createPasskey(SAM).account)),
    "a blank user handle": change("userHandle", () => ""),
    "part of a user handle": change("userHandle", (value) => text(Buffer.from(value, "base64url").subarray(0, 31))),
    "no ID": change("id", () => undefined),
    "an ID written another way": change("id", (value) => `${value}=`),
    "an unregistered passkey": { passkey: createPasskey(ROBIN) },
  };
  for (const [what, options] of Object.entries(wrong)) {
    const s = setup();
    refuses(s, options, what);
    // And its challenge is gone, unless it wasn't the one we gave.
    if (!/challenge/.test(what)) assert.equal(s.count("passkey_challenges"), 0, what);
    s.unlock();
  }
  const s = setup();
  for (const answer of [undefined, null, "", 1, [], {}, { clientData: "" }, { clientData: {} }, ...["null", "[]", "{", "1", '"x"'].map((said) => ({ clientData: text(said) }))])
    assert.throws(() => s.passkeys.unlock(s.cookie, ROBIN, answer), REFUSED);
});

test("each signed part is needed: an unregistered key can't use a registered ID", () => {
  const s = setup();
  refuses(s, { passkey: createPasskey(ROBIN), edit: (answer) => ({ ...answer, id: text(s.passkey.id) }) });
});

test("parts that are too big are refused", (t) => {
  // Each of these is signed properly, and only too long.
  const s = setup();
  s.unlock({ change: { said: { more: "x".repeat(3000) }, extra: Array(900).fill(0) } });
  for (const change of [{ said: { more: "x".repeat(4096) } }, { extra: Array(1024).fill(0) }]) {
    const fresh = setup();
    refuses(fresh, { change }, Object.keys(change)[0]);
  }
  const long = setup();
  refuses(long, { edit: (answer) => ({ ...answer, userHandle: text(Buffer.concat([Buffer.from(answer.userHandle, "base64url"), Buffer.alloc(17)])) }) }, "user handle");
  // Nothing huge is even decoded.
  const decoded = t.mock.method(Buffer, "from").mock;
  for (const name of ["id", "signature", "clientData", "authenticatorData", "userHandle"])
    refuses(long, { edit: (answer) => ({ ...answer, [name]: "A".repeat(2_000_000) }) }, name);
  assert.ok(decoded.callCount() > 0);
  for (const { arguments: [value] } of decoded.calls) assert.ok(typeof value !== "string" || value.length < 6000);
});

test("what browsers may leave out is fine", () => {
  for (const options of [
    { change: { said: { crossOrigin: undefined } } },
    { edit: ({ userHandle, ...answer }) => answer },
    { edit: (answer) => ({ ...answer, userHandle: null }) },
    { change: { flags: 0x1d } }, // A passkey that syncs.
    { change: { count: 7 } },
  ]) {
    const s = setup();
    s.unlock(options);
    assert.equal(s.isOpen(), true);
    // The same counter again, or a lower one, isn't held against it.
    s.unlock();
    s.unlock();
  }
});

test("a challenge works once", () => {
  const s = setup();
  const { challenge } = s.passkeys.start(s.cookie, ROBIN);
  assert.equal(Buffer.from(challenge, "base64url").length, 32);
  const answer = s.passkey.answer(challenge);
  s.passkeys.unlock(s.cookie, ROBIN, answer);
  for (const again of [answer, s.passkey.answer(challenge)]) assert.throws(() => s.passkeys.unlock(s.cookie, ROBIN, again), REFUSED);
  // A failed try uses it up too, even if the next one is right.
  const { challenge: next } = s.passkeys.start(s.cookie, ROBIN);
  assert.throws(() => s.passkeys.unlock(s.cookie, ROBIN, createPasskey(ROBIN).answer(next)), REFUSED);
  assert.throws(() => s.passkeys.unlock(s.cookie, ROBIN, s.passkey.answer(next)), REFUSED);
});

test("two requests with one challenge: only one gets in", async () => {
  const s = setup();
  const answer = s.passkey.answer(s.passkeys.start(s.cookie, ROBIN).challenge);
  const results = await Promise.allSettled([1, 2, 3].map(async () => s.passkeys.unlock(s.cookie, ROBIN, answer)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);

  // And when the second arrives while the first is still being checked.
  const line = s.setting;
  const second = s.passkey.answer(s.passkeys.start(s.cookie, ROBIN).challenge);
  let inside;
  Object.defineProperty(s, "setting", { get() {
    if (inside === undefined) {
      inside = "waiting";
      try {
        s.passkeys.unlock(s.cookie, ROBIN, second);
        inside = "got in";
      } catch {
        inside = "refused";
      }
    }
    return line;
  } });
  s.passkeys.unlock(s.cookie, ROBIN, second);
  assert.equal(inside, "refused");
});

test("a challenge ends after 5 minutes", () => {
  assert.equal(CHALLENGE_LASTS, 5 * 60_000);
  for (const [wait, works] of [[CHALLENGE_LASTS - 1, true], [CHALLENGE_LASTS, false]]) {
    const s = setup();
    const answer = s.passkey.answer(s.passkeys.start(s.cookie, ROBIN).challenge);
    s.now += wait;
    if (works) s.passkeys.unlock(s.cookie, ROBIN, answer);
    else assert.throws(() => s.passkeys.unlock(s.cookie, ROBIN, answer), REFUSED);
    assert.equal(s.isOpen(), works);
  }
});

test("a challenge only works for the sign-in and the account it was made for", () => {
  const s = setup();
  const samsPasskey = createPasskey(SAM);
  s.setting += ` ${samsPasskey.line}`;
  const [other, sam] = [s.sessions.open(ROBIN), s.sessions.open(SAM)];
  const answer = s.passkey.answer(s.passkeys.start(s.cookie, ROBIN).challenge);
  assert.throws(() => s.passkeys.unlock(other, ROBIN, answer), REFUSED);
  assert.throws(() => s.passkeys.unlock(sam, SAM, answer), REFUSED);
  // Each with their own passkey, but the other's challenge.
  assert.throws(() => s.passkeys.unlock(sam, SAM, samsPasskey.answer(s.passkeys.start(s.cookie, ROBIN).challenge)), REFUSED);
  // A row that somehow has one right and the other wrong isn't enough.
  const { challenge } = s.passkeys.start(s.cookie, ROBIN);
  s.db.run("UPDATE passkey_challenges SET did = ?", SAM);
  assert.throws(() => s.passkeys.unlock(s.cookie, ROBIN, s.passkey.answer(challenge)), REFUSED);
  for (const [cookie, did] of [[s.cookie, ROBIN], [other, ROBIN], [sam, SAM]]) assert.equal(s.isOpen(cookie, did), false);
});

test("without a sign-in there's no challenge and no unlock", () => {
  const s = setup();
  const sam = s.sessions.open(SAM);
  for (const [cookie, did] of [[undefined, ROBIN], ["", ROBIN], ["made-up", ROBIN], [sam, ROBIN], [s.cookie, SAM]])
    assert.throws(() => s.passkeys.start(cookie, did), REFUSED);
  assert.equal(s.count("passkey_challenges"), 0);
  // Signing out, or the sign-in running out, while the browser is asking.
  for (const end of [() => s.sessions.close(s.cookie), () => { s.now += SESSION_LENGTH; }]) {
    s.cookie = s.sessions.open(ROBIN);
    s.now += SESSION_LENGTH - 1000;
    const answer = s.passkey.answer(s.passkeys.start(s.cookie, ROBIN).challenge);
    end();
    assert.throws(() => s.passkeys.unlock(s.cookie, ROBIN, answer), REFUSED);
    assert.equal(s.count("passkey_unlocks"), 0);
  }
});

test("a passkey for one account never opens Admin for another", () => {
  const s = setup();
  const sam = createPasskey(SAM);
  s.setting = `${s.passkey.line}\n${sam.line}`;
  // With and without the user handle, so each check stands on its own.
  for (const edit of [undefined, ({ userHandle, ...answer }) => answer, (answer) => ({ ...answer, userHandle: text(s.passkey.account) })])
    refuses(s, { passkey: sam, edit });
  const cookie = s.sessions.open(SAM);
  s.unlock({ cookie, did: SAM, passkey: sam });
  assert.deepEqual([s.isOpen(cookie, SAM), s.isOpen()], [true, false]);
});

test("one account can have several passkeys, and losing one doesn't lock the others", () => {
  const s = setup();
  const spare = createPasskey(ROBIN);
  s.setting = `${s.passkey.line}\n${spare.line}`;
  const phone = s.sessions.open(ROBIN);
  s.unlock();
  s.unlock({ cookie: phone, passkey: spare });
  assert.deepEqual([s.isOpen(), s.isOpen(phone)], [true, true]);
  s.setting = spare.line;
  assert.deepEqual([s.isOpen(), s.isOpen(phone)], [false, true]);
  assert.throws(() => s.unlock(), REFUSED);
  s.unlock({ passkey: spare });
  assert.equal(s.isOpen(), true);
});

test("the setting can be written with spaces, commas or new lines", () => {
  const { line } = createPasskey(ROBIN);
  const other = createPasskey(SAM).line;
  for (const between of [" ", "\n", "\r\n", ",", ", ", ",\n"])
    assert.deepEqual(readPasskeys(`${line}${between}${other}`).passkeys.map((p) => p.text), [line, other]);
  assert.equal(readPasskeys(` ${line}\n`).passkeys.length, 1);
});

test("a broken setting locks everyone out, and says nothing about itself", () => {
  const s = setup();
  const [did, id, key] = s.passkey.line.split("/");
  const other = createPasskey(ROBIN);
  const der = (type, options) => text(generateKeyPairSync(type, options).publicKey.export({ format: "der", type: "spki" }));
  const offCurve = Buffer.from(s.passkey.key);
  offCurve[90] ^= 1;
  // A weak RSA key that takes up exactly as much room as ours.
  const weak = createPublicKey({ format: "jwk", key: { kty: "RSA", e: "Aw", n: text(Buffer.alloc(64, 0x7f)) } }).export({ format: "der", type: "spki" });
  assert.equal(weak.length, 91);
  const broken = {
    nonsense: "oops", "only a DID": did, "no key": `${did}/${id}`, "a blank key": `${did}/${id}/`, "a blank ID": `${did}//${key}`, "a blank DID": `/${id}/${key}`,
    "too many parts": `${did}/${id}/${key}/x`, "a handle": `robin.example.com/${id}/${key}`, "a short DID": `did:plc:abc/${id}/${key}`,
    "a cut-off key": `${did}/${id}/${key.slice(0, -4)}`, "a key with more": `${did}/${id}/${key}AAAA`,
    "an ID that isn't base64url": `${did}/a+b/${key}`, "an ID with padding": `${did}/${id}=/${key}`, "a huge ID": `${did}/${text(randomBytes(1024))}/${key}`,
    "a key that isn't on the curve": `${did}/${id}/${text(offCurve)}`,
    "another curve": `${did}/${id}/${der("ec", { namedCurve: "P-384" })}`,
    "an RSA key of the same size": `${did}/${id}/${text(weak)}`,
    "another kind of key": `${did}/${id}/${der("ed25519")}`,
    "the same passkey twice": `${s.passkey.line} ${s.passkey.line}`,
    "one ID for two keys": `${s.passkey.line} ${did}/${id}/${text(other.key)}`,
    "one key for two IDs": `${s.passkey.line} ${did}/${text(other.id)}/${key}`,
    "one passkey for two accounts": `${s.passkey.line} ${s.passkey.line.replace(ROBIN, SAM)}`,
    "a good one, then a bad one": `${s.passkey.line} oops`, "a bad one, then a good one": `oops,${s.passkey.line}`,
    "JSON": JSON.stringify([s.passkey.line]), "quotes": `"${s.passkey.line}"`, "far too long": `${s.passkey.line}${" ".repeat(10_000)}`,
    "a number": 5, "a list": [s.passkey.line], "an object": {}, "yes": true,
  };
  s.unlock();
  const good = s.setting;
  for (const [what, value] of Object.entries(broken)) {
    s.setting = value;
    assert.deepEqual(readPasskeys(value), { broken: true, passkeys: [] }, what);
    assert.equal(s.passkeys.state(ROBIN), "broken", what);
    assert.equal(s.isOpen(), false, what);
    assert.throws(() => s.unlock(), REFUSED, what);
  }
  for (const value of [undefined, null, "", "  \n", ","]) {
    s.setting = value;
    assert.equal(s.passkeys.state(ROBIN), "none", JSON.stringify(value));
    assert.equal(s.isOpen(), false);
    assert.throws(() => s.unlock(), REFUSED);
  }
  s.setting = good;
  assert.deepEqual([s.passkeys.state(ROBIN), s.passkeys.state(SAM)], ["ready", "none"]);
  // Nothing is wrong with the site itself, whatever the setting is.
  for (const value of [...Object.values(broken), undefined]) createPasskeys({ db: s.db, now: () => s.now, origin: ORIGIN, setting: () => value });
});

test("only hashes of sign-ins and challenges are saved", () => {
  const s = setup();
  const { challenge } = s.passkeys.start(s.cookie, ROBIN);
  s.unlock();
  const saved = JSON.stringify([s.db.all("SELECT * FROM passkey_challenges"), s.db.all("SELECT * FROM passkey_unlocks")]);
  assert.ok(saved.includes(ROBIN));
  for (const secret of [s.cookie, challenge, text(s.passkey.id), text(s.passkey.key)]) assert.ok(!saved.includes(secret));
});

test("one sign-in can only have a few unused challenges, and the newest ones work", () => {
  const s = setup();
  const other = s.sessions.open(ROBIN);
  const theirs = s.passkeys.start(other, ROBIN).challenge;
  const made = Array.from({ length: MOST_CHALLENGES + 3 }, () => s.passkeys.start(s.cookie, ROBIN).challenge);
  assert.equal(s.count("passkey_challenges"), MOST_CHALLENGES + 1);
  const works = made.map((challenge) => {
    try {
      s.passkeys.unlock(s.cookie, ROBIN, s.passkey.answer(challenge));
      return true;
    } catch {
      return false;
    }
  });
  assert.deepEqual(works, made.map((_, i) => i >= 3));
  s.passkeys.unlock(other, ROBIN, s.passkey.answer(theirs)); // Someone else's tries don't use it up.
});

test("old rows are tidied, and a deleted account leaves none", () => {
  const s = setup();
  const rows = () => [s.count("passkey_challenges"), s.count("passkey_unlocks")];
  const fill = () => {
    s.unlock();
    s.passkeys.start(s.cookie, ROBIN);
  };
  fill();
  s.passkeys.tidy();
  assert.deepEqual(rows(), [1, 1]);
  s.now += CHALLENGE_LASTS;
  s.passkeys.tidy();
  assert.deepEqual(rows(), [0, 1]);
  s.now += UNLOCKED_FOR;
  s.passkeys.tidy();
  assert.deepEqual(rows(), [0, 0]);
  // Asking for a challenge tidies too.
  fill();
  s.now += UNLOCKED_FOR;
  s.passkeys.start(s.cookie, ROBIN);
  assert.deepEqual(rows(), [1, 0]);
  // After signing out.
  fill();
  s.sessions.close(s.cookie);
  s.passkeys.tidy();
  assert.deepEqual(rows(), [0, 0]);
  // Deleting an account doesn't touch anyone else's.
  const sam = createPasskey(SAM);
  s.setting += ` ${sam.line}`;
  s.cookie = s.sessions.open(ROBIN);
  const cookie = s.sessions.open(SAM);
  s.unlock({ cookie, did: SAM, passkey: sam });
  s.passkeys.start(cookie, SAM);
  fill();
  assert.deepEqual(rows(), [2, 2]);
  s.passkeys.forget(ROBIN);
  assert.deepEqual(rows(), [1, 1]);
  assert.deepEqual([s.isOpen(), s.isOpen(cookie, SAM)], [false, true]);
});

test("FORCE_OFF works whatever the passkey is doing, and nothing here touches sending", async () => {
  const s = setup();
  await s.reminders.ready();
  await s.reminders.setDm(ROBIN, true);
  await s.reminders.set(ROBIN, "3kabcdefghij2", { opensOn: "2027-06-01", timeZone: "UTC" });
  const tables = s.db.all("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'passkey_%' AND name NOT LIKE 'sqlite_%'").map((row) => row.name);
  const everything = () => Object.fromEntries(tables.map((name) => [name, s.db.all(`SELECT * FROM ${name}`)]));
  assert.ok(tables.length > 10 && everything().reminders.length === 1);
  const before = everything();
  const good = s.setting;
  const states = {
    locked() {},
    unlocked: () => s.unlock(),
    refused: () => assert.throws(() => s.unlock({ change: { flags: 0 } })),
    broken: () => { s.setting = "oops"; },
    missing: () => { s.setting = undefined; },
    tidied: () => s.passkeys.tidy(),
    forgotten: () => s.passkeys.forget(ROBIN),
  };
  for (const [what, enter] of Object.entries(states)) {
    s.setting = good;
    enter();
    s.isOpen();
    s.passkeys.state(ROBIN);
    assert.deepEqual(everything(), before, what);
    assert.equal(s.reminders.isOn("dm"), true, what);
  }
  for (const [what, enter] of Object.entries(states)) {
    s.setting = good;
    enter();
    s.forceOff = "";
    assert.deepEqual([s.reminders.isOn("dm"), s.reminders.isOn("email")], [false, false], what);
  }
});
