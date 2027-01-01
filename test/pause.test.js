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

// Pausing everything, or only DMs, for everyone. Once it's paused here, nothing
// more goes out, whatever the ledger said or says.
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const [robin, sam] = PEOPLE.map((p) => p.did);
const KEY = "3kabcdefghij2";
const NINE = Date.parse("2027-06-30T16:00:00Z");
const when = { opensOn: "2027-06-30", timeZone: "America/Los_Angeles" };
const BUSY = { status: 503, code: "Paused", message: "Reminders are paused right now." };

async function setup(t, { startOn = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-"));
  const s = { now: Date.parse("2026-12-31T20:00:00Z"), lose: null, during: {}, packets: [], open: [], failed: [], asked: [] };
  const now = () => s.now;
  const open = (name) => {
    const db = openDatabase(join(dir, name));
    s.open.push(db);
    return db;
  };
  s.ledger = createLedger({ db: open("ledger.db"), now, key: "made-up key ".repeat(4), forceOff: () => s.force });
  // `lose` loses a question about a switch, or the answer to it. `during` can do
  // something before an answer gets here.
  const far = {
    async meet(id) {
      if (s.down) throw new Error("Down");
      return s.ledger.meet(id);
    },
    async ask(id, name, input) {
      s.asked.push(name);
      if (s.down) throw new Error("Down");
      if (name === "setSwitch") {
        s.packets.push([id, name, input]);
        if (s.lose === "question") throw new Error("Lost");
      }
      const answer = s.ledger.ask(id, name, input);
      await s.during[name]?.();
      if (name === "setSwitch" && s.lose === "answer") throw new Error("Lost");
      return answer;
    },
  };
  s.fakes = createFakeSenders({ people: PEOPLE, now });
  const sender = (channel) => ({
    ...s.fakes[channel],
    async send(message) {
      await s.during.prepare?.();
      await s.fakes[channel].send(message);
    },
  });
  s.restart = () => {
    s.db = open("office.db");
    s.reminders = createReminders({
      db: s.db, now, ledger: far, senders: { dm: sender("dm"), email: sender("email") }, appUrl: "http://localhost:1", startOn, forceOff: () => ("officeForce" in s ? s.officeForce : s.force) });
    return s.reminders;
  };
  s.sent = (channel) => s.fakes.outbox().filter((m) => m.channel === channel).length;
  s.status = () => s.db.all("SELECT channel, status, tries FROM deliveries ORDER BY channel").map((d) => `${d.channel} ${d.status} ${d.tries}`);
  s.ledgerSays = (name = "sending") => s.ledger.switches()[name].on;
  s.on = async (name = "sending") => (await s.reminders.switches())[name].on;
  // Once, and not for anything this does itself.
  s.meanwhile = (name, work) => (s.during[name] = async () => {
    delete s.during[name];
    await work().catch((error) => s.failed.push(error)); // Or it would look like a lost answer.
  });
  t.after(() => assert.deepEqual(s.failed, []));
  t.after(() => { for (const db of s.open) db.close(); rmSync(dir, { recursive: true }); });
  s.restart();
  if (startOn) await s.reminders.setDm(robin, true); // It's refused while paused.
  await s.reminders.setEmail(sam, "sam@example.com").then(() => s.reminders.confirmEmail(s.fakes.outbox().at(-1).text.split("/#/confirm/")[1]), () => {});
  s.fakes.clear?.();
  s.before = { dm: s.sent("dm"), email: s.sent("email") };
  s.went = (channel) => s.sent(channel) - s.before[channel];
  return s;
}
const OFF = { on: false, saved: true };
const ON = { on: true, saved: true };

test("a new site starts paused, even if the ledger says it's on", async (t) => {
  const s = await setup(t, { startOn: false });
  assert.deepEqual([await s.on(), await s.on("dms")], [false, false]);
  const fresh = await setup(t, { startOn: false });
  for (const name of ["sending", "dms"]) fresh.ledger.setSwitch(name, true, 7);
  fresh.db.exec("DELETE FROM switches"); // As a new, empty office would be.
  await fresh.restart().ready();
  assert.equal(await fresh.on(), false);
  await fresh.reminders.tick();
  const { on, number } = fresh.ledger.switches().sending;
  assert.deepEqual([on, number], [false, 8], "the ledger hears about it, with a higher number");
  assert.deepEqual(await fresh.reminders.setSwitch("sending", true), ON);
});

for (const [moment, name] of [["the ledger's yes is on its way", "claim"], ["it's being prepared", "prepare"]])
  for (const resume of [false, true])
    test(`a pause while ${moment} stops that message${resume ? ", even if it's on again" : ""}`, async (t) => {
      const s = await setup(t);
      await s.reminders.set(robin, KEY, when);
      s.now = NINE;
      s.meanwhile(name, async () => {
        assert.equal((await s.reminders.setSwitch("sending", false)).on, false);
        if (resume) assert.deepEqual(await s.reminders.setSwitch("sending", true), ON);
      });
      await s.reminders.tick();
      assert.deepEqual([s.went("dm"), s.status()], [0, ["dm pending 0"]]);
      if (!resume) {
        for (let i = 0; i < 3; i++) { s.now += DAY; await s.reminders.tick(); }
        assert.deepEqual([s.went("dm"), s.status(), s.reminders.nextDue()], [0, ["dm pending 0"], null], "nothing to do while it's paused");
        await s.reminders.setSwitch("sending", true);
      }
      s.now += DAY;
      await s.reminders.tick();
      assert.equal(s.went("dm"), 1);
    });

test("a pause stops a confirmation email that's on its way, and new ones don't start", async (t) => {
  const s = await setup(t);
  for (const resume of [false, true]) {
    s.meanwhile("switches", async () => {
      await s.reminders.setSwitch("sending", false);
      if (resume) await s.reminders.setSwitch("sending", true);
    });
    await assert.rejects(s.reminders.setEmail(robin, `robin-${resume}@example.com`), resume ? { status: 503, message: /can't send emails right now/ } : BUSY);
    assert.equal(s.went("email"), 0);
    await s.reminders.setSwitch("sending", true);
  }
  await s.reminders.setSwitch("sending", false);
  s.during.switches = () => assert.fail("asked the ledger");
  await assert.rejects(s.reminders.setEmail(sam, "new@example.com"), BUSY);
  assert.equal(s.reminders.settings(sam).email, "sam@example.com", "the old address stays");
});

test("pausing DMs stops DMs and not emails", async (t) => {
  for (const resume of [false, true]) {
    const s = await setup(t);
    for (const did of [robin, sam]) await s.reminders.set(did, KEY, when);
    s.now = NINE;
    let first = true;
    s.during.claim = async () => {
      if (!first) return;
      first = false;
      await s.reminders.setSwitch("dms", false);
      if (resume) await s.reminders.setSwitch("dms", true);
    };
    await s.reminders.tick();
    assert.deepEqual([s.went("dm"), s.went("email")], [0, 1]);
    assert.deepEqual([s.reminders.isOn("dm"), s.reminders.isOn("email")], [resume, true]);
    await s.reminders.setSwitch("dms", true);
    s.now += DAY;
    await s.reminders.tick();
    assert.deepEqual([s.went("dm"), s.went("email")], [1, 1]);
  }
});

test("if the ledger can't be told about a pause, it's still paused, and the ledger hears later", async (t) => {
  for (const lose of ["question", "answer"]) for (const restarted of [false, true]) {
    const s = await setup(t);
    await s.reminders.set(robin, KEY, when);
    s.now = NINE;
    s.lose = lose;
    assert.deepEqual(await s.reminders.setSwitch("sending", false), { on: false, saved: false });
    if (restarted) s.restart();
    await s.reminders.tick();
    assert.equal(s.went("dm"), 0);
    const { sending } = await s.reminders.switches();
    assert.deepEqual([sending.on, sending.saved], [false, false]);
    s.lose = null;
    assert.equal(s.reminders.nextDue(), NINE + MINUTE, "it tries again in a minute, not over and over");
    s.now += MINUTE;
    await s.reminders.tick();
    assert.equal(s.ledgerSays(), false);
    assert.equal((await s.reminders.switches()).sending.saved, true);
    assert.deepEqual([s.went("dm"), s.reminders.nextDue()], [0, null]);
  }
});

test("if turning on doesn't get through, it stays paused on both sides", async (t) => {
  for (const lose of ["question", "answer"]) for (const restarted of [false, true]) {
    const s = await setup(t);
    await s.reminders.setSwitch("sending", false);
    s.lose = lose;
    assert.deepEqual(await s.reminders.setSwitch("sending", true), { on: false, saved: false });
    s.lose = null;
    if (restarted) s.restart();
    s.now += MINUTE;
    await s.reminders.tick();
    assert.deepEqual([await s.on(), s.ledgerSays()], [false, false], lose);
    assert.deepEqual(await s.reminders.setSwitch("sending", true), ON);
    assert.equal(s.ledgerSays(), true);
  }
});

test("turning on that arrives late can't undo a newer pause, even after a restart", async (t) => {
  const s = await setup(t);
  await s.reminders.setSwitch("sending", false);
  s.lose = "question";
  s.packets = [];
  await s.reminders.setSwitch("sending", true);
  const late = s.packets.find(([, , [, on]]) => on);
  s.lose = null;
  s.restart();
  assert.deepEqual(await s.reminders.setSwitch("sending", false), OFF);
  const { number } = s.ledger.switches().sending;
  assert.deepEqual(s.ledger.ask(...late), { answer: { on: false, number } });
  assert.deepEqual([await s.on(), s.ledgerSays()], [false, false]);
});

test("a pause while turning on is waiting wins, whichever answer comes first", async (t) => {
  const s = await setup(t);
  await s.reminders.setSwitch("sending", false);
  s.meanwhile("setSwitch", async () => assert.deepEqual(await s.reminders.setSwitch("sending", false), OFF));
  assert.deepEqual(await s.reminders.setSwitch("sending", true), OFF);
  assert.deepEqual([await s.on(), s.ledgerSays()], [false, false]);
  // Asking how things are, or a run, doesn't get in the way of turning on.
  s.meanwhile("setSwitch", async () => {
    await s.reminders.switches();
    await s.reminders.tick();
  });
  assert.deepEqual(await s.reminders.setSwitch("sending", true), ON);
});

test("whichever was asked for last wins, even while the site is still starting", async (t) => {
  for (const name of ["sending", "dms"]) for (const cold of [false, true]) for (const last of [false, true]) {
    const s = await setup(t);
    await s.reminders.setSwitch(name, last);
    if (cold) s.restart();
    // Hold up each answer in turn, so they can come back in any order.
    for (const slow of ["state", "switches", "setSwitch", null]) {
      const gate = Promise.withResolvers();
      if (slow) s.meanwhile(slow, () => gate.promise);
      const first = s.reminders.setSwitch(name, !last);
      const second = s.reminders.setSwitch(name, last);
      for (let i = 0; i < 20; i++) await new Promise(setImmediate);
      gate.resolve();
      await Promise.all([first, second]);
      delete s.during[slow];
      assert.deepEqual([await s.on(name), s.ledgerSays(name)], [last, last], `${name} ${cold} ${last} ${slow}`);
      if (cold) s.restart();
      assert.equal(await s.on(name), last);
    }
  }
});

test("an older on does nothing at all if a pause came while the site was starting", async (t) => {
  for (const name of ["sending", "dms"]) for (const broken of [false, true]) {
    const s = await setup(t);
    await s.reminders.setSwitch(name, false);
    s.restart();
    s.packets = [];
    // The site is slow to start, or can't.
    const gate = Promise.withResolvers();
    s.during.state = () => gate.promise;
    const on = s.reminders.setSwitch(name, true).catch((error) => error);
    assert.deepEqual(await s.reminders.setSwitch(name, false), OFF);
    if (broken) gate.reject(new Error("made-up"));
    else gate.resolve();
    const answer = await on;
    if (broken) assert.equal(answer.status, 503);
    else assert.deepEqual(answer, OFF);
    assert.ok(s.packets.every(([, , [, value]]) => value === false), "the ledger never hears it");
    assert.deepEqual([await s.on(name).catch(() => false), s.ledgerSays(name)], [false, false]);
  }
});

test("turning on twice at once works, even if it runs in between", async (t) => {
  const s = await setup(t);
  await s.reminders.setSwitch("sending", false);
  const gate = Promise.withResolvers();
  let second;
  s.meanwhile("setSwitch", async () => {
    s.meanwhile("setSwitch", () => gate.promise);
    second = s.reminders.setSwitch("sending", true);
  });
  await s.reminders.setSwitch("sending", true);
  await s.reminders.tick();
  gate.resolve();
  assert.deepEqual([await second, s.ledgerSays()], [ON, true]);
});

test("if the site is closed, turning on says so and leaves it paused", async (t) => {
  const s = await setup(t);
  s.ledger.ask = () => ({ closed: true });
  await assert.rejects(s.restart().setSwitch("sending", true), { status: 503, message: /closed while we fix something/ });
  assert.equal(s.reminders.isOn("email"), false);
});

test("turning on while a pause is being saved wins, if it's newer", async (t) => {
  const s = await setup(t);
  s.meanwhile("setSwitch", async () => assert.deepEqual(await s.reminders.setSwitch("sending", true), ON));
  assert.deepEqual(await s.reminders.setSwitch("sending", false), ON);
  assert.deepEqual([await s.on(), s.ledgerSays()], [true, true]);
});

test("a pause gets through even if the ledger has a higher number", async (t) => {
  const s = await setup(t);
  s.ledger.setSwitch("sending", true, 50);
  assert.deepEqual(await s.reminders.setSwitch("sending", false), OFF);
  assert.deepEqual([s.ledgerSays(), s.ledger.switches().sending.number], [false, 51]);
});

test("an address change doesn't send anything if it's paused halfway", async (t) => {
  const s = await setup(t);
  // The ledger doesn't hear about the pause, so it would say yes.
  s.meanwhile("record", async () => {
    s.lose = "question";
    await s.reminders.setSwitch("sending", false);
  });
  await assert.rejects(s.reminders.setEmail(robin, "robin@example.com"), BUSY);
  assert.deepEqual([s.went("email"), s.ledgerSays()], [0, true]);
});

test("what's paused is said before anyone chooses", async (t) => {
  const s = await setup(t);
  const all = "Reminders are paused right now.";
  assert.deepEqual(s.reminders.paused(), { dm: null, email: null });
  await s.reminders.setSwitch("dms", false);
  assert.deepEqual(s.reminders.paused(), { dm: "Bluesky DMs are paused right now.", email: null });
  let asked = 0;
  s.fakes.dm.canSend = async () => (asked++, true);
  await assert.rejects(s.reminders.setDm(sam, true), { ...BUSY, message: "Bluesky DMs are paused right now." });
  assert.equal(asked, 0);
  assert.equal((await s.reminders.setDm(robin, false)).dm, false); // Off always works.
  await s.reminders.setSwitch("sending", false);
  assert.deepEqual(s.reminders.paused(), { dm: all, email: all });
  await s.reminders.setSwitch("dms", true);
  assert.deepEqual(s.reminders.paused(), { dm: all, email: all });
  await s.reminders.setSwitch("sending", true);
  assert.deepEqual(s.reminders.paused(), { dm: null, email: null });
});

test("paused DMs are left alone, and don't crowd out emails", async (t) => {
  const s = await setup(t);
  for (let i = 0; i < 45; i++) await s.reminders.set(robin, `3kabcdefgh${String(i).padStart(3, "2").replace(/[01]/g, "a")}`.slice(0, 11) + String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26)), when);
  await s.reminders.setSwitch("dms", false);
  s.now = NINE;
  await s.reminders.tick();
  await s.reminders.set(sam, KEY, { ...when, opensOn: "2027-07-01" });
  s.now += DAY;
  s.asked = [];
  await s.reminders.tick();
  assert.deepEqual([s.went("dm"), s.went("email"), s.asked.filter((name) => name === "claim").length], [0, 1, 1]);
  // Paused again partway through a run: the rest aren't asked about.
  await s.reminders.setSwitch("dms", true);
  s.asked = [];
  s.meanwhile("claim", () => s.reminders.setSwitch("dms", false));
  await s.reminders.tick();
  assert.deepEqual([s.went("dm"), s.asked.filter((name) => name === "claim").length], [0, 1]);
});

test("if the two disagree, it's paused until an admin turns it on again", async (t) => {
  for (const change of [(l) => l.setSwitch("sending", false), (l) => l.setSwitch("sending", true)]) {
    for (const notice of [(s) => s.reminders.switches(), (s) => s.restart().ready()]) {
      const s = await setup(t);
      change(s.ledger); // Nothing of ours does this.
      await notice(s);
      await s.reminders.tick();
      assert.deepEqual([await s.on(), s.ledgerSays()], [false, false]);
      assert.deepEqual(await s.reminders.setSwitch("sending", true), ON);
    }
  }
  // The ledger was held off for a moment, and the office never knew.
  const held = await setup(t);
  held.officeForce = undefined;
  held.force = "sending";
  held.ledger.switches();
  held.force = undefined;
  await held.reminders.switches();
  assert.equal(held.reminders.isOn("email"), false);
  // It also notices when it's about to send another kind of email.
  const email = await setup(t);
  email.ledger.setSwitch("sending", false);
  await assert.rejects(email.reminders.setEmail(robin, "robin@example.com"), BUSY);
  email.ledger.setSwitch("sending", true);
  await assert.rejects(email.reminders.setEmail(robin, "robin@example.com"), BUSY);
  assert.equal(email.went("email"), 0);
  // And when the ledger refuses a reminder.
  const s = await setup(t);
  await s.reminders.set(robin, KEY, when);
  s.ledger.setSwitch("sending", false);
  s.now = NINE;
  await s.reminders.tick();
  s.ledger.setSwitch("sending", true);
  s.now += DAY;
  await s.reminders.tick();
  assert.deepEqual([s.went("dm"), await s.on()], [0, false]);
});

test("FORCE_OFF stops what's on its way, and it stays off when that's gone", async (t) => {
  const s = await setup(t);
  await s.reminders.set(robin, KEY, when);
  s.now = NINE;
  // The ledger had already said yes.
  s.meanwhile("claim", async () => (s.officeForce = "sending"));
  await s.reminders.tick();
  assert.equal(s.went("dm"), 0);
  // Cloudflare restarts everything when a setting changes.
  delete s.officeForce;
  s.force = "sending";
  await s.restart().ready();
  const { sending } = await s.reminders.switches();
  assert.deepEqual([sending.on, sending.forced], [false, true]);
  assert.equal((await s.reminders.setSwitch("sending", true)).on, false);
  s.force = undefined;
  await s.restart().ready();
  s.now += DAY;
  await s.reminders.tick();
  assert.deepEqual([await s.on(), s.went("dm")], [false, 0]);
  assert.deepEqual(await s.reminders.setSwitch("sending", true), ON);
});

for (const [value, held] of [["sending", ["sending"]], ["dms", ["dms"]], ["", ["sending", "dms"]], ["nonsense", ["sending", "dms"]]])
  for (const down of [false, true])
    test(`FORCE_OFF ${JSON.stringify(value)}${down ? " while the ledger is down" : ""} leaves a pause behind when it's removed`, async (t) => {
      const s = await setup(t);
      for (const name of ["sending", "dms"]) assert.deepEqual(await s.reminders.setSwitch(name, true), ON);
      Object.assign(s, { force: value, down, asked: [] });
      s.restart();
      // Saved before anything is asked, in the database itself.
      const saved = () => s.db.all("SELECT name FROM switches WHERE is_on = 0 AND name <> 'agents' ORDER BY name DESC").map((r) => r.name);
      assert.deepEqual([saved(), s.asked], [held, []]);
      await s.reminders.ready().then(() => assert.ok(!down), () => assert.ok(down));
      // It's removed, and everything starts again.
      Object.assign(s, { force: undefined, down: false });
      await s.restart().ready();
      await s.reminders.tick();
      for (const name of ["sending", "dms"]) assert.deepEqual([await s.on(name), s.ledgerSays(name)], [!held.includes(name), !held.includes(name)], name);
      for (const name of held) assert.deepEqual(await s.reminders.setSwitch(name, true), ON);
    });

test("with FORCE_OFF set, Admin says it's saved only once both databases have the pause", async (t) => {
  const s = await setup(t);
  const sending = async () => {
    const { on, saved, forced } = (await s.reminders.switches()).sending;
    return [on, saved, forced];
  };
  assert.deepEqual(await sending(), [true, true, false]);
  s.down = true;
  assert.deepEqual(await sending(), [true, false, false]);
  // Set without a restart, and the ledger can't hear about it.
  Object.assign(s, { force: "sending", down: true });
  assert.deepEqual(await sending(), [false, false, true]);
  s.down = false;
  // The ledger answers questions, but doesn't get the pause, or its answer is lost.
  for (const lose of ["question", "answer"]) {
    Object.assign(s, { lose, now: s.now + 2 * MINUTE });
    assert.deepEqual(await sending(), [false, false, true], lose);
  }
  Object.assign(s, { lose: null, now: s.now + 2 * MINUTE });
  assert.deepEqual(await sending(), [false, true, true]);
  s.force = undefined;
  assert.deepEqual(await sending(), [false, true, false]);
});

test("FORCE_OFF leaves a pause behind even if a running office only notices it while sending", async (t) => {
  for (const late of [false, true]) {
    const s = await setup(t);
    await s.reminders.set(robin, KEY, when);
    s.now = NINE;
    // Before the run, or after the ledger has said yes to this message.
    const set = () => Object.assign(s, { force: "sending", down: true });
    if (late) s.meanwhile("claim", async () => set());
    else set();
    await s.reminders.tick();
    assert.equal(s.went("dm"), 0);
    Object.assign(s, { force: undefined, down: false, now: s.now + DAY });
    await s.restart().ready();
    await s.reminders.tick();
    assert.deepEqual([await s.on(), s.went("dm")], [false, 0]);
  }
});

test("FORCE_OFF also stops a switch that's being turned on, even if it's removed before the answer comes", async (t) => {
  for (const name of ["sending", "dms"]) {
    const s = await setup(t);
    await s.reminders.setSwitch(name, false);
    s.meanwhile("setSwitch", async () => {
      Object.assign(s, { force: name, down: true });
      assert.equal((await s.reminders.switches())[name].on, false);
      Object.assign(s, { force: undefined, down: false });
    });
    assert.equal((await s.reminders.setSwitch(name, true)).on, false);
    await s.restart().ready();
    assert.deepEqual([await s.on(name), s.ledgerSays(name)], [false, false]);
    assert.deepEqual(await s.reminders.setSwitch(name, true), ON);
  }
});

test("Admin never goes by an answer from before the newest change", async (t) => {
  for (const nth of [1, 2, 3])
    for (const on of [true, false]) {
      const s = await setup(t);
      await s.reminders.setSwitch("sending", !on);
      let n = 0;
      s.during.switches = async () => { if (++n === nth) await s.reminders.setSwitch("sending", on); };
      const first = (await s.reminders.switches()).sending;
      if (nth < 3) assert.deepEqual([first.on, first.saved], [on, true]);
      const then = (await s.reminders.switches()).sending;
      assert.deepEqual([then.on, then.saved], [on, true]);
    }
  // If it keeps changing, it doesn't claim to be saved.
  const s = await setup(t);
  let on = false;
  s.during.switches = async () => { await s.reminders.setSwitch("sending", on); on = !on; };
  assert.equal((await s.reminders.switches()).sending.saved, false);
});

test("nothing can be turned on while only the office has FORCE_OFF", async (t) => {
  const s = await setup(t);
  for (const ask of [() => s.reminders.switches(), () => s.reminders.setSwitch("sending", true)]) {
    assert.deepEqual(await s.reminders.setSwitch("sending", true), ON);
    s.officeForce = "sending";
    await ask();
    assert.deepEqual({ ...s.db.get("SELECT is_on, tell_at FROM switches WHERE name = 'sending'") }, { is_on: 0, tell_at: null }, "and the ledger knows");
    assert.equal(await s.on(), false);
    delete s.officeForce;
    assert.equal(await s.on(), false);
  }
  delete s.officeForce;
  await s.restart().ready();
  assert.deepEqual([await s.on(), s.ledgerSays()], [false, false]);
});

test("the ledger ignores anything that isn't newer", async (t) => {
  const { ledger } = await setup(t);
  ledger.setSwitch("dms", false, 20);
  assert.deepEqual(ledger.setSwitch("dms", true, 21), { on: true, number: 21 });
  assert.deepEqual(ledger.setSwitch("dms", true, 21), { on: true, number: 21 }, "safe to repeat");
  for (const number of [21, 20, 1]) assert.deepEqual(ledger.setSwitch("dms", false, number), { on: true, number: 21 });
  for (const wrong of [0, -1, 1.5, "22", null, NaN]) assert.throws(() => ledger.setSwitch("dms", false, wrong), /Not a switch/);
  assert.equal(ledger.switches().dms.on, true);
});

test("only the two values and the names we know work", async (t) => {
  const { reminders } = await setup(t);
  for (const [name, on] of [["sending", 1], ["sending"], ["everything", false], [undefined, true]])
    await assert.rejects(reminders.setSwitch(name, on), { status: 400 });
});
