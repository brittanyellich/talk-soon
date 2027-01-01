import assert from "node:assert/strict";
import test from "node:test";
import { createLedger, KEEP_FOR } from "../src/ledger.js";
import { openDatabase } from "../src/node-database.js";

const DAY = 24 * 60 * 60_000;
const KEY = "made-up-key-one-".repeat(3);
const NEW_KEY = "made-up-key-two-".repeat(3);
const robin = "did:plc:robin";
const sam = "did:plc:sam";
const letter = "3kabcdefghij2";

// Opens the ledger again with `open`, as a restart or a new release would.
function setup({ on = ["sending", "dms"] } = {}) {
  const db = openDatabase();
  const s = { db, now: Date.parse("2026-12-31T20:00:00Z"), force: undefined };
  s.open = (key = KEY, oldKey) => (s.ledger = createLedger({ db, now: () => s.now, key, oldKey, forceOff: () => s.force }));
  s.open();
  for (const name of on) s.ledger.setSwitch(name, true);
  s.record = (kind, value, count, { did = robin, restore = 1 } = {}) =>
    s.ledger.record({ did, kind, value, version: [restore, count], ...(["reminder", "date", "agent"].includes(kind) && { item: letter }) });
  s.confirm = (kind, count, { restore = 1, now = restore } = {}) =>
    s.ledger.confirm({ did: robin, kind, version: [restore, count], restore: now, ...(["reminder", "date", "agent"].includes(kind) && { item: letter }) });
  s.about = (rest) => ({ did: robin, item: letter, channel: "dm", attempt: "a1", restore: 1, ...rest });
  // Someone who turned on DMs as change 2, for a letter added as change 3.
  s.record("dm", "on", 2);
  s.choices = { delivery: null, dm: { version: [1, 2] }, reminder: null, date: null };
  s.claim = ({ choices, ...rest } = {}) => s.ledger.claim(s.about({ made: [1, 3], choices: { ...s.choices, ...choices }, ...rest }));
  s.finish = (status, rest) => s.ledger.finish(s.about({ status, ...rest }));
  s.result = (rest) => s.ledger.result(s.about(rest))?.status;
  return s;
}
const OK = { ok: true };
const no = (why) => ({ ok: false, why });

test("a new ledger has everything off, and sends nothing", () => {
  const s = setup({ on: [] });
  assert.deepEqual(Object.values(s.ledger.switches()).map((w) => w.on), [false, false, false]);
  assert.deepEqual(s.claim(), no("paused"));
  s.ledger.setSwitch("sending", true);
  assert.deepEqual(s.claim(), no("paused")); // DMs are still off.
  s.ledger.setSwitch("dms", true);
  assert.deepEqual(s.claim(), OK);
});

test("FORCE_OFF only turns things off, and they stay off when it's gone", () => {
  for (const [force, off] of [["sending", ["sending"]], ["dms, agents", ["dms", "agents"]], ["tpyo", ["sending", "dms", "agents"]],
    ["sending,tpyo", ["sending", "dms", "agents"]], ["", ["sending", "dms", "agents"]], ["false", ["sending", "dms", "agents"]]]) {
    const s = setup({ on: ["sending", "dms", "agents"] });
    s.force = force;
    const isOff = () => Object.entries(s.ledger.switches()).filter(([, w]) => !w.on).map(([name]) => name);
    assert.deepEqual(isOff(), off, force);
    assert.equal(s.ledger.setSwitch(off[0], true).on, false);
    s.force = undefined;
    assert.deepEqual(isOff(), off, force);
    assert.equal(s.ledger.setSwitch(off[0], true).on, true);
  }
  // It works even if nobody looked at the switches in between.
  const s = setup();
  s.force = "sending";
  assert.deepEqual(s.claim(), no("paused"));
  s.force = undefined;
  assert.deepEqual(s.claim(), no("paused"));
});

test("the newest version of a choice wins, and repeating one is fine", () => {
  const s = setup();
  assert.deepEqual(s.record("delivery", "off", 5), { saved: true });
  assert.deepEqual(s.record("delivery", "off", 5), { saved: true });
  assert.deepEqual(s.record("delivery", "on", 5), { saved: false, newer: [1, 5] });
  assert.deepEqual(s.record("delivery", "on", 4), { saved: false, newer: [1, 5] });
  assert.deepEqual(s.record("delivery", "on", 6), { saved: true });
  assert.deepEqual(s.ledger.look({ did: robin, kind: "delivery" }), { value: "on", version: [1, 6], confirmed: false });
  assert.deepEqual(s.ledger.lookAll([{ did: sam, kind: "delivery" }, { did: robin, kind: "dm" }]),
    [null, { value: "on", version: [1, 2], confirmed: false }]);
});

test("an answer from before a restore changes nothing", () => {
  const s = setup();
  s.claim();
  s.finish("sent");
  s.claim({ item: "3kabcdefghij3", attempt: "b1" });
  s.db.run("UPDATE state SET restore = 2");
  assert.equal(s.finish("not sent", { item: "3kabcdefghij3", attempt: "b1" }), false);
  assert.equal(s.result({ item: "3kabcdefghij3" }), "trying");
  assert.equal(s.ledger.confirmResult(s.about()), false);
  assert.equal(s.ledger.confirmResult(s.about({ restore: 2 })), true);
});

test("a change with an old or unknown restore number is refused", () => {
  const s = setup();
  s.db.run("UPDATE state SET restore = 2");
  assert.deepEqual(s.record("delivery", "off", 900), { saved: false, restore: 2 });
  assert.deepEqual(s.record("delivery", "off", 1, { restore: 3 }), { saved: false, restore: 2 });
  // A change after a restore beats one from before, even with a lower counter.
  assert.deepEqual(s.record("dm", "off", 1, { restore: 2 }), { saved: true });
  assert.deepEqual(s.claim(), no("stale"));
  assert.deepEqual(s.claim({ restore: 2 }), no("stopped"));
});

test("only hashes of people and letters are kept, and nothing odd can be saved", () => {
  const s = setup();
  s.record("date", { opensOn: "2028-01-01", timeZone: "UTC", text: "made-up words" }, 4);
  s.record("address", "changed", 5);
  s.claim();
  s.finish("sent");
  const all = JSON.stringify(["entries", "sends", "closed", "keys"].map((t) => s.db.all(`SELECT * FROM ${t}`)));
  for (const secret of [robin, letter, KEY, "made-up words"]) assert.equal(all.includes(secret), false, secret);
  for (const [kind, value] of [["address", "robin@example.com"], ["account", "on"], ["delivery", true], ["date", "2028-01-01"],
    ["date", { opensOn: "2028-02-30", timeZone: "UTC" }], ["date", { opensOn: "made-up words", timeZone: "UTC" }], ["date", { opensOn: "2028-01-01", timeZone: "Made/Up" }], ["toString", "on"]])
    assert.throws(() => s.record(kind, value, 9), /Not a ledger entry/);
  assert.throws(() => s.ledger.record({ did: robin, kind: "reminder", value: "off", version: [1, 9] }), /Not a ledger entry/);
  assert.throws(() => s.record("delivery", "off", 1.5), /Not a ledger entry/);
});

test("a reminder is handed over once, whatever happened to it", () => {
  for (const status of [null, "sent", "unsure"]) {
    const s = setup();
    assert.deepEqual(s.claim(), OK);
    if (status) assert.equal(s.finish(status), true);
    for (const attempt of ["a1", "a2"]) assert.deepEqual(s.claim({ attempt }), no("handled"));
    // The other channel is separate.
    s.record("address", "changed", 4);
    assert.deepEqual(s.claim({ attempt: "a3", channel: "email", choices: { address: { version: [1, 4] } } }), OK);
  }
});

test("one that's proven not sent can be tried again, but only as a new attempt", () => {
  const s = setup();
  s.claim();
  assert.equal(s.finish("not sent"), true);
  assert.equal(s.finish("not sent"), true);
  assert.deepEqual(s.claim(), no("closed"));
  assert.deepEqual(s.claim({ attempt: "a2" }), OK);
  // A late answer about the first changes nothing.
  assert.equal(s.finish("sent"), false);
  assert.equal(s.finish("not sent"), true);
  assert.equal(s.result(), "trying");
  assert.equal(s.finish("sent", { attempt: "a2" }), true);
  assert.equal(s.finish("unsure", { attempt: "a2" }), false);
  assert.equal(s.result(), "sent");
});

test("an attempt closed before we heard of it can't start late", () => {
  const s = setup();
  assert.equal(s.finish("not sent"), true);
  assert.deepEqual(s.claim(), no("closed"));
  assert.equal(s.result(), undefined);
  assert.equal(s.finish("sent"), false);
  assert.deepEqual(s.claim({ attempt: "a2" }), OK);
});

test("the ledger and the office have to agree on every choice", () => {
  const changes = {
    delivery: ["on", "off"], dm: ["on", "off"], reminder: ["on", "off"],
    date: [{ opensOn: "2028-01-01", timeZone: "UTC" }], address: ["changed", "removed"],
  };
  for (const [kind, values] of Object.entries(changes))
    for (const value of values) {
      const s = setup();
      const rest = kind === "address" ? { channel: "email" } : {};
      const claim = (choice) => s.claim({ ...rest, choices: { [kind]: choice } });
      s.record(kind, value, 7);
      const stops = ["off", "removed"].includes(value);
      // The office hasn't saved this change yet, or doesn't know of it.
      assert.deepEqual(claim({ version: [1, 2], noted: true }), no(stops ? "stopped" : "stale"), kind);
      assert.equal(claim(null).ok, false, kind);
      assert.equal(claim(undefined).ok, false, kind);
      // The office has a newer one that we never got, such as half of an "on".
      assert.deepEqual(claim({ version: [1, 8], noted: true }), no("stale"), kind);
      assert.deepEqual(claim({ version: [1, 7] }), stops ? no("stopped") : OK, kind);
    }
});

test("a choice that isn't here only counts if we're known to have had it", () => {
  const s = setup();
  for (const kind of ["delivery", "reminder", "date"]) {
    assert.deepEqual(s.claim({ choices: { [kind]: { version: [1, 5] } } }), no("stale"));
    assert.deepEqual(s.claim({ choices: { [kind]: { version: [1, 5], noted: 1 } } }), no("stale"));
  }
  // DMs and email are never on by themselves.
  assert.deepEqual(s.claim({ did: sam }), no("stale"));
  assert.deepEqual(s.claim({ did: sam, choices: { dm: null } }), no("stale"));
  assert.deepEqual(s.claim({ did: sam, choices: { dm: { version: [1, 2], noted: true }, reminder: { version: [1, 5], noted: true } } }), OK);
});

test("deleting an account stops everything older and nothing newer", () => {
  const s = setup();
  s.record("reminder", "on", 4);
  s.claim({ choices: { reminder: { version: [1, 4] } } });
  assert.deepEqual(s.record("account", "deleted", 5), { saved: true });
  assert.equal(s.result(), undefined);
  assert.equal(s.ledger.look({ did: robin, item: letter, kind: "reminder" }), null);
  const noted = { dm: { version: [1, 2], noted: true } };
  assert.deepEqual(s.claim({ attempt: "a2", choices: noted }), no("stopped"));
  assert.deepEqual(s.claim({ attempt: "a2", made: [1, 6], choices: noted }), no("stopped"));
  const newer = { dm: { version: [1, 6], noted: true } };
  assert.deepEqual(s.claim({ attempt: "a2", made: [1, 4], choices: newer }), no("stopped"));
  assert.deepEqual(s.record("dm", "on", 4), { saved: false, newer: [1, 5] });
  // Signing up again, then a repeat of the same deletion.
  assert.deepEqual(s.record("dm", "on", 6), { saved: true });
  assert.deepEqual(s.record("account", "deleted", 5), { saved: true });
  assert.deepEqual(s.claim({ attempt: "a3", made: [1, 7], choices: { dm: { version: [1, 6] } } }), OK);
});

test("a late deletion keeps how newer reminders went, so they aren't sent again", () => {
  for (const status of [null, "sent", "unsure"])
    for (const newKey of [false, true]) {
      const s = setup();
      const dm = { version: [1, 6] };
      s.record("dm", "on", 6);
      const newer = (attempt) => s.claim({ attempt, made: [1, 7], choices: { dm } });
      const older = { item: "3kabcdefghij3", attempt: "b1" };
      assert.deepEqual(s.claim({ ...older, made: [1, 4], choices: { dm } }), OK);
      assert.deepEqual(newer("a1"), OK);
      if (status) s.finish(status);
      if (newKey) s.open(NEW_KEY, KEY);
      assert.deepEqual(s.record("account", "deleted", 5), { saved: true });
      assert.equal(s.result(), status ?? "trying");
      assert.deepEqual(newer("a2"), no("handled"));
      assert.equal(s.result(older), undefined);
    }
});

test("an entry goes 31 days after it's confirmed, and never before that", () => {
  const s = setup();
  s.record("delivery", "off", 4);
  s.claim({ did: sam, choices: { dm: { version: [1, 2], noted: true } } });
  s.finish("sent", { did: sam });
  s.now += 400 * DAY;
  s.ledger.tidy();
  assert.equal(s.ledger.report().unconfirmedForADay, 3);
  // Not this version, or not since the last restore.
  assert.equal(s.confirm("delivery", 3), false);
  assert.equal(s.confirm("delivery", 4, { now: 0 }), false);
  assert.equal(s.confirm("delivery", 4), true);
  assert.equal(s.ledger.confirmResult(s.about({ did: sam, attempt: "a2" })), false);
  assert.equal(s.ledger.confirmResult(s.about({ did: sam })), true);
  s.now += KEEP_FOR - 1;
  assert.equal(s.confirm("delivery", 4), true); // Doesn't start again.
  s.ledger.tidy();
  assert.equal(s.ledger.look({ did: robin, kind: "delivery" }).value, "off");
  assert.equal(s.result({ did: sam }), "sent");
  s.db.run("UPDATE state SET restoring = 1");
  s.now += 1;
  s.ledger.tidy();
  assert.equal(s.ledger.look({ did: robin, kind: "delivery" }).value, "off");
  s.db.run("UPDATE state SET restoring = 0");
  s.ledger.tidy();
  assert.equal(s.ledger.look({ did: robin, kind: "delivery" }), null);
  assert.equal(s.result({ did: sam }), undefined);
});

test("one that's still trying, or was changed since, can't be confirmed away", () => {
  const s = setup();
  s.claim();
  assert.equal(s.ledger.confirmResult(s.about()), false);
  s.record("delivery", "off", 4);
  s.confirm("delivery", 4);
  s.record("delivery", "off", 5);
  s.now += KEEP_FOR;
  s.ledger.tidy();
  assert.deepEqual(s.ledger.look({ did: robin, kind: "delivery" }), { value: "off", version: [1, 5], confirmed: false });
  assert.equal(s.result(), "trying");
});

test("a closed attempt is remembered until it's confirmed and 31 days have passed", () => {
  const s = setup();
  s.finish("not sent");
  s.now += 400 * DAY;
  s.ledger.tidy();
  assert.deepEqual(s.claim(), no("closed"));
  assert.equal(s.ledger.confirmResult(s.about()), true);
  s.now += KEEP_FOR;
  s.ledger.tidy();
  assert.equal(s.ledger.report().unconfirmed, 1); // Only the DM choice.
});

test("nothing is sent while a restore is unfinished, and nothing can be turned on", () => {
  const s = setup();
  s.db.run("UPDATE state SET restoring = 1");
  assert.deepEqual(s.claim(), no("paused"));
  s.ledger.setSwitch("sending", false);
  assert.equal(s.ledger.setSwitch("sending", true).on, false);
});

test("after a key change, an entry under either key counts", () => {
  const s = setup();
  s.record("delivery", "off", 4);
  s.claim({ did: sam, choices: { dm: { version: [1, 2], noted: true } } });
  s.open(NEW_KEY, KEY);
  // The office's note would make a missing "off" look expired.
  const noted = { delivery: { version: [1, 3], noted: true } };
  assert.deepEqual(s.claim({ choices: noted }), no("stopped"));
  assert.deepEqual(s.claim({ did: sam, attempt: "a2", choices: { dm: { version: [1, 2], noted: true } } }), no("handled"));
  assert.equal(s.finish("sent", { did: sam }), true);
  assert.equal(s.confirm("delivery", 4), true);
  assert.deepEqual(s.record("delivery", "off", 3), { saved: false, newer: [1, 4] });
  // A newer one replaces it, under the new key.
  assert.deepEqual(s.record("delivery", "on", 5), { saved: true });
  assert.equal(s.db.all("SELECT * FROM entries WHERE kind = 'delivery'").length, 1);
  assert.deepEqual(s.claim({ choices: { delivery: { version: [1, 5] } } }), OK);
});

test("deleting an account also deletes what's under the old key", () => {
  const s = setup();
  s.claim();
  s.open(NEW_KEY, KEY);
  s.record("account", "deleted", 9);
  assert.deepEqual([s.db.all("SELECT kind FROM entries").length, s.db.all("SELECT * FROM sends").length], [1, 0]);
});

test("if the old key is missing while it's still needed, nothing is sent", () => {
  const s = setup();
  s.open(NEW_KEY);
  assert.deepEqual(s.claim({ choices: { dm: { version: [1, 2], noted: true } } }), no("paused"));
  assert.equal(s.ledger.report().keyIsMissing, true);
  s.open(NEW_KEY, KEY);
  assert.deepEqual(s.claim(), OK);
});

test("an old key can go 30 days after its last entry, and no sooner than 63 days", () => {
  const s = setup();
  s.confirm("dm", 2);
  s.open(NEW_KEY, KEY);
  const old = () => (s.ledger.tidy(), s.ledger.report().oldKeys.map(({ left, canGo }) => [left, canGo])[0]);
  assert.deepEqual(old(), [1, false]);
  s.now += 31 * DAY;
  assert.deepEqual(old(), [0, false]);
  s.now += 32 * DAY - 1; // By now it's been 30 days since its last entry.
  assert.deepEqual(old(), [0, false]);
  s.now += 1;
  assert.deepEqual(old(), [0, true]);

  // One that was confirmed late keeps the key for longer.
  const late = setup();
  late.open(NEW_KEY, KEY);
  late.now += 100 * DAY;
  late.confirm("dm", 2);
  late.now += 31 * DAY;
  late.ledger.tidy();
  assert.equal(late.ledger.report().oldKeys[0].canGo, false);
  late.now += 30 * DAY;
  assert.equal(late.ledger.report().oldKeys[0].canGo, true);
});

test("a key that's used again starts over", () => {
  const s = setup();
  s.confirm("dm", 2);
  const swap = (key, oldKey) => {
    s.open(key, oldKey);
    s.now += 100 * DAY;
    s.ledger.tidy();
  };
  swap(NEW_KEY, KEY);
  swap(KEY, NEW_KEY);
  s.open(NEW_KEY, KEY);
  assert.equal(s.ledger.report().oldKeys[0].lastWent, null);
  const canGo = () => (s.ledger.tidy(), s.ledger.report().oldKeys.map((k) => k.canGo));
  assert.deepEqual(canGo(), [false]);
  s.now += 63 * DAY - 1;
  s.open(NEW_KEY, KEY); // A restart doesn't start it over.
  assert.deepEqual(canGo(), [false]);
  s.now += 1;
  assert.deepEqual(canGo(), [true]);
});

test("a missing, short or repeated key stops it from starting", () => {
  const open = (key, oldKey) => () => createLedger({ db: openDatabase(), now: Date.now, key, oldKey });
  for (const key of [undefined, "", "short", null]) assert.throws(open(key), /key is missing/);
  assert.throws(open(KEY, "short"), /key is missing/);
  assert.throws(open(KEY, KEY), /are the same/);
});

test("a pretend test letter needs no choices, but still needs sending on", () => {
  const s = setup();
  const pretend = { channel: "pretend", test: true, choices: undefined };
  assert.deepEqual(s.ledger.claim(s.about({ made: [1, 3], ...pretend })), OK);
  assert.throws(() => s.claim({ channel: "pretend" }), /Only tests/);
  s.ledger.setSwitch("sending", false);
  assert.deepEqual(s.ledger.claim(s.about({ made: [1, 3], attempt: "a2", ...pretend })), no("paused"));
});
