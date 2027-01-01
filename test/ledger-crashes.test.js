import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLedger } from "../src/ledger.js";
import { openDatabase } from "../src/node-database.js";

const DAY = 86_400_000;
const key = "fictional-first-key-".repeat(2);
const nextKey = "fictional-second-key-".repeat(2);
const did = "did:plc:robin";
const dm = { did, kind: "dm", value: "on", version: [1, 1] };
const first = {
  did, item: "3kabcdefghij2", channel: "dm", attempt: "first", restore: 1, made: [1, 2],
  choices: { delivery: null, date: null, reminder: null, dm: { version: dm.version } },
};
const second = { ...first, attempt: "second" };
const denied = (why) => ({ ok: false, why });

// Reopen the file without any caller state. A lost reply happens after commit.
// For a crash before commit, throw inside the real SQLite transaction.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ledger-restart-"));
  let time = Date.UTC(2027, 0, 1);
  let db;
  let interrupt = false;
  t.after(() => {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function reopen(rotate = false) {
    db?.close();
    db = openDatabase(join(dir, "ledger.db"));
    const transaction = db.together;
    db.together = (work) => transaction(() => {
      const result = work();
      if (interrupt) {
        interrupt = false;
        throw new Error("before commit");
      }
      return result;
    });
    return createLedger({
      db, now: () => time, key: rotate ? nextKey : key, oldKey: rotate ? key : undefined,
    });
  }
  const ledger = reopen();
  ledger.setSwitch("sending", true);
  ledger.setSwitch("dms", true);
  assert.deepEqual(ledger.record(dm), { saved: true });
  return { ledger, reopen, interrupt: () => { interrupt = true; }, days: (n) => { time += n * DAY; } };
}

test("an interrupted claim rolls back, a committed claim with a lost reply blocks both callers", (t) => {
  const s = fixture(t);
  s.interrupt();
  assert.throws(() => s.ledger.claim(first), /before commit/);
  let l = s.reopen();
  assert.equal(l.result(first), null);
  l.claim(first);
  l = s.reopen(true);
  assert.deepEqual(l.result(first), { attempt: first.attempt, restore: 1, status: "trying" });
  for (const request of [first, second]) assert.deepEqual(l.claim(request), denied("handled"));
});

for (const status of ["sent", "unsure"]) {
  test(`a lost ${status} reply survives a long outage and repeated acknowledgement`, (t) => {
    const s = fixture(t);
    assert.deepEqual(s.ledger.claim(first), { ok: true });
    s.ledger.finish({ ...first, status });
    s.days(90);
    const l = s.reopen(true);
    l.tidy();
    assert.equal(l.result(first).status, status);
    assert.equal(l.finish({ ...first, status }), true);
    assert.equal(l.finish({ ...first, status: "not sent" }), false);
    assert.deepEqual(l.claim(second), denied("handled"));
    l.confirmResult(first);
    s.days(30);
    const again = s.reopen(true);
    assert.equal(again.confirmResult(first), true);
    again.tidy();
    assert.equal(again.result(first).status, status);
    s.days(1);
    again.tidy();
    assert.equal(again.result(first), null);
  });
}

test("a crash cannot split a proven refusal from its closed attempt marker", (t) => {
  const s = fixture(t);
  const refusal = { ...first, status: "not sent" };
  assert.equal(s.ledger.claim(first).ok, true);
  s.interrupt();
  assert.throws(() => s.ledger.finish(refusal), /before commit/);
  let l = s.reopen();
  assert.equal(l.result(first).status, "trying");
  assert.deepEqual(l.claim(second), denied("handled"));
  // The original caller retained proof. A restarted office cannot infer it.
  l.finish(refusal);
  l = s.reopen();
  assert.deepEqual(l.claim(first), denied("closed"));
  assert.equal(l.claim(second).ok, true);
  assert.equal(l.finish(refusal), true);
  assert.equal(l.finish({ ...first, status: "sent" }), false);
  assert.deepEqual(l.result(second), { status: "trying", attempt: "second", restore: 1 });
});

test("closure can arrive before the claim and outlive a newer send", (t) => {
  const s = fixture(t);
  s.ledger.finish({ ...first, status: "not sent" });
  s.days(90);
  const l = s.reopen();
  l.tidy();
  assert.deepEqual(l.claim(first), denied("closed"));
  assert.equal(l.claim(second).ok, true);
  assert.equal(l.finish({ ...second, status: "sent" }), true);
  const again = s.reopen();
  assert.equal(again.finish({ ...first, status: "not sent" }), true);
  assert.equal(again.result(second).status, "sent");
  assert.deepEqual(again.claim(first), denied("closed"));
});

test("day 90 distinguishes an expired choice from an unfinished first opt-in", (t) => {
  const s = fixture(t);
  s.ledger.confirm({ ...dm, restore: 1 });
  s.days(90);
  const l = s.reopen();
  l.tidy();
  assert.equal(l.look(dm), null);
  assert.deepEqual(l.claim(first), denied("stale"));
  const noted = { version: dm.version, noted: true };
  assert.equal(l.claim({ ...second, choices: { ...first.choices, dm: noted } }).ok, true);
});

test("an unconfirmed opt-out overrides a default after restart and key rotation", (t) => {
  const s = fixture(t);
  s.ledger.record({ did, kind: "delivery", version: [1, 3], value: "off" });
  s.days(90);
  const l = s.reopen(true);
  l.tidy();
  assert.deepEqual(l.claim(first), denied("stopped"));
  assert.equal(l.report().oldKeys[0].canGo, false);
});
