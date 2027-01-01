import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLedger } from "../src/ledger.js";
import { openDatabase } from "../src/node-database.js";
import { PEOPLE } from "../src/people.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";

const did = PEOPLE[0].did;
const item = "3kabcdefghij2";
const day = 86_400_000;
const due = Date.parse("2027-06-30T09:00:00Z");
const original = { opensOn: "2027-06-30", timeZone: "UTC" };
const later = { ...original, opensOn: "2027-07-02" };

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "office-recovery-"));
  const s = { time: due - day, faults: {} };
  const now = () => s.time;
  const senders = createFakeSenders({ people: PEOPLE, now });
  s.senders = senders;
  s.sent = () => senders.outbox().length;
  s.result = () => s.ledger.result({ did, item, channel: "dm" });
  s.status = () => s.office.list(did)[0]?.deliveries[0]?.status;
  const close = () => {
    s.office?.close();
    s.db?.close();
  };
  t.after(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });
  s.restart = async () => {
    close();
    s.db = openDatabase(join(dir, "ledger.db"));
    s.ledger = createLedger({ db: s.db, now, key: "fictional-test-key-".repeat(2) });
    const ledger = new Proxy(s.ledger, {
      get: (target, name, all) => name === "ask" ? async (...args) => target.ask.call(all, ...args) : async (...args) => {
        const fault = s.faults[name];
        if (fault === "before") throw new Error("Question lost");
        const answer = target[name](...args);
        if (fault === "after") throw new Error("Reply lost");
        if (typeof fault === "function") await fault(args[0]);
        return answer;
      },
    });
    s.office = createReminders({ db: openDatabase(join(dir, "office.db")), now, ledger, senders, appUrl: "http://localhost:1" });
    await s.office.ready();
  };
  await s.restart();
  for (const name of ["sending", "dms"]) s.ledger.setSwitch(name, true);
  await s.office.setDm(did, true);
  await s.office.set(did, item, original);
  return s;
}

const minute = 60_000;
for (const loss of ["before", "after"]) {
  test(`accepted handoff survives losing finish ${loss} ledger commit and two restarts`, async (t) => {
    const s = await setup(t);
    s.time = due;
    s.faults.finish = loss;
    await s.office.tick();
    assert.equal(s.sent(), 1);
    assert.equal(s.status(), "reporting");
    const { attempt, status } = s.result();
    assert.equal(status, loss === "before" ? "trying" : "sent");
    await s.restart();
    s.time += 10 * minute;
    await s.office.start();
    assert.equal(s.status(), "reporting");
    delete s.faults.finish;
    await s.restart();
    s.time += day;
    await Promise.all([s.office.tick(), s.office.tick()]);
    assert.equal(s.sent(), 1);
    assert.equal(s.status(), "sent");
    assert.deepEqual(s.result(), { attempt, restore: 1, status: "sent" });
    assert.equal(s.ledger.report().unconfirmed, 0);
  });

  test(`lost claim reply and closure lost ${loss} commit block retry until acknowledged`, async (t) => {
    const s = await setup(t);
    s.time = due;
    s.faults.claim = "after";
    s.faults.finish = loss;
    await s.office.tick();
    const originalAttempt = s.result().attempt;
    assert.equal(s.status(), "reporting");
    assert.equal(s.sent(), 0);
    await s.restart();
    delete s.faults.claim;
    s.time += day;
    await s.office.tick();
    assert.equal(s.sent(), 0);
    assert.equal(s.status(), "reporting");
    assert.equal(s.result().attempt, originalAttempt);
    await s.restart();
    delete s.faults.finish;
    s.time += day;
    await s.office.start();
    assert.equal(s.result().status, "not sent");
    assert.equal(s.status(), "pending");
    await s.restart();
    await Promise.all([s.office.tick(), s.office.tick()]);
    assert.equal(s.sent(), 1);
    assert.equal(s.result().status, "sent");
    assert.notEqual(s.result().attempt, originalAttempt);
  });
}

test("an opt-out survives a lost closure reply, restart and later opt-in", async (t) => {
  const s = await setup(t);
  s.time = due;
  s.faults.claim = "after";
  s.faults.finish = "after";
  await s.office.tick();
  assert.equal(s.status(), "reporting");
  await s.office.setDelivery(did, false);
  await s.restart();
  s.faults = {};
  await s.office.setDelivery(did, true);
  s.time += day;
  await s.office.start();
  await s.office.tick();
  assert.equal(s.sent(), 0);
  assert.equal(s.status(), "off");
  assert.equal(s.result().status, "not sent");
});

test("uncertain handoff stays blocked through three restarts and a lost final reply", async (t) => {
  const s = await setup(t);
  const send = s.senders.dm.send;
  s.senders.dm.send = async (message) => {
    await send(message);
    throw new Error("No receipt");
  };
  const checks = [];
  s.senders.dm.find = async () => {
    checks.push((s.time - due) / minute);
    return false;
  };
  for (const elapsed of [0, 10, 70]) {
    await s.restart();
    s.time = due + elapsed * minute;
    if (elapsed === 70) s.faults.finish = "after";
    await s.office.tick();
    assert.equal(s.sent(), 1);
  }
  assert.deepEqual(checks, [0, 10, 70]);
  assert.equal(s.result().status, "unsure");
  assert.equal(s.status(), "reporting");
  delete s.faults.finish;
  await s.restart();
  s.time += 90 * day;
  s.ledger.tidy();
  await s.office.start();
  await s.office.tick();
  assert.equal(s.status(), "unsure");
  assert.equal(s.sent(), 1);
  assert.equal(checks.length, 3);
});

test("a lost date reply settles after the old day and survives another restart", async (t) => {
  const s = await setup(t);
  s.faults.record = "after";
  await assert.rejects(s.office.set(did, item, later), { code: "TryLater" });
  delete s.faults.record;
  s.time = due;
  await s.restart();
  await s.office.tick();
  assert.equal(s.sent(), 0);
  assert.equal(s.status(), "pending");
  await s.restart();
  await s.office.settleChanges();
  assert.equal(s.office.nextDue(), due + 2 * day);
  await s.restart();
  s.time = due + 2 * day - 1;
  await s.office.tick();
  assert.equal(s.sent(), 0);
  s.time++;
  await s.office.tick();
  assert.equal(s.sent(), 1);
  assert.equal(s.result().status, "sent");
});

// Let a newer operation finish after the ledger saved the first request
// but before its reply reaches the office.
test("a date reply arriving after the old alarm cannot authorize an early send", async (t) => {
  const s = await setup(t);
  s.faults.record = async () => {
    delete s.faults.record;
    s.time = due;
    await s.office.tick();
  };
  await s.office.set(did, item, later);
  assert.equal(s.sent(), 0);
  s.time += 60 * minute;
  await s.office.settleChanges();
  await s.office.tick();
  assert.equal(s.sent(), 0);
  assert.equal(s.office.nextDue(), due + 2 * day);
  s.time = due + 2 * day;
  await s.office.tick();
  assert.equal(s.sent(), 1);
});

for (const newer of ["change date", "delete"]) {
  test(`a late opt-in reply cannot undo a newer request to ${newer}`, async (t) => {
    const s = await setup(t);
    s.faults.record = async () => {
      delete s.faults.record;
      if (newer === "delete") await s.office.remove(did, item);
      else await s.office.set(did, item, later);
    };
    await s.office.turn(did, item, { ...original, on: true });
    const expected = newer === "delete" ? [] : [later.opensOn];
    assert.deepEqual(s.office.list(did).map((r) => r.opensOn), expected);
  });
}

test("a repair lookup that finishes late cannot turn off a newer DM opt-in", async (t) => {
  const s = await setup(t);
  s.faults.record = "before";
  await assert.rejects(s.office.setDm(did, true), { code: "TryLater" });
  delete s.faults.record;
  s.time += 60 * minute;
  s.faults.look = async () => {
    delete s.faults.look;
    await s.office.setDm(did, true);
  };
  await s.office.settleChanges();
  assert.equal(s.office.settings(did).dm, true);
  assert.equal(s.ledger.look({ did, kind: "dm" }).value, "on");
});
