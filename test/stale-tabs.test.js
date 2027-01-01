import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runTool } from "../src/agent-tools.js";
import { createFakeHost } from "../src/fake-host.js";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { PEOPLE } from "../src/people.js";
import { createPretendSignIn } from "../src/pretend.js";
import { createReminders } from "../src/reminders.js";
import { createFakeSenders } from "../src/senders.js";
import { startApp } from "../src/server.js";
import { askForReminder, createLetters } from "../src/shared/letters.js";
import { ENVELOPE, LETTER } from "../src/shared/names.js";

// Our server can't see letters, so a tab that's been open for hours could ask for
// something that isn't true any more: a reminder for a letter that was deleted,
// or an old date.
const robin = PEOPLE[0].did;
const zone = "America/Los_Angeles";
const [june, july, august] = ["2027-06-30", "2027-07-31", "2027-08-31"];
const HOUR = 60 * 60_000;

async function start(t) {
  const s = { now: Date.parse("2026-12-31T20:00:00Z"), lost: false };
  const now = () => s.now;
  const host = createFakeHost({ people: PEOPLE });
  const { ledger } = openLocalLedger({ now });
  // `hold` is waited for before the ledger hears about a change.
  const slow = new Proxy(ledger, { get: (_, name, all) => name === "ask" ? async (...input) => ledger.ask.call(all, ...input) : async (...input) => {
    if (name === "record") await s.hold?.(...input);
    if (s.down) throw new Error("No answer");
    const answer = await ledger[name](...input);
    if (s.loses === name) throw new Error("No answer"); // It did it, but we don't hear.
    return answer;
  } });
  s.db = openDatabase();
  s.senders = createFakeSenders({ people: PEOPLE, now });
  const create = () => createReminders({ startOn: true, db: s.db, now, ledger: slow, senders: s.senders, appUrl: "http://localhost:1" });
  s.reminders = create();
  s.restart = () => (s.restarted = create());
  const server = await startApp({ reminders: s.reminders, signIn: createPretendSignIn(PEOPLE), admins: new Set(), clock: { now }, port: 0, hostUrl: "http://localhost:1",
    limits: { request: async () => {}, account: async (_, method, path) => s.counter?.(method, path) } });
  t.after(() => { server.close(); s.reminders.close(); });
  // The same as the app's own: an error has the answer's code and number.
  s.api = async (method, path, input, did = robin) => {
    const res = await fetch(`http://localhost:${server.address().port}${path}`, {
      method, headers: { authorization: `Pretend ${did}`, "content-type": "application/json" }, body: input && JSON.stringify(input) });
    const value = await res.json();
    if (!res.ok) throw Object.assign(new Error(value.message), { code: value.error, version: value.version, status: res.status });
    return value;
  };
  s.call = async (name, input) => host.call(robin, name, input);
  s.letters = createLetters({ did: robin, call: async (_, name, input) => {
    if (s.lost && name.endsWith("getRecord")) throw Object.assign(new Error("Not here"), { code: "RecordNotFound" });
    return host.call(robin, name, input);
  } });
  // What a tab does with the letter it has on the page.
  const ask = (path, more) => (letter, read = () => s.letters.envelope(letter.key)) =>
    askForReminder(letter, { ask: (when) => s.api("PUT", path, { letter: letter.key, ...more, ...when }), read });
  s.set = ask("/api/reminder");
  s.turnOn = ask("/api/reminder/on", { on: true });
  // A tab still running the code from before this.
  s.old = (path, { key, opensOn, timeZone }, more) => s.api("PUT", path, { letter: key, opensOn, timeZone, ...more });
  s.write = async () => {
    const letter = await s.letters.seal({ text: "Made-up words", opensOn: june, timeZone: zone, now: s.now });
    await s.set(letter);
    return letter;
  };
  s.move = async (letter, opensOn) => {
    const moved = await s.letters.changeDate(letter.key, { opensOn, timeZone: zone, now: s.now });
    await s.set(moved);
    return moved;
  };
  s.remove = async (letter) => {
    await s.letters.remove(letter.key);
    await s.api("DELETE", "/api/reminder", { letter: letter.key });
  };
  s.have = async () => (await s.api("GET", "/api/reminders")).reminders.map(({ opensOn, done }) => (done ? "off" : opensOn));
  await s.api("PUT", "/api/dm", { on: true });
  return s;
}
const refused = { status: 409, code: "LetterChanged", message: /Reload the page/ };

test("moving a letter, and turning its reminder off and on, still work", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  assert.deepEqual(await s.have(), [june]);
  const moved = await s.move(letter, july);
  assert.deepEqual(await s.have(), [july]);
  await s.old("/api/reminder/on", moved, { on: false });
  assert.deepEqual(await s.have(), ["off"]);
  assert.equal((await s.turnOn(moved)).opensOn, july);
  assert.deepEqual(await s.have(), [july]);
  await s.move(letter, august);
  assert.deepEqual(await s.have(), [august]);
});

test("a tab open for hours can't bring back a deleted letter's reminder", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  await s.remove(letter);
  s.now += 9 * HOUR;
  for (const ask of [s.set, s.turnOn]) {
    assert.equal(await ask(letter), null, "it's told the letter is gone");
    assert.deepEqual(await s.have(), []);
  }
  // Turning it off doesn't leave anything behind either.
  await s.old("/api/reminder/on", letter, { on: false });
  assert.deepEqual(await s.have(), []);
});

test("a tab open for hours can't put an old date back", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  await s.move(letter, july);
  s.now += 9 * HOUR;
  for (const ask of [s.set, s.turnOn]) {
    assert.equal((await ask(letter)).opensOn, july);
    assert.deepEqual(await s.have(), [july]);
  }
});

test("a tab with the old code is refused, and changes nothing", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  const moved = await s.move(letter, july);
  for (const [path, more] of [["/api/reminder", {}], ["/api/reminder/on", { on: true }]]) {
    await assert.rejects(s.old(path, letter, more), refused);
    assert.deepEqual(await s.have(), [july]);
  }
  // Nothing to change is fine, and so is a letter we've never heard of.
  await s.old("/api/reminder", moved);
  await s.remove(letter);
  for (const [path, more] of [["/api/reminder", {}], ["/api/reminder/on", { on: true }]])
    await assert.rejects(s.old(path, letter, more), refused);
  assert.deepEqual(await s.have(), []);
  await s.old("/api/reminder", await s.letters.seal({ text: "Another", opensOn: june, timeZone: zone, now: s.now }));
  assert.deepEqual(await s.have(), [june]);
});

test("a change between reading the letter and asking again wins", async (t) => {
  const s = await start(t);
  for (const ask of [s.set, s.turnOn]) {
    const letter = await s.write();
    await s.move(letter, july);
    await assert.rejects(ask(letter, async () => {
      const read = await s.letters.envelope(letter.key);
      await s.remove(letter);
      return read;
    }), refused);
    assert.deepEqual(await s.have(), []);

    // Deleted, then back, then deleted again: the first deletion's number is old.
    const back = async () => {
      await s.remove(letter).catch(() => s.api("DELETE", "/api/reminder", { letter: letter.key }));
      return { ...letter, opensOn: august };
    };
    await assert.rejects(ask(letter, back), refused);
    assert.deepEqual(await s.have(), []);
  }
  const letter = await s.write();
  await s.move(letter, july);
  await assert.rejects(s.set(letter, async () => {
    const read = await s.letters.envelope(letter.key);
    await s.move(letter, august);
    return read;
  }), refused);
  assert.deepEqual(await s.have(), [august]);
});

// Holds the ledger's answer to one change, until `go`.
const hold = (s, which) => {
  const held = {};
  const wait = new Promise((resolve, reject) => Object.assign(held, { go: resolve, lose: () => reject(new Error("No answer")) }));
  held.started = new Promise((resolve) => {
    s.hold = (change) => which(change) ? (resolve(), wait) : undefined;
  });
  return held;
};
const isJuly = ({ kind, value }) => kind === "date" && value.opensOn === july;

test("moving a letter back while the first move is still being saved", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  const held = hold(s, isJuly);
  const first = s.move(letter, july);
  await held.started;
  await s.move(letter, june); // The server still has June, but July is on its way.
  held.go();
  await first;
  assert.deepEqual(await s.have(), [june]);
  assert.equal((await s.letters.envelope(letter.key)).opensOn, june);
});

test("moving a letter back after the first move's answer got lost", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  const held = hold(s, isJuly);
  const first = s.move(letter, july);
  await held.started;
  held.lose();
  await assert.rejects(first, { status: 503 });
  s.hold = undefined;
  await assert.rejects(s.old("/api/reminder", letter), refused);
  let reads = 0;
  const back = await s.letters.changeDate(letter.key, { opensOn: june, timeZone: zone, now: s.now });
  await s.set(back, () => (reads++, s.letters.envelope(letter.key)));
  assert.equal(reads, 1);
  assert.deepEqual(await s.have(), [june]);
  // It's settled now, so asking for the same again does nothing.
  await s.old("/api/reminder", back);
});

test("a move that got lost after the letter was read counts too", async (t) => {
  const s = await start(t);
  for (const gone of [false, true]) {
    const letter = await s.write();
    await s.move(letter, july);
    await s.move(letter, august);
    // Without a reminder here, there's nothing to say it's moving.
    if (gone) await s.api("DELETE", "/api/reminder/waiting", { letter: letter.key, opensOn: august, timeZone: zone });
    const held = hold(s, isJuly);
    await assert.rejects(s.set({ ...letter, opensOn: june }, async () => {
      const read = await s.letters.envelope(letter.key);
      const moving = s.move(letter, july);
      await held.started;
      held.lose();
      await assert.rejects(moving, { status: 503 });
      return read;
    }), refused);
    s.hold = undefined;
    assert.deepEqual(await s.have(), gone ? [] : [august]);
    await s.remove(letter);
  }
});

test("an old list can't bring back a reminder whose date can't be read any more", async (t) => {
  const s = await start(t);
  const unreadable = (letter) => s.api("DELETE", "/api/reminder/waiting", { letter: letter.key, opensOn: june, timeZone: zone });
  const letter = await s.write();
  await unreadable(letter);
  assert.deepEqual(await s.have(), []);
  s.now += 9 * HOUR;
  for (const ask of [s.set, s.turnOn]) {
    let reads = 0;
    assert.equal(await ask(letter, async () => (reads++, { ...letter, opensOn: undefined })), null);
    assert.equal(reads, 1);
    assert.deepEqual(await s.have(), []);
  }
  // The daily job doesn't take it for a choice.
  s.now += HOUR;
  await s.reminders.settleChanges();
  // Once the date can be read, the reminder comes back, on that date, and works.
  const fixed = await s.letters.changeDate(letter.key, { opensOn: july, timeZone: zone, now: s.now });
  assert.equal((await s.set(fixed)).opensOn, july);
  assert.deepEqual(await s.have(), [july]);
  s.now = Date.parse("2027-08-01T20:00:00Z");
  await s.reminders.tick();
  const [{ deliveries }] = (await s.api("GET", "/api/reminders")).reminders;
  assert.deepEqual(deliveries.map(({ channel, status }) => [channel, status]), [["dm", "sent"]]);
});

test("one that isn't waiting for that date leaves no mark", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  await s.api("DELETE", "/api/reminder/waiting", { letter: letter.key, opensOn: august, timeZone: zone });
  assert.deepEqual(await s.have(), [june]);
  // Nor does one for a letter we've never heard of, so adding it still just works.
  const other = await s.letters.seal({ text: "Another", opensOn: june, timeZone: zone, now: s.now });
  await s.api("DELETE", "/api/reminder/waiting", { letter: other.key, opensOn: june, timeZone: zone });
  await s.old("/api/reminder", other);
  assert.deepEqual(await s.have(), [june, june]);
});

test("a tab from before someone deleted their account can't bring anything back", async (t) => {
  const s = await start(t);
  const gone = await s.write();
  const moved = await s.write();
  const same = await s.write();
  await s.letters.remove(gone.key);
  await s.letters.changeDate(moved.key, { opensOn: july, timeZone: zone, now: s.now });
  await s.api("DELETE", "/api/me");
  await s.api("PUT", "/api/dm", { on: true }); // They come back.
  s.now += 9 * HOUR;
  for (const ask of [s.set, s.turnOn]) assert.equal(await ask(gone), null);
  await assert.rejects(s.old("/api/reminder", gone), refused);
  assert.deepEqual(await s.have(), []);
  assert.equal((await s.set(moved)).opensOn, july);
  assert.equal((await s.set(same)).opensOn, june);
  assert.deepEqual((await s.have()).sort(), [june, july]);
  // A new letter still gets its reminder.
  await s.write();
  assert.deepEqual((await s.have()).sort(), [june, june, july]);
});

test("a request that starts while an account is being deleted brings nothing back", async (t) => {
  for (const when of ["finishes after it", "finishes before it"])
    for (const [method, path, input] of [
      ["PUT", "/api/dm", { on: true }], ["PUT", "/api/delivery", { on: false }], ["PUT", "/api/email", { email: "robin@example.com" }],
      ["PUT", "/api/reminder", { letter: "3kabcdefghij2", opensOn: june, timeZone: zone }],
    ]) {
      const s = await start(t);
      await s.write();
      const held = hold(s, ({ kind }) => kind === "account");
      const deleting = s.api("DELETE", "/api/me");
      await held.started;
      let go;
      const counted = new Promise((started) => {
        s.counter = (_, at) => at === path && (started(), when === "finishes after it" && new Promise((done) => (go = done)));
      });
      const asking = s.api(method, path, input);
      asking.catch(() => {});
      await counted;
      if (go) {
        held.go();
        await deleting;
        go();
      }
      await assert.rejects(asking, { status: 409 }, `${method} ${path}, ${when}`);
      held.go();
      await deleting;
      for (const table of ["people", "reminders", "agents"]) assert.deepEqual(s.db.all(`SELECT * FROM ${table}`), [], `${path}, ${when}: ${table}`);
      // After that they can start again.
      s.counter = undefined;
      assert.equal((await s.api("PUT", "/api/dm", { on: true })).dm, true);
    }
});

test("a deletion we never heard back about ends what's waiting when the daily job finishes it", async (t) => {
  const s = await start(t);
  await s.write();
  s.loses = "record";
  await assert.rejects(s.api("DELETE", "/api/me"), { status: 503 });
  s.loses = undefined;
  let go;
  const counted = new Promise((started) => { s.counter = () => (started(), new Promise((done) => (go = done))); });
  const asking = s.api("PUT", "/api/dm", { on: true });
  asking.catch(() => {});
  await counted;
  await s.reminders.settleChanges();
  assert.deepEqual(s.db.all("SELECT * FROM people"), []);
  go();
  await assert.rejects(asking, { status: 409 });
  // One that starts after that isn't held up by the deletion that failed.
  s.counter = undefined;
  assert.equal((await s.api("PUT", "/api/dm", { on: true })).dm, true);
});

test("a deletion the daily job finishes counts after every later wait too", async (t) => {
  const emailing = async (s, text) => {
    const { send } = s.senders.email;
    let go;
    const sending = new Promise((started) => {
      s.senders.email.send = (message) => send({ ...message, askLedger: async () => {
        await message.askLedger();
        if (message.text.includes(text)) await new Promise((done) => (started(), (go = done)));
      } });
    });
    const asking = s.api("PUT", "/api/email", { email: "robin@example.com" });
    asking.catch(() => {});
    await sending;
    return { asking, go };
  };
  // Each gives what was asked for, once it's waiting, and how to let it go on.
  const waits = {
    "checking their chat settings": async (s) => {
      let go;
      const asked = new Promise((started) => { s.senders.dm.canSend = () => (started(), new Promise((done) => (go = () => done(true)))); });
      const asking = s.api("PUT", "/api/dm", { on: true });
      asking.catch(() => {});
      await asked;
      return { asking, go };
    },
    "saving their new address": async (s) => {
      const held = hold(s, ({ kind }) => kind === "address");
      const asking = s.api("PUT", "/api/email", { email: "robin@example.com" });
      asking.catch(() => {});
      await held.started;
      return { asking, go: held.go };
    },
    "telling their old address": (s) => emailing(s, "We won't send letter reminders to this address"),
    "sending the link to their new address": (s) => emailing(s, "Confirm this address"),
    "saving an agent's letter": async (s) => {
      let go, started;
      const saving = new Promise((done) => (started = done));
      const waiting = new Promise((done) => (go = done));
      const asking = runTool({
        name: "create_letter", did: robin, reminders: s.reminders, now: s.now, appUrl: "http://localhost:1",
        input: { id: "6f1c1a52-8f0e-4c57-9d3e-0d8a51b7c001", text: "Made-up words", opens_on: june, time_zone: zone },
        call: async (_, name, input) => {
          const answer = await s.call(name, input);
          if (/applyWrites|createRecord|putRecord/.test(name)) started(), await waiting;
          return answer;
        },
      });
      asking.catch(() => {});
      await saving;
      return { asking, go };
    },
  };
  for (const [what, begin] of Object.entries(waits)) {
    const s = await start(t);
    await s.write();
    await s.api("PUT", "/api/email", { email: "old@example.com" });
    s.db.run("UPDATE people SET confirmed = 1, token = NULL, token_ends = NULL");
    s.loses = "record";
    await assert.rejects(s.api("DELETE", "/api/me"), { status: 503 });
    s.loses = undefined;
    const before = s.senders.outbox().length;
    const { asking, go } = await begin(s);
    const told = s.senders.outbox().length - before;
    assert.equal(told, what.startsWith("sending the link") ? 1 : 0, what); // The old address, before the deletion was done.
    await s.reminders.settleChanges();
    assert.deepEqual(s.db.all("SELECT * FROM reminders"), [], what);
    // The agent's letter is in their own account by now, so it isn't refused. They
    // come back before it's done, and it still gets no reminder.
    const byAgent = what.includes("agent");
    if (byAgent) await s.api("PUT", "/api/dm", { on: true });
    go();
    if (byAgent) {
      await asking;
      assert.equal((await s.letters.list()).length, 2);
      assert.deepEqual(s.db.all("SELECT * FROM reminders"), []);
      await s.api("DELETE", "/api/me");
    }
    else await assert.rejects(asking, { status: 409 }, what);
    for (const table of ["people", "reminders", "deliveries"]) assert.deepEqual(s.db.all(`SELECT * FROM ${table}`), [], `${what}: ${table}`);
    assert.equal(s.senders.outbox().length, before + told, what);
    // Nothing is left with their account ID, here or after a restart.
    await s.restart().settleChanges();
    assert.deepEqual(s.db.all("SELECT * FROM choices WHERE did = ?", robin), [], what);
    // What they ask for after that works.
    s.hold = undefined;
    s.senders.dm.canSend = async () => true;
    assert.equal((await s.api("PUT", "/api/dm", { on: true })).dm, true, what);
  }
});

test("what someone chooses after an address is refused like that stays", async (t) => {
  for (const when of ["before the daily job", "while it's saving", "while it's checking with Bluesky"]) {
    const s = await start(t);
    await s.write();
    s.loses = "record";
    await assert.rejects(s.api("DELETE", "/api/me"), { status: 503 });
    s.loses = undefined;
    const held = hold(s, ({ kind }) => kind === "address");
    const asking = s.api("PUT", "/api/email", { email: "robin@example.com" });
    asking.catch(() => {});
    await held.started;
    await s.reminders.settleChanges();
    held.go();
    await assert.rejects(asking, { status: 409 });
    assert.equal(s.db.all("SELECT * FROM choices WHERE did = ?", robin).length, 1);
    if (when.startsWith("before")) {
      s.hold = undefined;
      await s.api("PUT", "/api/dm", { on: true });
      await s.reminders.settleChanges();
    } else if (when.endsWith("Bluesky")) {
      s.hold = undefined;
      let go;
      const asked = new Promise((started) => { s.senders.dm.canSend = () => (started(), new Promise((done) => (go = () => done(true)))); });
      const choosing = s.api("PUT", "/api/dm", { on: true });
      await asked;
      await s.reminders.settleChanges();
      go();
      await choosing;
    } else {
      const saving = hold(s, ({ kind }) => kind === "account");
      const settling = s.reminders.settleChanges();
      await saving.started;
      await s.api("PUT", "/api/dm", { on: true });
      saving.go();
      await settling;
    }
    s.now += HOUR; // By then, anything the ledger doesn't have is turned off.
    await s.restart().settleChanges();
    assert.equal((await s.api("GET", "/api/settings")).dm, true, when);
    assert.deepEqual(s.db.all("SELECT kind FROM choices WHERE did = ? AND kind = 'dm'", robin).length, 1, when);
  }
});

test("what someone chooses while the daily job is busy with someone else stays", async (t) => {
  for (const [path, input, kept] of [
    ["/api/dm", { on: true }, { dm: true }],
    ["/api/email", { email: "fresh@example.com" }, { email: "fresh@example.com" }],
  ]) {
    const s = await start(t);
    s.senders.dm.canSend = async () => true;
    const people = [PEOPLE[0].did, PEOPLE[2].did];
    const as = (did) => (method, path, input) => s.api(method, path, input, did);
    for (const did of people) await as(did)("PUT", "/api/delivery", { on: true });
    s.loses = "record";
    for (const did of people) await assert.rejects(as(did)("DELETE", "/api/me"), { status: 503 });
    s.loses = undefined;
    const held = [];
    for (const did of people) {
      const one = hold(s, (change) => change.kind === "address");
      const asking = as(did)("PUT", "/api/email", { email: "old@example.com" });
      asking.catch(() => {});
      await one.started;
      held.push({ ...one, asking });
    }
    s.hold = undefined;
    await s.reminders.settleChanges();
    for (const { go, asking } of held) go(), await assert.rejects(asking, { status: 409 });
    const left = () => s.db.all("SELECT did FROM choices WHERE kind = 'address' AND value = 'changed'").map(({ did }) => did).sort();
    assert.deepEqual(left(), [...people].sort());
    // Whoever the job takes first, the other one chooses something meanwhile.
    const saving = hold(s, ({ kind }) => kind === "account");
    let busyWith;
    const { hold: waits } = s;
    s.hold = (change) => (change.kind === "account" && (busyWith ??= change.did), waits(change));
    const settling = s.reminders.settleChanges();
    await saving.started;
    const other = people.find((did) => did !== busyWith);
    await as(other)("PUT", path, input);
    saving.go();
    await settling;
    s.now += HOUR;
    await s.restart().settleChanges();
    const settings = await as(other)("GET", "/api/settings");
    for (const [name, value] of Object.entries(kept)) assert.equal(settings[name], value, `${path}: ${name}`);
    assert.deepEqual(s.db.all("SELECT * FROM choices WHERE did = ?", busyWith), [], path);
  }
});

test("turning DMs on after a deletion that failed stays, even if it's finished meanwhile", async (t) => {
  const s = await start(t);
  s.loses = "record";
  await assert.rejects(s.api("DELETE", "/api/me"), { status: 503 });
  s.loses = undefined;
  const held = hold(s, ({ kind }) => kind === "dm");
  const asking = s.api("PUT", "/api/dm", { on: true });
  await held.started;
  await s.reminders.settleChanges();
  held.go();
  assert.equal((await asking).dm, true);
  await s.restart().settleChanges();
  assert.equal((await s.api("GET", "/api/settings")).dm, true);
});

test("two deletions at once: nothing gets in until both are done", async (t) => {
  const s = await start(t);
  await s.write();
  const held = hold(s, ({ kind }) => kind === "account");
  const first = s.api("DELETE", "/api/me");
  await held.started;
  s.hold = undefined;
  await s.api("DELETE", "/api/me");
  await assert.rejects(s.api("PUT", "/api/dm", { on: true }), { status: 409 });
  held.go();
  await first;
  assert.equal((await s.api("PUT", "/api/dm", { on: true })).dm, true);
});

test("an account deletion that's still being saved counts too", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  const moved = await s.letters.changeDate(letter.key, { opensOn: july, timeZone: zone, now: s.now });
  const held = hold(s, ({ kind }) => kind === "account");
  let deleting;
  await assert.rejects(s.set(moved, async () => {
    deleting = s.api("DELETE", "/api/me");
    await held.started;
    return moved;
  }), { status: 409 });
  held.go();
  await deleting;
  assert.deepEqual(await s.have(), []);
});

test("after an account is deleted, only a scrambled note of it is left, for 62 days", async (t) => {
  const s = await start(t);
  await s.write();
  await s.api("DELETE", "/api/me");
  const all = () => s.db.all("SELECT name FROM sqlite_schema WHERE type = 'table'").flatMap(({ name }) => s.db.all(`SELECT * FROM "${name}"`).map((row) => ({ ...row, table: name })));
  const notes = () => s.db.all("SELECT * FROM choices");
  assert.equal(notes().length, 1);
  assert.doesNotMatch(JSON.stringify(all()), new RegExp(robin));
  // The daily job doesn't take it for a person, or start its time again.
  const [note] = notes();
  s.now += 61 * 24 * HOUR;
  await s.reminders.settleChanges();
  assert.deepEqual(notes(), [note]);
  s.now += 2 * 24 * HOUR;
  await s.reminders.settleChanges();
  assert.deepEqual(notes(), []);
});

// The cleanup is for the date the tab saw, and the move is for a newer one.
test("a letter moved again after its reminder was taken away keeps its newest date", async (t) => {
  for (const when of ["saved after", "saved before, but we didn't hear"]) {
    const s = await start(t);
    const letter = await s.write();
    const held = when === "saved after" && hold(s, isJuly);
    if (!held) s.loses = "record";
    const first = s.move(letter, july);
    if (held) await held.started;
    else await assert.rejects(first, { status: 503 });
    s.loses = undefined;
    await s.api("DELETE", "/api/reminder/waiting", { letter: letter.key, opensOn: june, timeZone: zone });
    assert.deepEqual(await s.have(), []);
    await s.move(letter, august);
    assert.deepEqual(await s.have(), [august]);
    if (held) {
      held.go();
      await first;
    }
    assert.deepEqual(await s.have(), [august], when);
    // The daily job copies what the ledger has, also after a restart.
    s.now += 24 * HOUR;
    await s.reminders.settleChanges();
    assert.deepEqual(await s.have(), [august], when);
    await s.restart().settleChanges();
    assert.deepEqual(s.restarted.list(robin).map(({ opensOn }) => opensOn), [august], when);
  }
});

test("a move while its reminder is off counts, for a tab that's turning it on", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  await s.old("/api/reminder/on", letter, { on: false });
  await assert.rejects(s.turnOn(letter, async () => {
    const read = await s.letters.envelope(letter.key);
    await s.move(letter, july);
    return read;
  }), refused);
  assert.deepEqual(await s.have(), ["off"]);
  await s.turnOn(letter);
  assert.deepEqual(await s.have(), [july]);
});

// Both moves begin with no reminder here, so nothing in its row says they're
// still going. The older one is heard back about last.
test("a date that looks saved already is saved again if an older tab's move may still win", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  await s.api("DELETE", "/api/reminder/waiting", { letter: letter.key, opensOn: june, timeZone: zone });
  const first = hold(s, ({ value }) => value.opensOn === august);
  const moving = s.move(letter, august);
  await first.started;
  s.hold = undefined;
  // Another app moves it, and a tab with an old number for it asks for July.
  await s.move(letter, july);
  assert.deepEqual(await s.have(), [july]);
  const last = hold(s, ({ value }) => value.opensOn === june);
  const third = s.move(letter, june);
  await last.started;
  await s.move(letter, july); // July is what's here, but June is on its way.
  last.go();
  first.go();
  await Promise.all([moving, third]);
  assert.deepEqual(await s.have(), [july]);
});

test("a date that's about to be saved, after turning a reminder on, counts too", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  const move = hold(s, isJuly);
  const moving = s.move(letter, july);
  await move.started;
  // Another app moves it back to June, and a tab that read that turns it on.
  await s.letters.changeDate(letter.key, { opensOn: june, timeZone: zone, now: s.now });
  const turn = hold(s, ({ kind, value }) => kind === "reminder" && value === "on");
  const turning = s.turnOn(letter);
  await turn.started;
  s.hold = undefined;
  move.go();
  await moving;
  assert.deepEqual(await s.have(), [july]);
  await s.move(letter, july); // July is what's here, but June is about to be saved.
  turn.go();
  await turning;
  assert.deepEqual(await s.have(), [july]);
});

test("a move from before an account was deleted can't win after they come back", async (t) => {
  for (const heard of [true, false]) {
    const s = await start(t);
    const letter = await s.write();
    const leaving = hold(s, ({ kind }) => kind === "account");
    const left = s.api("DELETE", "/api/me");
    await leaving.started;
    // Asked for after the deletion, so the deletion doesn't end it. The site
    // refuses that by now, so this goes around it.
    const held = hold(s, isJuly);
    if (!heard) s.hold = undefined, s.loses = "record";
    const moved = await s.letters.changeDate(letter.key, { opensOn: july, timeZone: zone, now: s.now });
    const moving = askForReminder(moved, {
      ask: ({ version = null, ...when }) => s.reminders.set(robin, letter.key, when, version), read: () => s.letters.envelope(letter.key) });
    if (heard) await held.started;
    else await assert.rejects(moving, { status: 503 });
    s.loses = undefined;
    leaving.go();
    await left;
    s.hold = undefined;
    await s.api("PUT", "/api/dm", { on: true });
    await s.move(letter, august);
    held.go();
    if (heard) await moving;
    s.now += 24 * HOUR;
    await s.reminders.settleChanges();
    assert.deepEqual(await s.have(), [august], `${heard}`);
  }
});

test("an account ID is only kept until the ledger has answered about its deletion", async (t) => {
  const tables = (s) => s.db.all("SELECT name FROM sqlite_schema WHERE type = 'table'").map(({ name }) => name);
  const where = (s) => tables(s).filter((name) => JSON.stringify(s.db.all(`SELECT * FROM "${name}"`)).includes(robin));
  for (const lost of ["record", "confirm"]) {
    const s = await start(t);
    await s.write();
    s.loses = lost;
    const deleting = s.api("DELETE", "/api/me");
    // If we don't hear that the ledger has it, the person is told to try again.
    if (lost === "record") await assert.rejects(deleting, { status: 503 });
    else {
      await deleting;
      assert.deepEqual(where(s), ["to_confirm"]);
    }
    // The ledger is down for days. Nothing gets through, so it has to stay.
    s.loses = undefined;
    s.down = true;
    for (let day = 0; day < 3; day++) {
      s.now += 24 * HOUR;
      await s.reminders.settleChanges().catch(() => {});
      assert.ok(where(s).length);
    }
    // The next daily job clears it, without the person doing anything.
    s.down = false;
    s.now += 24 * HOUR;
    await s.reminders.settleChanges();
    assert.deepEqual(where(s), [], lost);
  }
});

test("a deletion that's still being saved counts too", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  const moved = await s.letters.changeDate(letter.key, { opensOn: july, timeZone: zone, now: s.now });
  let go, asked;
  const held = new Promise((resolve) => (go = resolve));
  const started = new Promise((resolve) => (asked = resolve));
  s.hold = ({ value }) => value === "deleted" ? (asked(), held) : undefined;
  // It has the newest number and a letter it read in time.
  let removing;
  await assert.rejects(s.set(moved, async () => {
    const read = await s.letters.envelope(letter.key);
    removing = s.remove(letter);
    await started;
    return read;
  }), refused);
  go();
  await removing;
  assert.deepEqual(await s.have(), []);
});

test("a letter that comes back after a host move gets its reminder again", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  // Left behind by the move, so the person removes its reminder.
  s.lost = true;
  await s.api("DELETE", "/api/reminder", { letter: letter.key });
  assert.equal(await s.set(letter), null);
  assert.deepEqual(await s.have(), []);
  s.lost = false;
  assert.equal((await s.set(letter)).opensOn, june);
  assert.deepEqual(await s.have(), [june]);
});

test("an agent that tries again can't bring back a reminder for a letter deleted meanwhile", async (t) => {
  const s = await start(t);
  await s.letters.list(); // An agent can't make the Space.
  const id = "6f1c2c52-7f5b-4c0e-9f3d-0a1b2c3d4e5f";
  let deleted;
  const create = (after) => runTool({
    name: "create_letter", did: robin, reminders: s.reminders, now: s.now, appUrl: "http://localhost:1",
    input: { id, text: "From an agent", opens_on: june, time_zone: zone },
    call: async (_, name, input) => {
      const answer = await s.call(name, input);
      await after?.(name, input);
      return answer;
    },
  });
  await create();
  const [{ key }] = await s.letters.list();
  assert.deepEqual(await s.have(), [june]);
  // It reads the letter, and it's deleted before it can ask for a reminder.
  await create(async (name, { collection }) => {
    if (deleted || !name.endsWith("getRecord") || collection !== LETTER) return;
    deleted = true;
    await s.letters.remove(key);
    await s.reminders.remove(robin, key);
  });
  assert.ok(deleted);
  assert.deepEqual(await s.have(), []);
  // Later it saves the letter again, so that one really exists.
  await create();
  assert.deepEqual(await s.have(), [june]);
});

test("an agent that tries again doesn't undo a newer date", async (t) => {
  const s = await start(t);
  await s.letters.list();
  const input = { id: "6f1c2c52-7f5b-4c0e-9f3d-0a1b2c3d4e5f", text: "From an agent", opens_on: june, time_zone: zone };
  let reads = 0;
  const create = (call = s.call) => runTool({ name: "create_letter", did: robin, reminders: s.reminders, now: s.now, appUrl: "http://localhost:1", input,
    call: (_, name, about) => call(name, about) });
  await create();
  const [{ key }] = await s.letters.list();
  await s.reminders.set(robin, key, { opensOn: july, timeZone: zone });
  // The date changes again after it has read the letter for the second time.
  const answer = await create(async (name, about) => {
    const value = await s.call(name, about);
    if (name.endsWith("getRecord") && about.collection === ENVELOPE && ++reads === 2)
      await s.reminders.set(robin, key, { opensOn: august, timeZone: zone });
    return value;
  });
  assert.equal(reads, 2);
  assert.equal(answer.value?.saved, "already_saved");
  assert.deepEqual(await s.have(), [august]);
});

test("nothing is asked again if the letter can't be read, or has no date", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  await s.move(letter, july);
  const down = new Error("The host is down");
  await assert.rejects(s.set(letter, async () => { throw down; }), down);
  assert.equal(await s.set(letter, async () => ({ key: letter.key, timeZone: "UTC" })), null);
  assert.deepEqual(await s.have(), [july]);
});

test("a made-up number is refused, whatever it looks like", async (t) => {
  const s = await start(t);
  const letter = await s.write();
  await s.move(letter, july);
  for (const version of ["", "0.0", "1.999", "999.0", 1, true, {}, ["1.1"], null])
    await assert.rejects(s.old("/api/reminder", letter, { version }), refused, JSON.stringify(version));
  assert.deepEqual(await s.have(), [july]);
});

// The app's pages can't be loaded here, so this reads them: a request to set a
// reminder has to go through askForReminder, and deleting does the letter first.
test("the app always asks this way, and deletes the letter before its reminder", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const asks = [...app.matchAll(/api\("PUT", "\/api\/reminder(\/on)?"/g)];
  assert.equal(asks.length, 4);
  assert.equal([...app.matchAll(/ask: \(when\) => api\("PUT", "\/api\/reminder/g)].length, 4);
  const remove = app.slice(app.indexOf("async function deleteLetter("));
  assert.ok(remove.indexOf("await letters.remove(key)") < remove.indexOf('api("DELETE", "/api/reminder"'));
  for (const file of ["pretend.js", "real-session.js"])
    assert.match(readFileSync(new URL(`../public/${file}`, import.meta.url), "utf8"), /version: value\.version/);
});
